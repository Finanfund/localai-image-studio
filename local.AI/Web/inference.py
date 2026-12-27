"""Isolated ComfyUI worker for the local.AI image lab."""

import asyncio
from collections import deque
from contextlib import AsyncExitStack, suppress
from datetime import datetime
import errno
from functools import cached_property
import json
import logging
import math
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import shutil
import socket
from statistics import median
import subprocess
import tempfile
import time
from uuid import uuid4

import aiohttp
from PIL import Image, ImageFilter, ImageOps
import psutil


GIB = 1024 ** 3
RAM_WEIGHTS = "系统内存（RAM）"
SSD_WEIGHTS = "SSD 按需读取"
WEIGHT_FILES = {"main": ("diffusion_models", "diffusion"), "encoder": ("text_encoders", "encoder"), "vae": ("vae", "vae")}
WEIGHT_NAMES = {"main": "主模型", "encoder": "文本编码器", "vae": "VAE"}
UINT64 = 2 ** 64
NODES = ("LocalAI-QwenProfiles", "LocalAI-CreativeTools")
PRODUCTION = "http://127.0.0.1:8192"
IMAGE_ID = re.compile(r"[0-9a-f]{32}")
BAD_PATH_CHARACTER = re.compile(r'[<>:"\\|?*\x00-\x1f]')
MASK_FILL = (128, 128, 128)
POLL_SECONDS = 0.75
GUARD_SECONDS = 2
CANCEL_SECONDS = 15
CANCEL_POLL_SECONDS = 0.25
LOG = logging.getLogger("local.AI")


class ImageHeadroomError(RuntimeError):
    """A measured host RAM/commit guard, never a generic worker or CUDA error."""


def _ram_parts(settings):
    return tuple(key for key in WEIGHT_FILES if settings["ram"] and key in settings.get("ramParts", WEIGHT_FILES))


def _saved_attempt(root, prefix):
    # SaveImage runs in the owned process. Only inspect its unique prefix
    # after the process has exited, so no file can still be in flight.
    folder, name = prefix.rsplit("/", 1)
    directory = _contained(root, folder)
    matches = list(directory.glob(name + "_*_.png"))
    if not matches:
        return None
    if len(matches) != 1 or not re.fullmatch(re.escape(name) + r"_\d+_\.png", matches[0].name):
        raise RuntimeError("内存保护触发后发现不明确的生成结果，已停止重试。")
    path = _contained(root, f"{folder}/{matches[0].name}")
    with Image.open(path, formats=["PNG"]) as image:
        image.verify()
    with Image.open(path, formats=["PNG"]) as image:
        image.load()
    return {"type": "output", "subfolder": folder, "filename": path.name}


def _node(class_type, **inputs):
    return {"class_type": class_type, "inputs": inputs}


def _ordered_refs(refs):
    return sorted(refs, key=lambda ref: not ref["primary"])


def _job_folder(job):
    if not all(IMAGE_ID.fullmatch(job[key]) for key in ("id", "project_id")):
        raise ValueError("项目或任务编号无效。")
    return f"{job['project_id']}/{job['id']}"


def _job_refs(settings, refs):
    refs = _ordered_refs(refs)
    if settings["condition"] and len(refs) > 16:
        raise ValueError("最多支持 16 张参考图。")
    if settings["noise"] < 100 and not refs:
        raise ValueError("起始噪声低于 100% 时需要一张主图。")
    if settings.get("maskNoise") is not None and (not refs or not refs[0]["primary"] or not refs[0]["mask"]):
        raise ValueError("分别设置蒙版区域的起始噪声需要带蒙版的主图。")
    return refs if settings["condition"] else refs[:1]


async def _await_completion(task):
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Repeated cancellations must leave the staging paths valid until cleanup finishes.
        while not task.done():
            with suppress(Exception, asyncio.CancelledError):
                await asyncio.shield(task)
        if not task.cancelled():
            task.exception()
        raise


async def _image_io(method, *args):
    return await _await_completion(asyncio.create_task(asyncio.to_thread(method, *args)))


def _contained(root, relative):
    parts = relative.split("/")
    if BAD_PATH_CHARACTER.search(relative) or any(not part or part.endswith((".", " ")) for part in parts):
        raise ValueError("图片路径无效。")
    path = (root / PurePosixPath(relative)).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError("图片路径超出 local.AI 的目录。")
    return path


def _dimensions(settings, refs):
    original = (refs[0]["width"], refs[0]["height"]) if refs else (1024, 1024)
    if settings["ratio"] == "follow":
        ratio = original[0] / original[1]
    else:
        w, h = map(int, settings["ratio"].split(":"))
        ratio = w / h
    edge = settings["resolution"] or math.sqrt(math.prod(original))
    width, height = (max(32, round(dimension / 32) * 32)
                     for dimension in (edge * math.sqrt(ratio), edge / math.sqrt(ratio)))
    if max(width, height) > 8192:
        raise ValueError(f"当前设置会生成 {width} × {height}，超过节点每边 8192 像素的上限。")
    return width, height


def _read_image(path):
    with Image.open(path) as image:
        mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
        return ImageOps.exif_transpose(image).convert(mode)


def _read_mask(path, size, feather):
    with Image.open(path) as image:
        mask = image.convert("L")
    if mask.size != size:
        raise ValueError(f"遮罩尺寸 {mask.width} × {mask.height} 与参考图 {size[0]} × {size[1]} 不一致。")
    return mask.filter(ImageFilter.GaussianBlur(feather)) if feather else mask


def _mask_composite(original, retained):
    blank = Image.new("RGB", original.size, MASK_FILL)
    rgb = original.convert("RGB")
    if original.mode == "RGBA":
        rgb = Image.composite(rgb, blank, original.getchannel("A"))
    return Image.composite(rgb, blank, retained)


def _center_fit(image, size, resample):
    if image.size == size:
        return image
    width, height = image.size
    old_ratio = width / height
    new_ratio = size[0] / size[1]
    # Match ComfyUI's source-latent ImageScale center crop before resizing.
    x = round((width - width * new_ratio / old_ratio) / 2) if old_ratio > new_ratio else 0
    y = round((height - height * old_ratio / new_ratio) / 2) if old_ratio < new_ratio else 0
    x = min(x, (width - 1) // 2)
    y = min(y, (height - 1) // 2)
    return image.crop((x, y, width - x, height - y)).resize(size, resample)


def _region_samples(graph, sampler, mask_noise, primary):
    sampler = {**sampler, "use_profile_noise": False}
    if sampler["fixed_turbo_steps"]:
        graph["21"] = _node("LoadImageMask", image=primary["removed_mask"], channel="red")
        graph["26"] = _node("LocalAIRegionalStartNoise", model=sampler["model"], noise=sampler["noise"],
                            mask=["21", 0], removed_noise=mask_noise["removed"], kept_noise=mask_noise["kept"])
        graph["11"] = _node("LocalAIImageSample", **{**sampler, "noise": ["26", 0], "denoise": 1.0})
        return ["11", 0]
    if mask_noise["removed"] == mask_noise["kept"]:
        graph["11"] = _node("LocalAIImageSample", **{**sampler, "denoise": mask_noise["removed"] / 100})
        return ["11", 0]

    graph["21"] = _node("LoadImageMask", image=primary["removed_mask"], channel="red")
    removed = ["21", 0]
    masks = {"removed": removed}
    if mask_noise["kept"]:
        graph["22"] = _node("InvertMask", mask=removed)
        masks["kept"] = ["22", 0]
    samples = {}
    for region, mask in masks.items():
        strength = mask_noise[region]
        if not strength:
            continue
        latent_id, sampler_id = ("24", "14") if samples else ("23", "11")
        graph[latent_id] = _node("SetLatentNoiseMask", samples=sampler["latent_image"], mask=mask)
        graph[sampler_id] = _node("LocalAIImageSample", **{
            **sampler, "latent_image": [latent_id, 0], "denoise": strength / 100,
        })
        samples[region] = [sampler_id, 0]
    if len(samples) == 1:
        return next(iter(samples.values()))
    graph["25"] = _node("LatentCompositeMasked", destination=samples["kept"], source=samples["removed"],
                        x=0, y=0, mask=removed, resize_source=False)
    return ["25", 0]


class ImageProgress:
    PHASES = {"1": "正在加载模型", "4": "正在编码", "11": "正在采样", "12": "正在解码", "13": "正在保存图片"}

    def __init__(self, report, completed, total, previous, sampler_ids=("11",), weights=None):
        self.report = report
        self.completed = completed
        self.total = total
        self.previous = previous
        self.marks = {"image": time.monotonic()}
        self.phase = ""
        self.step = self.steps = 0
        self.last_step = None
        self.intervals = deque(maxlen=5)
        self.sampler_ids = sampler_ids
        self.sampler_progress = {}
        self.weights = {} if weights is None else weights
        self.guard_warning = ""
        self.ram_bytes = 0
        self.ram_components = ()
        self.weights_confirmed = False

    def emit(self, message, **details):
        self.report({"message": message, "completed": self.completed, "total": self.total, **self.weights, **details})

    def record_weights(self, output):
        source = next(iter(output.get("weight_source", [])), None)
        if source not in (RAM_WEIGHTS, SSD_WEIGHTS):
            return
        self.weights_confirmed = True
        size = next(iter(output.get("weight_bytes", [])), 0)
        self.ram_bytes = size if source == RAM_WEIGHTS and type(size) is int and size > 0 else 0
        self.ram_components = tuple(key for key in ("main", "encoder", "vae")
                                    if self.ram_bytes and key in output.get("weight_components", []))
        previous = dict(self.weights)
        self.weights["weightSource"] = source
        fallback = next(iter(output.get("weight_fallback", [])), None)
        if self.guard_warning:
            fallback = self.guard_warning + (fallback or "")
        if fallback or self.weights.get("weightFallback"):
            self.weights["weightFallback"] = fallback or ""
        if self.weights != previous:
            self.emit("已加载模型")

    def event(self, kind, data):
        node = str(data.get("node", ""))
        if kind == "executed" and node == "1":
            self.record_weights(data.get("output", {}))
            return
        # Expanded encoder and sampler nodes have ids such as 11.0.0.sample.
        root = node.split(".", 1)[0]
        phase = "11" if root in self.sampler_ids else root
        if kind == "executing" and phase in self.PHASES and phase != self.phase:
            self.phase = phase
            self.marks[phase] = time.monotonic()
        elif kind == "progress" and root in self.sampler_ids and self.phase == "11":
            step, steps = data.get("value"), data.get("max")
            last_value = self.sampler_progress.get(root, (0, 0))[0]
            if type(step) is not int or type(steps) is not int or not last_value < step <= steps:
                return
            now = time.monotonic()
            if self.last_step is not None:
                self.intervals.append((now - self.last_step) / (step - last_value))
            self.sampler_progress[root] = (step, steps)
            self.step = sum(value for value, _ in self.sampler_progress.values())
            # Each pass uses the same recipe. Replace this estimate with actual steps as they arrive.
            self.steps = sum(self.sampler_progress.get(sampler, (0, steps))[1] for sampler in self.sampler_ids)
            self.last_step = now
            if self.step == self.steps:
                self.marks["after_sampling"] = now
        else:
            return

        details = {}
        mark = self.phase
        seconds = self.previous.get(mark)
        future_images = self.total - self.completed - 1
        if self.phase == "11" and self.steps:
            details.update(step=self.step, steps=self.steps)
            tail = self.previous.get("after_sampling")
            if self.step == self.steps:
                mark, seconds = "after_sampling", tail
            elif self.intervals:
                sampling_seconds = (self.steps - self.step) * median(self.intervals)
                details["sampleEtaDeadline"] = self.last_step + sampling_seconds
                if tail is not None:
                    details["etaDeadline"] = details["sampleEtaDeadline"] + tail + future_images * self.previous["image"]
                    seconds = None
        if seconds is not None:
            details["etaDeadline"] = self.marks[mark] + seconds + future_images * self.previous["image"]
        self.emit(self.PHASES[self.phase], **details)

    def timings(self):
        finished = time.monotonic()
        return {name: finished - started for name, started in self.marks.items()}


class Inference:
    def __init__(self, root: Path, port: int = 8195, install_root: Path | None = None, *, retention_seconds=None):
        if not 1 <= port <= 65535 or port == 8192:
            raise ValueError("请选择一个与正式 ComfyUI 不同的工作进程端口。")
        self.root = root.resolve()
        self.input = self.root / "input"
        self.output = self.root / "output"
        self.state = self.root / "state"
        self.install_root = install_root or self.root.parent
        self.portable = self.install_root / "ComfyUI"
        self.port = port
        self.retention_seconds = retention_seconds
        self._url = f"http://127.0.0.1:{port}"
        self._session = None
        self._process = None
        self._worker_ready = False
        self._worker_base = None
        self._worker_log = None
        self._prompt_submission = None
        self._loaded = None
        self._ram_bytes = 0
        self._ram_components = ()
        self._last_timing = None
        self._idle_task = None
        self._lock = asyncio.Lock()
        self._stop_lock = asyncio.Lock()
        self._closed = False

    @cached_property
    def _qwen_dir(self):
        return self.portable / "app" / "custom_nodes" / NODES[0]

    @cached_property
    def _profiles(self):
        return runpy.run_path(str(self._qwen_dir / "image_profiles.py"))

    @cached_property
    def _memory_policy(self):
        return runpy.run_path(str(self._qwen_dir / "memory_guard.py"))

    @cached_property
    def _memory_snapshot(self):
        return self._memory_policy["snapshot"]

    def _recipe(self, settings):
        profiles = self._profiles
        model_key, precision = settings["model"], settings["precision"]
        models = {"qwen-turbo": "QWEN", "qwen-base": "BASE", "h3": "H3"}
        variants = {"int8": "H3_MAIN_INT8", "bf16": "H3_MAIN_BF16"} if model_key == "h3" else {
            "int8": "Q8", "bf16": "Q16"}
        return profiles["image_profile"](profiles[models[model_key]], profiles[variants[precision]], profiles["IMG2IMG"])

    def build_graph(self, job, seed, *, refs=None, variant=1):
        """Build the API graph from prepared input paths, without touching the worker."""
        folder = _job_folder(job)
        settings = job["settings"]
        refs = _job_refs(settings, job["refs"] if refs is None else refs)
        condition = settings["condition"]
        mask_noise = settings.get("maskNoise")
        turbo = settings["model"] == "qwen-turbo"
        prefix = f"{folder}/variant-{variant:02d}"
        graph = {}
        source = refs[0].get("source_filename", refs[0]["filename"]) if refs else None
        if mask_noise is not None:
            if "source_filename" not in refs[0]:
                raise ValueError("请先为分区起始噪声准备主图和蒙版。")
            if not turbo and not any(mask_noise.values()):
                graph["150"] = _node("LoadImage", image=source)
                graph["13"] = _node("SaveImage", images=["150", 0], filename_prefix=prefix)
                return graph
        width, height = _dimensions(settings, refs)
        recipe = self._recipe(settings)
        resolution = settings["resolution"]
        encoder = dict(profile=["1", 3], clip=["1", 1], vae=["1", 2], prompt=job["prompt"],
                       negative_prompt="", resolution=resolution, prompt_enhance=False,
                       width=width, height=height, skip_negative=recipe["family"].startswith("qwen"))
        parts = _ram_parts(settings)
        graph["1"] = _node("LocalAIImageModelLoader", model=recipe["model"], variant=recipe["variant"],
                          mode=recipe["mode"], weight_source=RAM_WEIGHTS if parts else SSD_WEIGHTS,
                          # The encoder must build a source latent even for a 100% region.
                          noise_level=settings["noise"] if mask_noise is None else 0,
                          image_conditioning=condition)
        if parts:
            source_pixels = [ref["width"] * ref["height"] for ref in refs]
            edges = [ref["resolution"] if ref["resolution"] is not None else (resolution or 512) for ref in refs]
            reference_pixels = sum(edge ** 2 or pixels for edge, pixels in zip(edges, source_pixels)) if condition else 0
            graph["1"]["inputs"].update(
                workspace_bytes=self._memory_policy["image_buffer_bytes"](source_pixels, reference_pixels, width * height),
                force_ssd=",".join(key for key in WEIGHT_FILES if key not in parts))
        sizes = {}
        for slot, ref in enumerate(refs, 1):
            key = f"image_{slot}"
            node_id = str(100 + slot)
            reference = ref.get("reference_filename", ref["filename"])
            if slot == 1:
                source_id = node_id
                if (condition and source != reference) or (not condition and mask_noise is not None):
                    source_id = "150"
                graph[source_id] = _node("LoadImage", image=source)
                encoder["source_image"] = [source_id, 0]
            if condition:
                if node_id not in graph:
                    graph[node_id] = _node("LoadImage", image=reference)
                encoder[f"images.{key}"] = [node_id, 0]
                size = ref["resolution"] if ref["resolution"] is not None else (resolution or 512)
                if not 0 <= size <= 8192:
                    raise ValueError("参考图的处理分辨率上限为 8192。请给参考图设置独立分辨率。")
                sizes[key] = size
        encoder["reference_sizes"] = json.dumps(sizes)
        graph["4"] = _node("LocalAIImageEncode", **encoder)
        graph["9"] = _node("RandomNoise", noise_seed=int(seed) % UINT64)
        sampler = dict(model=["1", 0], profile=["1", 3], noise=["9", 0], positive=["4", 0], negative=["4", 1],
                       latent_image=["4", 2], has_base=["4", 3], steps=0, cfg=1.0,
                       fixed_turbo_steps=recipe["family"] == "qwen-turbo")
        if mask_noise is None:
            graph["11"] = _node("LocalAIImageSample", **sampler, denoise=settings["noise"] / 100)
            samples = ["11", 0]
        else:
            samples = _region_samples(graph, sampler, mask_noise, refs[0])
        graph["12"] = _node("VAEDecode", samples=samples, vae=["1", 2])
        graph["13"] = _node("SaveImage", images=["12", 0], filename_prefix=prefix)
        return graph

    def _prepare_refs(self, refs, staged, mask_noise=None, size=None, condition=True, turbo=False):
        prepared, local_edit = [], None
        for slot, ref in enumerate(_ordered_refs(refs), 1):
            source = _contained(self.input, ref["filename"])
            if not source.is_file():
                raise FileNotFoundError(f"找不到参考图「{ref['name']}」。")
            entry = dict(ref)
            prepared.append(entry)
            if not ref["mask"]:
                continue

            primary = ref["primary"]
            edit = ref["maskMode"] == "edit"
            region_noise = mask_noise if primary else None
            skip_sampling = region_noise is not None and not turbo and not any(region_noise.values())
            default_base = "mask" if not edit and region_noise is None else "original"
            default_reference = "mask" if not edit or region_noise is not None else "original"
            masked_base = primary and ref.get("baseSource", default_base) == "mask"
            masked_reference = condition and not skip_sampling and ref.get("referenceSource", default_reference) == "mask"
            local_mask = primary and edit
            if not (masked_base or masked_reference or local_mask or region_noise is not None):
                continue

            original = _read_image(source)
            mask = _read_mask(_contained(self.input, ref["mask"]), original.size, ref["feather"])
            retained = mask if ref["maskMode"] == "keep" else ImageOps.invert(mask)
            masked = _mask_composite(original, retained) if masked_base or masked_reference else None
            if masked is not None and not skip_sampling:
                path = staged / f"reference-{slot}.png"
                masked.save(path)
                filename = path.relative_to(self.input).as_posix()
                if masked_base:
                    entry["source_filename"] = filename
                if masked_reference:
                    entry["reference_filename"] = filename
            if region_noise is None:
                if local_mask:
                    local_edit = (original, mask)
                continue

            fitted = original
            if not masked_base or skip_sampling:
                base = masked if masked_base else original
                fitted = _center_fit(base, size, Image.Resampling.LANCZOS)
                if fitted is not original:
                    source = staged / "source.png"
                    fitted.save(source)
                entry["source_filename"] = source.relative_to(self.input).as_posix()
            if skip_sampling:
                local_edit = (fitted, Image.new("L", size))
                continue
            if turbo or region_noise["removed"] != region_noise["kept"]:
                removed = _center_fit(ImageOps.invert(retained), size, Image.Resampling.BILINEAR)
                path = staged / "removed-mask.png"
                removed.save(path)
                entry["removed_mask"] = path.relative_to(self.input).as_posix()
                if not turbo and not all(region_noise.values()):
                    preserve = _center_fit(original, size, Image.Resampling.LANCZOS) if masked_base else fitted
                    local_edit = (preserve, removed if not region_noise["kept"] else ImageOps.invert(removed))
        return prepared, local_edit

    def _finalize_output(self, image, seed, expected_folder, local_edit):
        subfolder = image["subfolder"].replace("\\", "/")
        if image["type"] != "output" or subfolder != expected_folder or "/" in image["filename"]:
            raise RuntimeError("ComfyUI 返回了意外的输出路径。")
        path = _contained(self.output, f"{subfolder}/{image['filename']}")
        with Image.open(path) as generated:
            width, height = generated.size
            if local_edit is not None:
                original, mask = local_edit
                original = _center_fit(original, generated.size, Image.Resampling.LANCZOS)
                mask = _center_fit(mask, generated.size, Image.Resampling.BILINEAR)
                composite = Image.composite(generated.convert(original.mode), original, mask)
        if local_edit is not None:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".composite-", suffix=".png", delete=False) as file:
                temporary = Path(file.name)
            try:
                composite.save(temporary)
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
        try:
            with Image.open(path) as preview:
                preview.thumbnail((480, 480), Image.Resampling.LANCZOS)
                preview.save(path.with_suffix(".webp"), "WEBP", quality=86)
        except (OSError, ValueError):
            LOG.warning("Could not create output thumbnail")
        return {"filename": path.relative_to(self.output).as_posix(), "width": width, "height": height, "seed": str(seed)}

    def _check_memory(self, settings=None, *, starting=False, ram_weights=None):
        policy = self._memory_policy
        if settings is not None:
            recipe = self._recipe(settings)
            models = self.install_root / "models" / "image"
            for folder, key in WEIGHT_FILES.values():
                if not (models / folder / recipe[key]).is_file():
                    raise RuntimeError(f"本地缺少已选模型文件 {recipe[key]}。")
            ram_min, commit_min = policy["image_startup_minimum"](recipe["family"])
            stage = f"加载 {recipe['model']}"
        elif starting:
            ram_min, commit_min = policy["PREFLIGHT_RAM"], policy["PREFLIGHT_COMMIT"]
            stage = "启动工作进程"
        else:
            if ram_weights is None:
                ram_weights = self._loaded is not None and self._loaded[2]
            ram_min = policy["RAM_WEIGHT_FLOOR"] if ram_weights else policy["RUNNING_RAM"]
            commit_min = policy["PREFLIGHT_COMMIT"] if ram_weights else policy["RUNNING_COMMIT"]
            stage = "生成中"
        budget = self._memory_snapshot()
        ram, commit = budget["ram_available_bytes"], budget["commit_available_bytes"]
        if ram < ram_min or commit < commit_min:
            raise ImageHeadroomError(f"{stage}所需的内存余量不足。当前可用物理内存 {ram / GIB:.1f} GiB、"
                               f"提交余量 {commit / GIB:.1f} GiB，保护阈值分别为 "
                               f"{ram_min / GIB:.1f} GiB 和 {commit_min / GIB:.1f} GiB。")
        return budget

    async def _http(self, url, **kwargs):
        if self._closed:
            raise RuntimeError("local.AI 工作进程已关闭。")
        if self._session is None:
            self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8), trust_env=False)
        method = "POST" if "json" in kwargs else "GET"
        async with self._session.request(method, url, allow_redirects=False, **kwargs) as response:
            data = await response.json()
            if response.status != 200:
                error = data.get("error", {})
                kind = error.get("message") or f"HTTP {response.status}"
                detail = error.get("details")
                node_errors = data.get("node_errors")
                if node_errors:
                    detail = json.dumps(node_errors, ensure_ascii=False)[:1200]
                raise RuntimeError(f"ComfyUI：{kind}。{detail or ''}")
            return data

    async def _production_busy(self):
        try:
            connections = await asyncio.to_thread(psutil.net_connections, kind="tcp")
            if not any(item.status == psutil.CONN_LISTEN and item.laddr.port == 8192 for item in connections):
                return False
            data = await self._http(f"{PRODUCTION}/prompt", timeout=aiohttp.ClientTimeout(total=2))
            return bool(data["exec_info"]["queue_remaining"])
        except aiohttp.ClientConnectorError as error:
            if error.os_error.errno in (errno.ECONNREFUSED, 10061):
                return False
            raise RuntimeError("无法连接正式 ComfyUI 确认队列状态。") from error
        except (aiohttp.ClientError, TimeoutError, RuntimeError, ValueError, KeyError, psutil.Error, OSError) as error:
            raise RuntimeError("无法确认正式 ComfyUI 的队列是否空闲。") from error

    async def _require_idle_production(self):
        if await self._production_busy():
            raise RuntimeError("正式 ComfyUI（8192）有任务正在运行或等待。队列空闲后可重新生成。")

    def _spawn_worker(self):
        python = self.portable / "python_embeded" / "python.exe"
        app = self.portable / "app"
        main = app / "main.py"
        if not python.is_file() or not main.is_file():
            raise RuntimeError("找不到相邻 ComfyUI 的内置 Python 或 main.py。")
        with socket.socket() as probe:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                probe.bind(("127.0.0.1", self.port))
            except OSError as error:
                raise RuntimeError(f"local.AI 的 ComfyUI 端口 {self.port} 无法绑定。") from error

        temp = self.state / "comfy-temp"
        cache = self.state / "cache"
        logs = self.state / "logs"
        user = self.state / "comfy-user"
        for path in (self.input, self.output, temp, temp / "previews", cache, logs, user):
            path.mkdir(parents=True, exist_ok=True)
        # Keep extension state rooted here too, including the profile guard's relative log path.
        self._worker_base = tempfile.TemporaryDirectory(dir=self.state, prefix="comfy-base-", ignore_cleanup_errors=True)
        base = Path(self._worker_base.name)
        for name in NODES:
            shutil.copytree(app / "custom_nodes" / name, base / "custom_nodes" / name,
                            ignore=shutil.ignore_patterns("__pycache__", ".git"))
        env = dict(os.environ, LOCALAI_IMAGE_MODELS_DIR=str(self.install_root / "models" / "image"),
                   PYTHONUTF8="1", PYTHONNOUSERSITE="1", NO_PROXY="*", DO_NOT_TRACK="1",
                   HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                   HF_HOME=str(cache / "huggingface"), HUGGINGFACE_HUB_CACHE=str(cache / "huggingface" / "hub"),
                   HF_HUB_CACHE=str(cache / "huggingface" / "hub"), TORCH_HOME=str(cache / "torch"),
                   CUDA_CACHE_PATH=str(cache / "cuda"), XDG_CACHE_HOME=str(cache), TEMP=str(temp), TMP=str(temp))
        env.pop("LOCALAI_WEB_PASSWORD", None)
        for key in tuple(env):
            if key.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
                env.pop(key)
        args = [str(python), "-B", "-s", str(main), "--windows-standalone-build", "--offline", "--disable-auto-launch",
                "--listen", "127.0.0.1", "--port", str(self.port), "--reserve-vram", "1.2", "--vram-headroom", "0.5",
                "--fast-disk", "--disable-pinned-memory", "--disable-async-offload", "--disable-cuda-graphs",
                "--disable-assets", "--database-url", "sqlite:///:memory:", "--disable-metadata",
                "--base-directory", str(base), "--input-directory", str(self.input),
                "--output-directory", str(self.output), "--user-directory", str(user), "--temp-directory", str(temp),
                "--previews-directory", str(temp / "previews"), "--disable-all-custom-nodes", "--whitelist-custom-nodes", *NODES]
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        self._worker_log = logs / f"comfy-{stamp}.log"
        with self._worker_log.open("xb") as log:
            self._process = subprocess.Popen(args, cwd=self.state, env=env, stdin=subprocess.DEVNULL,
                                             stdout=log, stderr=subprocess.STDOUT,
                                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    async def _ensure_worker(self):
        await self._require_idle_production()
        if self._closed:
            raise RuntimeError("local.AI 工作进程已关闭。")
        if self._worker_ready and self._process is not None and self._process.poll() is None:
            return
        await self._stop_worker()
        if self._closed:
            raise RuntimeError("local.AI 工作进程已关闭。")
        self._spawn_worker()
        process = self._process
        base = self._worker_base.name
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 80
        next_guard = loop.time() + GUARD_SECONDS
        while process.poll() is None and loop.time() < deadline:
            try:
                response = await self._http(f"{self._url}/system_stats", timeout=aiohttp.ClientTimeout(total=2))
            except (aiohttp.ClientConnectionError, TimeoutError):
                await asyncio.sleep(0.4)
            else:
                if base not in response.get("system", {}).get("argv", []):
                    raise RuntimeError(f"端口 {self.port} 返回了其他 ComfyUI 实例。")
                if process.poll() is None:
                    self._worker_ready = True
                    return
            if loop.time() >= next_guard:
                await self._require_idle_production()
                self._check_memory()
                next_guard = loop.time() + GUARD_SECONDS
        raise RuntimeError(f"local.AI 的 ComfyUI 启动失败或超时。日志：{self._worker_log.name}")

    async def _stop_worker(self):
        async with self._stop_lock:
            self._worker_ready = False
            process = self._process
            if process is not None and process.poll() is None:
                with suppress(ProcessLookupError):
                    process.terminate()
                try:
                    await asyncio.to_thread(process.wait, 5)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await asyncio.to_thread(process.wait)
            self._process = None
            self._loaded = None
            self._ram_bytes = 0
            self._ram_components = ()
            if self._worker_base is not None:
                self._worker_base.cleanup()
                self._worker_base = None

    async def _release_when_idle(self):
        loop = asyncio.get_running_loop()
        idle_since = loop.time()
        while self._process is not None and self._process.poll() is None:
            timeout = self.retention_seconds
            delay = GUARD_SECONDS if timeout is None else min(GUARD_SECONDS, timeout - (loop.time() - idle_since))
            if delay <= 0:
                break
            await asyncio.sleep(delay)
            try:
                if await self._production_busy():
                    break
                self._check_memory()
            except (RuntimeError, OSError):
                break
        await self._stop_worker()

    @property
    def model_loaded(self):
        return self._loaded is not None and self._process is not None and self._process.poll() is None

    @property
    def ram_weight_bytes(self):
        if self._process is None or self._process.poll() is not None:
            return 0
        return self._ram_bytes

    @property
    def ram_components(self):
        return self._ram_components if self.ram_weight_bytes else ()

    async def unload(self):
        async with self._lock:
            await self._cancel_idle()
            await self._stop_worker()

    async def _cancel_idle(self):
        if self._idle_task is not None:
            if not self._stop_lock.locked():
                self._idle_task.cancel()
            try:
                await asyncio.shield(self._idle_task)
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
            self._idle_task = None

    async def start(self):
        """Start the isolated worker and return its loopback URL."""
        async with self._lock:
            await self._cancel_idle()
            try:
                self._check_memory(starting=self._process is None or self._process.poll() is not None)
                await self._ensure_worker()
            except (Exception, asyncio.CancelledError):
                await self._stop_worker()
                raise
            self._idle_task = asyncio.create_task(self._release_when_idle())
            return self._url

    async def _wait_for_image(self, prompt_id, progress):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 3600
        next_guard = loop.time()
        while loop.time() < deadline:
            if self._process is None or self._process.poll() is not None:
                raise RuntimeError(f"local.AI 的 ComfyUI 提前退出。日志：{self._worker_log.name}")
            if loop.time() >= next_guard:
                await self._require_idle_production()
                self._check_memory(ram_weights=progress.weights_confirmed and progress.weights.get("weightSource") == RAM_WEIGHTS)
                next_guard = loop.time() + GUARD_SECONDS
            record = (await self._http(f"{self._url}/history/{prompt_id}")).get(prompt_id)
            if record is not None:
                status = record["status"]
                if status["status_str"] != "success":
                    for event, detail in status.get("messages", []):
                        if event == "execution_interrupted":
                            raise RuntimeError("生成被中断。")
                        if event == "execution_error":
                            message = detail.get("exception_message") or "生成失败。"
                            if message.startswith("[LOCALAI_HEADROOM]"):
                                raise ImageHeadroomError(message.removeprefix("[LOCALAI_HEADROOM]").strip())
                            raise RuntimeError(message)
                    raise RuntimeError("生成失败。")
                progress.record_weights(record["outputs"].get("1", {}))
                images = record["outputs"].get("13", {}).get("images", [])
                if len(images) != 1:
                    raise RuntimeError("ComfyUI 未返回预期的一张图片。")
                return images[0]
            await asyncio.sleep(POLL_SECONDS)
        raise RuntimeError("这张图的生成超过 60 分钟，local.AI 已停止工作进程。")

    async def _watch_progress(self, socket, prompt_id, progress):
        async for message in socket:
            if message.type != aiohttp.WSMsgType.TEXT:
                continue
            event = message.json()
            data = event.get("data", {})
            if data.get("prompt_id") == prompt_id:
                progress.event(event.get("type"), data)
                if progress.weights_confirmed and event.get("type") == "executed":
                    self._ram_bytes, self._ram_components = progress.ram_bytes, progress.ram_components

    async def _generate_image(self, graph, progress):
        client_id = uuid4().hex
        prompt_id = str(uuid4())
        observer = socket = None
        try:
            try:
                async with asyncio.timeout(2):
                    socket = await self._session.ws_connect(f"{self._url}/ws", params={"clientId": client_id},
                                                            timeout=aiohttp.ClientWSTimeout(ws_close=2))
            except (aiohttp.ClientError, TimeoutError):
                progress.emit("正在生成图片（实时进度暂不可用）")
            payload = {"prompt": graph, "prompt_id": prompt_id}
            if socket is not None:
                payload["client_id"] = client_id
            submission = asyncio.create_task(self._http(f"{self._url}/prompt", json=payload))
            self._prompt_submission = (prompt_id, submission)
            if (await asyncio.shield(submission)).get("prompt_id") != prompt_id:
                raise RuntimeError("ComfyUI 返回了意外的任务编号。")
            if socket is not None:
                observer = asyncio.create_task(self._watch_progress(socket, prompt_id, progress))
            return await self._wait_for_image(prompt_id, progress)
        finally:
            try:
                if observer is not None:
                    observer.cancel()
                    await asyncio.gather(observer, return_exceptions=True)
            finally:
                if socket is not None:
                    await socket.close()

    def _record_resident_weights(self, loaded, progress):
        if loaded is None:
            self._loaded = None
            self._ram_bytes = 0
            self._ram_components = ()
            return
        actual = progress.weights.get("weightSource")
        self._loaded = (*loaded[:2], actual == RAM_WEIGHTS if actual else loaded[2])
        if progress.weights_confirmed or not self._loaded[2]:
            self._ram_bytes = progress.ram_bytes if self._loaded[2] else 0
            self._ram_components = progress.ram_components if self._loaded[2] else ()

    async def _queued_prompts(self):
        queue = await self._http(f"{self._url}/queue", timeout=aiohttp.ClientTimeout(total=2))
        running, pending = queue["queue_running"], queue["queue_pending"]
        if not isinstance(running, list) or not isinstance(pending, list):
            raise RuntimeError("ComfyUI 返回了无效的队列状态。")
        return [item[1] for item in running + pending]

    async def _settle_cancelled_prompt(self, progress, loaded):
        prompt_id, submission = self._prompt_submission
        seen = False
        timeout = aiohttp.ClientTimeout(total=2)
        loop = asyncio.get_running_loop()
        next_guard = loop.time() + GUARD_SECONDS
        async with asyncio.timeout(CANCEL_SECONDS):
            while True:
                if self._process.poll() is not None:
                    raise RuntimeError("ComfyUI 已退出。")
                ram_resident = (self._loaded is not None and self._loaded[2] or
                                progress.weights_confirmed and progress.weights.get("weightSource") == RAM_WEIGHTS)
                self._check_memory(ram_weights=ram_resident)
                if loop.time() >= next_guard:
                    await self._require_idle_production()
                    next_guard = loop.time() + GUARD_SECONDS
                # Check the acknowledgement before sampling the queue so it cannot race an empty snapshot.
                acknowledged = (submission.done() and not submission.cancelled() and submission.exception() is None
                                and submission.result().get("prompt_id") == prompt_id)
                queued = await self._queued_prompts()
                if any(other != prompt_id for other in queued):
                    raise RuntimeError("ComfyUI 队列含有其他任务。")
                if queued:
                    seen = True
                    # This installed endpoint atomically targets a running ID and can also dequeue it.
                    # Repeat if the worker reset its interrupt flag while starting this prompt.
                    with suppress(aiohttp.ClientError, TimeoutError):
                        await self._http(f"{self._url}/api/jobs/{prompt_id}/cancel", json={}, timeout=timeout)
                else:
                    record = (await self._http(f"{self._url}/history/{prompt_id}", timeout=timeout)).get(prompt_id)
                    if record is not None:
                        status = record["status"]
                        if status["status_str"] != "success" and not any(
                            event == "execution_interrupted" for event, _ in status.get("messages", [])
                        ):
                            raise RuntimeError("ComfyUI 未能正常停止任务。")
                        progress.record_weights(record["outputs"].get("1", {}))
                        if loaded is None or progress.weights_confirmed:
                            self._record_resident_weights(loaded, progress)
                        return
                    # An empty queue alone is inconclusive while POST /prompt may still be accepted.
                    if seen or acknowledged:
                        return
                await asyncio.sleep(CANCEL_POLL_SECONDS)

    async def _finish_incomplete_run(self, cancelled, progress, loaded):
        try:
            if cancelled:
                await self._cancel_idle()
                if self._worker_ready and self._process is not None and self._process.poll() is None:
                    await self._require_idle_production()
                    if self._prompt_submission is not None:
                        await self._settle_cancelled_prompt(progress, loaded)
                    self._check_memory()
                    if not self._closed and not await self._queued_prompts() and self._process.poll() is None:
                        self._idle_task = asyncio.create_task(self._release_when_idle())
                        return
        except Exception as error:
            LOG.warning("Could not safely retain the image worker after cancellation (%s)", type(error).__name__)
        finally:
            if self._prompt_submission is not None:
                _, submission = self._prompt_submission
                submission.cancel()
                await asyncio.gather(submission, return_exceptions=True)
                self._prompt_submission = None
        await self._stop_worker()

    def _downgrade(self, settings, loader, resident):
        # Every retry must strictly reduce the job's remaining RAM choices.
        # This bounds the loop even if an observer misses a loader event.
        eligible = set(_ram_parts(settings)) - set(loader["force_ssd"].split(","))
        recipe = self._recipe(settings)
        models = self.install_root / "models" / "image"
        sizes = {part: (models / folder / recipe[key]).stat().st_size
                 for part, (folder, key) in WEIGHT_FILES.items() if part in _ram_parts(settings)}
        candidates = [key for key in sizes if key in eligible and key in resident]
        if not candidates:
            return None
        smallest = min(candidates, key=sizes.get)
        # Keep earlier budget demotions too: restarting releases the entire
        # cache, which would otherwise make the old plan look affordable.
        forced = [key for key in WEIGHT_FILES if key not in candidates or key == smallest]
        loader["force_ssd"] = ",".join(forced)
        moved = "、".join(f"{WEIGHT_NAMES[key]} {sizes[key] / GIB:.2f} GiB" for key in forced if key in sizes)
        return f"生成中触发内存保护，本次自动改用 SSD 按需读取：{moved}。"

    async def run(self, job, report):
        async with self._lock, AsyncExitStack() as staging:
            if self._closed:
                raise RuntimeError("local.AI 工作进程已关闭。")
            settings = job["settings"]
            count = settings["count"]
            loaded = (settings["model"], settings["precision"], bool(_ram_parts(settings)))
            seeds = job.get("variantSeeds")
            if seeds is None:
                seeds = [(int(settings["seed"]) + i) % UINT64 for i in range(count)]
            results = []
            weights = {}
            progress = None
            uses_model = False
            try:
                await self._cancel_idle()
                folder = _job_folder(job)
                refs = _job_refs(settings, job["refs"])
                size = _dimensions(settings, refs)
                mask_noise = settings.get("maskNoise")
                turbo = settings["model"] == "qwen-turbo"
                uses_model = turbo or mask_noise is None or any(mask_noise.values())
                await self._require_idle_production()
                if uses_model:
                    worker_alive = self._process is not None and self._process.poll() is None
                    # Leave room for the worker to trim the resident bundle.
                    # Below the dispatch floor it cannot safely receive a prompt.
                    resident_pressure = (worker_alive and self._loaded and self._loaded[2] and
                                         self._memory_policy["pressure_reason"](self._memory_snapshot(), ram_weights=False))
                    # The worker replans against its exact resident set before
                    # cache lookup. Never turn an earlier fallback into a preference.
                    compatible = self._loaded and loaded[:2] == self._loaded[:2] and (loaded[2] or not self._loaded[2])
                    if not worker_alive or not compatible or resident_pressure:
                        replacing = self._loaded is not None
                        if replacing:
                            await self._stop_worker()
                        budget = self._check_memory(settings)
                        if replacing:
                            LOG.info("After stopping the owned image worker: %.2f GiB available RAM, %.2f GiB available commit",
                                     budget["ram_available_bytes"] / GIB, budget["commit_available_bytes"] / GIB)
                report({"message": "正在准备参考图和生成环境", "completed": 0, "total": count, **weights})
                staged = _contained(self.input, "_jobs")
                staged.mkdir(parents=True, exist_ok=True)
                temporary = staging.enter_context(tempfile.TemporaryDirectory(dir=staged, prefix=f"{job['id']}-"))
                reference_sizes = tuple((ref["width"], ref["height"], ref["resolution"],
                                         ref["maskMode"] if ref["mask"] else None) for ref in refs)
                noise = settings["noise"] if mask_noise is None else (mask_noise["removed"], mask_noise["kept"])
                timing_key = (*loaded, noise, settings["condition"], settings["resolution"], size, reference_sizes)
                timing = self._last_timing[1] if self._last_timing and self._last_timing[0] == timing_key else {}
                refs, local_edit = await _image_io(self._prepare_refs, refs, Path(temporary), mask_noise, size,
                                                   settings["condition"], turbo)
                graph = self.build_graph(job, int(seeds[0]), refs=refs)
                samplers = tuple(node_id for node_id, node in graph.items() if node["class_type"] == "LocalAIImageSample")
                await self._ensure_worker()
                recovery = None
                warning = ""
                for index in range(count):
                    variant_seed = int(seeds[index])
                    if uses_model:
                        graph["9"]["inputs"]["noise_seed"] = variant_seed
                    report({"message": f"正在生成第 {index + 1} 张", "completed": index, "total": count, **weights})
                    while True:
                        if recovery:
                            failure, resident = recovery
                            recovery = None
                            warning = self._downgrade(settings, graph["1"]["inputs"], resident)
                            if not warning:
                                raise failure
                            weights["weightFallback"] = warning
                            weights["weightSource"] = ""
                            report({"message": "内存保护已触发，正在调整模型读取方式",
                                    "completed": index, "total": count, **weights})
                            await self._require_idle_production()
                            self._check_memory(settings)
                            await self._ensure_worker()
                        await self._require_idle_production()
                        if self._process is None or self._process.poll() is not None:
                            raise RuntimeError(f"local.AI 的 ComfyUI 已退出。日志：{self._worker_log.name}")
                        prefix = f"{folder}/variant-{index + 1:02d}"
                        if uses_model and loaded[2]:
                            prefix += "-" + uuid4().hex
                        graph["13"]["inputs"]["filename_prefix"] = prefix
                        progress = ImageProgress(report, index, count, timing, samplers, weights)
                        progress.guard_warning = warning
                        try:
                            self._check_memory(ram_weights=False)
                            image = await self._generate_image(graph, progress)
                        except ImageHeadroomError as error:
                            if not uses_model or not loaded[2] or self._closed:
                                raise
                            resident = (progress.ram_components if progress.weights_confirmed
                                        else self._ram_components or _ram_parts(settings))
                            # A host guard can race SaveImage. Join the owned worker
                            # before inspecting this attempt or reusing its seed.
                            await self._stop_worker()
                            self._prompt_submission = None
                            image = await _image_io(_saved_attempt, self.output, prefix)
                            recovery = (error, resident)
                            if image is not None:
                                # Report this completed variant before any fallible
                                # preparation for the next one.
                                break
                            continue
                        self._prompt_submission = None
                        self._record_resident_weights(loaded if uses_model else None, progress)
                        break
                    result = await _image_io(self._finalize_output, image, variant_seed, folder, local_edit)
                    if "sourceSeed" in job:
                        result["sourceSeed"] = job["sourceSeed"]
                    timing = timing | progress.timings()
                    if uses_model and self._loaded:
                        timing_key = (*self._loaded, *timing_key[3:])
                    self._last_timing = (timing_key, timing)
                    results.append(result)
                    report({"message": f"已生成 {index + 1} 张", "completed": index + 1, "total": count,
                            "result": result, **weights})
            except (Exception, asyncio.CancelledError) as error:
                await _await_completion(asyncio.create_task(self._finish_incomplete_run(
                    isinstance(error, asyncio.CancelledError), progress, loaded if uses_model else None)))
                raise
            if not self._closed:
                self._idle_task = asyncio.create_task(self._release_when_idle())
            return results

    async def close(self):
        self._closed = True
        await self._cancel_idle()
        await self._stop_worker()
        if self._session is not None:
            await self._session.close()
