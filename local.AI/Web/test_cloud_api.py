"""Exercise authenticated cloud routes in memory with a temporary camera and workspace."""
import asyncio
from collections import Counter
from contextlib import nullcontext
import gzip
import json
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch

from aiohttp.test_utils import make_mocked_request
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import build_index
from server import COOKIE, FileDeletions, Studio, WorkbenchControl, Workspace


class CloudApiTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        s = self.studio = Studio.__new__(Studio)
        s.root = s.app_root = root / "workspace"
        (s.root / "dist/assets").mkdir(parents=True)
        s.state = s.root / "state"
        s.state.mkdir()
        s.hosts, s.secret = {"localhost"}, b"synthetic session"
        s.control = WorkbenchControl(s)
        s.control.state = "running"
        s.media_slots, s.uploads = asyncio.Semaphore(2), Counter()
        s.store = Workspace(s.state / "studio.sqlite")
        self.addCleanup(s.store.close)
        s.deletions = FileDeletions(s.root, s.store)
        s.previews = Mock(root=s.root)
        s.previews.archiving.side_effect = lambda _: nullcontext()
        self.app = s.app()
        self.app.freeze()
        self.project = s.store.projects()[0]["id"]
        self.destination = f"/api/projects/{self.project}/cloud-import"
        value = f"{int(time.time()) + 300}.fixture"
        self.cookie = f"{COOKIE}={value}.{s.signature(value)}"
        self.source = root / "camera" / "样片.jpg"
        self.source.parent.mkdir()
        Image.new("RGB", (36, 48), "red").save(self.source)
        build_index(s.state, [self.source.parent])
        self.key = s.cloud.index()["items"][0]["id"]
        self.thumb = f"/api/cloud/{self.key}/thumb"
        self.image = f"/api/cloud/{self.key}/image"
        self.body = {"id": self.key, "importId": "b" * 32}

    async def call(self, path, body=None, *, status=200, method=None, **headers):
        raw = b"" if body is None else json.dumps(body).encode()
        if raw:
            headers.setdefault("Content-Type", "application/json")
            headers.setdefault("Content-Length", str(len(raw)))
        headers.setdefault("Host", "localhost")
        headers.setdefault("Cookie", self.cookie)
        request = make_mocked_request(method or ("POST" if raw else "GET"), path,
                                      headers=headers, app=self.app,
                                      payload=Mock(readany=AsyncMock(side_effect=[raw, b""])))
        response = await self.app._handle(request)
        if status is not None:
            self.assertEqual(response.status, status, response.reason)
        if response.content_type == "image/jpeg":
            await response.prepare(request)
            await response.write_eof()
            chunks = request.writer.write.call_args_list
            return response, b"".join(call.args[0] for call in chunks)
        return response

    async def test_session_workspace_and_id_boundaries(self):
        for path, body in [("/api/cloud/index", None), (self.thumb, None), (self.image, None),
                           ("/api/cloud/thumbs", {"paths": [self.thumb]}), (self.destination, self.body)]:
            await self.call(path, body, Cookie="", status=401)
            self.studio.control.state = "off"
            await self.call(path, body, status=503)
            self.studio.control.state = "running"
        await self.call(self.destination, self.body, Origin="http://elsewhere", status=403)
        await self.call(self.destination, self.body, status=400, **{"Content-Type": "text/plain"})
        await self.call(self.image, method="DELETE", status=405)
        await self.call("/api/cloud/not-a-file/image", status=404)
        await self.call(self.image.replace(self.key, "e" * 32), status=404)
        for body in [{}, self.body | {"id": "../camera"}, self.body | {"importId": 12},
                     self.body | {"path": str(self.source)}]:
            await self.call(self.destination, body, status=400)
        await self.call(self.destination.replace(self.project, "c" * 32), self.body, status=404)
        self.studio.store.set_hidden(self.project, True)
        await self.call(self.destination, self.body, status=404)
        self.assertFalse((self.studio.root / "input").exists())

    async def test_camera_jpeg_primary_with_large_thumbnail(self):
        # Pillow writes frame two with MP type Undefined. First prove that a
        # genuine multi-picture file is still rejected, then label it like a
        # Synthetic camera JPEG with a Full HD thumbnail (CIPA type 0x010002).
        exif = Image.Exif()
        exif[274] = 6
        with Image.new("RGB", (120, 80), "red") as main, Image.new("RGB", (24, 16), "blue") as thumb:
            main.save(self.source, "MPO", save_all=True, append_images=[thumb], exif=exif)
        build_index(self.studio.state, [self.source.parent])
        key = self.studio.cloud.index()["items"][0]["id"]
        await self.call(self.destination, self.body | {"id": key}, status=400)

        raw = bytearray(self.source.read_bytes())
        with Image.open(self.source) as mpo:
            primary_size = mpo.mpinfo[0xB002][0]["Size"]
        first_entry = raw.index(struct.pack("<II", 0x030000, primary_size))
        struct.pack_into("<I", raw, first_entry + 16, 0x010002)
        self.source.write_bytes(raw)
        build_index(self.studio.state, [self.source.parent])
        item, = self.studio.cloud.index()["items"]
        body = self.body | {"id": item["id"]}
        result = await self.call(self.destination, body, status=201)
        asset = json.loads(result.body)["asset"]
        self.assertEqual((asset["width"], asset["height"]), (80, 120))
        folder = self.studio.root / "input" / self.project / asset["id"]
        self.assertEqual((folder / "original.jpg").read_bytes(), raw)
        with Image.open(folder / "image.png") as pixels:
            self.assertEqual(pixels.size, (80, 120))
            self.assertGreater(pixels.getpixel((0, 0))[0], 240)
        self.assertEqual((await self.call(self.destination, body)).body, result.body)

        path = f"/api/projects/{self.project}"
        project = json.loads((await self.call(path)).body)
        doc = project["document"]
        doc["primary"] = "a" * 32
        doc["groups"][0]["items"].append({"id": doc["primary"], "assetId": asset["id"]})
        await self.call(path, {"revision": project["revision"], "document": doc}, method="PUT")
        reopened = json.loads((await self.call(path)).body)
        saved, = reopened["document"]["groups"][0]["items"]
        self.assertEqual((saved["id"], saved["assetId"]), (doc["primary"], asset["id"]))
        self.assertEqual(reopened["assets"], [asset])

        # Reusing this input from another project opens the original again.
        other = self.studio.store.create_project("Copy")["id"]
        copied = await self.call(f"/api/projects/{other}/library-import",
                                 {"kind": "input", "project": self.project, "assetId": asset["id"]}, status=201)
        self.assertEqual(json.loads(copied.body)["asset"]["width"], 80)

    async def test_panorama_keeps_original_and_bounds_project_pixels(self):
        with Image.new("RGB", (17000, 128), "navy") as image:
            image.save(self.source, "JPEG")
        build_index(self.studio.state, [self.source.parent])
        key = self.studio.cloud.index()["items"][0]["id"]
        result = await self.call(self.destination, self.body | {"id": key}, status=201)
        asset = json.loads(result.body)["asset"]
        self.assertEqual((8500, 64), (asset["width"], asset["height"]))
        original = self.studio.root / "input" / self.project / asset["id"] / "original.jpg"
        self.assertEqual(self.source.read_bytes(), original.read_bytes())

    async def test_index_revision_gzip_and_unindexed_files(self):
        for i in range(10):
            (self.source.parent / f"{i}.jpg").write_bytes(self.source.read_bytes())
        build_index(self.studio.state, [self.source.parent])
        (self.source.parent / "unindexed.jpg").write_bytes(self.source.read_bytes())
        response = await self.call("/api/cloud/index", **{"Accept-Encoding": "gzip"})
        self.assertEqual(response.headers["Content-Encoding"], "gzip")
        catalog = json.loads(gzip.decompress(response.body))
        self.assertEqual(len(catalog["items"]), 11)
        for item in catalog["items"]:
            self.assertEqual(set(item), {"id", "name", "created", "size", "width", "height"})
            self.assertEqual(item["name"], Path(item["name"]).name)
            self.assertNotEqual(item["name"], "unindexed.jpg")
        revision = catalog["revision"]
        same = await self.call("/api/cloud/index?revision=" + revision)
        self.assertEqual(json.loads(same.body), {"revision": revision, "unchanged": True})

    async def test_only_checked_original_is_streamed(self):
        original = self.source.read_bytes()
        self.source.with_suffix(".jpg.gz").write_bytes(b"unindexed")
        response, body = await self.call(self.image, **{"Accept-Encoding": "gzip"})
        self.assertEqual(body, original)
        self.assertEqual(response.content_length, len(original))
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertNotIn("camera", str(response.headers))
        head, body = await self.call(self.image, method="HEAD")
        self.assertEqual((head.content_length, body), (len(original), b""))
        self.source.write_bytes(b"changed")
        await self.call(self.image, status=404)
        await self.call(self.destination, self.body, status=404)
        self.assertFalse(self.studio.uploads)

    async def test_ordered_thumbnail_framing_and_limits(self):
        response = await self.call(self.thumb)
        self.assertEqual(response.content_type, "image/webp")
        thumb = response.body
        self.assertEqual(thumb[8:12], b"WEBP")
        route = "/api/cloud/thumbs"
        missing = self.thumb.replace(self.key, "e" * 32)
        batch = await self.call(route, {"paths": [self.thumb, missing, self.thumb]})
        frame = len(thumb).to_bytes(4, "big") + thumb
        self.assertEqual(batch.body, frame + bytes(4) + frame)
        for paths in [[], [self.thumb] * 33, [self.image], [None], [self.thumb + "?path=x"]]:
            await self.call(route, {"paths": paths}, status=400)
        await self.call("/api/library/thumbs", {"paths": [self.thumb]}, status=400)
        with patch.object(self.studio.cloud, "thumbnails", return_value=[bytes(256 * 1024)] * 32):
            batch = await self.call(route, {"paths": [self.thumb] * 32})
        self.assertEqual(len(batch.body), 15 * 256 * 1024 + 32 * 4)
        self.assertEqual(batch.body[-17 * 4:], bytes(17 * 4))

    async def test_concurrent_retry_publishes_once_and_keeps_original(self):
        s = self.studio
        original, before = self.source.read_bytes(), s.store.project(self.project)
        revision = json.loads((await self.call("/api/library/index")).body)["revision"]
        results = await asyncio.gather(*(self.call(self.destination, self.body, status=None) for _ in range(3)))
        self.assertEqual(sorted(r.status for r in results), [200, 200, 201])
        self.assertEqual(len({r.body for r in results}), 1)
        asset = json.loads(results[0].body)["asset"]
        self.assertNotIn("cloudId", asset)
        self.assertEqual((asset["name"], asset["width"], asset["height"]), (self.source.name, 36, 48))
        folder = s.root / "input" / self.project / asset["id"]
        self.assertEqual((folder / "original.jpg").read_bytes(), original)
        batch = await self.call("/api/library/thumbs", {"paths": [asset["thumb"]]})
        self.assertEqual(batch.body[4:], (folder / "thumb.webp").read_bytes())
        self.assertEqual(self.source.read_bytes(), original)
        self.assertEqual(list(folder.parent.iterdir()), [folder])
        self.assertEqual(s.store.project(self.project), before)
        self.assertFalse(s.uploads)
        s.previews.enqueue.assert_not_called()  # Shared cloud JPEG already covers display.
        delta = json.loads((await self.call("/api/library/index?revision=" + revision)).body)
        self.assertEqual([row["assetId"] for row in delta["changes"]], [asset["id"]])
        await self.call(self.destination, self.body | {"id": "f" * 32}, status=409)
        self.source.rename(self.source.with_suffix(".offline"))
        del s.cloud_import_locks
        retry = await self.call(self.destination, self.body)
        self.assertEqual(retry.body, results[0].body)
        s.previews.enqueue.assert_not_called()

    async def test_cancelled_import_guards_project_until_reader_finishes(self):
        s = self.studio
        loop, started, release = asyncio.get_running_loop(), asyncio.Event(), threading.Event()
        open_original, handles = s.cloud.open_original, []

        def paused_open(key):
            handles.append(open_original(key))
            loop.call_soon_threadsafe(started.set)
            release.wait(5)
            return handles[0]

        with patch.object(s.cloud, "open_original", side_effect=paused_open):
            task = asyncio.create_task(self.call(self.destination, self.body))
            try:
                await asyncio.wait_for(started.wait(), 5)
                await self.call(f"/api/projects/{self.project}", method="DELETE", status=409)
                task.cancel()
                await asyncio.sleep(0)
                self.assertEqual(s.uploads[self.project], 1)
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(handles[0].closed)
        self.assertFalse(s.uploads)
        self.assertFalse((s.root / "input").exists())

    async def test_retry_cannot_overwrite_recycled_copy(self):
        original = self.source.read_bytes()
        first = await self.call(self.destination, self.body, status=201)
        asset = json.loads(first.body)["asset"]
        deleted = await self.call(asset["deleteUrl"], method="DELETE")
        await self.call(self.destination, self.body, status=409)
        archive = json.loads(deleted.body)["archiveId"]
        await self.call(f"/api/recycle-bin/{archive}/restore", method="POST")
        self.assertEqual((await self.call(self.destination, self.body)).body, first.body)
        self.assertEqual(self.source.read_bytes(), original)

    async def test_failed_copy_is_clean_and_retryable(self):
        with patch("assets._process", side_effect=ValueError("decode failure")):
            await self.call(self.destination, self.body, status=400)
        self.assertFalse(self.studio.uploads)
        self.assertEqual(list((self.studio.root / "input" / self.project).iterdir()), [])
        self.studio.previews.enqueue.assert_not_called()
        await self.call(self.destination, self.body, status=201)


if __name__ == "__main__":
    unittest.main()
