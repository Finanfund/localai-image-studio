"""Authenticated on-demand lifecycle for the local.AI workbench on its existing port."""
import asyncio
import hmac
import logging
import secrets

from aiohttp import web

LOG = logging.getLogger("local.AI")


class WorkbenchControl:
    def __init__(self, studio):
        self.studio = studio
        self.state = "off"
        self.step = "工作台已关闭"
        self.inflight = 0
        self.writes = 0
        self.drained = asyncio.Event()
        self.drained.set()
        self.workers = []
        self.transition = None
        self.nonce = secrets.token_hex(24)

    def set_state(self, state, step):
        self.state = state
        self.step = step
        LOG.info("Workspace %s: %s", state, step)

    def busy(self):
        s = self.studio
        return bool(self.writes or s.active_job or s.pending_jobs or getattr(s, "queue_updating", False)
                    or any(s.uploads.values()))

    def status(self, token):
        busy = self.busy()
        return {"state": self.state, "step": self.step, "busy": busy,
                "canStop": self.state == "running" and not busy, "token": token}

    async def service(self, request):
        # The enclosing middleware requires the normal signed session for both verbs.
        token = self.studio.signature(self.nonce + "." + request.cookies["local_ai_session"])
        if request.method in ("GET", "HEAD"):
            return web.json_response(self.status(token))
        if (request.headers.get("Origin") != f"{request.scheme}://{request.host}"
                or not hmac.compare_digest(request.headers.get("X-LocalAI-Control", "").encode(), token.encode())):
            return web.json_response({"error": "请刷新工作台后重试。"}, status=403)
        if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 128:
            return web.json_response({"error": "请求格式错误。"}, status=400)
        data = await request.json()
        if data not in ({"action": "start"}, {"action": "stop"}):
            return web.json_response({"error": "不支持的工作台操作。"}, status=400)
        error = self.request(data["action"])
        if error:
            return web.json_response({"error": error}, status=409)
        return web.json_response(self.status(token), status=202 if self.transition else 200)

    def request(self, action):
        if self.transition:
            if (action, self.state) not in (("start", "starting"), ("stop", "stopping")):
                return "工作台正在切换，请稍后重试。"
            return None
        if action == "start":
            if self.state == "running":
                return None
            self.set_state("starting", "正在打开项目数据库…")
            self.transition = asyncio.create_task(self.change(True))
        elif action == "stop":
            if self.busy():
                return "有任务正在运行、排队或保存，请稍后关闭。"
            if self.state == "off":
                return None
            self.set_state("stopping", "正在等待当前请求结束…")
            self.transition = asyncio.create_task(self.change(False))
        else:
            return "不支持的操作。"

    async def change(self, start):
        try:
            if start:
                self.studio.open_workspace()
                self.step = "正在初始化工作台和资源监控…"
                self.studio.sensor = await asyncio.to_thread(self.studio.make_sensor)
                self.step = "正在启动队列和预览服务…"
                self.workers = self.studio.start_workers()
                await asyncio.sleep(0)
                for task in self.workers:
                    if task.done():
                        task.result()
                        raise RuntimeError("Background worker exited at startup")
                self.set_state("running", "工作台已开启")
            else:
                await self.drained.wait()
                self.step = "正在释放推理进程和模型…"
                await self.release()
                self.set_state("off", "工作台已关闭")
        except Exception:
            LOG.exception("Workspace transition failed")
            try:
                await self.release()
            except Exception:
                LOG.exception("Workspace cleanup failed")
            self.set_state("error", "工作台启动失败，请检查电脑上的日志。" if start else "关闭未完成，请检查电脑上的日志。")
        finally:
            self.transition = None

    async def release(self):
        for task in self.workers:
            task.cancel()
        await asyncio.gather(*self.workers, return_exceptions=True)
        self.workers.clear()
        s = self.studio
        if getattr(s, "phone_album", None):
            await s.phone_album.drop(s.phone_album.link)
        if s.engine is not None:
            await s.engine.close()
            s.engine = None
        self.step = "正在关闭监控和项目数据库…"
        if s.sensor is not None:
            s.sensor.close()
            s.sensor = None
        if s.store is not None:
            s.store.close()
            s.store = None
        s.previews = s.deletions = s.project_copies = None

    async def dispatch(self, request, handler):
        if self.state != "running":
            return web.json_response({"error": self.step, "service": self.state}, status=503)
        # Thumbnail batches use POST only to carry a list of paths. A stop
        # still waits for these in-flight reads to drain before closing SQLite.
        write = request.method not in ("GET", "HEAD") and request.path not in ("/api/library/thumbs", "/api/cloud/thumbs")
        self.inflight += 1
        self.writes += int(write)
        self.drained.clear()
        try:
            return await handler(request)
        finally:
            self.writes -= int(write)
            self.inflight -= 1
            if not self.inflight:
                self.drained.set()

