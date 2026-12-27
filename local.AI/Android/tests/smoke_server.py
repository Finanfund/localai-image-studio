"""Run a loopback-only local.AI test server with fresh synthetic photos."""
import argparse
import asyncio
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiohttp import web
from PIL import Image, ImageDraw, ImageFont

ANDROID_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ANDROID_ROOT.parent / "Web"
sys.path.insert(0, str(WEB_ROOT))
from server import Studio, json_response


def build_photos(directory):
    photos = []
    for name, color, format_name in (("sample.png", "indigo", "PNG"), ("sample.heic", "darkcyan", "HEIF")):
        path = directory / name
        with Image.new("RGB", (288, 224), color) as photo:
            ImageDraw.Draw(photo).rectangle((12, 20, 144, 128), outline="white", width=6)
            photo.save(path, format=format_name)
        photos.append(path)
    return photos


def build_cloud(root, count):
    from cloud_drive import build_index

    camera = root / "camera"
    camera.mkdir()
    font = ImageFont.load_default(size=36)
    newest = datetime(2026, 12, 24, 12)
    # Store the label sideways in rotated JPEGs so a correct preview reads upright.
    variants = (
        ((144, 216), 6, Image.Transpose.ROTATE_90),
        ((224, 144), 1, None),
        ((160, 200), 3, Image.Transpose.ROTATE_180),
        ((240, 136), 8, Image.Transpose.ROTATE_270),
    )
    for index in range(count):
        number = f"{index + 1:04d}"
        size, orientation, rotation = variants[index % len(variants)]
        color = f"hsl({index * 137 % 360}, 65%, 36%)"
        photo = Image.new("RGB", size, color)
        draw = ImageDraw.Draw(photo)
        draw.rectangle((0, 0, photo.width, 12), fill="gold")
        draw.text((photo.width // 2, photo.height // 2), number, fill="white", font=font, anchor="mm")
        if rotation is not None:
            photo = photo.transpose(rotation)
        if index == 0:
            photo = photo.resize((6000, 4000), Image.Resampling.NEAREST)
        exif = Image.Exif()
        exif[274] = orientation
        exif[36867] = (newest - timedelta(hours=index)).strftime("%Y:%m:%d %H:%M:%S")
        photo.save(camera / f"QA-{number}.jpg", exif=exif)
        photo.close()
    summary = build_index(root / "state", [camera])
    if summary["indexed"] != count:
        raise RuntimeError(f"Incomplete synthetic album: {summary}")
    # Spread the fixture across actual calendar boundaries and camera groups.
    # Keep QA numbers chronological and do not depend on any user inventory.
    import sqlite3
    from contextlib import closing
    with closing(sqlite3.connect(root / "state/cloud-drive/index.sqlite")) as db, db:
        db.execute("ALTER TABLE photos ADD COLUMN date TEXT")
        db.execute("ALTER TABLE photos ADD COLUMN camera TEXT")
        db.execute("ALTER TABLE photos ADD COLUMN duplicateOf TEXT DEFAULT ''")
        models = ("Sony α7 III", "Canon EOS 60D", "Nikon D90", "Samsung Digimax L50", "Sony α7 III")
        for n, (key,) in enumerate(db.execute("SELECT id FROM photos ORDER BY name").fetchall()):
            when = newest - timedelta(hours=n * (2 if count > 18000 else 24))
            db.execute("UPDATE photos SET date=?,created=?,camera=? WHERE id=?",
                       (when.date().isoformat(), int(when.timestamp()), models[n % len(models)], key))


async def fake_generate(studio, job, report):
    results = []
    count = job["settings"]["count"]
    folder = f"{job['project_id']}/{job['id']}"
    output = studio.root / "output" / folder
    output.mkdir(parents=True)
    for index in range(count):
        for message in ("正在编码", "正在采样", "正在解码"):
            report({"message": message, "completed": index, "total": count})
            await asyncio.sleep(0.5)
        path = output / f"fixture-{index + 1}.png"
        with Image.new("RGB", (320, 224), "teal" if index == 0 else "plum") as image:
            image.save(path)
        result = studio.engine._finalize_output(
            {"type": "output", "subfolder": folder, "filename": path.name}, int(job["variantSeeds"][index]), folder, None)
        results.append(result)
        report({"message": "正在保存图片", "completed": index + 1, "total": count, "result": result})
    return results


def branch_studio(root, options, app_root):
    # Reuse the PNG/thumbnail finalizer without constructing an inference
    # engine or opening hardware sensors. Generation after startup is fake too.
    from inference import Inference

    class Engine:
        _finalize_output = Inference._finalize_output
        model_loaded, ram_weight_bytes, ram_components = False, 0, ()

        def __init__(self, root, port, *, install_root, retention_seconds):
            self.output, self.retention_seconds = root.resolve() / "output", retention_seconds

        async def unload(self):
            pass

    sensor = SimpleNamespace(snapshot={}, close=lambda: None)
    with patch("server.Inference", Engine), patch.object(Studio, "make_sensor", return_value=sensor):
        return Studio(root, options, app_root=app_root)


def branch_photo(path, label, hue):
    with Image.new("RGB", (480, 360), f"hsl({hue}, 54%, 72%)") as image:
        draw = ImageDraw.Draw(image)
        x = 90 + hue % 280
        draw.ellipse((x - 40, 60, x + 40, 140), fill="#ffe5aa")
        draw.polygon([(0, 200), (160, 96), (480, 240), (480, 360), (0, 360)], f"hsl({hue}, 40%, 42%)")
        draw.polygon([(0, 295), (365, 145), (480, 190), (480, 360), (0, 360)], f"hsl({hue}, 48%, 24%)")
        draw.text((24, 266), label, font=ImageFont.load_default(size=60), fill="white")
        image.save(path)


async def build_branches(studio, branch_queue=False):
    from assets import copy_image_asset

    project = studio.store.create_project("山谷光影 · 分支示例")
    key = project["id"]
    original = studio.root / "valley.png"
    branch_photo(original, "START", 165)
    source = (await copy_image_asset(studio.root, key, original, "山谷原图.png"))["id"]

    async def request(handler, data, method="POST"):
        req = SimpleNamespace(method=method, match_info={"project": key}, json=AsyncMock(return_value=data))
        return json.loads((await handler(req)).body)

    async def batch(label, parent=None, *, count=2, warm=False, detail=False, extra=False, queued_prompt=None):
        asset, link = source, None
        if parent:
            version, index = parent
            result = await request(studio.library_import, dict(project=key, kind="output", version=version, index=index))
            asset = result["asset"]["id"]
            link = dict(version=version, index=index, assetId=asset)
        doc = project["document"]
        doc["branch"] = dict(enabled=True, inherit="parent", parent=link)
        doc["primary"] = "1" * 32
        items = [dict(id=doc["primary"], assetId=asset)]
        if extra:
            items.append(dict(id="2" * 32, assetId=source, comment="参考山脊轮廓"))
        doc["groups"][0]["items"] = items
        doc["prompts"] = [dict(id="a" * 32, title="山谷剪影", text="保留远山层次和天空留白", enabled=True),
                          dict(id="b" * 32, title="暖光", text="落日照亮山峰", enabled=warm)]
        if detail:
            doc["prompts"].append(dict(id="c" * 32, title="雾气", text="山间加入薄雾", enabled=True))
        if queued_prompt:
            doc["prompts"].append(dict(id="d" * 32, title=queued_prompt, text=queued_prompt, enabled=True))
        doc["settings"].update(count=count, seed=str(1000 * ord(label)), referencePosition=1)
        # Submit through the same handlers as the app. Only the pixels are
        # synthetic. No queue worker is running while these jobs are seeded.
        submitted = await request(studio.jobs, {"document": doc})
        if queued_prompt:
            return submitted["id"]
        job = studio.pending_jobs.pop()
        folder = f"{key}/{submitted['id']}"
        output = studio.root / "output" / folder
        output.mkdir(parents=True)
        results = []
        for i, seed in enumerate(job["variantSeeds"]):
            path = output / f"{label}-{i + 1}.png"
            branch_photo(path, path.stem, (ord(label) * 73 + i * 37) % 360)
            results.append(studio.engine._finalize_output(
                dict(type="output", subfolder=folder, filename=path.name), int(seed), folder, None))
        studio.transition_job(submitted["id"], "complete", {"message": "已完成"}, results)
        return submitted["id"]

    root = await batch("A", count=3)
    await batch("B", count=1)  # same inputs, new seed
    child = await batch("C", (root, 1), warm=True)
    await batch("D", (root, 1))  # same colour, different module switch
    await batch("E", (root, 2), extra=True, detail=True)
    await batch("F", (child, 0), warm=True, detail=True)
    await request(studio.project, dict(document=project["document"], revision=0), "PUT")
    if branch_queue:
        await request(studio.queue_control, {"paused": True}, "PUT")
        await batch("G", (root, 0), count=4, queued_prompt="晨光照亮山谷")
        await batch("H", (child, 1), count=5, queued_prompt="山脊铺上新雪")


async def serve(port, browser_inbox, cloud=0, android_web=False, timeout=900, branches=False, branch_queue=False,
                device_port=None):
    with tempfile.TemporaryDirectory(prefix="localai-android-qa-") as scratch:
        root = Path(scratch)
        password_file = root / 'smoke-password'
        password = secrets.token_urlsafe(32)
        password_file.write_text(password, encoding='utf-8')
        os.environ['LOCALAI_WEB_PASSWORD'] = password
        app_root = WEB_ROOT
        if android_web:
            # Studio serves dist/index.html and dist/assets relative to its app root.
            bundle = ANDROID_ROOT / "build/generated/workbenchAssets/workbench"
            if not (bundle / "index.html").is_file():
                raise FileNotFoundError(f"Build Android workbench assets first: {bundle}")
            shutil.copytree(bundle, root / "dist")
            app_root = root
        if cloud:
            build_cloud(root, cloud)
        photos = build_photos(root)
        options = argparse.Namespace(port=port, worker_port=port + 1, lan_address=None)
        studio = branch_studio(root, options, app_root) if branches else Studio(root, options, app_root=app_root)
        if cloud:
            studio.store.create_project("Cloud QA")
        if branches:
            await build_branches(studio, branch_queue)
        studio.hosts.add(f"10.0.2.2:{port}")
        if device_port:
            studio.hosts.add(f"127.0.0.1:{device_port}")

        async def generate(job, report):
            return await fake_generate(studio, job, report)

        studio.engine.run = generate
        app = studio.app()
        if browser_inbox:
            batch_id = "d" * 32
            files = [{"name": photo.name, "type": "image/" + photo.suffix[1:], "size": photo.stat().st_size}
                     for photo in photos]
            batches = [{"id": batch_id, "files": files}]

            async def list_batches(_request):
                return json_response({"batches": batches})

            async def read_photo(request):
                return web.FileResponse(photos[int(request.match_info["index"])])

            async def complete(_request):
                batches.clear()
                return json_response({"ok": True})

            app.router.add_get("/_android/share", list_batches)
            app.router.add_get(f"/_android/share/{batch_id}/{{index:[01]}}", read_photo)
            app.router.add_post(f"/_android/share/{batch_id}/complete", complete)

        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        stop_file = studio.state / "stop.request"
        worker = asyncio.create_task(studio.worker())
        try:
            await web.TCPSite(runner, "127.0.0.1", port).start()
            print(json.dumps({"url": f"http://127.0.0.1:{port}/", "photos": [str(photo) for photo in photos],
                              "passwordFile": str(password_file), "stopFile": str(stop_file)}), flush=True)
            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout
            while not stop_file.is_file() and loop.time() < deadline:
                await asyncio.sleep(0.5)
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
            await runner.cleanup()
            studio.sensor.close()
            studio.store.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18894)
    parser.add_argument("--device-port", type=int, help="Loopback port on the device for a separate adb reverse mapping")
    parser.add_argument("--browser-inbox", action="store_true")
    parser.add_argument("--cloud", type=int, default=0, metavar="COUNT",
                        help="Index COUNT synthetic JPEGs and create a test project")
    parser.add_argument("--android-web", action="store_true", help="Serve the generated Android workbench")
    parser.add_argument("--branches", action="store_true", help="Seed a branch project with synthetic output history")
    parser.add_argument("--branch-queue", action="store_true",
                        help="With --branches, stage two paused multi-output jobs on different branches")
    parser.add_argument("--timeout", type=int, default=900, help="Seconds to serve after startup (default 900)")
    args = parser.parse_args()
    if args.cloud < 0 or args.timeout <= 0:
        parser.error("--cloud must be nonnegative and --timeout must be positive")
    if args.branch_queue and not args.branches:
        parser.error("--branch-queue requires --branches")
    try:
        asyncio.run(serve(args.port, args.browser_inbox, args.cloud, args.android_web, args.timeout, args.branches,
                          args.branch_queue, args.device_port))
    except KeyboardInterrupt:
        pass
