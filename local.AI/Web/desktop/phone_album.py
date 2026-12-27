"""Read-only camera access for authenticated requests to the loopback listener."""
import asyncio
import hashlib
import re
import secrets
import time
from collections import OrderedDict
from contextlib import suppress

from aiohttp import web

from .usb_camera import UsbCamera, UsbError

PREFIX = "/_android/phone/"
KEY = re.compile(r"[0-9a-f]{32}")


def local_request(request):
    # Authenticate the socket and authority even when headers are forged.
    transport = request.transport
    local = transport and transport.get_extra_info("sockname")
    peer = transport and transport.get_extra_info("peername")
    return bool(local and peer and local[0] == peer[0] == "127.0.0.1"
                and not request.secure
                and request.host in (f"127.0.0.1:{local[1]}", f"localhost:{local[1]}")
                and not any(name in request.headers for name in
                            ("Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-IP")))


def error(message, status=400):
    return web.json_response({"error": message}, status=status)


class Connection:
    def __init__(self, owner, key, camera):
        self.owner, self.key, self.camera = owner, key, camera
        self.ids = set()
        self.deadline = time.monotonic() + 300
        self.scan = None
        self.reading = None
        self.cache = OrderedDict()
        self.size = 0
        self.lock = asyncio.Lock()

    @property
    def alive(self):
        scanning = not self.scan or not self.scan.done()
        return time.monotonic() < self.deadline and (scanning or getattr(self.camera, "connected", True))

    async def close(self):
        self.ids.clear()
        self.cache.clear()
        if self.scan and not self.scan.done():
            self.scan.cancel()
            with suppress(asyncio.CancelledError, UsbError):
                await self.scan
        if self.reading and not self.reading.done():
            self.reading.cancel()
            with suppress(asyncio.CancelledError, UsbError):
                await self.reading
        await self.camera.close()

    async def read(self, key, kind):
        # A cancelled selection or refresh invalidates queued reads before
        # they can start work on a different device.
        async with self.lock:
            if key not in self.ids or not self.alive:
                raise web.HTTPNotFound()
            self.deadline = time.monotonic() + 300
            slot = key, kind
            if slot in self.cache:
                self.cache.move_to_end(slot)
                return self.cache[slot]
            self.reading = asyncio.create_task(self.camera.read(key, kind))
            try:
                data, mime = await self.reading
            except asyncio.CancelledError:
                if key not in self.ids:
                    raise web.HTTPGone()
                raise
            finally:
                self.reading = None
            if key not in self.ids:
                raise web.HTTPGone()
            if kind != "image":
                self.cache[slot] = data, mime
                self.size += len(data)
                while self.size > 64 << 20:
                    self.size -= len(self.cache.popitem(last=False)[1][0])
            return data, mime


class PhoneAlbum:
    local_request = staticmethod(local_request)

    def __init__(self, cookie_name, cameras=None):
        if cameras is None:
            from .adb_camera import AdbCamera
            cameras = {"mtp": UsbCamera, "adb": AdbCamera}
        self.cameras = cameras
        self.cookie = cookie_name
        self.link = None
        self.changing = asyncio.Lock()

    def install(self, app):
        app.cleanup_ctx.append(self.lifecycle)
        app.router.add_post(PREFIX + "{action:access|disconnect}", self.handle)
        app.router.add_get(PREFIX + "{action:status}", self.handle, allow_head=False)
        app.router.add_get(PREFIX + "{id:[a-f0-9]{32}}/{kind:thumb|preview|image}", self.handle, allow_head=False)

    def owner(self, request):
        return hashlib.sha256(request.cookies[self.cookie].encode()).digest()

    async def logout(self, request):
        link = self.link
        if link and self.cookie in request.cookies and link.owner == self.owner(request):
            await self.drop(link)

    async def drop(self, link):
        if link and self.link is link:
            self.link = None
            await link.close()

    async def expire(self):
        while True:
            await asyncio.sleep(10)
            link = self.link
            if link and not link.alive:
                await self.drop(link)

    async def lifecycle(self, app):
        timer = asyncio.create_task(self.expire())
        try:
            yield
        finally:
            timer.cancel()
            with suppress(asyncio.CancelledError):
                await timer
            await self.drop(self.link)

    async def handle(self, request):
        # Studio.protect already checked the socket and signed login. Even a
        # different local site must not be able to request a device scan.
        origin = "http://" + request.host
        origins = request.headers.getall("Origin", [])
        if request.headers.getall("Sec-Fetch-Site", []) != ["same-origin"] or (
                (request.method == "POST" or origins) and origins != [origin]):
            return error("请从本机工作台访问手机。", 403)
        action = request.match_info.get("action")
        key = request.headers.get("X-LocalAI-Phone", "")
        if action and not KEY.fullmatch(key):
            return error("缺少本页连接标识。", 403)
        owner = self.owner(request)
        link = self.link
        try:
            if action == "access":
                source = request.headers.get("X-LocalAI-Source")
                if source not in self.cameras:
                    return error("请选择文件传输或 ADB。")
                return await self.connect(request, owner, key, source)
            matched = link and link.owner == owner and (not action or link.key == key)
            if action == "disconnect":
                if matched:
                    await self.drop(link)
                return web.json_response({"ok": True})
            if matched and not link.alive:
                await self.drop(link)
                matched = False
            if not matched:
                return web.json_response({"connected":False}) if action == "status" else error("请重新连接手机。", 403)
            if action == "status":
                return web.json_response({"connected":True, "count":getattr(link.camera, "count", len(link.ids))})
            name, kind = request.match_info["id"], request.match_info["kind"]
            if kind == "image" and request.headers.get("X-LocalAI-Android-Action") != "phone-original":
                return error("请在资源页选择要添加的原图。", 403)
            data, mime = await link.read(name, kind)
            return web.Response(body=data, content_type=mime)
        except UsbError as issue:
            return error(str(issue), 409)

    async def connect(self, request, owner, key, source):
        # Reserve this page's lease before the first await so disconnect/logout
        # cannot race a slow, pending enumeration.
        if self.changing.locked():
            return error("正在切换手机连接，请稍后重试。", 409)
        async with self.changing:
            previous = self.link
            if previous and previous.alive and (
                    (previous.owner, previous.key) != (owner, key) or not previous.scan.done()):
                return error("手机正在使用中，请先断开已有连接。", 409)
            link = Connection(owner, key, self.cameras[source]())
            self.link = link
            try:
                if previous:
                    await previous.close()
                if self.link is not link or not request.transport or request.transport.is_closing():
                    await self.drop(link)
                    return error("已取消连接。", 409)
                link.scan = asyncio.create_task(link.camera.scan())
            except BaseException:
                await self.drop(link)
                raise
        try:
            rows = await asyncio.wait_for(link.scan, 295)
            if self.link is not link or not request.transport or request.transport.is_closing():
                await self.drop(link)
                return error("已取消连接。", 409)
            link.ids = {row["id"] for row in rows}
            link.deadline = time.monotonic() + 300
            return web.json_response({"access":"full", "revision":secrets.token_hex(16), "items":rows})
        except asyncio.CancelledError:
            if self.link is not link:
                return error("已取消连接。", 409)
            await self.drop(link)
            raise
        except TimeoutError:
            await self.drop(link)
            return error("读取相机目录超时，请检查手机连接。", 504)
        except Exception:
            await self.drop(link)
            raise
