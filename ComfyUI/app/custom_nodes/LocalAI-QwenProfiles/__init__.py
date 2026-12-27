"""One Qwen profile selector; release old executor/model caches at a prompt boundary."""
from contextvars import ContextVar
import ctypes
from functools import wraps
import gc
import json
import logging
import math
import os
from pathlib import Path
import time
import weakref

import psutil
import torch

import comfy.model_management as memory
import comfy.sd
from comfy.cli_args import args
from comfy.patcher_extension import WrappersMP
from comfy_api.latest import ComfyExtension, io
import execution
import folder_paths
import nodes
from .memory_guard import (GIB, PREFLIGHT_COMMIT, RAM_WEIGHT_FLOOR, RAM_WEIGHT_WORKSPACE, install_memory_guard,
                           pressure_reason, protect_resident_weights, ram_bundle_plan, ram_bundle_minimum, prompt_image_bytes,
                           ram_weight_minimum, resume_after_ram_fallback,
                           snapshot as memory_budget)
from .image_profiles import VARIANTS, QWEN, Q8, EDIT, REPAINT, IMG2IMG, image_profile
from .qwen_memory import use_dynamic_gpu_cache
from .ram_models import ram_models

# ComfyUI runs under a fresh base directory per isolated worker. Model
# locations must be registered before node schemas enumerate available files.
if root := os.environ.get("LOCALAI_IMAGE_MODELS_DIR"):
    for category in ("diffusion_models", "text_encoders", "vae"):
        folder_paths.add_model_folder_path(category, str(Path(root) / category), is_default=True)

SSD_WEIGHTS = "SSD 按需读取"
RAM_WEIGHTS = "系统内存（RAM）"
RAM_BUNDLE_FAMILIES = {"qwen-turbo", "qwen-base", "h3-image"}
PART_NAMES = {"main": "主模型", "encoder": "编码器", "vae": "VAE"}
_context = ContextVar("localai_qwen_execution", default=None)


def memory_snapshot():
    process = psutil.Process().memory_info()
    return {"private_bytes": process.private, "working_set_bytes": process.rss,
            "ram_available_bytes": psutil.virtual_memory().available,
            "cuda_allocated_bytes": torch.cuda.memory_allocated() if torch.cuda.is_initialized() else 0}


class RAMWeightError(RuntimeError):
    pass


class RAMHeadroomError(RAMWeightError):
    pass


def check_ram_diffusion(ram_needed, commit_needed, budget=None):
    if budget is None:
        budget = memory_budget()
    if budget["ram_available_bytes"] < ram_needed or budget["commit_available_bytes"] < commit_needed:
        raise RAMHeadroomError(f"[LOCALAI_HEADROOM] 载入模型权重预计需要 {ram_needed / GIB:.2f} GiB 可用物理内存、"
                               f"{commit_needed / GIB:.2f} GiB 提交余量，当前分别为 "
                               f"{budget['ram_available_bytes'] / GIB:.2f} 和 "
                               f"{budget['commit_available_bytes'] / GIB:.2f} GiB。")


def read_ram_weights(path):
    started = time.perf_counter()
    header_bytes = comfy.utils.safetensors_header(path)
    if header_bytes is None:
        raise RAMWeightError("无法读取模型权重目录。")
    header = json.loads(header_bytes)
    metadata = header.pop("__metadata__", {})
    data_offset = 8 + len(header_bytes)
    state_dict = {}
    read_seconds = 0.0
    probes = 0
    budget = None
    checked_at = 0.0

    def check_staging(ram_needed, commit_needed):
        nonlocal budget, checked_at, probes
        # Windows commit queries are expensive. Charge each new allocation and
        # read against the snapshot, and refresh immediately near either limit.
        if (budget is None or time.monotonic() - checked_at >= 0.25
                or budget["ram_available_bytes"] < ram_needed or budget["commit_available_bytes"] < commit_needed):
            budget = memory_budget()
            checked_at = time.monotonic()
            probes += 1
        check_ram_diffusion(ram_needed, commit_needed, budget)

    # Stream forward into final CPU storage without mapping or staging another copy of the file.
    with open(path, "rb", buffering=0,
              opener=lambda name, flags: os.open(name, flags | os.O_SEQUENTIAL)) as source:
        data_size = source.seek(0, 2) - data_offset
        source.seek(data_offset)
        previous_end = 0
        for key, descriptor in sorted(header.items(), key=lambda entry: entry[1]["data_offsets"]):
            start, end = descriptor["data_offsets"]
            dtype = comfy.utils._TYPES[descriptor["dtype"]]
            shape = descriptor["shape"]
            size = end - start
            if start != previous_end or end > data_size or size != math.prod(shape) * dtype.itemsize:
                raise RAMWeightError(f"模型权重偏移或大小无效：{key}。")
            previous_end = end
            check_staging(size + RAM_WEIGHT_FLOOR + RAM_WEIGHT_WORKSPACE,
                          size + PREFLIGHT_COMMIT + RAM_WEIGHT_WORKSPACE)
            memory.throw_exception_if_processing_interrupted()
            tensor = torch.empty(shape, dtype=dtype, device="cpu")
            budget["commit_available_bytes"] -= size
            if size:
                with memoryview((ctypes.c_ubyte * size).from_address(tensor.data_ptr())) as target:
                    read = 0
                    while read < size:
                        chunk_end = min(size, read + 64 * 1024 ** 2)
                        check_staging(chunk_end - read + RAM_WEIGHT_FLOOR + RAM_WEIGHT_WORKSPACE, PREFLIGHT_COMMIT)
                        memory.throw_exception_if_processing_interrupted()
                        read_started = time.perf_counter()
                        count = source.readinto(target[read:chunk_end])
                        read_seconds += time.perf_counter() - read_started
                        if count == 0:
                            raise RAMWeightError(f"读取模型权重时文件提前结束：{key}。")
                        budget["ram_available_bytes"] -= count
                        read += count
            state_dict[key] = tensor
        if previous_end != data_size:
            raise RAMWeightError("模型权重文件长度不符合目录。")
    logging.info("LocalAI RAM read: %s weights=%.2f GiB readinto=%.2fs other=%.2fs memory_checks=%d",
                 Path(path).name, data_size / GIB, read_seconds, time.perf_counter() - started - read_seconds, probes)
    return state_dict, metadata


def configure_ram_patcher(patcher, factory, params):
    # --fast-disk overrides storage detection even on a plain CPU state dict.
    # Dynamic patchers copy this flag into their device state at construction.
    patcher.fast_disk = False
    if patcher.is_dynamic():
        patcher.model.dynamic_pins[patcher.load_device]["fast_disk"] = False
    patcher.cached_patcher_init = (factory, params)


def load_ram_diffusion(path, disable_dynamic=False):
    start = time.perf_counter()
    size = Path(path).stat().st_size
    dynamic = comfy.memory_management.aimdo_enabled and not disable_dynamic and not args.cpu
    check_ram_diffusion(*ram_weight_minimum(size, 0, 0, 0, stream_encoder=True,
                                            dynamic_main=dynamic, mapped_main=False))
    state_dict, metadata = read_ram_weights(path)
    read_done = time.perf_counter()
    model = comfy.sd.load_diffusion_model_state_dict(
        state_dict, model_options={"offload_device": torch.device("cpu")},
        metadata=metadata, disable_dynamic=disable_dynamic)
    if model is None:
        raise RuntimeError(f"无法识别主模型：{Path(path).name}")
    configure_ram_patcher(model, load_ram_diffusion, (path,))
    logging.info("Main weights staged in RAM: %s (%.2f GiB, read %.2fs, construct %.2fs)",
                 Path(path).name, size / GIB, read_done - start, time.perf_counter() - read_done)
    return model


def load_ram_clip(path, clip_type, options, disable_dynamic=False):
    if disable_dynamic:
        check_ram_diffusion(*ram_weight_minimum(0, Path(path).stat().st_size, 0, 0,
                                                stream_encoder=False, dynamic_main=False, mapped_main=False))
    sd, metadata = read_ram_weights(path)
    sd, _ = comfy.utils.convert_old_quants(sd, model_prefix="", metadata=metadata)
    clip = comfy.sd.load_text_encoder_state_dicts(
        [sd], embedding_directory=folder_paths.get_folder_paths("embeddings"), clip_type=clip_type,
        model_options={**options, "initial_device": torch.device("cpu"), "offload_device": torch.device("cpu")},
        disable_dynamic=disable_dynamic)
    configure_ram_patcher(clip.patcher, reload_ram_clip, (path, clip_type, options))
    return clip


def reload_ram_clip(path, clip_type, options, disable_dynamic=False):
    return load_ram_clip(path, clip_type, options, disable_dynamic).patcher


def load_ram_vae(path):
    sd, metadata = read_ram_weights(path)
    vae = comfy.sd.VAE(sd=sd, metadata=metadata)
    vae.throw_exception_if_invalid()
    configure_ram_patcher(vae.patcher, reload_ram_vae, (path,))
    return vae


def reload_ram_vae(path, disable_dynamic=False):
    return load_ram_vae(path).patcher


class ImageBundle:
    def __init__(self, recipe, workload, force_ssd):
        self.path = folder_paths.get_full_path_or_raise("diffusion_models", recipe["diffusion"])
        self.encoder = folder_paths.get_full_path_or_raise("text_encoders", recipe["encoder"])
        self.vae = folder_paths.get_full_path_or_raise("vae", recipe["vae"])
        self.variant = recipe["variant"]
        self.sizes = {name: Path(filename).stat().st_size for name, filename in
                      (("main", self.path), ("encoder", self.encoder), ("vae", self.vae))}
        dynamic = comfy.memory_management.aimdo_enabled and not args.cpu
        self.options = dict(dynamic=dynamic, workload=workload,
                            stream_encoder=dynamic and args.fast_disk and not args.disable_fast_disk and not args.high_ram)
        if not isinstance(force_ssd, str):
            raise ValueError("请直接指定 SSD 组件。")
        self.forced = {name.strip() for name in force_ssd.split(",") if name.strip()}
        if not self.forced <= PART_NAMES.keys():
            raise ValueError("SSD 组件只能选择 main、encoder、vae。")
        self.eligible = PART_NAMES.keys() - self.forced

    def cached(self):
        resident = ram_models.get(self.path, self.variant)
        return tuple(resident.weights) if resident else ()

    def plan(self):
        return ram_bundle_plan(self.sizes, memory_budget(), cached=self.cached(), eligible=self.eligible, **self.options)

    def prepare(self):
        # Drop graph references first. Re-sample after each eviction: the OS
        # may reclaim less than the file length, or another process may exit.
        while True:
            cached = self.cached()
            budget = memory_budget()
            plan = ram_bundle_plan(self.sizes, budget, cached=cached, eligible=self.eligible, **self.options)
            stale = set(cached) - set(plan)
            if not stale:
                return plan
            victim = min(stale, key=self.sizes.get)
            self.eligible.discard(victim)
            ram_models.evict_part(self.path, self.variant, victim, self.sizes)
            gc.collect()
            memory.soft_empty_cache()

    def describe(self, cached):
        def parts(names):
            return "、".join(f"{PART_NAMES[name]} {self.sizes[name] / GIB:.2f} GiB" for name in names)
        messages = []
        if cached:
            messages.append("RAM：" + parts(cached))
        if self.forced:
            messages.append("SSD 按需读取：" + parts(name for name in PART_NAMES if name in self.forced))
        omitted = sorted(PART_NAMES.keys() - self.forced, key=self.sizes.get)
        missing = [name for name in omitted if name not in cached]
        if missing:
            messages.append("内存余量不足，本次改用 SSD 按需读取：" + parts(missing))
        return "；".join(messages) if len(cached) < len(self.sizes) else None

    def load(self, recipe):
        while True:
            plan = self.prepare()
            required = ram_bundle_minimum(self.sizes, plan, cached=self.cached(), **self.options)
            # A downgraded plan must still fit image buffers and the actual
            # mapped components, even when no component is left in RAM.
            auxiliary = ram_bundle_minimum(self.sizes, plan, cached=plan, **self.options)
            try:
                check_ram_diffusion(*required)
                return load_image_components(
                    recipe, self.path, self.encoder, self.vae, plan=plan,
                    resident=ram_models.get(self.path, self.variant), ram_auxiliary=auxiliary)
            except (RAMHeadroomError, MemoryError):
                if not plan:
                    raise
                victim = min(plan, key=self.sizes.get)
                self.eligible.remove(victim)
                logging.info("RAM budget changed during staging, retrying %s on SSD", victim)
            # Leave the exception scope before collecting failed staging buffers.
            memory.unload_all_models()
            gc.collect()
            memory.soft_empty_cache()
            resume_after_ram_fallback()


class ProfileState:
    def __init__(self):
        self.profile = None
        self.handles = []  # Weak references only; the executor owns actual cached outputs.
        self.components = None
        self.component_key = None
        self.generation = 0
        self.ram_resident = False
        self.ram_bytes = 0
        self.ram_parts = ()
        self.weight_fallback = None
        self.ram_recheck = None
        self.ram_forced = set()

    def weight_ui(self, model, variant, requested_source):
        source = SSD_WEIGHTS if self.weight_fallback and not self.ram_resident else requested_source
        text = f"{model}\n{variant}\n模型权重：{source}"
        ui = {"text": [text], "weight_source": [source]}
        if self.ram_resident:
            ui["weight_bytes"] = [self.ram_bytes]
            ui["weight_components"] = list(self.ram_parts)
            ui["text"][0] += f" · {self.ram_bytes / GIB:.2f} GiB · " + "、".join(PART_NAMES[p] for p in self.ram_parts)
        if self.weight_fallback:
            ui["text"][0] += "\n" + self.weight_fallback
            ui["weight_fallback"] = [self.weight_fallback]
            if self.ram_recheck is not None:
                ui["weight_recheck"] = list(self.ram_recheck)
        return ui


def install_execution_guard():
    original = execution.PromptExecutor.execute_async
    if getattr(original, "localai_qwen_guard", False):
        return
    original_reset = execution.PromptExecutor.reset
    original_workflow_reset = getattr(execution.PromptExecutor, "reset_workflow_cache", None)

    @wraps(original_reset)
    def reset_with_profile(executor, *, keep_active_ram=False):
        original_reset(executor)
        # Honor an explicit native cache reset, including our current component bundle.
        if hasattr(executor, "localai_qwen_state"):
            state = executor.localai_qwen_state
            state.profile = None
            state.components = None
            state.component_key = None
            state.ram_resident = False
            state.ram_bytes = 0
            state.ram_parts = ()
            state.weight_fallback = None
            state.ram_recheck = None
            state.ram_forced = set()
            if not keep_active_ram:
                ram_models.deactivate()

    execution.PromptExecutor.reset = reset_with_profile

    if original_workflow_reset is not None:
        @wraps(original_workflow_reset)
        def reset_workflow_with_profile(executor):
            state = getattr(executor, "localai_qwen_state", None)
            if state is not None and state.ram_resident and pressure_reason(memory_budget(), ram_weights=True) is None:
                original_reset(executor)
            else:
                original_workflow_reset(executor)

        execution.PromptExecutor.reset_workflow_cache = reset_workflow_with_profile

    @wraps(original)
    async def execute_with_profile(executor, prompt, prompt_id, extra_data=None, execute_outputs=None):
        if not getattr(executor, "manage_model_memory", True):
            return await original(executor, prompt, prompt_id, extra_data or {}, execute_outputs or [])
        if not hasattr(executor, "localai_qwen_state"):
            executor.localai_qwen_state = ProfileState()
        state = executor.localai_qwen_state
        image_selectors = [(key, "/".join(str(node["inputs"].get(name, default)) for name, default in
                                          (("model", QWEN), ("variant", Q8), ("weight_source", RAM_WEIGHTS))))
                           for key, node in prompt.items() if node.get("class_type") == "LocalAIImageModelLoader"]
        error = None
        if len(image_selectors) > 1:
            error = "每张工作流只保留一个图片模型选择节点，首轮和审阅共用它。"
        if not image_selectors:
            return await original(executor, prompt, prompt_id, extra_data or {}, execute_outputs or [])
        selection = image_selectors[0][1]
        changed = selection != state.profile
        bundle = None
        if image_selectors and error is None:
            inputs = prompt[image_selectors[0][0]]["inputs"]
            model, variant = inputs.get("model", QWEN), inputs.get("variant", Q8)
            forced = inputs.get("force_ssd", "")
            all_ssd = isinstance(forced, str) and {key.strip() for key in forced.split(",") if key.strip()} == PART_NAMES.keys()
            if ((inputs.get("weight_source", RAM_WEIGHTS) == RAM_WEIGHTS or all_ssd) and isinstance(model, str)
                    and variant in VARIANTS.get(model, ())):
                recipe = image_profile(model, variant, IMG2IMG)
                if recipe["family"] in RAM_BUNDLE_FAMILIES:
                    try:
                        if type(inputs.get("workspace_bytes", 0)) is not int:
                            raise ValueError("请直接指定图像工作区字节数。")
                        bundle = ImageBundle(recipe, prompt_image_bytes(prompt), forced)
                    except (OSError, ValueError, TypeError) as exc:
                        error = str(exc)
        resident_pressure = False
        cache_missing = False
        retry_ram = False
        if image_selectors and not changed and error is None:
            cache_missing = state.components is None and await executor.caches.outputs.get(image_selectors[0][0]) is None
            # Replan before either the graph cache or component fast path
            # can serve the previous prompt's residency and status.
            if bundle is not None:
                desired = set(bundle.plan())
                resident_pressure = bool(set(state.ram_parts) - desired)
                retry_ram = bool(desired - set(state.ram_parts)) or state.ram_forced != bundle.forced
                if not desired:
                    needed = ram_bundle_minimum(bundle.sizes, (), **bundle.options)
                    sample = memory_budget()
                    resident_pressure |= (sample["ram_available_bytes"] < needed[0]
                                          or sample["commit_available_bytes"] < needed[1])
            elif state.ram_resident or state.ram_recheck is not None:
                budget = memory_budget()
                resident_pressure = state.ram_resident and pressure_reason(budget, ram_weights=True) is not None
                if state.ram_recheck is not None:
                    ram_needed, commit_needed = state.ram_recheck
                    retry_ram = budget["ram_available_bytes"] >= ram_needed and budget["commit_available_bytes"] >= commit_needed
        if error is None and (changed or cache_missing or resident_pressure or retry_ram):
            previous = state.profile
            before = memory_snapshot()
            # Only retain the active bundle if the next recipe can reuse it.
            keep_active_ram = bundle is not None and not changed
            if changed and image_selectors and state.ram_resident and state.component_key:
                inputs = prompt[image_selectors[0][0]]["inputs"]
                model, variant = inputs.get("model", QWEN), inputs.get("variant", Q8)
                if ((inputs.get("weight_source", RAM_WEIGHTS) == RAM_WEIGHTS or bundle is not None) and isinstance(model, str)
                        and variant in VARIANTS.get(model, ())):
                    next_recipe = image_profile(model, variant, IMG2IMG)
                    keep_active_ram = (state.component_key[1:4] == (next_recipe["diffusion"], next_recipe["encoder"], next_recipe["vae"])
                                       and (bundle is not None or pressure_reason(memory_budget(), ram_weights=True) is None))
            state.components = None
            memory.unload_all_models()
            if keep_active_ram:
                reset_with_profile(executor, keep_active_ram=True)
            else:
                executor.reset()
            gc.collect()
            memory.soft_empty_cache()
            alive = sum(value is not None and not ram_models.retains(value) for value in map(lambda handle: handle(), state.handles))
            state.generation += 1
            event = {"previous": previous, "next": selection, "generation": state.generation,
                     "prompt_id": prompt_id, "time": time.time(),
                     "reason": ("profile_changed" if changed else "resident_ram_pressure" if resident_pressure
                                else "ram_headroom_recovered" if retry_ram else "loader_cache_missing"),
                     "old_model_references_tracked": len(state.handles),
                     "old_model_references_alive": alive, "before": before, "after": memory_snapshot()}
            logging.info("QWEN_PROFILE_SWITCH %s", json.dumps(event, ensure_ascii=False))
            if alive:
                error = "旧模型仍被其他扩展引用，已停止加载新模型。请先卸载模型与执行缓存再运行。"
            else:
                state.profile = selection
                state.handles = []
            if bundle is not None and error is None:
                # Release before the inner execution guard takes its first sample.
                bundle.prepare()
        token = _context.set({"state": state, "error": error, "bundle": bundle})
        try:
            return await original(executor, prompt, prompt_id, extra_data or {}, execute_outputs or [])
        finally:
            _context.reset(token)

    execute_with_profile.localai_qwen_guard = True
    execution.PromptExecutor.execute_async = execute_with_profile


def time_sampling_preparation(executor, *args, **kwargs):
    start = time.perf_counter()
    result = executor(*args, **kwargs)
    logging.info("LocalAI sampler device preparation: %.2fs", time.perf_counter() - start)
    return result


def load_image_components(recipe, path, encoder, vae_path, *, plan=(), resident=None, ram_auxiliary=None):
    clip_type = getattr(comfy.sd.CLIPType, recipe["clip_type"])
    options = {"dtype": torch.bfloat16} if recipe["family"].startswith("qwen") else {}
    cached = {name: resident.weights[name] for name in plan if resident is not None and name in resident.weights}

    def load_part(name, owned):
        if name == "encoder":
            if owned:
                return load_ram_clip(encoder, clip_type, options)
            return comfy.sd.load_clip(ckpt_paths=[encoder], embedding_directory=folder_paths.get_folder_paths("embeddings"),
                                      clip_type=clip_type, model_options=options)
        if name == "vae":
            return load_ram_vae(vae_path) if owned else nodes.VAELoader().load_vae(recipe["vae"])[0]
        main = load_ram_diffusion(path) if owned else comfy.sd.load_diffusion_model(path, model_options={})
        main.add_wrapper_with_key(WrappersMP.PREPARE_SAMPLING, "localai_device_timing", time_sampling_preparation)
        if recipe["family"].startswith("qwen"):
            use_dynamic_gpu_cache(main, path)
        return main

    # Allocate the largest fitting weights before opening any mapped files.
    # A competing process can still consume the reserved space during a read.
    for name in plan:
        if name in cached:
            continue
        cached[name] = load_part(name, True)
    if ram_auxiliary is not None:
        check_ram_diffusion(*ram_auxiliary)
    parts = {name: cached[name] if name in cached else load_part(name, False) for name in PART_NAMES}
    model = parts["main"]
    if cached:
        check_ram_diffusion(RAM_WEIGHT_FLOOR, PREFLIGHT_COMMIT)
    logging.info("LocalAI model import: %s RAM=%s SSD=%s", Path(path).name, list(cached),
                 [name for name in PART_NAMES if name not in cached])
    return model, parts["encoder"], parts["vae"], cached


class LocalAIImageModelLoader(io.ComfyNode):
    @classmethod
    def validate_inputs(cls, model, variant, mode=IMG2IMG, weight_source=RAM_WEIGHTS, noise_level=100,
                        image_conditioning=True):
        if weight_source not in (SSD_WEIGHTS, RAM_WEIGHTS):
            return "请选择 SSD 按需读取或系统内存（RAM）。"
        try:
            image_profile(model, variant, mode)
        except ValueError as error:
            return str(error)
        return True

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="LocalAIImageModelLoader", display_name="图生图：模型与输入", category="LocalAI/模型",
            inputs=[io.Combo.Input("mode", options=[IMG2IMG, EDIT, REPAINT], default=IMG2IMG, display_name="模式"),
                    io.Combo.Input("model", options=list(VARIANTS), default=QWEN, display_name="模型"),
                    io.Combo.Input("variant", options=list(dict.fromkeys(v for values in VARIANTS.values() for v in values)),
                                   default=Q8, display_name="量化／组件版本"),
                    io.Combo.Input("weight_source", options=[SSD_WEIGHTS, RAM_WEIGHTS], optional=True,
                                    default=RAM_WEIGHTS, display_name="模型权重来源",
                                    tooltip="本机 Qwen 和 H3 每次生成前按内存余量规划主模型、编码器和 VAE。优先把较小组件移至 SSD，余量恢复后下次重新预载。"),
                    io.Int.Input("workspace_bytes", default=0, min=0, max=2**52, optional=True, socketless=True,
                                 display_name="图像工作区（字节）"),
                    io.String.Input("force_ssd", default="", optional=True, socketless=True,
                                    display_name="指定 SSD 组件（main,encoder,vae）"),
                    io.Float.Input("noise_level", default=100, min=0, max=100, step=1, optional=True,
                                   display_name="起始噪声（%）", tooltip="100：纯噪声起步；0：图1的VAE往返，不采样；中间值按采样调度选择原图加噪的起点，不是RGB噪声混合比例。"),
                    io.Boolean.Input("image_conditioning", default=True, optional=True, display_name="图像条件",
                                     label_on="参与每步生成", label_off="不作为条件"),
                    ],
            outputs=[io.Model.Output(), io.Clip.Output(), io.Vae.Output(),
                     io.Custom("LOCALAI_IMAGE_PROFILE").Output(display_name="模型配方")],
        )

    @classmethod
    def execute(cls, model=QWEN, variant=Q8, mode=IMG2IMG, weight_source=RAM_WEIGHTS, noise_level=100,
                image_conditioning=True, workspace_bytes=0, force_ssd=""):
        recipe = image_profile(model, variant, mode)
        if mode == IMG2IMG:
            recipe = {**recipe, "noise_level": noise_level,
                      "image_conditioning": image_conditioning and recipe["family"] != "z"}
        context = _context.get()
        if context is None:
            raise RuntimeError("请通过ComfyUI运行队列使用模型选择器。")
        if context["error"]:
            raise RuntimeError(context["error"])
        if not (args.disable_pinned_memory and args.disable_async_offload and args.disable_cuda_graphs):
            raise RuntimeError("请用本工作区Start-ComfyUI启动后台，启用低内存加载设置。")
        state = context["state"]
        component_key = ("image", recipe["diffusion"], recipe["encoder"], recipe["vae"],
                         recipe.get("lora"), recipe["clip_type"], weight_source)
        bundle = context.get("bundle")
        if weight_source == RAM_WEIGHTS and recipe["family"] in RAM_BUNDLE_FAMILIES and bundle is None:
            bundle = ImageBundle(recipe, workspace_bytes, force_ssd)
        if (state.component_key == component_key and state.components is not None
                and (bundle is None or (state.ram_forced == bundle.forced and set(state.ram_parts) == set(bundle.plan())))):
            logging.info("Reusing loaded image components: %s / %s", model, variant)
            return io.NodeOutput(*state.components, recipe, ui=state.weight_ui(model, variant, weight_source))
        ram = weight_source == RAM_WEIGHTS
        path = bundle.path if bundle else folder_paths.get_full_path_or_raise("diffusion_models", recipe["diffusion"])
        encoder = bundle.encoder if bundle else folder_paths.get_full_path_or_raise("text_encoders", recipe["encoder"])
        vae_path = bundle.vae if bundle else folder_paths.get_full_path_or_raise("vae", recipe["vae"])
        resident = ram_models.get(path, variant) if ram and not bundle else None
        fallback = minimum = ram_auxiliary = None
        plan = ()
        sizes = {}
        try:
            if bundle:
                sizes = bundle.sizes
                model_object, clip, vae, cached = bundle.load(recipe)
                ram = bool(cached)
                fallback = bundle.describe(cached)
                state.ram_forced = bundle.forced
            elif ram:
                dynamic = comfy.memory_management.aimdo_enabled and not args.cpu
                sizes = {name: Path(filename).stat().st_size for name, filename in
                         (("main", path), ("encoder", encoder), ("vae", vae_path))}
                plan = ("main",)
                stream = dynamic and args.fast_disk and not args.disable_fast_disk and not args.high_ram
                options = dict(stream_encoder=stream, dynamic_main=dynamic, mapped_main=path.endswith(".gguf"))
                lora_size = 0
                minimum = ram_weight_minimum(0 if resident else sizes["main"], sizes["encoder"], sizes["vae"],
                                             lora_size, **options)
                check_ram_diffusion(*minimum)
                ram_auxiliary = ram_weight_minimum(0, sizes["encoder"], sizes["vae"], lora_size, **options)
            if not bundle:
                model_object, clip, vae, cached = load_image_components(
                    recipe, path, encoder, vae_path, plan=plan, resident=resident, ram_auxiliary=ram_auxiliary)
        except (RuntimeError, MemoryError, OSError) as error:
            if not ram or bundle is not None:
                raise
            if resident is not None:
                if not isinstance(error, (RAMHeadroomError, MemoryError)) or not ram_models.release_if_unpinned(path, variant):
                    raise
                resident = None
                minimum = ram_weight_minimum(sizes["main"], sizes["encoder"], sizes["vae"], lora_size, **options)
            detail = str(error).splitlines()[0] if str(error) else type(error).__name__
            fallback = f"{detail} 本次改用 SSD 按需读取。"
            if not isinstance(error, (RAMHeadroomError, MemoryError)):
                minimum = None
        if fallback and not bundle:
            # Do not hold the failed attempt's traceback during the SSD load.
            if plan:
                memory.unload_all_models()
                gc.collect()
                memory.soft_empty_cache()
                resume_after_ram_fallback()
            logging.warning("%s", fallback)
            model_object, clip, vae, cached = load_image_components(recipe, path, encoder, vae_path)
            ram = False
        state.component_key, state.components = component_key, (model_object, clip, vae)
        state.handles = [weakref.ref(model_object), weakref.ref(model_object.model),
                         weakref.ref(clip), weakref.ref(clip.cond_stage_model), weakref.ref(vae)]
        state.ram_resident = ram
        state.ram_parts = tuple(cached)
        state.ram_bytes = sum(sizes[name] for name in cached)
        state.weight_fallback = fallback
        state.ram_recheck = minimum if fallback else None
        if ram:
            ram_models.activate(path, model, variant, state.ram_bytes, cached)
            protect_resident_weights()
        return io.NodeOutput(model_object, clip, vae, recipe, ui=state.weight_ui(model, variant, weight_source))


class QwenProfiles(ComfyExtension):
    async def get_node_list(self):
        return [LocalAIImageModelLoader]


async def comfy_entrypoint():
    return QwenProfiles()
