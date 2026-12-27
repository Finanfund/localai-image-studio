"""Temporary camera and state only, using the existing authenticated API fixture."""
from contextlib import closing
from io import BytesIO
from pathlib import Path
import sqlite3
import struct
import sys
import unittest
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_cloud_api
from cloud_drive import build_index
import cloud_preview


def publish_pack(drive, key, target, data):
    path = drive.path.with_name("previews-ssd-v1.sqlite")
    staging = path.with_suffix(".tmp")
    with closing(sqlite3.connect(staging)) as db, db:
        db.execute("CREATE TABLE previews(id TEXT PRIMARY KEY, data BLOB NOT NULL)")
        db.execute("CREATE TABLE aliases(id TEXT PRIMARY KEY, target TEXT NOT NULL)")
        if target != key:
            db.execute("INSERT INTO aliases VALUES (?,?)", (key, target))
        if data is not None:
            db.execute("INSERT INTO previews VALUES (?,?)", (target, data))
    staging.replace(path)
    return path


class PreviewTest(unittest.IsolatedAsyncioTestCase):
    setUp = test_cloud_api.CloudApiTest.setUp

    async def call(self, path, **kwargs):
        result = await test_cloud_api.CloudApiTest.call(self, path, **kwargs)
        if path.endswith("/preview") and isinstance(result, tuple):
            # Byte responses use write_eof(body), streamed originals use write().
            return result[0], result[0].body
        return result

    def publish(self):
        build_index(self.studio.state, [self.source.parent])
        item, = self.studio.cloud.index()["items"]
        return f"/api/cloud/{item['id']}/preview"

    async def test_pack_precedence_replacement_and_membership(self):
        path = self.image.replace("/image", "/preview")
        lazy = (await self.call(path))[1]
        self.assertFalse(self.studio.cloud.path.with_name("previews-ssd-v1.sqlite").exists())
        original = self.source.read_bytes()
        self.assertNotEqual(lazy, original)
        with patch.object(self.studio.cloud, "open_original", side_effect=AssertionError):
            pack = publish_pack(self.studio.cloud, self.key, self.key, original)
            self.assertEqual((await self.call(path))[1], original)
            publish_pack(self.studio.cloud, self.key, "a" * 32, lazy)
            self.assertEqual((await self.call(path))[1], lazy)
            publish_pack(self.studio.cloud, self.key, "a" * 32, original)
            before = pack.read_bytes()
            self.assertEqual((await self.call(path))[1], original)
            self.assertEqual(pack.read_bytes(), before)
            await self.call(path.replace(self.key, "a" * 32), status=404)
            await self.call(path, Cookie="", status=401)
        self.source.write_bytes(b"replacement")
        await self.call(self.image, status=404)
        Image.new("RGB", (50, 50), "blue").save(self.source)
        self.publish()
        await self.call(path, status=404)

    async def test_unusable_pack_falls_back_to_lazy_cache(self):
        path = self.image.replace("/image", "/preview")
        pack = self.studio.cloud.path.with_name("previews-ssd-v1.sqlite")
        pack.write_bytes(b"invalid database")
        lazy = (await self.call(path))[1]
        with patch.object(self.studio.cloud, "open_original", side_effect=AssertionError):
            for value in (None, b"bad jpeg", "text", b"\xff\xd8\xff" + bytes(cloud_preview.MAX_BYTES) + b"\xff\xd9"):
                publish_pack(self.studio.cloud, self.key, "a" * 32, value)
                self.assertEqual((await self.call(path))[1], lazy)
            publish_pack(self.studio.cloud, self.key, "a" * 32, self.source.read_bytes())
            with closing(sqlite3.connect(pack)) as db, db:
                db.execute("DELETE FROM aliases")
            self.assertEqual((await self.call(path))[1], lazy)

    async def test_boundaries_and_changed_source(self):
        path = self.image.replace("/image", "/preview")
        await self.call(path, Cookie="", status=401)
        await self.call(path, method="POST", status=405)
        await self.call(path.replace(self.key, "f" * 32), status=404)
        await self.call(path.replace(self.key, "x"), status=404)
        self.source.write_bytes(b"replacement")
        await self.call(path, status=404)

    async def test_cache_requires_current_index_and_original_still_checked(self):
        path = self.image.replace("/image", "/preview")
        response, data = await self.call(path)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        with Image.open(BytesIO(data)) as photo:
            self.assertEqual(photo.size, (36, 48))
        with patch.object(self.studio.cloud, "open_original", side_effect=AssertionError):
            self.assertEqual((await self.call(path))[1], data)
        self.source.write_bytes(b"replacement")
        await self.call(self.image, status=404)
        Image.new("RGB", (50, 50), "blue").save(self.source)
        self.publish()
        await self.call(path, status=404)

    async def test_eviction_and_unavailable_cache(self):
        first = self.image.replace("/image", "/preview")
        with patch.object(cloud_preview, "MAX_ENTRIES", 1):
            await self.call(first)
            Image.new("RGB", (50, 50), "blue").save(self.source.with_name("extra.jpg"))
            build_index(self.studio.state, [self.source.parent])
            second, = [item["id"] for item in self.studio.cloud.index()["items"] if item["id"] != self.key]
            await self.call(first.replace(self.key, second))
            with patch.object(self.studio.cloud, "open_original", wraps=self.studio.cloud.open_original) as opened:
                await self.call(first)
                opened.assert_called_once_with(self.key)
        cache = self.studio.cloud.path.with_name("previews-1920-v1.sqlite")
        cache.rename(cache.with_suffix(".bak"))
        cache.mkdir()
        await self.call(first)

    async def test_camera_primary_orientation_and_original_bytes(self):
        exif = Image.Exif()
        exif[274], exif[270] = 6, "private description"
        with Image.new("RGB", (4200, 2800), "red") as main, Image.new("RGB", (1920, 1280), "blue") as thumb:
            main.save(self.source, "MPO", save_all=True, append_images=[thumb], exif=exif)
        raw = bytearray(self.source.read_bytes())
        with Image.open(self.source) as mpo:
            size = mpo.mpinfo[0xB002][0]["Size"]
        offset = raw.index(struct.pack("<II", 0x030000, size))
        struct.pack_into("<I", raw, offset + 16, 0x010002)
        self.source.write_bytes(raw)
        path = self.publish()
        _, data = await self.call(path)
        self.assertNotIn(b"private description", data)
        with Image.open(BytesIO(data)) as photo:
            self.assertEqual(photo.size, (1280, 1920))
            self.assertFalse(photo.getexif())
            self.assertGreater(photo.getpixel((0, 0))[0], 240)
        self.assertEqual((await self.call(path.replace("/preview", "/image")))[1], raw)

    def test_noise_quality_fallback(self):
        with BytesIO() as stream:
            Image.effect_noise((1920, 1920), 110).save(stream, "JPEG", quality=98)
            stream.seek(0)
            data = cloud_preview._encode(stream)
        self.assertLessEqual(len(data), cloud_preview.MAX_BYTES)
        with Image.open(BytesIO(data)) as photo:
            self.assertEqual(photo.size, (1920, 1920))


if __name__ == "__main__":
    unittest.main()
