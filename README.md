<p align="center"><img src="local.AI/Android/app/src/main/res/drawable-nodpi/launcher_paper_mountain.png" width="80" alt="LocalAI 图标"></p>

# LocalAI Image Studio

**在电脑上跑模型，用 Android 手机、平板或浏览器逐步修图。**

先从一张图里挑出最喜欢的版本。想试两个方向，就从这张图分别往下改。每一轮都能找回当时的主图、参考图、提示词模块和参数，不必靠文件名回忆制作过程。

[看分支演示](docs/media/branch-demo.mp4) · [第一次生成](docs/turbo.md) · [分支图使用指南](docs/branches.md) · [安卓构建](local.AI/Android/BUILD.md)

**12 秒分支图实录：** 收起和展开分支，在大图里切换候选，按住与主图对照。

https://github.com/user-attachments/assets/785b10cf-e560-4a5b-bf18-3949a84b39ea

![展开图片组，沿线追溯每个结果的具体来源](docs/media/branch-expanded.png)

> 截图与录屏使用虚构项目和合成素材，展示真实界面操作。画面中的示意图用于区分分支，不代表模型画质。

## 从一张图开始

1. 新建「分支模式」项目，添加主图。把希望保留的细节、场景和本轮修改拆成不同的提示词模块。
2. 只启用本轮需要的模块。选 **千问 Qwen-Image 2.1 Turbo**，先生成一张确认配置，再试多张候选。
3. 打开分支图，点选喜欢的图，再点分叉图标。想沿用旧结果时选「继承父图」，想沿用项目最新写法时选「全局最新」。内容一致时会自动跳过选择。
4. 加一张新的参考图，再生成。想比较另一个方向，随时回到任意一张旧图新开分支。

<details>
<summary>查看收起后的分支图和全屏预览</summary>

![收起候选图，只显示各组封面](docs/media/branch-overview.png)

![全屏预览，可从右上方的分叉图标继续编辑](docs/media/preview.png)

</details>

## 工作台里有什么

| 功能 | 用法 |
| --- | --- |
| 分支图 | 每轮候选堆叠显示，展开可追溯具体来源图片。长按拖动，自选避让、紧凑排列、双击收放或一键整理。排队任务也在图里 |
| 生成快照 | 点版本号或连线查看当时的主图、参考图、分模块提示词与参数。回到旧快照修改会保留旧分支 |
| 模块化提示词 | 给模块起名、排序和单独开关。参考图说明可插入指定位置。节点边框从冷到暖标记内容版本，单独开关模块不换色 |
| 局部编辑 | 画蒙版、调整羽化，给不同参考图指定用途。可按主图比例输出或指定画面比例 |
| 图库与项目 | 在大图中按住对照主图，从胶片条切换候选。可以只删除当前一张，也能管理整轮记录与回收站 |
| 相册与云盘 | 浏览授权的设备照片或电脑上自己建索引的目录，多选后加入项目。可选人物索引支持按人物找图 |
| 排队与内存 | 生成任务可以排队和查看进度。主模型、文本编码器、VAE 分别选择优先驻留内存或按需从 SSD 读取 |
| 手机、平板与桌面 | 平板横屏时图片区和提示词区独立滚动。支持切换配色、长标题滚动和自定义分支工具栏 |

<p align="center">
  <img src="docs/media/prompt-modules.png" width="44%" alt="模块化提示词与参考图">
  <img src="docs/media/gallery.png" width="44%" alt="图库中的多轮结果">
</p>

## 安装

**生成图片需要本地模型和一台能运行它的电脑。** 安卓应用与浏览器共用同一个 Windows 工作台。安装包不含模型权重、ComfyUI 运行时或预设密码。

### 1 · 启动 Web

从发行页下载 `LocalAI-1.15.8-Windows.zip` 并解压。打开 Windows PowerShell，进入解压后的项目根目录。以下步骤使用 Python 3.12。

```powershell
Set-Location .\local.AI\Web
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

发行包带有预构建网页。如果你下载的是源码，还需要安装 Node.js，在同一个目录执行 `npm.cmd ci` 和 `npm.cmd run build`。

运行 `..\Start-local.AI.cmd`，按提示输入两次自己选择的密码，至少 12 个字符。保持终端开启，用浏览器访问 [本机工作台](http://127.0.0.1:8194/)。登录后如处于待机状态，点「启动工作台」。

### 2 · 配置千问 2.1 Turbo

按[模型安装指南](docs/turbo.md)放好 ComfyUI 和三份权重。推荐从 [Comfy-Org 的 Qwen-Image 2.1 模型目录](https://huggingface.co/Comfy-Org/Qwen-Image-2.1)选择完整 Turbo 主模型、匹配的文本编码器和 VAE。权重的下载与使用遵循提供方的条款。

回到项目根目录运行 `py -3.12 check_setup.py`，检查运行时、扩展和三份权重的位置。使用 BF16 主模型时加 `--bf16`。检查只读文件信息，不会载入权重。

工作台会按需启动自己的推理进程。无需在手机里放模型。运行前先核对精度、文件名和目录，尤其要区分完整版 Turbo 与需要搭配基础模型的 LoRA。

### 3 · 连接安卓手机或平板

下载签名包 `LocalAI-1.15.8-android.apk`。公开版使用 USB 连接，不需要内置的校园 VPN 或固定局域网地址。

电脑安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)，在设备上启用 USB 调试，只授权你信任的电脑。打开安装包所在目录的 PowerShell。

```powershell
adb devices
adb install -r .\LocalAI-1.15.8-android.apk
adb reverse tcp:8194 tcp:8194
```

打开 LocalAI，使用刚才在电脑端设置的密码。重新插线后若连不上，重做端口转发。多台设备同时在线时，在每条命令的 `adb` 后加 `-s 设备序列号`。结束使用后可执行 `adb reverse --remove tcp:8194`，关闭不需要的 USB 调试。

## 数据放在哪里

- 项目、生成记录、输入和输出保存在电脑的 `local.AI/state`、`local.AI/input` 和 `local.AI/output`。备份时一起保留。不要把这些目录提交到公开仓库。
- 「云盘」读取你主动建立的本地照片索引，不附带相册或第三方账号。人物分组需另建本地索引。设备本地照片只在授权后可见，平板不会自动获得手机相册。
- 公开版按本机使用设计。请保持服务在回环地址运行，不要直接转发到公网。分享问题截图、日志或项目文件前先检查其中的照片、提示词、路径和连接信息。

[服务端与相册设置](local.AI/Web/SETUP.md) · [人物索引](local.AI/People/SETUP.md) · [第三方组件与许可](THIRD_PARTY.md)
