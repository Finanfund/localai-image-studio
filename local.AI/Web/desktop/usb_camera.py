"""A session-scoped, read-only USB camera source for the loopback desktop UI."""

import asyncio
import io
import json
import os
import re
import subprocess
import sys
from pathlib import Path


class UsbError(Exception):
    """A device error suitable for display in the desktop album."""


_ERRORS = {
    "none": "未发现已授权文件传输的 USB 手机。请解锁手机并选择 USB 文件传输。",
    "many": "检测到多个 USB 便携设备。请仅保留要读取的手机后重试。",
    "folder": "未找到可读取的 DCIM/Camera。请解锁手机并允许 USB 文件传输。",
    "stale": "手机照片目录已变化，请重新连接并刷新。",
    "large": "照片超过单张读取上限（256 MiB）。",
    "catalog": "手机照片数量超过单次目录读取上限。",
    "device": "无法读取 USB 手机。请检查连接、解锁状态和文件传输授权。",
}
_MAX_BYTES = 256 << 20
_CATALOG_BYTES = 32 << 20
_ID = re.compile(r"[0-9a-f]{32}\Z")
_TYPES = frozenset(("image/jpeg", "image/heic", "image/heif", "image/png", "image/webp",
                    "image/gif", "image/bmp", "image/tiff"))
_WORKER = Path(__file__).with_name("usb") / "camera.ps1"


def _preview(data, edge):
    from PIL import Image, ImageOps

    try:
        if "HEIF" not in Image.OPEN:
            bundled = str(Path(__file__).resolve().parents[1] / ".deps")
            if bundled not in sys.path:
                sys.path.append(bundled)
            from pillow_heif import register_heif_opener
            register_heif_opener(decode_threads=1, thumbnails=False, depth_images=False, aux_images=False)
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 64_000_000 or max(image.size) > 32768:
                raise UsbError("照片分辨率过高，无法生成预览。")
            image.draft("RGB", (edge, edge))
            image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            with ImageOps.exif_transpose(image) as upright, upright.convert("RGB") as rgb:
                output = io.BytesIO()
                rgb.save(output, "JPEG", quality=85)
                return output.getvalue(), "image/jpeg"
    except UsbError:
        raise
    except (ImportError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise UsbError("无法解码这张手机照片的预览。") from exc


class UsbCamera:
    def __init__(self):
        self._worker = None
        self._lock = asyncio.Lock()
        self.count = 0

    @property
    def connected(self):
        return self._worker is not None and self._worker.returncode is None

    async def _start(self):
        if os.name != "nt":
            raise UsbError("USB 手机相册需要 Windows 文件传输支持。")
        powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        self._worker = await asyncio.create_subprocess_exec(
            str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy",
            "RemoteSigned", "-File", str(_WORKER), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )

    async def _stop(self):
        worker, self._worker = self._worker, None
        if worker is not None:
            if worker.returncode is None:
                try:
                    worker.kill()
                except ProcessLookupError:
                    pass
            await worker.communicate()

    async def _exchange(self, command, cap):
        worker = self._worker
        worker.stdin.write(command.encode("ascii") + b"\n")
        await worker.stdin.drain()
        header = json.loads(await worker.stdout.readline())
        while command == "scan" and "count" in header:
            self.count = int(header["count"])
            header = json.loads(await worker.stdout.readline())
        if "error" in header:
            raise UsbError(_ERRORS.get(header["error"], _ERRORS["device"]))
        size, mime = header["size"], header["mime"]
        if type(size) is not int or not 0 <= size <= cap:
            raise ValueError("Invalid USB response size")
        return await worker.stdout.readexactly(size), mime

    async def _request(self, command, cap, timeout, start=False):
        try:
            async with asyncio.timeout(timeout):
                if self._worker is None:
                    if not start:
                        raise UsbError(_ERRORS["stale"])
                    await self._start()
                return await self._exchange(command, cap)
        except UsbError:
            raise
        except asyncio.CancelledError:
            await self._stop()
            raise
        except (TimeoutError, OSError, EOFError, ValueError, KeyError, TypeError,
                NotImplementedError) as exc:
            await self._stop()
            raise UsbError(_ERRORS["device"]) from exc

    async def scan(self):
        async with self._lock:
            self.count = 0
            data, mime = await self._request("scan", _CATALOG_BYTES, 300, start=True)
            if mime != "application/json":
                raise UsbError(_ERRORS["device"])
            rows = json.loads(data)
            rows.sort(key=lambda row: (-row["created"], row["name"]))
            for row in rows:
                row["camera"] = row["camera"] or "未知设备"
            return rows

    async def read(self, id, kind):
        if not isinstance(id, str) or not _ID.fullmatch(id) or kind not in ("thumb", "preview", "image"):
            raise UsbError(_ERRORS["stale"])
        async with self._lock:
            data, mime = await self._request(f"{kind} {id}", _MAX_BYTES, 60)
            if mime not in _TYPES:
                raise UsbError(_ERRORS["device"])
            if kind == "image":
                return data, mime
            return await asyncio.to_thread(_preview, data, 320 if kind == "thumb" else 1920)

    async def close(self):
        async with self._lock:
            await self._stop()
