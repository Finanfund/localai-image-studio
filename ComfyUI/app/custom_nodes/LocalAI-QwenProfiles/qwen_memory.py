"""Qwen 2.1 sampling estimates and GPU-only prefix cache selection."""
from functools import lru_cache, partial
import json
import logging
import math
from pathlib import Path

import torch
from comfy_aimdo import model_vbar

import comfy.memory_management
import comfy.model_management as memory
import comfy.utils
from comfy.cli_args import args
from comfy.patcher_extension import WrappersMP
MIB = 1024 ** 2
GIB = 1024 ** 3
CACHE_OPTION = "qwen_image21_cache"
@lru_cache(maxsize=4)
def checkpoint_layout(filename, modified):
    # Inspect the safetensors header only. One streaming block remains resident
    # even when ComfyUI moves the remaining weights out of dedicated VRAM.
    header = json.loads(comfy.utils.safetensors_header(filename))
    blocks = {}
    for name, tensor in header.items():
        if name.startswith("transformer_blocks."):
            index = name.split(".", 2)[1]
            start, end = tensor["data_offsets"]
            blocks[index] = blocks.get(index, 0) + end - start
    return len(blocks), header["img_in.weight"]["shape"][0], max(blocks.values())


def model_layout(path):
    return checkpoint_layout(path, Path(path).stat().st_mtime_ns)


def vram_budget(device):
    if device.type != "cuda" or not memory.is_nvidia():
        return None
    _, total = torch.cuda.mem_get_info(device)
    available = memory.get_free_memory(device)
    if comfy.memory_management.aimdo_enabled:
        available += model_vbar.vbars_analyze(device.index)
    headroom = memory.extra_reserved_memory() + (args.vram_headroom * GIB if comfy.memory_management.aimdo_enabled else 0)
    return max(0, int(min(total, available) - headroom))


def projection(layout, target_tokens, ref_tokens, text_tokens, budget, item_size=2, batch=1, *,
               efficient_attention=None):
    layers, inner_dim, block_bytes = layout
    branches = len(text_tokens)
    # Match ComfyUI's QwenImage21 size heuristic with the text prefix included.
    sequence = batch * (branches * (target_tokens + ref_tokens) + sum(text_tokens))
    if efficient_attention is None:
        efficient_attention = memory.xformers_enabled() or memory.pytorch_attention_flash_attention()
    area_factor = item_size * 0.01 if efficient_attention else 0.15
    scratch = max(0.8 * GIB, sequence * area_factor * 6 * MIB)
    off = math.ceil(scratch) + block_bytes
    prefix = batch * (branches * ref_tokens + sum(text_tokens))
    cache = 2 * layers * inner_dim * item_size * prefix
    # Native GPU placement checks for twice the KV bytes. Leave that room
    # available while the first sampling step fills the cache.
    on = off + 2 * cache
    return {"off": off, "on": on, "cache": cache, "budget": budget,
            "policy": "unknown" if budget is None else "low" if budget < off else
                      "on" if cache and budget >= on else "off"}


def select_gpu_cache(executor, noise, *sample_args, layout, **kwargs):
    guider = executor.class_obj
    options = guider.model_options["transformer_options"]
    if CACHE_OPTION in options:
        return executor(noise, *sample_args, **kwargs)

    options[CACHE_OPTION] = {"device": "off", "dtype": "default"}
    patcher = guider.model_patcher
    branches = list(guider.conds["positive"])
    if not math.isclose(guider.cfg, 1.0) or guider.model_options.get("disable_cfg1_optimization"):
        branches.extend(guider.conds.get("negative", []))
    # Standard full-frame conditions share the same reference prefix.
    if (patcher.load_device.type == "cuda" and branches and noise.ndim == 4 and
            all(c.get("cross_attn") is not None and
                not any(c.get(key) is not None for key in ("area", "mask", "control", "hooks"))
                for c in branches)):
        ref_tokens = max(sum(t.shape[-2] * t.shape[-1] for t in (c.get("reference_latents") or ())) for c in branches)
        text_tokens = [c["cross_attn"].shape[1] for c in branches]
        budget = vram_budget(patcher.load_device)
        estimate = projection(layout, noise.shape[-2] * noise.shape[-1], ref_tokens, text_tokens, budget,
                              memory.dtype_size(patcher.model.get_dtype_inference()), noise.shape[0])
        if estimate["policy"] == "on":
            options[CACHE_OPTION]["device"] = "gpu"
        if budget is not None:
            logging.info("LocalAI Qwen KV=%s: sampling budget off %.0f MiB, on %.0f MiB, available %.0f MiB",
                         options[CACHE_OPTION]["device"], estimate["off"] / MIB,
                         estimate["on"] / MIB, budget / MIB)
    return executor(noise, *sample_args, **kwargs)


def use_dynamic_gpu_cache(model, path):
    model.add_wrapper_with_key(WrappersMP.OUTER_SAMPLE, "localai_qwen_gpu_cache",
                               partial(select_gpu_cache, layout=model_layout(path)))
