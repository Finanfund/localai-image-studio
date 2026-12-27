"""Password-protected local image workbench and isolated job runner."""
import argparse
import asyncio
from collections import defaultdict, deque
from contextlib import closing, contextmanager, suppress
import ctypes
from functools import cached_property
import gzip
import hashlib
import hmac
from io import BytesIO
import json
import logging
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import time
from uuid import uuid4
from weakref import WeakValueDictionary

from aiohttp import web
from PIL import Image
import psutil

ROOT = Path(__file__).resolve().parent
DATA_ROOT = ROOT.parent
INSTALL_ROOT = DATA_ROOT.parent
# The portable Python uses a fixed ._pth and omits the invoked script's directory.
sys.path.insert(0, str(ROOT))
sys.path.append(str(ROOT / ".deps"))
from workbench_control import WorkbenchControl
from assets import (cloud_preview_fields, copy_image_asset, get_asset, list_assets, original_image_path,
                    receive_assets, source_seed, upload_assets)
from file_deletions import FileDeletions, output_paths
from heic_previews import HeicPreviews, asset_media, output_media
from inference import Inference
from media_library import (LibraryIndex, branch_index, library_page, output_relative_path, primary_asset,
                           primary_metadata, prompt_bindings, reference_times, submitted_inputs)
from project_copies import ProjectCopies, remap_branch
from workspace import (Workspace, document_asset_ids, generation_payload, generation_prompt, identifier, indexed_results, number,
                       text, validate_document, version_asset_ids, version_input_ids)

COOKIE = "local_ai_session"
SESSION_AGE = 14 * 86400
SESSION_RENEW = 3 * 86400
PSI_GIB = 1024 ** 3
LOG = logging.getLogger("local.AI")
STALE_PROJECT = "此项目已在另一台设备修改，请重新载入后再编辑。"
MAX_QUEUED_JOBS = 16
MODEL_RETENTION_PRESETS = (300, 900, 1800, 3600, 86400)
THUMB_PATH = re.compile(r"/api/projects/([0-9a-f]{32})/(?:assets/([0-9a-f]{32})|"
                        r"versions/([0-9a-f]{32})/outputs/(0|[1-9][0-9]{0,9}))/thumb")
CLOUD_THUMB_PATH = re.compile(r"/api/cloud/([0-9a-f]{32})/thumb")


def json_response(data, status=200):
    return web.json_response(data, status=status, dumps=lambda value: json.dumps(value, ensure_ascii=False))


def prompt_content(module):
    return {"title": module["title"], "text": module["text"]}


def prompt_changes(modules, edits, draft):
    # Match by stable id, never by label or index. A change made only in the
    # queue editor must not be mistaken for a change in the project.
    originals = edits.get("originals", {})
    for module in modules:
        key = module["id"]
        if not module["enabled"] or key not in draft:
            continue
        current = prompt_content(module)
        if draft[key] != originals.get(key, current) and draft[key] != current:
            yield key, draft[key]


def prompt_edits(before, after, edits, aligned):
    # Keep only changed title/text pairs, including edits made in the task
    # editor before the first alignment. Never copy reference notes or seeds.
    initial = {m["id"]: prompt_content(m) for m in before}
    initial.update(edits.get("originals", {}))
    originals = {m["id"]: initial[m["id"]] for m in after
                 if m["id"] in initial and prompt_content(m) != initial[m["id"]]}
    if not originals:
        return {}
    return {"originals": originals, "aligned": [key for key in aligned if key in originals]}


def prepare_queued(job, snapshot, edits):
    job["editToken"] = uuid4().hex
    job["_queuePrompts"] = (snapshot["document"]["prompts"], edits)


def accepts_gzip(accept_encoding):
    for token in accept_encoding.lower().split(","):
        coding, _, quality = token.strip().partition(";")
        if coding.strip() == "gzip":
            if not quality:
                return True
            match = re.fullmatch(r"\s*q\s*=\s*(1(?:\.0{0,3})?|0?\.\d{1,3}|0)", quality)
            return bool(match and float(match[1]) > 0)
    return False


def index_response(payload, accept_encoding):
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    headers = {"Vary": "Accept-Encoding"}
    if len(body) >= 1024 and accepts_gzip(accept_encoding):
        body = gzip.compress(body, compresslevel=3)
        headers["Content-Encoding"] = "gzip"
    return web.Response(body=body, headers=headers, content_type="application/json")


def timed_progress(started, **progress):
    progress["elapsedSeconds"] = max(0.0, time.monotonic() - started)
    return progress


def local_path(root, relative):
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise FileNotFoundError(relative)
    return path


def fallback_thumbnail(path):
    # Legacy jobs can lack the .webp sidecar. Never serve the full original
    # to a scrolling grid. The phone caches this small response normally.
    with Image.open(path, formats=("PNG", "JPEG", "WEBP")) as photo, BytesIO() as out:
        photo.thumbnail((480, 480), Image.Resampling.LANCZOS)
        photo.save(out, "WEBP", quality=85)
        return out.getvalue()


def thumbnail_file(root, path, limit):
    directory = root
    for part in path.relative_to(root).parts[:-1]:
        directory /= part
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            return False
    info = path.lstat()
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= limit
            and not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def library_thumbnails(root, database, entries):
    # Reserve every length field first. Once the response fills, keep the remaining slots empty.
    budget = 4 * 1024 * 1024 - 4 * len(entries)
    result = bytearray()
    projects, versions = {}, {}
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        for project, asset_id, version, index in entries:
            start = len(result)
            result.extend(b"\0" * 4)
            if not budget:
                continue
            try:
                if project not in projects:
                    projects[project] = db.execute("SELECT 1 FROM projects WHERE id=? AND NOT EXISTS "
                                                   "(SELECT 1 FROM preferences WHERE name='hidden:' || projects.id)", (project,)).fetchone()
                if not projects[project]:
                    continue
                if asset_id:
                    folder = root / "input" / project / asset_id
                    if not thumbnail_file(root, folder / "asset.json", 65536):
                        continue
                    asset = get_asset(root, project, asset_id)
                    if (asset["kind"] != "image" or asset["thumb"] != f"{project}/{asset_id}/thumb.webp"
                            or asset["thumb"] in (asset["filename"], asset["preview"])):
                        continue
                    path = folder / "thumb.webp"
                else:
                    key = project, version
                    if key not in versions:
                        row = db.execute("SELECT results FROM jobs WHERE project=? AND id=?", key).fetchone()
                        versions[key] = indexed_results(json.loads(row[0])) if row else {}
                    filename = versions[key][int(index)]["filename"]
                    relative = output_relative_path(project, version, filename)
                    if (not relative or relative.as_posix() != filename or os.path.isreserved(relative.name)
                            or relative.suffix.lower() not in (".png", ".jpg", ".jpeg")):
                        continue
                    path = root / "output" / relative.with_suffix(".webp")
                if not thumbnail_file(root, path, 256 * 1024):
                    continue
                with path.open("rb") as stream:
                    data = stream.read(256 * 1024 + 1)
                if len(data) > 256 * 1024:
                    continue
                with Image.open(BytesIO(data), formats=("WEBP",)) as image:
                    image.verify()
                if len(data) > budget:
                    budget = 0
                    continue
                result[start:] = len(data).to_bytes(4, "big")
                result.extend(data)
                budget -= len(data)
            except (OSError, KeyError, ValueError, TypeError, AttributeError, Image.DecompressionBombError):
                continue
    return bytes(result)


def cloud_thumbnails(drive, entries):
    # Same length-prefixed, ordered slots as library_thumbnails. Never substitute an original.
    budget = 4 * 1024 * 1024 - 4 * len(entries)
    result = bytearray()
    for data in drive.thumbnails([key for (key,) in entries]):
        if len(data) > budget:
            data = b""
            budget = 0
        result.extend(len(data).to_bytes(4, "big"))
        result.extend(data)
        budget -= len(data)
    return bytes(result)


class Sensors:
    def __init__(self, install_root):
        self.cpu = self.gpu = None
        self.snapshot = {}
        sys.path.insert(0, str(install_root / "ComfyUI/tools"))
        try:
            from gpu_monitor_sensors import WindowsCpu
            self.cpu = WindowsCpu()
        except (ImportError, OSError, RuntimeError):
            LOG.info("Windows CPU temperature counter unavailable")
        try:
            from gpu_power import Nvml
            self.gpu = Nvml()
        except (ImportError, OSError, RuntimeError):
            LOG.info("NVML sensor unavailable")
        finally:
            sys.path.pop(0)

    def sample(self):
        ram = psutil.virtual_memory()
        data = {"cpu": None, "gpu": None, "cpuSource": None, "ram": round(ram.available / PSI_GIB, 1),
                "ramTotal": round(ram.total / PSI_GIB, 1), "vram": None, "vramTotal": None}
        if self.cpu:
            try:
                cpu = self.cpu.sample()
                temperature = cpu["cpu_temperature_c"]
                data.update(cpu=round(temperature, 1) if temperature is not None else None,
                            cpuSource=cpu["cpu_temperature_source"])
            except (OSError, RuntimeError):
                pass
        if self.gpu:
            try:
                data["gpu"] = self.gpu.uint("nvmlDeviceGetTemperature", 0)
                memory = (ctypes.c_ulonglong * 3)()
                self.gpu.check(self.gpu.lib.nvmlDeviceGetMemoryInfo(self.gpu.handle, ctypes.byref(memory)))
                data.update(vram=round(memory[1] / PSI_GIB, 2), vramTotal=round(memory[0] / PSI_GIB, 2))
            except (OSError, RuntimeError):
                pass
        self.snapshot = data

    async def loop(self):
        while True:
            sample = asyncio.create_task(asyncio.to_thread(self.sample))
            try:
                await asyncio.shield(sample)
            except asyncio.CancelledError:
                await sample
                raise
            await asyncio.sleep(2)

    def close(self):
        if self.cpu:
            self.cpu.close()
        if self.gpu:
            self.gpu.lib.nvmlShutdown()


class Studio:
    phone_album = None
    queue_paused = False
    queue_updating = False
    update_request = None

    def __init__(self, root, options, app_root=ROOT):
        password = os.environ.get("LOCALAI_WEB_PASSWORD")
        if not password:
            raise RuntimeError("请先配置 local.AI 的登录密码。")
        self.root = root
        self.app_root = app_root
        self.state = root / "state"
        self.state.mkdir(exist_ok=True)
        self.options = options
        self.store = self.sensor = self.engine = None
        self.active_job = None
        self.pending_jobs = []
        self.control = WorkbenchControl(self) if getattr(options, "standby", False) else None
        self.addresses = ["127.0.0.1"]
        self.hosts = {f"{host}:{options.port}" for host in [*self.addresses, "localhost"]}
        key = self.state / "session.key"
        if not key.is_file():
            key.write_bytes(secrets.token_bytes(32))
        self.password_hash = hashlib.sha256(password.encode()).digest()
        self.secret = hmac.digest(key.read_bytes(), self.password_hash, "sha256")
        self.login_attempts = defaultdict(deque)
        self.media_slots = asyncio.Semaphore(2)
        self.uploads = defaultdict(int)
        self.android_share_locks = WeakValueDictionary()
        if self.control is None:
            self.open_workspace()
            self.sensor = self.make_sensor()

    @staticmethod
    def make_sensor():
        return Sensors(INSTALL_ROOT)

    @cached_property
    def album(self):
        return LibraryIndex()

    @cached_property
    def cloud(self):
        from cloud_drive import CloudDrive
        return CloudDrive(self.state)

    @cached_property
    def cloud_import_locks(self):
        return WeakValueDictionary()

    def open_workspace(self):
        self.album = LibraryIndex()
        root = self.root
        for name in ("input", "output"):
            (root / name).mkdir(exist_ok=True)
        self.store = Workspace(self.state / "studio.sqlite")
        self.deletions = FileDeletions(root, self.store)
        self.deletions.recover()
        self.project_copies = ProjectCopies(root, self.store)
        self.project_copies.recover()
        self.engine = Inference(root, self.options.worker_port, install_root=INSTALL_ROOT,
                                retention_seconds=self.store.model_retention())
        self.jobs_available = asyncio.Event()
        self.queue_paused = self.store.queue_paused()
        self.restore_queue()
        self.preview_generation_checked = 0
        self.preview_generation_busy = False
        self.previews = HeicPreviews(root, self.generation_busy_for_previews)

    def restore_queue(self):
        restored = []
        for item in self.store.handoff_jobs():
            snapshot = item["snapshot"]
            try:
                job = generation_payload(self.root, item["project"], snapshot["document"])
            except (OSError, ValueError, KeyError, TypeError):
                # A missing reference must not lock the user out of every project.
                self.transition_job(item["id"], "error", {"message": "无法恢复排队任务，请检查参考图和参数。"})
                continue
            job.update(id=item["id"], prompt=snapshot["prompt"])
            prepare_queued(job, snapshot, item.get("_promptEdits", {}))
            if "variantSeeds" in snapshot:
                job["variantSeeds"] = snapshot["variantSeeds"]
            restored.append(job)
        self.pending_jobs = restored

    def start_workers(self):
        with self.store.db:
            self.store.clear_handoff()
        return [asyncio.create_task(self.worker()), asyncio.create_task(self.sensor.loop()),
                asyncio.create_task(self.previews.run())]

    def signature(self, value):
        return hmac.digest(self.secret, value.encode("ascii"), "sha256").hex()

    def signed_in(self, request):
        try:
            expires, nonce, signature = request.cookies.get(COOKIE, "").split(".")
            return int(expires) > time.time() and hmac.compare_digest(signature, self.signature(f"{expires}.{nonce}"))
        except (ValueError, UnicodeError):
            return False

    def issue_session(self, request, response):
        value = f"{int(time.time()) + SESSION_AGE}.{secrets.token_hex(16)}"
        response.set_cookie(COOKIE, f"{value}.{self.signature(value)}", max_age=SESSION_AGE,
                            httponly=True, secure=request.secure, samesite="Strict", path="/")

    async def session_status(self, request):
        signed = self.signed_in(request)
        response = json_response({"signedIn": signed})
        # Refresh on startup only, not on parallel image requests. This keeps
        # the same cache partition and control token during normal browsing.
        if signed and request.secure and request.method == "GET":
            expires = int(request.cookies[COOKIE].split(".", 1)[0])
            if expires - time.time() <= SESSION_RENEW:
                self.issue_session(request, response)
        return response

    async def login(self, request):
        address = request.remote
        now = time.monotonic()
        for key, values in list(self.login_attempts.items()):
            while values and values[0] < now - 60:
                values.popleft()
            if not values:
                self.login_attempts.pop(key)
        recent = self.login_attempts[address]
        if len(recent) >= 6:
            return json_response({"error": "尝试过于频繁，请稍后再试。"}, 429)
        password = (await request.json()).get("password", "")
        if not isinstance(password, str) or not hmac.compare_digest(hashlib.sha256(password.encode()).digest(), self.password_hash):
            recent.append(now)
            return json_response({"error": "密码有误。"}, 401)
        self.login_attempts.pop(address, None)
        if self.phone_album:
            await self.phone_album.logout(request)
        response = json_response({"ok": True})
        self.issue_session(request, response)
        return response

    async def logout(self, request):
        if self.phone_album:
            await self.phone_album.logout(request)
        response = json_response({"ok": True})
        response.set_cookie(COOKIE, "", path="/", max_age=0, secure=request.secure, httponly=True, samesite="Strict")
        return response

    @web.middleware
    async def protect(self, request, handler):
        try:
            if request.host not in self.hosts:
                return json_response({"error": "请使用 local.AI 的服务器地址。"}, 403)
            origin = request.headers.get("Origin")
            if request.method not in ("GET", "HEAD") and origin and origin != f"{request.scheme}://{request.host}":
                return json_response({"error": "跨站请求已拒绝。"}, 403)
            path = request.path
            if path.startswith("/_android/phone/"):
                if not self.phone_album or not self.phone_album.local_request(request):
                    raise web.HTTPNotFound()
            public = path in ("/", "/healthz", "/api/session", "/api/login") or path.startswith("/assets/")
            if not public and not self.signed_in(request):
                return json_response({"error": "请先登录。"}, 401)
            if self.control and not public and path not in ("/api/logout", "/api/service"):
                response = await self.control.dispatch(request, handler)
            else:
                response = await handler(request)
        except web.HTTPException as error:
            response = json_response({"error": error.text or error.reason}, error.status)
        except (FileNotFoundError, KeyError):
            response = json_response({"error": "项目或文件未找到。"}, 404)
        except (ValueError, TypeError, AttributeError) as error:
            response = json_response({"error": str(error)}, 400)
        except Exception:
            LOG.exception("Request failed")
            response = json_response({"error": "本地服务发生错误。"}, 500)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
            "media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        if request.path.startswith("/_android/phone/"):
            response.headers["Cache-Control"] = "private, no-store"
            response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        elif request.path.startswith("/api/recycle-bin"):
            response.headers["Cache-Control"] = "private, no-store"
        elif request.path.startswith("/api/") or request.path == "/":
            response.headers["Cache-Control"] = "no-store"
        return response

    @staticmethod
    def media_route(project, asset):
        base = f"/api/projects/{project}/assets/{asset['id']}"
        item = {key: asset[key] for key in ("id", "kind", "name", "width", "height", "created")} | {
            "url": base + "/image", "thumb": base + "/thumb",
        }
        if asset["kind"] == "image":
            item["heicUrl"] = base + "/heic"
            item["deleteUrl"] = item["url"]
            item.update(cloud_preview_fields(project, asset))
        return item

    def public_job(self, job, *, include_primary=True):
        project, key = job["project"], job["id"]
        model = job.get("model") or job.get("snapshot", {}).get("document", {}).get("settings", {}).get("model")
        primary = primary_metadata(project, job["snapshot"].get("document")) if include_primary and "snapshot" in job else {}
        if job["results"] and (asset_id := primary.get("primaryAsset")):
            with suppress(KeyError, ValueError, OSError):
                preview = cloud_preview_fields(project, get_asset(self.root, project, asset_id))
                if preview:
                    primary["primaryPreviewUrl"] = preview["previewUrl"]
        media = []
        for index, output in indexed_results(job["results"]).items():
            base = f"/api/projects/{project}/versions/{key}/outputs/{index}"
            item = {field: output[field] for field in ("seed", "height", "width")}
            if "generatedAt" in output:
                item["generatedAt"] = output["generatedAt"]
            media.append(item | primary | {"name": f"图像 {index + 1} · {output['seed']}", "model": model,
                                 "url": base, "thumb": base + "/thumb", "heicUrl": base + "/heic",
                                 "downloadUrl": base + "/download", "deleteUrl": base, "index": index})
        live = {}
        if job["state"] in ("queued", "running", "stopping"):
            ids = job.get("inputIds")
            live["inputIds"] = json.loads(ids) if ids else job.get("snapshot", {}).get("inputIds", [])
        return live | {field: job[field] for field in ("id", "created", "state", "name", "tags")} | {
            "progress": self.public_progress(job), "outputs": media,
        }

    def public_progress(self, job):
        progress = dict(job["progress"])
        task_deadline = progress.pop("etaDeadline", None)
        sample_deadline = progress.pop("sampleEtaDeadline", None)
        if progress.pop("etaScope", None) == "sample":
            sample_deadline, task_deadline = task_deadline, None
        if job["state"] in ("running", "stopping") and (active := self.active_job) and active[0] == job["id"]:
            progress = timed_progress(active[2], **progress)
        if job["state"] == "running":
            now = time.monotonic()
            if sample_deadline is not None:
                progress["sampleEtaSeconds"] = max(0, sample_deadline - now)
            # Older clients display one estimate, preferring the whole job.
            if task_deadline is not None:
                progress["etaSeconds"] = progress["taskEtaSeconds"] = max(0, task_deadline - now)
            elif sample_deadline is not None:
                progress.update(etaSeconds=progress["sampleEtaSeconds"], etaScope="sample")
        return progress

    def project_snapshot(self, project):
        assets = list_assets(self.root, project)
        return [self.media_route(project, asset) for asset in assets]

    def selected_assets(self, project, asset_ids, *, newest_first=False):
        assets = []
        for key in sorted(set(asset_ids)):
            try:
                asset = get_asset(self.root, project, key)
                assets.append((asset.get("created", ""), self.media_route(project, asset)))
            except (KeyError, ValueError, OSError):
                continue
        if newest_first:
            assets.sort(key=lambda pair: pair[0], reverse=True)
        return [route for _, route in assets]

    async def projects(self, request):
        if request.method == "POST":
            project = self.store.create_project((await request.json())["name"])
            self.album.invalidate(project=project["id"])
            return json_response(project, 201)
        return json_response({"projects": self.store.projects(), "projectsRevision": self.album.projects_revision,
                              "branchEditing": True})

    async def archive(self, request):
        return json_response({"projects": self.store.projects(hidden=True)})

    async def visibility(self, request):
        project = identifier(request.match_info["project"])
        data = await request.json()
        if not isinstance(data, dict) or set(data) != {"hidden"} or type(data["hidden"]) is not bool:
            raise ValueError("请选择隐藏或恢复显示。")
        async with self.deletions.bin.lock:
            self.store.set_hidden(project, data["hidden"])
            self.album.invalidate()
        return json_response({"ok": True, "project": project, "hidden": data["hidden"]})

    def submitted_document(self, project, data):
        document = validate_document(self.root, project, data)
        parent = document.get("branch", {}).get("parent")
        if parent:
            # The source can disappear while an editor is open. Its imported
            # image remains an ordinary usable primary in this project.
            try:
                results = self.store.job(project, parent["version"], results_only=True)["results"]
            except KeyError:
                results = []
            if parent["index"] not in indexed_results(results):
                document["branch"]["parent"] = None
        return document

    async def project(self, request):
        project = request.match_info["project"]
        if request.method == "DELETE":
            if self.store.hidden(project):
                raise web.HTTPConflict(text="请先在 Archive 恢复显示。")
            async with self.previews.archiving(project):
                record = self.store.project(project)
                self.require_idle_for_delete(project)
                records = self.store.project_archive_records(project, record)
                paths = [f"input/{project}", f"output/{project}"]
                with self.deletions.stage(project, None, paths, records) as (folder, manifest):
                    self.store.delete_project(project, manifest)
                return self.finish_deletion(folder)
        if request.method == "PUT":
            data = await request.json()
            record = self.store.project(project)
            if data["revision"] != record["revision"]:
                raise web.HTTPConflict(text=STALE_PROJECT)
            document = self.submitted_document(project, data["document"])
            saved = self.store.save_project(project, data["revision"], document)
            if saved is None:
                raise web.HTTPConflict(text=STALE_PROJECT)
            return json_response(saved)
        record = self.store.project(project)
        assets = await asyncio.to_thread(self.project_snapshot, project)
        return json_response(record | {"assets": assets, "branchEditing": True})

    async def copy_project(self, request):
        source = request.match_info["project"]
        data = await request.json() if request.can_read_body else {}
        record = self.store.project(source)
        if "revision" in data and number(data["revision"], 0, (1 << 63) - 1) != record["revision"]:
            raise web.HTTPConflict(text=STALE_PROJECT)
        if self.uploads.get(source):
            raise web.HTTPConflict(text="此项目正在上传或复制，请稍后再试。")
        version = self.get_version(source, data["fromVersion"]) if "fromVersion" in data else None
        suffix = "（分支）" if version else "（副本）"
        name = text(data.get("name", record["name"][:80 - len(suffix)] + suffix), 80).strip()
        if not name:
            raise ValueError("请输入项目名称。")
        project = uuid4().hex
        document, assets, jobs = self.project_copies.select(record, data, version=version)
        if not data.get("includeReferences", True):
            for job in jobs:
                job["snapshot"].pop("primaryOrigin", None)
        with self.track_upload(source):
            async with self.media_slots:
                task = asyncio.create_task(asyncio.to_thread(
                    self.project_copies.stage, source, project, assets, jobs,
                    branch_document=document if version else None))
                try:
                    copies, versions = await asyncio.shield(task)
                    with self.project_copies.publish(project):
                        self.store.project_copy_records(project, name, remap_branch(document, versions), copies)
                    self.album.invalidate()
                except (FileNotFoundError, KeyError) as exc:
                    if version:
                        raise web.HTTPConflict(text="参考图、蒙版或历史文件缺失，无法创建完整分支。") from exc
                    raise
                except asyncio.CancelledError:
                    with suppress(Exception):
                        await asyncio.shield(task)
                    raise
                finally:
                    if self.project_copies.can_clean(project):
                        await asyncio.to_thread(self.project_copies.clean, project)
        return json_response(self.store.project(project), 201)

    async def assets(self, request):
        project = request.match_info["project"]
        self.store.project(project)
        if request.method == "POST":
            with self.track_upload(project):
                async with self.media_slots:
                    assets = await upload_assets(request, self.root, project)
            images = [asset["id"] for asset in assets if asset["kind"] == "image"]
            if images:
                self.album.invalidate(project=project, assets=images)
            for asset in assets:
                if asset["kind"] == "image":
                    self.previews.enqueue(asset_media(self.previews.root, asset))
            return json_response({"assets": [self.media_route(project, asset) for asset in assets]}, 201)
        return json_response({"assets": await asyncio.to_thread(self.project_snapshot, project)})

    async def library(self, request):
        trace_all = request.query.get("traceAll") == "1" and "sourceProject" in request.query and "before" not in request.query
        async with self.media_slots:
            page = await asyncio.to_thread(library_page, self.root, self.state / "studio.sqlite",
                                           request.query.get("before"), request.query.get("kind", "all"),
                                           request.query.get("project"), request.query.get("limit"),
                                           request.query.get("sourceProject"), request.query.get("primaryAsset"),
                                           grouped=request.query.get("grouped") == "1",
                                           pending=request.query.get("pending") == "1",
                                           queued=request.query.get("queued") == "1",
                                           trace_all=trace_all,
                                           sort=request.query.get("sort"))
        if trace_all:
            return await asyncio.to_thread(index_response, page, request.headers.get("Accept-Encoding", ""))
        return json_response(page)

    async def library_index(self, request):
        payload = await self.album.read(self.root, self.state / "studio.sqlite",
                                        request.query.get("revision"), self.media_slots)
        if payload.get("unchanged"):
            return json_response(payload)
        return await asyncio.to_thread(index_response, payload, request.headers.get("Accept-Encoding", ""))

    async def reference_usage(self, request):
        project = identifier(request.match_info["project"])
        async with self.media_slots:
            latest = await asyncio.to_thread(reference_times, self.state / "studio.sqlite", project)
        return json_response({"lastUsed": latest})

    async def branches(self, request):
        project = identifier(request.match_info["project"])
        if not self.store.exists(project, None) or self.store.hidden(project):
            raise web.HTTPNotFound()
        async with self.media_slots:
            payload = await asyncio.to_thread(branch_index, self.root, self.state / "studio.sqlite",
                                              project, self.public_job)
        return await asyncio.to_thread(index_response, payload, request.headers.get("Accept-Encoding", ""))

    async def reference_prompts(self, request):
        project = identifier(request.match_info["project"])
        if not self.store.exists(project, None) or self.store.hidden(project):
            raise web.HTTPNotFound()
        async with self.media_slots:
            rows = await asyncio.to_thread(prompt_bindings, self.state / "studio.sqlite", project)
        return json_response({"bindings": rows})

    @staticmethod
    async def thumbnail_entries(request, pattern):
        if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 8192:
            raise web.HTTPBadRequest(text="缩略图请求格式无效。")
        data = await request.json()
        paths = data.get("paths") if isinstance(data, dict) else None
        if not isinstance(paths, list) or not 1 <= len(paths) <= 32:
            raise web.HTTPBadRequest(text="每次请选择 1 至 32 张缩略图。")
        entries = []
        for path in paths:
            match = isinstance(path, str) and pattern.fullmatch(path)
            if not match:
                raise web.HTTPBadRequest(text="缩略图路径无效。")
            entries.append(match.groups())
        return entries

    async def library_thumbs(self, request):
        entries = await self.thumbnail_entries(request, THUMB_PATH)
        async with self.media_slots:
            body = await asyncio.to_thread(library_thumbnails, self.root, self.state / "studio.sqlite", entries)
        return web.Response(body=body, content_type="application/octet-stream")

    async def cloud_index(self, request):
        async with self.media_slots:
            payload = await asyncio.to_thread(self.cloud.index, request.query.get("revision"))
            return await asyncio.to_thread(index_response, payload, request.headers.get("Accept-Encoding", ""))

    async def cloud_thumbs(self, request):
        entries = await self.thumbnail_entries(request, CLOUD_THUMB_PATH)
        async with self.media_slots:
            body = await asyncio.to_thread(cloud_thumbnails, self.cloud, entries)
        return web.Response(body=body, content_type="application/octet-stream")

    @cached_property
    def cloud_preview_slot(self):
        return asyncio.Lock()

    async def cloud_preview(self, request):
        from cloud_preview import preview
        key = identifier(request.match_info["id"])
        return await self.render_cloud_preview(preview, self.cloud, key)

    async def render_cloud_preview(self, render, *args):
        async with self.cloud_preview_slot, self.media_slots:
            task = asyncio.create_task(asyncio.to_thread(render, *args))
            try:
                data = await asyncio.shield(task)
            except asyncio.CancelledError:
                # Keep the decode slot until the worker releases its pixels.
                with suppress(Exception):
                    await task
                raise
        return web.Response(body=data, content_type="image/jpeg")

    async def imported_camera_file(self, request):
        # Keep downloads, edits and deletion scoped to the project. A missing
        # cloud drive must never prevent access to an already imported image.
        from cloud_preview import cached_preview
        project, asset_id, source = (identifier(request.match_info[name]) for name in ("project", "asset", "source"))
        if not self.store.exists(project, None) or self.store.hidden(project):
            raise web.HTTPNotFound()
        asset = await asyncio.to_thread(get_asset, self.root, project, asset_id)
        if asset.get("kind") != "image" or asset.get("cloudId") != source:
            raise web.HTTPNotFound()
        # Resolve the trusted workspace prefix once. Windows may hand the
        # launcher an 8.3 alias even though the asset itself is a regular file.
        folder = self.root.resolve() / "input" / project / asset_id
        kind = request.match_info["kind"]
        path = folder / ("thumb.webp" if kind == "thumb" else "original.jpg")
        if path.resolve() != path or not path.is_file():
            raise web.HTTPNotFound()
        if kind == "preview":
            return await self.render_cloud_preview(cached_preview, self.cloud, source, lambda: path.open("rb"))
        # A normal FileResponse may select an unrelated .gz or .br sibling.
        stream = path.open("rb")
        return web.Response(body=stream, content_type="image/webp" if kind == "thumb" else "image/jpeg")

    async def open_cloud_original(self, key):
        task = asyncio.create_task(asyncio.to_thread(self.cloud.open_original, key))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            with suppress(Exception):
                (await task).close()
            raise

    async def cloud_file(self, request):
        key = identifier(request.match_info["id"])
        async with self.media_slots:
            if request.match_info["kind"] == "thumb":
                data = await asyncio.to_thread(self.cloud.thumbnail, key)
                return web.Response(body=data, content_type="image/jpeg" if data.startswith(b"\xff\xd8\xff") else "image/webp")
            # Stream the validated handle. FileResponse would reopen the path and
            # could select an unindexed .gz or .br sibling based on Accept-Encoding.
            original = await self.open_cloud_original(key)
            headers = {"Content-Disposition": f'inline; filename="{key}.jpg"'}
            if request.method == "HEAD":
                with original:
                    headers["Content-Length"] = str(os.fstat(original.fileno()).st_size)
                return web.Response(headers=headers, content_type="image/jpeg")
            return web.Response(body=original, headers=headers, content_type="image/jpeg")

    async def cloud_import(self, request):
        project = identifier(request.match_info["project"])
        if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 1024:
            raise web.HTTPBadRequest(text="云盘导入请求格式无效。")
        data = await request.json()
        if not isinstance(data, dict) or set(data) != {"id", "importId"}:
            raise web.HTTPBadRequest(text="请选择一张云盘图片。")
        key, token = identifier(data["id"]), identifier(data["importId"])
        if not self.store.exists(project, None) or self.store.hidden(project):
            raise web.HTTPNotFound()
        # Publish the receipt with the asset in one directory rename. A retry
        # survives a lost response or workspace restart without re-reading the drive.
        asset_id = hashlib.sha256(f"cloud:{project}:{token}".encode()).hexdigest()[:32]
        lock = self.cloud_import_locks.setdefault(asset_id, asyncio.Lock())
        with self.track_upload(project):
            async with lock, self.media_slots:
                try:
                    asset = await asyncio.to_thread(get_asset, self.root, project, asset_id)
                except KeyError:
                    pass
                else:
                    if asset.get("cloudId") != key or asset.get("kind") != "image":
                        raise web.HTTPConflict(text="此导入编号已用于其他图片。")
                    return json_response({"asset": self.media_route(project, asset)})
                # A delayed retry must not recreate an input over its recycle-bin restore target.
                if self.store.db.execute("SELECT 1 FROM recycled_records WHERE project=? AND instr(records,?) LIMIT 1",
                                         (project, f'"{asset_id}"')).fetchone():
                    raise web.HTTPConflict(text="此参考图已移至回收站，请重新选择。")
                with await self.open_cloud_original(key) as original:
                    asset = await copy_image_asset(self.root, project, original, Path(original.name).name,
                                                   asset_id=asset_id, cloud_id=key)
        return self.imported_asset(project, asset)

    async def library_import(self, request):
        destination = identifier(request.match_info["project"])
        data = await request.json()
        project = identifier(data["project"])
        kind = data["kind"]
        if kind not in ("input", "output"):
            raise ValueError("请选择一张素材库图片。")
        if not self.store.exists(project, None) or not self.store.exists(destination, None):
            raise web.HTTPNotFound()
        origin = cloud_id = None
        with self.track_upload(project), self.track_upload(destination):
            if kind == "input":
                asset = get_asset(self.root, project, identifier(data["assetId"]))
                if asset["kind"] != "image":
                    raise ValueError("请选择一张图片作为参考图。")
                source = local_path(self.root / "input", asset["preview"])
                if project == destination:
                    return json_response({"asset": self.media_route(destination, asset)})
                origin = asset.get("originAsset", asset["id"])
                seed = source_seed(asset)
                source, name = original_image_path(source), asset["name"]
                if source.name == "original.jpg":
                    cloud_id = asset.get("cloudId")
            else:
                version, index = identifier(data["version"]), data["index"]
                rows = indexed_results(self.store.job(project, version, results_only=True)["results"])
                if type(index) is not int or index not in rows:
                    raise web.HTTPNotFound()
                result = rows[index]
                output = self.root / "output"
                filename = output_relative_path(project, version, result["filename"])
                if filename is None:
                    raise web.HTTPNotFound()
                source = local_path(output, filename)
                if not source.is_relative_to((output / project / version).resolve()):
                    raise web.HTTPNotFound()
                name = f"图像 {index + 1} · {result['seed']}.png"
                seed = result.get("sourceSeed", result["seed"])
            async with self.media_slots:
                asset = await copy_image_asset(self.root, destination, source, name, origin_asset=origin,
                                               seed=seed, cloud_id=cloud_id)
        return self.imported_asset(destination, asset)

    def imported_asset(self, destination, asset):
        self.album.invalidate(project=destination, assets=[asset["id"]])
        # Cloud JPEGs already have their own display derivative. Legacy
        # clients can still explicitly request HEIC through asset_file.
        if not asset.get("cloudId"):
            self.previews.enqueue(asset_media(self.previews.root, asset))
        return json_response({"asset": self.media_route(destination, asset)}, 201)

    @contextmanager
    def track_upload(self, project):
        self.uploads[project] += 1
        try:
            yield
        finally:
            self.uploads[project] -= 1
            if self.uploads[project] == 0:
                del self.uploads[project]

    async def android_share(self, request):
        project = request.match_info["project"]
        batch = identifier(request.match_info["batch"])
        item = int(request.match_info["item"])
        expected = request.query.get("revision", "")
        if not (expected.isascii() and expected.isdecimal() and len(expected) <= 19):
            raise web.HTTPBadRequest(text="无效的项目修订号。")
        revision = int(expected)
        self.store.project(project)

        key = (project, batch, item)
        lock = self.android_share_locks.get(key)
        if lock is None:
            self.android_share_locks[key] = lock = asyncio.Lock()
        with self.track_upload(project):
            async with lock, self.media_slots:
                record = self.store.project(project)
                if record["revision"] != revision:
                    raise web.HTTPConflict(text=STALE_PROJECT)
                receipt = self.store.android_share(project, batch, item)
                groups = record["document"]["groups"]
                if receipt is not None:
                    group = next((group for group in groups if group["id"] == receipt["group_id"]), None)
                    try:
                        asset = self.media_route(project, get_asset(self.root, project, receipt["asset_id"]))
                    except KeyError:
                        asset = None
                    return json_response({"group": group, "asset": asset, "revision": revision, "created": False})
                async with receive_assets(request, self.root, project, single_image=True) as (asset,):
                    group = self.store.append_android_share(record, batch, item, asset["id"])
                    if group is None:
                        raise web.HTTPConflict(text=STALE_PROJECT)
                self.album.invalidate(project=project, assets=[asset["id"]])
                self.previews.enqueue(asset_media(self.previews.root, asset))
                return json_response({
                    "group": group, "asset": self.media_route(project, asset), "revision": revision + 1,
                    "created": True,
                }, 201)

    async def asset_file(self, request):
        project, key, kind = (request.match_info[name] for name in ("project", "asset", "kind"))
        asset = get_asset(self.root, project, key)
        if kind == "heic":
            if asset["kind"] != "image" or not self.store.exists(project, None):
                raise web.HTTPNotFound()
            return self.heic_response(asset_media(self.previews.root, asset))
        return web.FileResponse(local_path(self.root / "input", asset["thumb" if kind == "thumb" else "preview"]))

    def heic_response(self, media):
        status, path, _ = media.inspect()
        if status == "pending":
            self.previews.enqueue(media)
        if path is None:
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Content-Type": "image/heic"})

    async def jobs(self, request):
        project = request.match_info["project"]
        if request.method == "POST":
            data = await request.json()
            self.store.project(project)
            if len(self.pending_jobs) >= MAX_QUEUED_JOBS:
                return json_response({"error": "等待队列已满，请等一组任务完成。"}, 409)
            document = self.submitted_document(project, data["document"])
            job = generation_payload(self.root, project, document)
            snapshot = {"document": document, "prompt": job["prompt"], "inputIds": version_input_ids(document),
                        "variantSeeds": job["variantSeeds"]}
            if "singleImage" in data:
                if type(data["singleImage"]) is not bool:
                    raise web.HTTPBadRequest(text="单图模式标记无效。")
                snapshot["singleImage"] = data["singleImage"]
            primary = primary_asset(document)
            if primary:
                origin = get_asset(self.root, project, primary).get("originAsset")
                if origin:
                    snapshot["primaryOrigin"] = identifier(origin)
            self.store.add_job(job, snapshot)
            self.album.invalidate(version=job["id"])
            position = len(self.pending_jobs)
            prepare_queued(job, snapshot, {})
            self.pending_jobs.append(job)
            if not self.queue_paused and not self.queue_updating:
                self.jobs_available.set()
            return json_response(self.public_job(self.store.job(project, job["id"])) | {"queuePosition": position}, 202)
        if not self.store.exists(identifier(project), None):
            raise KeyError(project)
        limit = 1 if request.query.get("latest") == "1" else -1
        board = request.query.get("board") == "1"
        return json_response({"jobs": self.project_jobs(project, limit, board=board)} |
                             (self.queue_state() if board else {}))

    def queue_state(self):
        return {"queuePaused": self.queue_paused, "queueUpdating": self.queue_updating,
                "queuedCount": len(self.pending_jobs)}

    async def queue_control(self, request):
        data = await request.json()
        if not isinstance(data, dict) or set(data) != {"paused"} or type(data["paused"]) is not bool:
            raise web.HTTPBadRequest(text="请选择暂停或继续队列。")
        paused = data["paused"]
        if self.queue_paused != paused:
            self.store.set_queue_paused(paused)
            self.queue_paused = paused
        if not paused:
            self.jobs_available.set()
        return json_response(self.queue_state())

    def prompt_actions(self, project, positions):
        # At most 16 pending jobs. Cache only action labels and opaque tokens.
        # Reordering and progress ticks do not require re-comparing any text.
        tokens = {key: self.pending_jobs[i]["editToken"] for key, i in positions.items()}
        previous = getattr(self, "_prompt_actions", None)
        known = previous[1] if previous and previous[0] == (project, tokens) else None
        revision, prompts = self.store.project_prompts(project, known)
        if revision == known:
            return previous[2]
        draft = {m["id"]: prompt_content(m) for m in prompts}
        actions = {}
        for key, i in positions.items():
            modules, edits = self.pending_jobs[i]["_queuePrompts"]
            action = None
            if edits.get("aligned"):
                action = "undo"
            elif next(prompt_changes(modules, edits, draft), None):
                action = "align"
            actions[key] = {"editToken": tokens[key], "promptAction": action, "promptRevision": revision}
        self._prompt_actions = ((project, tokens), revision, actions)
        return actions

    def project_jobs(self, project, limit=-1, *, board=False):
        positions = {job["id"]: index for index, job in enumerate(self.pending_jobs) if job["project_id"] == project}
        actions = self.prompt_actions(project, positions) if board and positions else {}
        ids = list(positions) if board else None
        if board and self.active_job:
            ids.append(self.active_job[0])
        return [self.public_job(job) | ({"queuePosition": positions[job["id"]]} | actions.get(job["id"], {})
                                       if job["state"] == "queued" and job["id"] in positions else {})
                for job in self.store.jobs(project, limit, board_ids=ids)]

    async def reorder_jobs(self, request):
        project = request.match_info["project"]
        data = await request.json()
        if not self.store.exists(identifier(project), None):
            raise KeyError(project)
        before, order = data.get("before"), data.get("order")
        if not all(isinstance(ids, list) and len(ids) <= MAX_QUEUED_JOBS for ids in (before, order)):
            raise web.HTTPBadRequest(text="请输入原队列和调整后的队列。")
        before = [identifier(key) for key in before]
        order = [identifier(key) for key in order]
        if len(set(before)) != len(before) or len(order) != len(before) or set(order) != set(before):
            raise web.HTTPBadRequest(text="排序须包含原队列中的每项任务各一次。")
        project_jobs = {job["id"]: job for job in self.pending_jobs if job["project_id"] == project}
        if list(project_jobs) != before:
            raise web.HTTPConflict(text="排队任务已变化，请按新的队列顺序重新调整。")
        # Replace only this project's slots in the shared queue.
        reordered = iter(project_jobs[key] for key in order)
        self.pending_jobs = [next(reordered) if job["project_id"] == project else job for job in self.pending_jobs]
        board = request.query.get("board") == "1"
        return json_response({"jobs": self.project_jobs(project, board=board)} |
                             (self.queue_state() if board else {}))

    async def stop_job(self, request):
        project, key = request.match_info["project"], request.match_info["job"]
        job = self.store.job(project, key)
        if job["state"] in ("queued", "running"):
            if self.active_job and self.active_job[0] == key:
                self.transition_job(key, "stopping", {"message": "正在停止生成"})
                self.active_job[1].cancel()
            else:
                self.transition_job(key, "cancelled", {"message": "已停止生成"})
                self.pending_jobs = [entry for entry in self.pending_jobs if entry["id"] != key]
            job = self.store.job(project, key)
        return json_response(self.public_job(job))

    def edit_queued_job(self, job, position, data):
        project, key = job["project"], job["id"]
        if position is None or job["state"] != "queued":
            raise web.HTTPConflict(text="任务已离开等待队列，无法修改。")
        if not isinstance(data, dict) or data.get("editToken") != self.pending_jobs[position]["editToken"]:
            raise web.HTTPConflict(text="任务已被修改，请重新打开后再编辑。")
        original = job["snapshot"]["document"]
        edits = job.get("_promptEdits", {})
        aligned = edits.get("aligned", [])
        document = data.get("document")
        if "promptAction" in data:
            action = data["promptAction"]
            if "document" in data or action not in ("align", "undo"):
                raise web.HTTPBadRequest(text="无效的提示词操作。")
            if bool(aligned) != (action == "undo"):
                raise web.HTTPConflict(text="对齐状态已变化，请重新确认。")
            if action == "align":
                revision, modules = self.store.project_prompts(project)
                if type(data.get("revision")) is not int or revision != data["revision"]:
                    raise web.HTTPConflict(text="项目已更新，请确认最新提示词后重试。")
                draft = {m["id"]: prompt_content(m) for m in modules}
                changes = dict(prompt_changes(original["prompts"], edits, draft))
                if not changes:
                    raise web.HTTPConflict(text="没有可对齐的提示词。")
                aligned = list(changes)
            else:
                changes = {k: edits["originals"][k] for k in aligned}
                aligned = []
            document = original | {"prompts": [m | changes.get(m["id"], {}) for m in original["prompts"]]}
            # Both documents were validated on save. Keep the exact submitted
            # refs and per-image seed plan without re-reading image metadata.
            replacement = self.pending_jobs[position] | {"prompt": generation_prompt(document)}
        else:
            if not isinstance(document, dict) or any(document.get(k) != original[k] for k in ("groups", "primary")):
                raise web.HTTPBadRequest(text="排队任务不能更改参考图、蒙版或参考组。")
            document = validate_document(self.root, project, document)
            # Queue editing cannot reparent an already submitted primary.
            document.pop("branch", None)
            if "branch" in original:
                document["branch"] = original["branch"]
            replacement = generation_payload(self.root, project, document)
            replacement["id"] = key
            if aligned:
                # Manual edits to a previously aligned module take ownership of
                # it. A later undo must not erase those independent edits.
                kept = {m["id"]: m for m in document["prompts"] if m["enabled"]}
                aligned = [m["id"] for m in original["prompts"]
                           if m["id"] in aligned and kept.get(m["id"]) == m]
        snapshot = job["snapshot"] | {"document": document, "prompt": replacement["prompt"],
                                      "inputIds": version_input_ids(document), "variantSeeds": replacement["variantSeeds"]}
        edits = prompt_edits(original["prompts"], document["prompts"], edits, aligned)
        if edits:
            snapshot["_promptEdits"] = edits
        prepare_queued(replacement, snapshot, edits)
        if not self.store.edit_queued_job(replacement, snapshot):
            raise web.HTTPConflict(text="任务已离开等待队列，无法修改。")
        if (any(original["settings"].get(k) != document["settings"].get(k) for k in ("count", "model", "ratio"))
                or submitted_inputs(job["snapshot"]) != submitted_inputs(snapshot)):
            self.album.invalidate(version=key)
        else:
            self.album.invalidate_cards(key)
        self.pending_jobs[position] = replacement
        return self.store.job(project, key)

    async def review_job(self, request):
        project, key = (request.match_info[name] for name in ("project", "job"))
        data = await request.json() if request.method == "PATCH" else None
        status_only = request.method == "GET" and request.query.get("status") == "1"
        # The worker, stop and reorder run on this loop. Do not await between
        # reading the current queue slot, committing SQLite and replacing the slot.
        job = self.store.job(project, key, status_only=status_only)
        position = next((i for i, entry in enumerate(self.pending_jobs)
                         if entry["project_id"] == project and entry["id"] == key), None)
        if status_only:
            token = self.pending_jobs[position]["editToken"] if position is not None and job["state"] == "queued" else None
            return json_response(job | {"progress": self.public_progress(job), "editToken": token})
        if request.method == "PATCH":
            job = self.edit_queued_job(job, position, data)
            if "promptAction" in data:
                return json_response({"jobs": self.project_jobs(project, board=True)} | self.queue_state())
        if job["state"] not in ("queued", "running", "stopping", "complete") and not job["results"]:
            raise web.HTTPNotFound(text="任务已结束，参数预览已关闭。")
        project_name = self.store.project_name(project)
        snapshot = job["snapshot"]
        public = self.public_job(job)
        if job["state"] == "queued" and position is not None:
            public.update(queuePosition=position, editToken=self.pending_jobs[position]["editToken"])
        assets = await asyncio.to_thread(self.selected_assets, project, document_asset_ids(snapshot["document"]))
        return json_response(public | snapshot | {"projectName": project_name, "assets": assets})

    async def gallery(self, request):
        projects = []
        pending = request.query.get("pending") == "1"
        revision = self.album.revision
        card_revision = self.album.card_revision
        changed = self.album.changed_cards(request.query.get("since")) if pending else None
        for record in self.store.projects():
            project = record["id"]
            versions = []
            jobs = self.store.versions(project, pending=pending, changed=changed)
            if changed is not None and not jobs:
                continue
            if jobs:
                inputs = [j["snapshot"].get("inputIds") if j["snapshot"].get("inputIds") is not None
                          else version_input_ids(j["snapshot"]["document"]) for j in jobs]
                required = {key for ids in inputs for key in ids}
                assets = {asset["id"]: asset for asset in await asyncio.to_thread(self.selected_assets, project, required)
                          if asset["kind"] == "image"}
                for job, ids in zip(jobs, inputs):
                    snapshot = job["snapshot"]
                    version = self.public_job(job, include_primary=False)
                    if pending:
                        # Completed jobs replace their live progress. Derive the
                        # label from the submission, without sending prompt text.
                        doc = snapshot["document"]
                        version.update(primary_metadata(project, doc))
                        primary = assets.get(version.get("primaryAsset"))
                        if primary and primary.get("previewUrl"):
                            version["primaryPreviewUrl"] = primary["previewUrl"]
                        version["taskName"] = self.store.task_name(doc)
                        version["outputRatio"] = doc.get("settings", {}).get("ratio")
                    versions.append(version | {"inputs": [assets[key] for key in ids if key in assets]})
            projects.append(record | {"versions": versions})
        if not pending:
            return json_response({"projects": projects})
        payload = {"projects": projects, "libraryRevision": revision, "galleryRevision": card_revision}
        if changed is not None:
            payload["changed"] = sorted(changed)
        return await asyncio.to_thread(index_response, payload, request.headers.get("Accept-Encoding", ""))

    async def version(self, request):
        project, key = (request.match_info[name] for name in ("project", "job"))
        if request.method == "PATCH":
            job = self.store.name_version(project, key, await request.json())
            self.album.invalidate(version=key)
            return json_response(self.public_job(job))
        if request.method == "DELETE":
            async with self.previews.archiving(project):
                job = self.get_version(project, key)
                if self.uploads.get(project):
                    raise web.HTTPConflict(text="此项目正在上传或复制，请等它完成后再删除历史版本。")
                unused = version_asset_ids(job["snapshot"]) - self.store.retained_asset_ids(project, key)
                paths = [f"output/{project}/{key}", *(f"input/{project}/{asset}" for asset in sorted(unused))]
                with self.deletions.stage(project, key, paths, {"job": job}) as (folder, manifest):
                    self.store.delete_version(project, key, manifest)
                return self.finish_deletion(folder)
        job = self.get_version(project, key)
        required = document_asset_ids(job["snapshot"]["document"])
        assets = await asyncio.to_thread(self.selected_assets, project, required, newest_first=True)
        return json_response(self.public_job(job) | job["snapshot"] | {
            "versionBranching": True,
            "projectName": self.store.project_name(project), "assets": assets,
        })

    def get_version(self, project, key):
        job = self.store.job(project, key)
        if job["state"] != "complete" and not (job["state"] == "cancelled" and job["results"]):
            raise web.HTTPNotFound()
        return job

    async def restore_version(self, request):
        project, key = (request.match_info[name] for name in ("project", "job"))
        data = await request.json()
        revision = number(data["revision"], 0, (1 << 63) - 1)
        record = self.store.project(project)
        if revision != record["revision"]:
            raise web.HTTPConflict(text=STALE_PROJECT)
        document = self.get_version(project, key)["snapshot"]["document"]
        # Restoring a generation changes its inputs, not today's project mode.
        config = record["document"].get("branch")
        if config is not None:
            document = document | {"branch": config | {"parent": document.get("branch", {}).get("parent")}}
        try:
            validate_document(self.root, project, document)
            for asset_id in document_asset_ids(document):
                asset = get_asset(self.root, project, asset_id)
                local_path(self.root / "input", asset["filename"])
        except (FileNotFoundError, KeyError) as exc:
            raise web.HTTPConflict(text="此版本的参考图或蒙版已缺失，无法恢复完整项目。") from exc
        saved = self.store.save_project(project, revision, document)
        if saved is None:
            raise web.HTTPConflict(text=STALE_PROJECT)
        return json_response(saved)

    def require_idle_for_delete(self, project):
        if self.uploads.get(project) or self.store.busy(project):
            raise web.HTTPConflict(text="此项目正在上传、复制或生成，请等任务结束后再删除。")

    async def delete_image(self, request):
        project = identifier(request.match_info["project"])
        version = request.match_info.get("job")
        async with self.deletions.bin.lock, self.previews.archiving(project):
            self.store.project(project)
            if self.uploads.get(project):
                raise web.HTTPConflict(text="此项目正在上传或复制，请完成后再删除图片。")
            if version:
                # A running sibling has its own output directory and result slots.
                # Only the job that owns this image can still be appending to them.
                job = self.store.job(project, version)
                if job["state"] in ("queued", "running", "stopping"):
                    raise web.HTTPConflict(text="这批图片仍在生成，请等本批结束后再删除。")
                slots = indexed_results(job["results"])
                index = int(request.match_info["index"])
                if index not in slots:
                    raise web.HTTPNotFound(text="图像已移除，请刷新后重试。")
                output = slots.pop(index)
                paths = output_paths(project, version, output)
                siblings = {self.root / path for other in slots.values()
                            for path in output_paths(project, version, other)}
                if any(self.root / path in siblings for path in paths):
                    raise web.HTTPConflict(text="此图像与同一版本中的其他图像共用文件，无法单独删除。")
                records = {"output": output | {"slot": index}}
                source = self.root / paths[0]
            else:
                key = identifier(request.match_info["asset"])
                asset = get_asset(self.root, project, key)
                if asset["kind"] != "image":
                    raise web.HTTPConflict(text="不能单独删除蒙版。")
                if self.store.image_in_use(project, key):
                    raise web.HTTPConflict(text="这张图仍用于项目草稿、历史任务或回收站版本，暂时不能删除。")
                paths = [f"input/{project}/{key}"]
                records = {"input": asset}
                source = self.root / "input" / asset["preview"]
            with self.deletions.stage(project, version, paths, records) as (folder, manifest):
                self.store.delete_image(manifest)
            self.previews.requested.pop(source, None)
            return self.finish_deletion(folder)

    def finish_deletion(self, folder):
        self.album.invalidate()
        result = {"ok": True, "archiveId": folder.name}
        try:
            self.deletions.finish(folder)
        except (OSError, ValueError):
            LOG.exception("Could not move staged project files into the recycle bin; recovery will retry on startup")
            result["archivePending"] = True
        return json_response(result)

    async def recycle_bin(self, request):
        recycle = self.deletions.bin
        async with recycle.lock:
            return json_response({"items": await recycle.items()})

    async def recycle_media(self, request):
        info = request.match_info
        async with self.media_slots:
            return await self.deletions.bin.media(identifier(info["archive"]), int(info["index"]), info["kind"] == "thumb")

    async def recycle_restore(self, request):
        recycle = self.deletions.bin
        async with recycle.lock:
            row = recycle.entry(identifier(request.match_info["archive"]))
            if self.store.hidden(row["project"]):
                raise web.HTTPConflict(text="请先在 Archive 恢复显示。")
            project = row["project"]
            plan = await asyncio.to_thread(recycle.inspect, row)
            async with self.previews.archiving(project):
                if self.uploads.get(project) or self.store.busy(project):
                    raise web.HTTPConflict(text="此项目正在上传、复制或生成，请等任务结束后再恢复。")
                recycle.restore(row, plan)
                self.album.invalidate()
            return json_response({"ok": True, "project": project, "version": row["version"]})

    async def recycle_purge(self, request):
        data = await request.json()
        keys = data.get("archiveIds") if isinstance(data, dict) else None
        if not isinstance(keys, list) or not keys or len({identifier(key) for key in keys}) != len(keys):
            raise ValueError("请明确选择要永久删除的回收站条目。")
        recycle = self.deletions.bin
        async with recycle.lock:
            if any(self.store.hidden(recycle.entry(key)["project"]) for key in keys):
                raise web.HTTPConflict(text="回收站内容已变化，请刷新后重试。")
            await recycle.purge(keys)
        return json_response({"ok": True, "count": len(keys)})

    async def result(self, request):
        project, key, index = (request.match_info[name] for name in ("project", "job", "index"))
        rows = indexed_results(self.store.job(project, key, results_only=True)["results"])
        index = int(index)
        if index not in rows:
            raise web.HTTPNotFound()
        kind = request.match_info.get("kind")
        filename = rows[index]["filename"]
        if kind == "heic":
            relative = output_relative_path(project, key, filename)
            if relative is None:
                raise web.HTTPNotFound()
            return self.heic_response(output_media(self.previews.root, relative))
        path = local_path(self.root / "output", filename)
        if kind == "thumb":
            sidecar = path.with_suffix(".webp")
            if sidecar != path and sidecar.is_file():
                path = local_path(self.root / "output", Path(filename).with_suffix(".webp"))
            else:
                async with self.media_slots:
                    data = await asyncio.to_thread(fallback_thumbnail, path)
                return web.Response(body=data, content_type="image/webp")
        headers = {"Content-Disposition": f'attachment; filename="{key[:8]}-{index+1}.png"'} if kind == "download" else None
        return web.FileResponse(path, headers=headers)

    def check_update(self):
        # The updater holds a delete-on-close file for this controller PID.
        # If the updater exits while waiting, release its hold (never the user's).
        if self.update_request is None:
            return
        requested = self.update_request.is_file()
        if self.queue_updating and not requested:
            self.jobs_available.set()
        self.queue_updating = requested

    def transition_job(self, key, state, progress, results=None):
        self.store.update_job(key, state, progress, results)
        self.album.invalidate(version=key)

    async def worker(self):
        while True:
            self.check_update()
            if self.queue_paused or self.queue_updating or not self.pending_jobs:
                self.jobs_available.clear()
                await self.jobs_available.wait()
                continue
            job = self.pending_jobs.pop(0)
            job.pop("editToken", None)
            job.pop("_queuePrompts", None)
            key = job["id"]
            started = time.monotonic()
            try:
                # The waiting label belongs to this submission, not to the current
                # editor. Carry it into each progress report without reloading assets.
                queued = self.store.job(job["project_id"], key, status_only=True)["progress"]
                settings = job["settings"]
                details = {"queueName": queued.get("queueName", ""), "model": settings["model"],
                           "precision": settings["precision"], "seed": settings["seed"], "total": settings["count"]}
                self.transition_job(key, "running", details | {"message": "准备模型", "completed": 0})
                task = asyncio.create_task(self.generate_job(job, started, details))
                self.active_job = (key, task, started)
                await task
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    self.transition_job(key, "error", timed_progress(started, message="网页服务已停止。"))
                    raise
                self.transition_job(key, "cancelled", timed_progress(started, message="已停止生成"))
            except Exception as error:
                LOG.exception("Generation failed for %s", key)
                self.transition_job(key, "error", timed_progress(started, message=str(error)))
            finally:
                self.active_job = None

    async def generate_job(self, job, started, details):
        key = job["id"]
        completed = []
        weight_status = {}
        task = asyncio.current_task()

        def report(info):
            if task.cancelling():
                return
            progress = details | info
            for field in ("weightSource", "weightFallback"):
                if field in info:
                    weight_status[field] = progress[field]
            progress.update(weight_status)
            result = progress.pop("result", None)
            if result is not None:
                # Queue reordering can make submission and generation order differ.
                result.setdefault("generatedAt", time.time())
                completed.append(result)
                self.transition_job(key, "running", progress, completed)
                relative = output_relative_path(job["project_id"], key, result["filename"])
                if relative is not None:
                    self.previews.enqueue(output_media(self.previews.root, relative))
            else:
                self.store.update_job(key, "running", progress, progress_only=True)

        results = await self.engine.run(job, report)
        self.transition_job(key, "complete", timed_progress(started, message="已完成", **weight_status), results)

    async def generation_busy_for_previews(self):
        if self.active_job or self.pending_jobs:
            return True
        now = time.monotonic()
        if now - self.preview_generation_checked >= 3:
            try:
                self.preview_generation_busy = await self.engine._production_busy()
            except RuntimeError:
                self.preview_generation_busy = True
            self.preview_generation_checked = time.monotonic()
        return bool(self.active_job or self.pending_jobs or self.preview_generation_busy)

    def model_cache_status(self):
        weight_bytes = self.engine.ram_weight_bytes
        return {"retentionSeconds": self.engine.retention_seconds, "loaded": self.engine.model_loaded or weight_bytes > 0,
                "ramWeightBytes": weight_bytes, "ramComponents": self.engine.ram_components,
                "busy": bool(self.active_job or self.pending_jobs)}

    async def model_cache(self, request):
        if request.method == "PUT":
            data = await request.json()
            if not isinstance(data, dict) or "retentionSeconds" not in data:
                raise ValueError("请选择模型保留时间。")
            seconds = data["retentionSeconds"]
            if seconds is not None and (type(seconds) is not int or seconds not in MODEL_RETENTION_PRESETS):
                raise ValueError("请选择支持的模型保留时间。")
            self.store.set_model_retention(seconds)
            self.engine.retention_seconds = seconds
        return json_response(self.model_cache_status())

    async def unload_model(self, _request):
        if self.active_job or self.pending_jobs:
            raise web.HTTPConflict(text="有任务正在生成或排队，请等队列空闲后再卸载。")
        await self.engine.unload()
        return json_response(self.model_cache_status())

    def app(self):
        app = web.Application(middlewares=[self.protect], client_max_size=4 * 1024 * 1024)

        async def index(_request):
            return web.FileResponse(self.app_root / "dist/index.html")

        async def health(_request):
            return json_response({"ok": True})

        async def status(request):
            data = self.sensor.snapshot | {"queued": len(self.pending_jobs), "modelCache": self.model_cache_status()} | self.queue_state()
            data["libraryRevision"] = self.album.revision
            data["galleryRevision"] = self.album.card_revision
            data["projectsRevision"] = self.album.projects_revision
            view = request.query.get("gallery")
            if view in ("album", "project"):
                ids = [job["id"] for job in self.pending_jobs]
                if self.active_job:
                    ids.append(self.active_job[0])
                jobs = self.store.gallery_progress(ids, with_outputs=view == "project")
                data["galleryJobs"] = []
                for job in jobs:
                    entry = {key: job[key] for key in ("id", "project", "state")}
                    fields = ("total", "completed", "step", "steps", "message")
                    entry["progress"] = {k: v for k, v in job["progress"].items() if k in fields}
                    if job["state"] == "queued" and (self.queue_paused or self.queue_updating):
                        entry["progress"]["paused"] = True
                    if view == "project":
                        entry["progress"]["queueName"] = job["progress"].get("queueName", "")
                        entry["outputs"] = self.public_job(job)["outputs"]
                    data["galleryJobs"].append(entry)
            return json_response(data)

        async def heic_status(_request):
            return json_response(self.previews.status())

        project = "/api/projects/{project}"
        app.add_routes([
            web.get("/", index), web.get("/healthz", health), web.get("/api/session", self.session_status),
            web.post("/api/login", self.login), web.post("/api/logout", self.logout), web.get("/api/status", status),
            web.get("/api/heic-previews/status", heic_status),
            web.get("/api/model-cache", self.model_cache), web.put("/api/model-cache", self.model_cache),
            web.post("/api/model-cache/unload", self.unload_model),
            web.get("/api/projects", self.projects), web.post("/api/projects", self.projects),
            web.get("/api/archive", self.archive), web.post(project + "/visibility", self.visibility),
            web.get(project, self.project), web.put(project, self.project), web.delete(project, self.project),
            web.post(project + "/copy", self.copy_project),
            web.get(project + "/assets", self.assets), web.post(project + "/assets", self.assets),
            web.get("/api/library", self.library), web.post(project + "/library-import", self.library_import),
            web.get("/api/library/index", self.library_index),
            web.get(project + "/reference-times", self.reference_usage),
            web.get(project + "/prompt-bindings", self.reference_prompts),
            web.get(project + "/branches", self.branches),
            web.post("/api/library/thumbs", self.library_thumbs),
            web.get("/api/cloud/index", self.cloud_index), web.post("/api/cloud/thumbs", self.cloud_thumbs),
            web.get("/api/cloud/{id:[0-9a-f]{32}}/{kind:thumb|image}", self.cloud_file),
            web.get("/api/cloud/{id:[0-9a-f]{32}}/preview", self.cloud_preview, allow_head=False),
            web.post(project + "/cloud-import", self.cloud_import),
            web.post(project + "/android-shares/{batch}/{item:0|[1-9][0-9]{0,8}}", self.android_share),
            web.get(project + "/assets/{asset}/cloud/{source:[0-9a-f]{32}}/{kind:preview|thumb|image}",
                    self.imported_camera_file, allow_head=False),
            web.get(project + "/assets/{asset}/{kind:image|thumb|heic}", self.asset_file),
            web.delete(project + "/assets/{asset}/image", self.delete_image),
            web.get(project + "/jobs", self.jobs), web.post(project + "/jobs", self.jobs),
            web.put("/api/queue", self.queue_control),
            web.post(project + "/jobs/reorder", self.reorder_jobs),
            web.get(project + "/jobs/{job}/review", self.review_job),
            web.patch(project + "/jobs/{job}/review", self.review_job),
            web.post(project + "/jobs/{job}/stop", self.stop_job),
            web.get("/api/gallery", self.gallery),
            web.get("/api/recycle-bin", self.recycle_bin),
            web.get("/api/recycle-bin/{archive}/media/{index:[0-9]+}/{kind:image|thumb}", self.recycle_media),
            web.post("/api/recycle-bin/{archive}/restore", self.recycle_restore),
            web.post("/api/recycle-bin/purge", self.recycle_purge),
            web.get(project + "/versions/{job}", self.version), web.patch(project + "/versions/{job}", self.version),
            web.delete(project + "/versions/{job}", self.version),
            web.post(project + "/versions/{job}/restore", self.restore_version),
            web.get(project + "/versions/{job}/outputs/{index:[0-9]+}", self.result),
            web.delete(project + "/versions/{job}/outputs/{index:[0-9]+}", self.delete_image),
            web.get(project + "/versions/{job}/outputs/{index:[0-9]+}/{kind:thumb|download|heic}", self.result),
        ])
        if self.control:
            app.add_routes([web.get("/api/service", self.control.service),
                            web.post("/api/service", self.control.service)])
            if self.root == DATA_ROOT and self.app_root == ROOT and not getattr(self.options, "data_directory", None):
                if sys.platform == "win32":
                    from desktop.phone_album import PhoneAlbum
                    self.phone_album = PhoneAlbum(COOKIE)
        if self.phone_album:
            self.phone_album.install(app)
        app.router.add_static("/assets/", self.app_root / "dist/assets")
        return app


async def serve(options):
    root = options.data_directory.resolve() if options.data_directory else DATA_ROOT
    root.mkdir(parents=True, exist_ok=True)
    studio = Studio(root, options)
    os.environ.pop("LOCALAI_WEB_PASSWORD", None)
    runner = web.AppRunner(studio.app(), access_log=None, shutdown_timeout=3)
    await runner.setup()
    workers = []
    try:
        await web.TCPSite(runner, "127.0.0.1", options.port).start()
        LOG.info("http://127.0.0.1:%d/", options.port)
        if studio.control:
            await run_controller(studio, options)
        else:
            workers = studio.start_workers()
            while not (studio.state / "stop.request").is_file():
                await asyncio.sleep(0.5)
    finally:
        if studio.control:
            if studio.control.transition:
                await studio.control.transition
            await runner.cleanup()
            await studio.control.release()
        else:
            for task in workers:
                task.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
            await studio.engine.close()
            await runner.cleanup()
            studio.sensor.close()
            studio.store.close()


async def run_controller(studio, options):
    control = studio.control
    if options.open_workspace:
        control.request("start")
    last = None
    status_file = studio.state / "controller-status.json"
    shutdown = studio.state / "stop.request"
    studio.update_request = studio.state / f"update-{os.getpid()}.request"
    while True:
        if control.state == "running" and not control.transition:
            studio.check_update()
            if studio.queue_updating and not studio.active_job and not control.writes and not any(studio.uploads.values()):
                # No await between taking the checkpoint and closing admission.
                # Only the ordered IDs are stored. Snapshot contents stay in SQLite.
                studio.store.save_handoff(studio.pending_jobs)
                control.set_state("stopping", "正在更新工作台，保留排队任务…")
                return
        if shutdown.is_file():
            shutdown.unlink(missing_ok=True)
            if not control.busy() and not control.transition:
                control.state = "stopping"
                return
            LOG.warning("Controller exit refused while busy")
        for action in ("start", "stop"):
            flag = studio.state / ("workbench-" + action + ".request")
            if flag.is_file():
                error = control.request(action)
                if error:
                    LOG.warning("Local request rejected: %s", error)
                flag.unlink(missing_ok=True)
        status = (control.state, control.busy(), studio.queue_updating)
        if last != status:
            payload = {"pid": os.getpid(), "state": status[0], "busy": status[1],
                       "queueHandoff": True, "queueUpdating": studio.queue_updating}
            try:
                status_file.write_text(json.dumps(payload), encoding="utf-8")
                last = status
            except OSError:
                LOG.warning("Cannot update local controller status")
        await asyncio.sleep(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8194)
    parser.add_argument("--worker-port", type=int, default=8195)
    parser.add_argument("--data-directory", type=Path)
    parser.add_argument("--standby", action="store_true")
    parser.add_argument("--open-workspace", action="store_true")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        args = parser.parse_args()
        if not os.environ.get("LOCALAI_WEB_PASSWORD"):
            if not sys.stdin.isatty():
                parser.error("Set LOCALAI_WEB_PASSWORD for unattended startup.")
            from getpass import getpass
            password = getpass("Choose a workspace password (12+ characters): ")
            if len(password.strip()) < 12 or password != getpass("Confirm password: "):
                parser.error("Password too short or confirmation mismatch.")
            os.environ["LOCALAI_WEB_PASSWORD"] = password
            del password
        asyncio.run(serve(args))
    except KeyboardInterrupt:
        pass
