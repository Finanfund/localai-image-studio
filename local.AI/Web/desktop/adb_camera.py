"""Read DCIM/Camera over one already authorized ADB transport. Never spawn adb."""

import asyncio
import os
from contextlib import asynccontextmanager
import json
from pathlib import Path
import re
import secrets
import stat
import struct

from .usb_camera import UsbError, _CATALOG_BYTES, _ERRORS, _ID, _MAX_BYTES, _preview


_sdk = os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME")
_ADB = (Path(_sdk) / "platform-tools/adb.exe" if _sdk and Path(_sdk).is_absolute() else
        Path(__file__).resolve().parents[2] / "Android/.toolchain/sdk/platform-tools/adb.exe")
_SERVER = ("127.0.0.1", 5037)
_DCIM = b"/sdcard/DCIM"
_CAMERA = _DCIM + b"/Camera"
_MIME = {"jpg": "image/jpeg", "jpeg": "image/jpeg", "heic": "image/heic", "heif": "image/heif",
         "png": "image/png", "webp": "image/webp", "bmp": "image/bmp", "gif": "image/gif",
         "tif": "image/tiff", "tiff": "image/tiff"}
_UNAVAILABLE = "请先使用 Android SDK 的 ADB 连接并授权手机，或改用 USB 文件传输。"
_LOST = "ADB 连接已中断，请检查手机连接后重新读取目录。"


def _server_identity(client):
    # Check the owner of the accepted socket, not just the listener. Transport
    # IDs can be reused if the server is restarted between requests.
    import psutil

    try:
        for conn in psutil.net_connections(kind="tcp4"):
            if conn.laddr == _SERVER and conn.raddr == client and conn.pid:
                process = psutil.Process(conn.pid)
                if Path(process.exe()) == _ADB and _ADB.is_file():
                    return process.pid, process.create_time()
    except psutil.Error:
        pass
    raise UsbError(_UNAVAILABLE)


def _transport(devices):
    online = [fields for line in devices.splitlines()
              if len(fields := line.split()) >= 2 and fields[1] == b"device"]
    if not online:
        raise UsbError("未发现已授权的 ADB 手机。请检查 USB 或无线调试连接和授权。")
    if len(online) != 1:
        raise UsbError("检测到多个已授权的 ADB 连接，请仅保留要读取的手机的一条连接。")
    ids = [s for s in online[0][2:] if s.startswith(b"transport_id:")]
    if len(ids) != 1 or not re.fullmatch(rb"transport_id:[1-9][0-9]{0,19}", ids[0]):
        raise UsbError(_LOST)
    target = ids[0].split(b":")[1]
    if int(target) >= 1 << 64:
        raise UsbError(_LOST)
    return target


class AdbCamera:
    def __init__(self):
        self._lock = asyncio.Lock()
        self._active = None
        self._writer = self._reader = self._server = None
        self._files = {}
        self.count = 0

    @property
    def connected(self):
        return bool(self._writer and not self._writer.is_closing() and not self._reader.at_eof()
                    and self._reader.exception() is None)

    async def close(self):
        # Do not wait for the read lock. Closing the socket interrupts reads.
        if self._active and self._active is not asyncio.current_task():
            self._active.cancel()
        if self._writer:
            self._writer.close()
        self._writer = self._reader = self._server = None
        self._files.clear()
        self.count = 0

    @asynccontextmanager
    async def _operation(self, seconds):
        self._active = asyncio.current_task()
        try:
            async with asyncio.timeout(seconds):
                yield
        except (asyncio.CancelledError, UsbError):
            await self.close()
            raise
        except (OSError, EOFError, ImportError, ValueError) as exc:
            await self.close()
            raise UsbError(_LOST) from exc
        finally:
            self._active = None

    async def _connect(self):
        try:
            self._reader, self._writer = await asyncio.open_connection(*_SERVER)
        except OSError:
            raise UsbError(_UNAVAILABLE) from None
        identity = await asyncio.to_thread(_server_identity, self._writer.get_extra_info("sockname"))
        if self._server and identity != self._server:
            raise UsbError(_LOST)
        self._server = identity

    async def _service(self, name):
        self._writer.write(b"%04x" % len(name) + name)
        if await self._reader.readexactly(4) != b"OKAY":
            raise UsbError(_LOST)

    async def _query(self, name):
        await self._connect()
        await self._service(name)
        length = await self._reader.readexactly(4)
        if not re.fullmatch(rb"[0-9a-fA-F]{4}", length):
            raise UsbError(_LOST)
        data = await self._reader.readexactly(int(length, 16))
        self._writer.close()
        return data

    def _request(self, verb, path):
        # ADB sync v1 uses binary length-prefixed paths. No shell or quoting.
        self._writer.write(struct.pack("<4sI", verb, len(path)) + path)

    async def _stat(self, path):
        self._request(b"STAT", path)  # v1 STAT is lstat, never follow a final symlink
        if await self._reader.readexactly(4) != b"STAT":
            raise UsbError(_LOST)
        return struct.unpack("<III", await self._reader.readexactly(12))

    async def _check_folders(self):
        for path in (_DCIM, _CAMERA):
            if not stat.S_ISDIR((await self._stat(path))[0]):
                raise UsbError("无法读取手机 DCIM/Camera，请解锁并检查目录。")

    async def scan(self):
        async with self._lock, self._operation(290):
            await self.close()
            async with asyncio.timeout(10):
                if (await self._query(b"host:version")).lower() != b"0029":
                    raise UsbError(_UNAVAILABLE)
                target = _transport(await self._query(b"host:devices-l"))
                await self._connect()
                await self._service(b"host:transport-id:" + target)
                await self._service(b"sync:")
            await self._check_folders()
            self._request(b"LIST", _CAMERA)
            rows = []
            wire = encoded = 0
            while True:
                tag, mode, size, created, length = struct.unpack("<4sIIII", await self._reader.readexactly(20))
                if tag == b"DONE":
                    break
                if tag != b"DENT" or not 1 <= length <= 255:
                    raise UsbError(_LOST)
                wire += 20 + length
                if wire > _CATALOG_BYTES:
                    raise UsbError(_ERRORS["catalog"])
                raw = await self._reader.readexactly(length)
                if not stat.S_ISREG(mode) or not size or b"." not in raw:
                    continue
                try:
                    name = raw.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                mime = _MIME.get(name.rsplit(".", 1)[-1].lower())
                if not mime or not name.isprintable() or re.search(r"[\\/:]", name):
                    continue
                key = secrets.token_hex(16)
                row = dict(id=key, name=name, size=size, created=created,
                           width=0, height=0, camera="未知设备")
                encoded += len(json.dumps(row)) + 2
                if encoded > _CATALOG_BYTES or len(rows) >= 100000:
                    raise UsbError(_ERRORS["catalog"])
                rows.append(row)
                self._files[key] = (_CAMERA + b"/" + raw, size, created, mime)
                self.count = len(rows)
            rows.sort(key=lambda row: (-row["created"], row["name"]))
            return rows

    async def read(self, id, kind):
        if not isinstance(id, str) or not _ID.fullmatch(id) or kind not in ("thumb", "preview", "image"):
            raise UsbError(_ERRORS["stale"])
        async with self._lock:
            if id not in self._files:
                raise UsbError(_ERRORS["stale"])
            path, size, created, mime = self._files[id]
            if size > _MAX_BYTES:
                raise UsbError(_ERRORS["large"])
            data = await self._receive(path, size, created)
            if kind == "image":
                return bytes(data), mime
            return await asyncio.to_thread(_preview, data, 320 if kind == "thumb" else 1920)

    async def _receive(self, path, size, created):
        async with self._operation(60):
            await self._check_folders()
            mode, current, modified = await self._stat(path)
            if not stat.S_ISREG(mode) or (current, modified) != (size, created):
                raise UsbError(_ERRORS["stale"])
            self._request(b"RECV", path)
            data = bytearray()
            while True:
                tag, length = struct.unpack("<4sI", await self._reader.readexactly(8))
                if tag == b"DONE" and not length and len(data) == size:
                    return data
                if tag != b"DATA" or not 0 < length <= 65536 or len(data) + length > size:
                    raise UsbError(_ERRORS["stale"])
                data.extend(await self._reader.readexactly(length))
