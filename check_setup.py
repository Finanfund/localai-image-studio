"""只检查项目内的已知路径和文件大小，无需安装第三方包。"""
import argparse
from pathlib import Path
import stat


def check(root, relative, *, directory=False, weight=False, optional=False):
    try:
        info = (root / relative).stat()
    except FileNotFoundError:
        issue = "尚未创建" if optional else "缺失"
    except OSError:
        issue = "无法读取文件信息，请检查路径和权限"
    else:
        if directory:
            issue = "" if stat.S_ISDIR(info.st_mode) else "需要目录"
        elif not stat.S_ISREG(info.st_mode):
            issue = "需要普通文件"
        elif not info.st_size:
            issue = "空文件"
        elif weight and info.st_size < 1024 ** 2:
            issue = "权重过小，可能只下载了 Git LFS 指针或部分内容"
        else:
            issue = ""
    label = "提示" if optional else "待处理" if issue else "找到"
    size = f"（{info.st_size / 1024 ** 3:.2f} GiB）" if weight and not issue else ""
    print(f"[{label}] {relative}{size}" + (f" — {issue}" if issue else ""))
    return not issue or optional


def main():
    parser = argparse.ArgumentParser(description="离线检查 Qwen-Image 2.1 Turbo 的本地文件布局。")
    parser.add_argument("--bf16", action="store_true", help="检查 BF16 主模型（默认检查 INT8 ConvRot）")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    variant = "bf16" if args.bf16 else "int8_convrot"
    print("Qwen-Image 2.1 Turbo · " + ("BF16" if args.bf16 else "INT8 ConvRot"))
    print("\n工作台")
    checks = [check(root, "local.AI/Web/" + name) for name in ("server.py", "inference.py", "dist/index.html")]
    checks.append(check(root, "local.AI/Web/dist/assets", directory=True))
    check(root, "local.AI/Web/.venv/Scripts/python.exe", optional=True)

    print("\nComfyUI 运行环境和扩展")
    for name in ("python_embeded/python.exe", "app/main.py",
                 "app/custom_nodes/LocalAI-QwenProfiles/__init__.py",
                 "app/custom_nodes/LocalAI-CreativeTools/__init__.py"):
        checks.append(check(root, "ComfyUI/" + name))

    print("\n模型权重")
    for name in (f"diffusion_models/qwen_image_2.1_turbo_{variant}.safetensors",
                 "text_encoders/qwen3vl_8b_bf16.safetensors", "vae/qwen_image_2.1_vae_bf16.safetensors"):
        checks.append(check(root, "models/image/" + name, weight=True))

    failures = checks.count(False)
    print(f"\n有 {failures} 项需要处理。" if failures else "\n已找到全部必需文件和目录。")
    print("仅检查路径和大小。文件完整性、软件依赖和硬件能否运行模型仍需另行确认。")
    print("安装指南：docs/turbo.md")
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
