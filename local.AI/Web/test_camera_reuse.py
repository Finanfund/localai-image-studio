"""Synthetic camera -> generated project -> input and submitted-primary previews."""
import asyncio
from io import BytesIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloud_preview
from heic_previews import _discover
import test_cloud_api
import test_cloud_preview


class CameraReuseTest(unittest.IsolatedAsyncioTestCase):
    setUp = test_cloud_api.CloudApiTest.setUp

    async def call(self, route, body=None, **kwargs):
        response = await test_cloud_api.CloudApiTest.call(self, route, body, **kwargs)
        if isinstance(response, tuple):
            reply, data = response
            return reply.body if route.endswith("/preview") else data
        if response.status >= 400:
            return response.status
        return json.loads(response.body)

    async def import_camera(self):
        return (await self.call(self.destination, self.body, status=201))["asset"]

    async def test_pack_shared_across_cloud_and_import(self):
        asset = await self.import_camera()
        with BytesIO() as buf:
            Image.new("RGB", (18, 24), "red").save(buf, "JPEG")
            packed = buf.getvalue()
        test_cloud_preview.publish_pack(self.studio.cloud, self.key, "a" * 32, packed)
        with patch.object(cloud_preview, "_encode", side_effect=AssertionError):
            self.assertEqual(await self.call(self.image.replace("/image", "/preview")), packed)
            self.assertEqual(await self.call(asset["previewUrl"]), packed)
        self.assertFalse(self.studio.cloud.path.with_name("previews-1920-v1.sqlite").exists())

    async def test_alias_under_noncanonical_workspace_root(self):
        asset = await self.import_camera()
        # Model an 8.3 temp path without requiring short names on the test disk.
        self.studio.root = self.studio.root / "dist" / ".."
        url = asset["previewUrl"]
        self.assertTrue((await self.call(url)).startswith(b"\xff\xd8\xff"))
        self.assertEqual(await self.call(url.replace("/preview", "/image")), self.source.read_bytes())
        response = await test_cloud_api.CloudApiTest.call(self, url.replace("/preview", "/thumb"))
        self.assertEqual(response.content_type, "image/webp")
        writer = Mock(write=AsyncMock())
        try:
            await response.body.write(writer)
        finally:
            await response.body.close()
        data = b"".join(call.args[0] for call in writer.write.await_args_list)
        with Image.open(BytesIO(data)) as image:
            self.assertEqual(image.size, (36, 48))
            image.verify()

    async def test_same_display_on_import_generation_and_reload(self):
        s = self.studio
        s.pending_jobs, s.jobs_available, s.queue_paused, s.active_job = [], asyncio.Event(), True, None
        path = "/api/projects/" + self.project
        cloud = self.image.removesuffix("/image") + "/preview"
        with patch.object(cloud_preview, "_encode", wraps=cloud_preview._encode) as encode:
            first = await self.call(cloud)
            self.assertTrue(first.startswith(b"\xff\xd8\xff"))
            asset = await self.import_camera()
            self.assertNotIn("cloudId", asset)
            url = asset["previewUrl"]
            self.assertEqual(url, path + "/assets/" + asset["id"] + "/cloud/" + self.key + "/preview")
            self.assertNotEqual(asset["url"], url)
            self.assertEqual(asset["deleteUrl"], asset["url"])
            s.previews.enqueue.assert_not_called()
            self.assertFalse(any(_discover(s.root, s.state / "studio.sqlite")))
            # A real job record with a synthetic completed output, no model required.
            document = (await self.call(path))["document"]
            doc_ref = {"id": "f"*32, "assetId": asset["id"]}
            document["groups"][0]["items"].append(doc_ref)
            document["primary"] = doc_ref["id"]
            document["prompts"][0]["text"] = "synthetic"
            job = await self.call(path + "/jobs", {"document": document, "singleImage": True}, status=202)
            before = await self.call("/api/library/index")
            output = s.root / "output" / self.project / job["id"] / "test.png"
            output.parent.mkdir(parents=True)
            Image.new("RGB", (48, 64), "green").save(output)
            s.pending_jobs.clear()
            s.transition_job(job["id"], "complete", {}, [
                dict(filename=output.relative_to(s.root / "output").as_posix(), index=0, seed="123",
                     width=48, height=64, generatedAt=123.0)])
            gallery = await self.call("/api/gallery?pending=1")
            version, = gallery["projects"][0]["versions"]
            self.assertEqual(version["inputs"][0]["previewUrl"], url)
            self.assertEqual(version["primaryPreviewUrl"], url)
            self.assertNotIn("previewUrl", version["outputs"][0])
            delta = await self.call("/api/library/index?revision=" + before["revision"])
            self.assertEqual(delta["changes"][0]["primaryPreviewUrl"], url)
            for endpoint in ("/api/library", "/api/library?kind=output", "/api/library/index"):
                items = (await self.call(endpoint))["items"]
                for row in items:
                    field = "primaryPreviewUrl" if row["kind"] == "output" else "previewUrl"
                    self.assertEqual(row[field], url)
            self.assertEqual((await self.call(path))["assets"][0]["previewUrl"], url)
            # The project has its own source even after the camera disk and index go away.
            self.source.unlink()
            s.cloud.path.unlink()
            with patch.object(s.cloud, "open_original", side_effect=AssertionError("opened external drive")):
                self.assertEqual(await self.call(url), first)
                self.assertEqual(encode.call_count, 1)
                cache = s.cloud.path.with_name("previews-1920-v1.sqlite")
                cache.unlink()
                self.assertEqual(await self.call(url), first)
                self.assertEqual(encode.call_count, 2)
                self.assertEqual(await self.call(url), first)
                self.assertEqual(encode.call_count, 2)

    async def test_only_receipted_images_can_serve_aliases(self):
        original = self.source.read_bytes()
        asset = await self.import_camera()
        url = asset["previewUrl"]
        base = url.removesuffix("/preview")
        self.assertEqual(await self.call(base + "/image"), original)
        await self.call(url, Cookie="", status=401)
        await self.call(url.replace(self.key, "0"*32), status=404)
        await self.call(url.replace(asset["id"], "d"*32), status=404)
        await self.call(url, method="DELETE", status=405)
        await self.call(url.replace("/preview", "/heic"), status=404)
        other = self.studio.store.create_project("Independent")["id"]
        await self.call(url.replace(self.project, other), status=404)
        dest = "/api/projects/" + other + "/library-import"
        new = (await self.call(dest, {"project": self.project, "assetId": asset["id"],
                                      "kind": "input"}, status=201))["asset"]
        self.assertNotEqual(new["id"], asset["id"])
        self.assertTrue(new["previewUrl"].endswith("/cloud/" + self.key + "/preview"))
        self.assertEqual(await self.call(new["previewUrl"]), await self.call(url))
        private = self.studio.root / "input" / self.project / asset["id"] / "asset.json"
        record = json.loads(private.read_text(encoding="utf-8"))
        record.pop("cloudId")
        record["originAsset"] = asset["id"]
        private.write_text(json.dumps(record), encoding="utf-8")
        self.assertNotIn("previewUrl", self.studio.media_route(self.project, record))
        await self.call(url, status=404)
        self.studio.store.set_hidden(other, True)
        await self.call(new["previewUrl"], status=404)

    async def test_concurrent_first_open_encodes_at_most_once(self):
        asset = await self.import_camera()
        cloud = self.image.removesuffix("/image") + "/preview"
        with patch.object(cloud_preview, "_encode", wraps=cloud_preview._encode) as encode:
            left, right = await asyncio.gather(self.call(asset["previewUrl"]), self.call(cloud))
            self.assertEqual(left, right)
            self.assertEqual(encode.call_count, 1)
            with Image.open(BytesIO(left)) as image:
                self.assertEqual(image.size, (36, 48))
