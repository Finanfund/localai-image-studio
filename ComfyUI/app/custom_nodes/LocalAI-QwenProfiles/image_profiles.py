"""Installed image checkpoints and their complete component/sampling recipes."""
QWEN = "Qwen-Image 2.1 Turbo"
BASE = "Qwen-Image 2.1 标准版"
H3 = "MiniMax H3 Image"
H3_MAIN_INT8 = "INT8 ConvRot主模型＋NVFP4编码器"
H3_MAIN_BF16 = "BF16主模型＋NVFP4编码器"
H3_DIFFUSIONS = {
    H3_MAIN_INT8: "minimax_h3_image_pruned_int8_convrot.safetensors",
    H3_MAIN_BF16: "minimax_h3_image_pruned_bf16.safetensors",
}
EDIT = "指令改图"
REPAINT = "底图重绘"
IMG2IMG = "图生图"
Q8 = "INT8主模型＋BF16编码器"
Q16 = "BF16主模型＋BF16编码器"
VARIANTS = {QWEN: [Q8, Q16], BASE: [Q8, Q16], H3: list(H3_DIFFUSIONS)}
SIGMAS = "1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0"


def image_profile(model, variant, mode=EDIT):
    if mode not in (IMG2IMG, EDIT, REPAINT):
        raise ValueError("请选择图片模式。")
    if model not in VARIANTS or variant not in VARIANTS[model]:
        raise ValueError("请先选择模型，再选择该模型已安装的版本。")
    if model == H3:
        return {"family": "h3-image", "model": model, "variant": variant, "mode": mode,
                "diffusion": H3_DIFFUSIONS[variant],
                "encoder": "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
                "vae": "minimax_h3_image_vae_fp16.safetensors", "clip_type": "MINIMAX",
                "steps": 6, "cfg": 1.0, "scheduler": "simple", "sigmas": ""}
    if model in (QWEN, BASE):
        diffusion = "qwen_image_2.1_" + ("turbo_" if model == QWEN else "") + (
            "bf16.safetensors" if variant == Q16 else "int8_convrot.safetensors")
        return {"family": "qwen-turbo" if model == QWEN else "qwen-base", "model": model, "variant": variant, "mode": mode,
                "diffusion": diffusion, "encoder": "qwen3vl_8b_bf16.safetensors",
                "vae": "qwen_image_2.1_vae_bf16.safetensors", "clip_type": "QWEN_IMAGE",
                "steps": 8 if model == QWEN else 40, "cfg": 1.0, "scheduler": "simple",
                "sigmas": SIGMAS if model == QWEN else ""}
