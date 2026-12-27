# Windows 本机工作台

在 Windows 11 上准备 64 位 Python 3.12 或 3.13 和 Node.js 22.12 或更新版本。保留相邻的 Android 工作台、图标、构建脚本和 ComfyUI 蒙版组件。首次安装需要访问 Python 和 npm 软件源。在 Web 目录用 PowerShell 运行以下命令。

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci
npm.cmd run build
..\Start-local.AI.cmd
```

在终端输入并确认至少 12 个字符的工作台密码，输入时不会显示。打开 [本机工作台](http://127.0.0.1:8194/) 并用该密码登录。服务只监听 IPv4 回环地址。每次启动可以自行设定密码。无人值守启动时可由私有进程环境提供 `LOCALAI_WEB_PASSWORD`。请勿将密码写入源码或命令参数。

保持终端打开。等生成、排队和上传都完成后，在设置中关闭工作台，再按 Ctrl+C 结束服务。项目、图片和登录状态保存在 local.AI 下的 input、output 和 state 中。可使用 `..\Start-local.AI.cmd --data-directory <空目录>` 隔离工作区，此时桌面手机相册停用。数据目录应放在仅当前用户能访问的位置。

## 连接安卓

在可信手机上授权 USB 调试，用 Android SDK Platform Tools 执行 `adb reverse tcp:8194 tcp:8194`，然后用同一密码登录。连接期间其他手机应用也能访问该本地端口。用完后执行 `adb reverse --remove tcp:8194`。

## 可选相册

云盘使用本机索引。先停止服务，再指定你愿意共享的目录。下面的示例需要你先在 Web 下创建 photos。

```powershell
.\.venv\Scripts\python.exe -B cloud_drive.py .\photos
```

一次可传入多个文件夹。每次重建会替换索引，只收录各目录直接包含的 JPEG，原件留在原位。使用自定义数据目录时，另加 `--state <数据目录>\state`。已登录的客户端可以访问索引中的照片和位置等元数据。

桌面手机相册需要手动连接可用的 USB 文件传输设备，或使用已授权的 ADB 连接。使用 ADB 相册前先设置 `ANDROID_SDK_ROOT` 指向自己的 SDK 并自行启动该 SDK 的 ADB 服务。工作台只会读取已连接设备的相机相册。

## 可选生成环境

浏览和编辑项目无需加载模型。生成需要另行准备兼容的 Windows 便携式 ComfyUI、模型权重与自定义节点。参阅仓库根目录的安装说明。独立生成进程监听本机 8195，生成前会检查本机 8192 上的另一条 ComfyUI 队列。工作台登录保护适用于 8194，请保持工作进程仅在本机可用。

安装后可在 Web 目录执行以下合成检查。检查使用临时项目和模拟手机相册，进程内调用接口。

```powershell
.\.venv\Scripts\python.exe -B -X utf8 desktop/fixture.py --check
```
