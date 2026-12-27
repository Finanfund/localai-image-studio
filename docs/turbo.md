# 千问 Qwen-Image 2.1 Turbo 本机安装

先把运行环境和权重放好，再启动工作台。这里以 **Windows 64 位、NVIDIA 显卡、INT8 主模型** 为例。项目根目录指同时包含 `local.AI`、`ComfyUI` 和 `check_setup.py` 的目录。

## 安装运行环境

1. 从 [ComfyUI 官方发行页](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.50.0) 获取与显卡和驱动匹配的 Windows Portable 包，先解压到单独目录。这里以 **v0.50.0** 的公开源码接口为参照。使用其配套的 Python 和 PyTorch，保留完整便携环境。项目另行安装的 Web 虚拟环境只负责工作台。
2. 把便携包里的 `python_embeded` 目录放到项目的 `ComfyUI/python_embeded/`。把便携包里含 `main.py` 的 ComfyUI 程序目录的**内容**合并到 `ComfyUI/app/`。保留随本项目提供的两个扩展目录，避免多套一层 `ComfyUI`。
3. 核对下面的目录结构。Web 会按需启动独立的本机进程，传递 `LOCALAI_IMAGE_MODELS_DIR` 并载入这两个扩展。权重路径由扩展注册，无需修改全局配置。先关闭同一套模型的其他生成任务。

```text
ComfyUI/
  python_embeded/python.exe
  app/
    main.py
    custom_nodes/
      LocalAI-QwenProfiles/
      LocalAI-CreativeTools/
models/
  image/
    diffusion_models/qwen_image_2.1_turbo_int8_convrot.safetensors
    text_encoders/qwen3vl_8b_bf16.safetensors
    vae/qwen_image_2.1_vae_bf16.safetensors
```

## 准备三份权重

在 [Comfy-Org 发布的 Qwen-Image 2.1 文件目录](https://huggingface.co/Comfy-Org/Qwen-Image-2.1/tree/main)中，按上面的文件名分别获取主模型、文本编码器和 VAE。下载后核对文件大小及上游提供的校验值，遵守[模型说明和许可](https://huggingface.co/Comfy-Org/Qwen-Image-2.1/blob/main/README.md)。本项目不包含权重，生成进程离线运行。

- 默认主模型是完整的 `qwen_image_2.1_turbo_int8_convrot.safetensors`。同名的 Turbo LoRA 需要另配底模，无法直接放进主模型目录替代它。
- 选 BF16 时只把主模型换成 `diffusion_models/qwen_image_2.1_turbo_bf16.safetensors`，文本编码器和 VAE 仍用上面的文件。BF16 主模型对系统内存和存储空间的要求更高。
- 文件名和分目录以 [模型配方](../ComfyUI/app/custom_nodes/LocalAI-QwenProfiles/image_profiles.py) 和 [推理服务](../local.AI/Web/inference.py) 为准。配置里选 INT8 时，不能把 BF16 文件改名代替。

## 检查并试跑

在项目根目录打开 PowerShell，执行 `py -3.12 check_setup.py`，BF16 用 `py -3.12 check_setup.py --bf16`。这个检查只看路径和文件大小。

按 [README 的 Web 安装步骤](../README.md)安装依赖并启动。创建图片项目，选择 **Qwen-Image 2.1 Turbo** 和实际下载的精度。先用一张普通测试图和一条简短指令，生成数量设为 1，检查输出是否能预览。Turbo 配方固定 8 步，CFG 为 1。内存紧张时可以给主模型、编码器或 VAE 单独选 SSD。若全用 SSD 仍提示物理内存或提交余量不足，请降低参考图分辨率或输出尺寸后重试。

## 兼容范围

- 运行环境需包含 ComfyUI [官方 Python 依赖](https://github.com/Comfy-Org/ComfyUI/blob/v0.50.0/requirements.txt)，包括匹配的 PyTorch、`comfy-kitchen`、`comfy-aimdo`、`psutil`、`aiohttp` 和 Pillow。请在便携环境中检查，不要混入系统 Python 的包。
- 核心需支持 `TextEncodeQwenImage21`、Qwen3-VL 8B、Qwen 2.1 模型识别，以及 INT8 版本所需的 ConvRot。随包扩展适配了公开版的执行缓存接口。在仅接受统一参考分辨率的 Qwen 编码节点上，扩展先按每张图的设置缩放，再交给原生节点编码。无需替换 ComfyUI 核心文件。
- 这是 Windows 本机推理路径。扩展通过 Windows 接口检查物理内存和提交余量。其他模型需要各自的权重和相应的核心支持。本文根据配方和公开接口核对，未在全新便携环境加载真实权重或完成出图验证。
