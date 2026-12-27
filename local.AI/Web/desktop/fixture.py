"""Desktop QA. Run with portable Python -B -X utf8; --check never binds a port.

Each run gets a disposable workspace. --photos DIR optionally uses numbered
JPEGs 1..9 and hero.jpg. Missing pictures use numbered synthetic cards.
"""
import argparse
import asyncio
from contextlib import suppress
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

DESKTOP = Path(__file__).resolve().parent
sys.path.insert(0, str(DESKTOP.parent))
import server
from desktop.phone_album import PhoneAlbum
from aiohttp import web
from aiohttp.test_utils import make_mocked_request
from PIL import Image, ImageDraw, ImageOps
from assets import copy_image_asset
from workspace import Workspace, generation_payload, new_document, validate_document, version_input_ids

HOST, PORT = "127.0.0.1", 18764
PASSWORD = secrets.token_urlsafe(32)


class FixtureCamera:
    """Synthetic directory for either desktop transport, with no real device access."""
    def __init__(self):
        self.items = {}

    async def scan(self):
        self.items.clear()
        rows = []
        for i in range(12):
            key = secrets.token_hex(16)
            photo = Image.new("RGB", (720, 480), (28, 52 + 11*i, 112 + 9*i))
            ImageDraw.Draw(photo).text((80, 164), f"USB   {i+1:02d}", fill="white", font_size=90)
            stream = io.BytesIO()
            photo.save(stream, "JPEG")
            self.items[key] = stream.getvalue()
            rows.append(dict(id=key, name=f"USB-{i+1:02d}.jpg", size=len(self.items[key]),
                             created=1798350000 - i*3600, width=720, height=480, camera="Camera QA"))
        return rows

    async def read(self, key, kind):
        return self.items[key], "image/jpeg"

    async def close(self):
        self.items.clear()


class FixtureStudio(server.Studio):
    def open_workspace(self):
        for directory in ("input", "output"):
            (self.root / directory).mkdir()
        self.store = Workspace(self.state / "studio.sqlite")
        self.deletions = server.FileDeletions(self.root, self.store)
        self.project_copies = server.ProjectCopies(self.root, self.store)
        self.jobs_available = asyncio.Event()
        self.engine = SimpleNamespace(ram_weight_bytes=0, ram_components=[], model_loaded=False,
                                      retention_seconds=900, unload=AsyncMock())
        self.previews = server.HeicPreviews(self.root, AsyncMock(return_value=True))

    def make_sensor(self):
        return SimpleNamespace(snapshot=dict(cpu=47, gpu=61, ram=29.8, ramTotal=64,
                                             vram=3.4, vramTotal=8, cpuSource="QA"))

    def start_workers(self):
        raise RuntimeError("Fixture has no inference, sensor or preview worker.")

    def app(self):
        self.phone_album = PhoneAlbum(server.COOKIE, {"mtp":FixtureCamera, "adb":FixtureCamera})
        app = super().app()

        async def service(request):
            if request.method == "POST" and (request.content_length != len(await request.read())
                    or request.headers.get("X-LocalAI-Control") != "fixture"):
                return server.json_response({"error": "缺少控制信息"}, 400)
            return server.json_response(dict(state="running", step="工作台已就绪", busy=True,
                                             canStop=False, token=secrets.token_urlsafe(32)))

        async def sensors(_request):
            return server.json_response(dict(powerError="隔离测试未连接显卡。"))

        app.router.add_get("/api/gpu-control", sensors)
        app.router.add_get("/api/service", service)
        app.router.add_post("/api/service", service)
        return app


def prepare_photos(root, source):
    cache = root / "photos"
    cache.mkdir()
    originals = []
    names = [f"{i}.jpg" for i in range(1, 10)] + ["hero.jpg"]
    for i, name in enumerate(names, 1):
        path = source / name if source else None
        target = cache / name
        if path and path.is_file():
            if path.resolve() != path:
                raise ValueError(f"Expected a direct local JPEG: {path}")
            with Image.open(path, formats=("JPEG",)) as image:
                image.thumbnail((1440, 1080), Image.Resampling.LANCZOS)
                ImageOps.exif_transpose(image).convert("RGB").save(target, quality=89)
        elif name == "hero.jpg":
            shutil.copyfile(originals[0], target)
        else:
            width, height = ((800, 450), (520, 650), (640, 480))[(i - 1) % 3]
            color = (35 + 17 * i, 62 + 8 * i, 132 - 7 * i)
            image = Image.new("RGB", (width, height), color)
            draw = ImageDraw.Draw(image)
            draw.polygon([(0, height), (0, height // 2), (width // 3, height // 3),
                          (width, height * 3 // 4), (width, height)], fill=tuple(c // 2 for c in color))
            draw.text((width // 2, height // 2), str(i), anchor="mm", fill="white", font_size=100)
            image.save(target, quality=87)
        originals.append(target)
    return originals


async def draft(studio, record, refs, names, texts):
    project = record["id"]
    doc = new_document()
    doc["groups"][0]["title"] = "风景参考"
    for path, name in zip(refs, names):
        asset = await copy_image_asset(studio.root, project, path, name + ".jpg")
        doc["groups"][0]["items"].append(dict(id=asset["id"], assetId=asset["id"], comment=name))
    doc["primary"] = doc["groups"][0]["items"][0]["id"]
    doc["prompts"] = [dict(id=uuid4().hex, title=title, text=text, enabled=True)
                      for title, text in zip(("主体", "光影"), texts)]
    doc["settings"].update(model="qwen-turbo", seed="742381", ratio="16:9", count=6, resolution=1024)
    doc = validate_document(studio.root, project, doc)
    studio.store.save_project(project, record["revision"], doc)
    return doc


def add_job(studio, project, doc):
    job = generation_payload(studio.root, project, doc)
    snapshot = dict(document=doc, prompt=job["prompt"], inputIds=version_input_ids(doc),
                    variantSeeds=job["variantSeeds"])
    studio.store.add_job(job, snapshot)
    server.prepare_queued(job, snapshot, {})
    return job


def outputs(studio, job, photos, generated):
    directory = studio.root / "output" / job["project_id"] / job["id"]
    directory.mkdir(parents=True)
    results = []
    for i, photo in enumerate(photos):
        target = directory / f"{i + 1}.jpg"
        shutil.copyfile(photo, target)
        with Image.open(target) as image:
            width, height = image.size
            image.thumbnail((480, 480))
            image.save(target.with_suffix(".webp"), quality=82)
        results.append(dict(filename=target.relative_to(studio.root / "output").as_posix(),
                            width=width, height=height, seed=job["variantSeeds"][i], generatedAt=generated + i))
    return results


def finish_batch(studio, project, doc, photos, label, created):
    job = add_job(studio, project, doc)
    with studio.store.db:
        studio.store.db.execute("UPDATE jobs SET created=? WHERE id=?", (created, job["id"]))
    progress = dict(message="已完成", completed=len(photos), total=len(photos), elapsedSeconds=96)
    studio.transition_job(job["id"], "complete", progress, outputs(studio, job, photos, created + 96))
    studio.store.name_version(project, job["id"], dict(name=label, tags=["风景"]))
    return job


def sampling(step):
    now = time.monotonic()
    return dict(message="正在采样", total=4, completed=1, step=step, steps=8,
                queueName="主体 + 光影", sampleEtaDeadline=now + 2 * (9 - step),
                etaDeadline=now + 34 + 2 * (9 - step))


async def seed(studio, photos):
    other = studio.store.projects()[0]
    with studio.store.db:
        studio.store.db.execute("UPDATE projects SET name=? WHERE id=?", ("山谷晨雾", other["id"]))
    side = await draft(studio, other, photos[8:9], ["山谷晨雾"], ["晨雾沿山谷展开，保留远景层次。", "以冷色散射光表现清晨。"])
    main = studio.store.create_project("雪山 · 蓝湖")
    project = main["id"]
    doc = await draft(studio, main, photos[6:9], ["雪峰轮廓", "湖面倒影", "山谷色调"],
                      ["雪山环绕高原蓝湖，保留山脊轮廓、近岸岩石与湖面倒影。",
                       "清晨侧光照亮雪峰，湖面呈深蓝色，阴影保留细节。"])
    now = time.time()
    samples = []
    for photo in photos[:9]:
        sample = photo.with_stem("small-" + photo.stem)
        with Image.open(photo) as image:
            image.thumbnail((360, 300), Image.Resampling.LANCZOS)
            image.save(sample, quality=80)
        samples.append(sample)
    for n in range(8):
        project_id, history = (other["id"], deepcopy(side)) if n % 2 else (project, deepcopy(doc))
        history["settings"]["seed"] = str(741000 + 10 * n)
        refs = []
        for i in range(6):
            asset = await copy_image_asset(studio.root, project_id, samples[(i + n) % 9],
                                           f"勘景 {n + 1:02d}-{i + 1:02d}.jpg")
            refs.append(dict(id=asset["id"], assetId=asset["id"]))
        history["groups"][0]["items"] = refs
        history["primary"] = refs[0]["id"]
        history = validate_document(studio.root, project_id, history)
        finish_batch(studio, project_id, history, [samples[(i + n) % 9] for i in range(6)],
                     f"风景勘察 · {n + 1:02d}", now - (8 - n) * 86400)
    complete = finish_batch(studio, project, doc, photos[5::-1], "蓝湖晨光", now - 420)
    variant = deepcopy(doc)
    variant["settings"].update(count=4, seed="742401")
    active = add_job(studio, project, variant)
    studio.transition_job(active["id"], "running", sampling(3), outputs(studio, active, photos[-1:], now - 8))

    def cancel():
        studio.transition_job(active["id"], "cancelled", dict(message="已停止生成", completed=1, total=4))
        studio.active_job = None

    studio.active_job = (active["id"], SimpleNamespace(cancel=cancel), time.monotonic() - 8)
    variant = deepcopy(doc)
    variant["settings"].update(count=2, seed="742405")
    studio.pending_jobs.append(add_job(studio, project, variant))
    studio.pending_jobs.append(add_job(studio, other["id"], side))
    return project, complete["id"]


async def simulate(studio):
    step = 3
    while studio.active_job:
        await asyncio.sleep(3)
        if studio.active_job:
            step = step % 8 + 1
            studio.store.update_job(studio.active_job[0], "running", sampling(step), progress_only=True)


async def check(app, project, version):
    app.freeze()
    cookie = {}

    async def request(method, path, body=None, status=200):
        req = make_mocked_request(method, path, headers={"Host": f"{HOST}:{PORT}", **cookie}, app=app)
        req.json = AsyncMock(return_value=body)
        res = await app._handle(req)
        assert res.status == status, (path, res.status, getattr(res, "text", ""))
        return res

    await request("GET", "/api/projects", status=401)
    res = await request("POST", "/api/login", {"password": PASSWORD})
    cookie["Cookie"] = f"{server.COOKIE}={res.cookies[server.COOKIE].value}"
    assert json.loads((await request("GET", "/api/service")).body)["state"] == "running"
    gallery = json.loads((await request("GET", "/api/status?gallery=album")).body)["galleryJobs"]
    assert len(gallery) == 3 and len({j["project"] for j in gallery}) == 2
    prefix = f"/api/projects/{project}"
    details = json.loads((await request("GET", prefix)).body)
    board = json.loads((await request("GET", prefix + "/jobs?board=1")).body)
    assert {j["state"] for j in board["jobs"]} == {"running", "queued", "complete"}
    completed = next(j["outputs"] for j in board["jobs"] if j["id"] == version)
    assert len(completed) == 6 and len(details["document"]["groups"][0]["items"]) == 3
    for item in completed + details["assets"][:3]:
        for field in ("thumb", "url"):
            response = await request("GET", item[field])
            assert isinstance(response, web.FileResponse) and response._path.is_file()
    library = json.loads((await request("GET", "/api/library/index")).body)["items"]
    counts = {kind: sum(item["kind"] == kind for item in library) for kind in ("input", "output")}
    assert min(counts.values()) >= 40, counts
    await request("POST", prefix + "/jobs", {"document": details["document"]}, status=202)
    assert json.loads((await request("GET", prefix + "/jobs?board=1")).body)["queuedCount"] == 3
    print(f"PASS: login, projects, queue, safe submit, media, gallery ({counts}).")


async def main(check_only, photo_dir):
    if photo_dir:
        if not photo_dir.is_dir():
            raise ValueError(f"Fixture photo directory does not exist: {photo_dir}")
        photo_dir = photo_dir.resolve()
    # Preserve any existing login in the browser on the production port.
    server.COOKIE = "desktop_fixture_18764"
    os.environ["LOCALAI_WEB_PASSWORD"] = PASSWORD
    with tempfile.TemporaryDirectory(prefix="localai-desktop-fixture-") as directory:
        app_root = DESKTOP
        if check_only:
            app_root = Path(directory)
            (app_root / "dist/assets").mkdir(parents=True)
        studio = FixtureStudio(Path(directory), SimpleNamespace(port=PORT), app_root=app_root)
        try:
            project, version = await seed(studio, prepare_photos(studio.root, photo_dir))
            app = studio.app()
            if check_only:
                await check(app, project, version)
                return
            runner = web.AppRunner(app)
            await runner.setup()
            cycle = asyncio.create_task(simulate(studio))
            try:
                await web.TCPSite(runner, HOST, PORT).start()
                print(f"http://{HOST}:{PORT}/  Open this temporary address with the generated password.", flush=True)
                print(PASSWORD, flush=True)
                await asyncio.Event().wait()
            finally:
                cycle.cancel()
                with suppress(asyncio.CancelledError):
                    await cycle
                await runner.cleanup()
        finally:
            studio.store.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--photos", type=Path, help="local QA JPEGs 1.jpg..9.jpg and optional hero.jpg")
    parser.add_argument("--check", action="store_true", help="exercise in-process requests without binding a port")
    options = parser.parse_args()
    try:
        asyncio.run(main(options.check, options.photos))
    except KeyboardInterrupt:
        pass
