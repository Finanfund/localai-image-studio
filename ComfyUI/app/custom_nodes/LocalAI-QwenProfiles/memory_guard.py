"""Watch Windows commit headroom without retaining prompts, images, or model tensors."""
from contextvars import ContextVar
import ctypes
from ctypes import wintypes
from datetime import datetime
from functools import wraps
import json
import logging
from pathlib import Path
import sys
import time

import psutil

GIB = 1024 ** 3
PREFLIGHT_COMMIT = 8 * GIB
PREFLIGHT_RAM = 4 * GIB
RUNNING_COMMIT = 4 * GIB
RUNNING_RAM = 2 * GIB
RAM_WEIGHT_FLOOR = 5 * GIB
RAM_WEIGHT_WORKSPACE = 2 * GIB
HEAVY_NODES = {"LocalAIImageModelLoader", "LocalAIQwenProfileLoader", "LocalAIQwenBaseLoader", "UNETLoader", "UnetLoaderGGUF",
               "CLIPLoader", "KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", 
               "LocalAIImageEncode", "TextEncodeQwenImage21", "MiniMaxH3ImageConditioning", "ReferenceMultiLatent"}
LOGS = Path(__file__).resolve().parents[3] / "logs"
_active = ContextVar("localai_memory_budget", default=None)


class PerformanceInfo(ctypes.Structure):
    _fields_ = [("cb", wintypes.DWORD), *[(name, ctypes.c_size_t) for name in
                ("CommitTotal", "CommitLimit", "CommitPeak", "PhysicalTotal", "PhysicalAvailable",
                 "SystemCache", "KernelTotal", "KernelPaged", "KernelNonpaged", "PageSize")],
                ("HandleCount", wintypes.DWORD), ("ProcessCount", wintypes.DWORD), ("ThreadCount", wintypes.DWORD)]


_get_performance = ctypes.WinDLL("psapi", use_last_error=True).GetPerformanceInfo
_get_performance.argtypes = [ctypes.POINTER(PerformanceInfo), wintypes.DWORD]
_get_performance.restype = wintypes.BOOL


def snapshot():
    info = PerformanceInfo()
    info.cb = ctypes.sizeof(info)
    if not _get_performance(ctypes.byref(info), info.cb):
        raise ctypes.WinError(ctypes.get_last_error())
    return {"commit_total_bytes": info.CommitTotal * info.PageSize,
            "commit_limit_bytes": info.CommitLimit * info.PageSize,
            "commit_available_bytes": max(0, info.CommitLimit - info.CommitTotal) * info.PageSize,
            "ram_available_bytes": info.PhysicalAvailable * info.PageSize}


def process_metrics():
    result = []
    own_pid = psutil.Process().pid
    for process in psutil.process_iter(["pid", "name"]):
        if process.pid != own_pid and (process.info["name"] or "").lower() != "explorer.exe":
            continue
        try:
            memory = process.memory_info()
            result.append({"pid": process.pid, "name": process.info["name"],
                           "private_bytes": memory.private, "working_set_bytes": memory.rss,
                           "handles": process.num_handles()})
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return result


def image_startup_minimum(family):
    return (8 * GIB, 12 * GIB) if family == "h3-image" else (PREFLIGHT_RAM, PREFLIGHT_COMMIT)


def ram_weight_minimum(main, encoder, vae, lora, *, stream_encoder, dynamic_main, mapped_main):
    # Safetensors are read into one owned copy. The legacy patcher makes another
    # copy during assignment, and GGUF still touches a mapped source during staging.
    load_ram = main * (2 if mapped_main or not dynamic_main else 1)
    load_commit = main * (1 if dynamic_main else 2)
    # Only file-backed profiles can stream the encoder. A RAM recipe owns
    # the encoder and VAE even when the worker was started with --fast-disk.
    if stream_encoder:
        auxiliary = vae + lora
    elif dynamic_main:
        auxiliary = encoder + vae + lora
    else:
        # Legacy safetensors loading charges the file mapping and a private
        # destination during assignment. Encoder and VAE are loaded in order.
        auxiliary = max(2 * encoder, encoder + 2 * vae) + lora
    return (max(load_ram, main + auxiliary) + RAM_WEIGHT_FLOOR + RAM_WEIGHT_WORKSPACE,
            max(load_commit, main + auxiliary) + PREFLIGHT_COMMIT + RAM_WEIGHT_WORKSPACE)


def image_buffer_bytes(source_pixels, reference_pixels, target_pixels):
    # RGB + mask float32, the largest input's temporary decode, resized
    # references and one output conversion. Variants run one at a time.
    return (16 * (sum(source_pixels) + max(source_pixels, default=0) + reference_pixels)
            + 24 * target_pixels)


def prompt_image_bytes(prompt):
    """Estimate the image graph even when submitted directly from ComfyUI."""
    declared = 0
    target_pixels = reference_pixels = 0
    sources = {}
    for node in prompt.values():
        inputs = node.get("inputs", {})
        if node.get("class_type") == "LocalAIImageModelLoader":
            amount = inputs.get("workspace_bytes")
            if type(amount) is int:
                declared = max(declared, amount)
        if node.get("class_type") != "LocalAIImageEncode":
            continue
        width, height = inputs.get("width", 0), inputs.get("height", 0)
        area = width * height if type(width) is int and type(height) is int else 0
        resolution = inputs.get("resolution", 768)
        if type(resolution) is not int:
            resolution = 768
        overrides = inputs.get("reference_sizes", "{}")
        try:
            sizes = json.loads(overrides) if isinstance(overrides, str) else {}
        except ValueError:
            sizes = {}
        if not isinstance(sizes, dict):
            sizes = {}
        for key, link in inputs.items():
            if key != "source_image" and not key.startswith("images."):
                continue
            if not isinstance(link, (tuple, list)) or len(link) != 2:
                continue
            origin = str(link[0])
            if origin not in sources:
                sources[origin] = _source_pixels(prompt.get(origin, {}))
            pixels = sources[origin]
            if key.startswith("images."):
                edge = sizes.get(key.split(".", 1)[1], resolution)
                reference_pixels += edge ** 2 if type(edge) is int and edge > 0 else pixels
            if not area:
                area = resolution ** 2 or pixels
        target_pixels += area
    return max(declared, image_buffer_bytes(sources.values(), reference_pixels, target_pixels))


def _source_pixels(node):
    name = node.get("inputs", {}).get("image")
    if node.get("class_type") != "LoadImage" or not isinstance(name, str):
        return 0
    # Web also imports this policy without a ComfyUI runtime.
    import folder_paths
    from PIL import Image

    try:
        with Image.open(folder_paths.get_annotated_filepath(name)) as image:
            return image.width * image.height
    except (OSError, ValueError, Image.DecompressionBombError):
        # The image loader owns missing/invalid input diagnostics.
        return 0


def ram_bundle_minimum(sizes, plan, *, dynamic, cached=(), workload=0, mapped_main=False,
                       stream_encoder=False, lora=0):
    """Additional bytes required now. Never count an eviction before it happens."""
    owned = set(plan)
    retained = set(cached) & owned
    ram = commit = 0
    staged = 0
    for name in plan:
        if name in retained:
            continue
        size = sizes[name]
        ram = max(ram, staged + size * (2 if not dynamic or name == "main" and mapped_main else 1))
        commit = max(commit, staged + size * (1 if dynamic else 2))
        staged += size

    # Mapped weights still fault pages into RAM. Reserve an active transfer
    # window per streamed stack in addition to the existing inference workspace.
    # A non-streaming encoder and legacy assignment require CPU destinations.
    mapped = {key: size for key, size in sizes.items() if key not in owned}
    if dynamic:
        window = sum(min(size, RAM_WEIGHT_WORKSPACE) if key != "encoder" or stream_encoder else size
                     for key, size in mapped.items())
        ram = max(ram, staged + window + lora)
        commit = max(commit, staged + window + lora)
    else:
        for name in ("main", "encoder", "vae"):
            size = mapped.get(name, 0)
            ram = max(ram, staged + 2 * size)
            commit = max(commit, staged + 2 * size)
            staged += size
        ram = max(ram, staged + lora)
        commit = max(commit, staged + lora)
    reserve = RAM_WEIGHT_WORKSPACE + workload
    return ram + RAM_WEIGHT_FLOOR + reserve, commit + PREFLIGHT_COMMIT + reserve


def ram_bundle_plan(sizes, sample, *, dynamic, cached=(), workload=0, mapped_main=False,
                    stream_encoder=False, lora=0, eligible=None):
    """Keep the largest feasible prefix. The caller must re-sample after eviction."""
    allowed = sizes.keys() if eligible is None else eligible
    order = tuple(sorted((key for key in sizes if key in allowed), key=sizes.get, reverse=True))
    resident = set(cached) & sizes.keys()
    for count in range(len(order), 0, -1):
        plan = order[:count]
        ram, commit = ram_bundle_minimum(sizes, plan, dynamic=dynamic, cached=resident, workload=workload,
                                         mapped_main=mapped_main, stream_encoder=stream_encoder, lora=lora)
        released = sum(sizes[key] for key in resident.difference(plan))
        if (ram <= sample["ram_available_bytes"] + released and
                commit <= sample["commit_available_bytes"] + released):
            return plan
    return ()


def pressure_reason(sample, preflight=False, ram_weights=False):
    commit_min = PREFLIGHT_COMMIT if preflight or ram_weights else RUNNING_COMMIT
    ram_min = RAM_WEIGHT_FLOOR if ram_weights else PREFLIGHT_RAM if preflight else RUNNING_RAM
    if sample["commit_available_bytes"] >= commit_min and sample["ram_available_bytes"] >= ram_min:
        return None
    return (f"[LOCALAI_HEADROOM] 系统内存余量不足，已停止本次生成以避免进程崩溃：提交内存剩余"
            f"{sample['commit_available_bytes'] / GIB:.2f} GiB，物理内存可用"
            f"{sample['ram_available_bytes'] / GIB:.2f} GiB。"
            f"本阶段需保留至少{commit_min / GIB:.0f} GiB提交余量、{ram_min / GIB:.0f} GiB物理内存。"
            "请在任务管理器检查“内存→已提交”和资源管理器的已提交的内存量；关闭高占用程序后重试。"
            "诊断记录在logs/memory-guard-日期.jsonl。")


def record(event, prompt_id, sample=None, reason=None):
    try:
        if sample is None:
            sample = snapshot()
        now = datetime.now().astimezone()
        data = {"time": now.isoformat(), "event": event, "prompt_id": prompt_id, **sample,
                "processes": process_metrics()}
        if reason:
            data["reason"] = reason
        logging.log(logging.WARNING if reason else logging.INFO, "LOCALAI_MEMORY_GUARD %s", json.dumps(data, ensure_ascii=False))
        LOGS.mkdir(parents=True, exist_ok=True)
        with (LOGS / f"memory-guard-{now:%Y%m%d}.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(data, ensure_ascii=False) + "\n")
    except (OSError, psutil.Error, MemoryError) as error:
        logging.warning("Memory guard could not write its diagnostic log: %s", error)


class MemoryBudget:
    def __init__(self, prompt_id):
        self.prompt_id = prompt_id
        self.failure = None
        self.first_node = True
        self.ram_weights = False
        self.checked_at = None
        self.logged_at = time.monotonic()

    def check(self):
        if self.failure:
            raise RuntimeError(self.failure)
        now = time.monotonic()
        if self.checked_at is not None and now - self.checked_at < 1.0:
            return
        self.checked_at = now
        try:
            current = snapshot()
        except OSError as error:
            logging.warning("Memory guard sampling unavailable: %s", error)
            return
        reason = pressure_reason(current, preflight=self.first_node, ram_weights=self.ram_weights)
        event = "preflight_rejected" if self.first_node else "low_memory_stopped"
        self.first_node = False
        if reason:
            self.failure = reason
            record(event, self.prompt_id, current, reason)
            raise RuntimeError(reason)
        if now - self.logged_at >= 15.0:
            record("running", self.prompt_id, current)
            self.logged_at = now

    def check_image_resize(self, samples, width, height):
        batch = samples.shape[0]
        channels = samples.shape[1] if samples.ndim == 4 else 1
        source_height, source_width = samples.shape[-2:]
        pillow = max(4, channels)
        # Input Pillow copies, output Pillow copies and the two float32
        # batches held while NumPy results are stacked into a tensor.
        required = batch * (source_width * source_height * pillow + width * height * (pillow + 8 * channels))
        current = snapshot()
        commit_reserve = PREFLIGHT_COMMIT if self.ram_weights else RUNNING_COMMIT
        ram_reserve = RAM_WEIGHT_FLOOR if self.ram_weights else RUNNING_RAM
        available = max(0, min(current["ram_available_bytes"] - ram_reserve,
                               current["commit_available_bytes"] - commit_reserve))
        if required > available:
            self.failure = (f"[LOCALAI_HEADROOM] 缩放到 {width}×{height} 预计需要 {required / GIB:.2f} GiB 临时内存，"
                            f"当前可用余量为 {available / GIB:.2f} GiB。")
            record("low_memory_stopped", self.prompt_id, current, self.failure)
            raise RuntimeError(self.failure)


def protect_resident_weights():
    active = _active.get()
    if active is not None:
        active.ram_weights = True


def resume_after_ram_fallback():
    active = _active.get()
    if active is not None and active.failure:
        active.failure = None
        active.checked_at = None
        active.first_node = True
        active.check()


def install_memory_guard(execution, memory):
    original = execution.PromptExecutor.execute_async
    if getattr(original, "localai_memory_guard", False):
        return
    original_check = memory.throw_exception_if_processing_interrupted

    if sys.platform == "win32":
        from comfy import utils
        original_resize = utils.lanczos

        @wraps(original_resize)
        def checked_resize(samples, width, height):
            active = _active.get()
            if active is not None:
                active.check_image_resize(samples, width, height)
            return original_resize(samples, width, height)

        utils.lanczos = checked_resize

    @wraps(original_check)
    def check_memory():
        original_check()
        active = _active.get()
        if active is not None:
            active.check()

    @wraps(original)
    async def protected_execute(executor, prompt, prompt_id, extra_data=None, execute_outputs=None):
        if not getattr(executor, "manage_model_memory", True) or not any(node.get("class_type") in HEAVY_NODES for node in prompt.values()):
            return await original(executor, prompt, prompt_id, extra_data or {}, execute_outputs or [])
        budget = MemoryBudget(prompt_id)
        state = getattr(executor, "localai_qwen_state", None)
        if state is not None:
            budget.ram_weights = state.ram_resident
        token = _active.set(budget)
        try:
            record("start", prompt_id)
            return await original(executor, prompt, prompt_id, extra_data or {}, execute_outputs or [])
        finally:
            _active.reset(token)
            record("end", prompt_id, reason=budget.failure)

    protected_execute.localai_memory_guard = True
    memory.throw_exception_if_processing_interrupted = check_memory
    execution.PromptExecutor.execute_async = protected_execute
