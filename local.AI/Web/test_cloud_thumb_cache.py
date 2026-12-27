"""Lazy camera previews, verified with disposable albums and synthetic JPEGs."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
from io import BytesIO
import os
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloud_thumb_cache as cache
from cloud_drive import build_index, CloudDrive, HEADER_SIZE


class LazyPreviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.camera = self.root / "camera"
        self.camera.mkdir()
        self.live = CloudDrive(self.root)

    def publish(self):
        build_index(self.root, [self.camera])
        keys = {}
        with closing(sqlite3.connect(self.live.path)) as db, db:
            db.execute("ALTER TABLE photos ADD COLUMN header BLOB")
            for key, name in db.execute("SELECT id,name FROM photos").fetchall():
                keys[name] = key
                if name != "offline.jpg":
                    data = (self.camera / name).read_bytes()[:HEADER_SIZE]
                    db.execute("UPDATE photos SET thumb=NULL,header=? WHERE id=?",
                               (hashlib.sha256(data).digest(), key))
        return keys

    def camera_file(self, orientation, size, metadata=False):
        preview = BytesIO()
        exif = Image.Exif()
        if metadata:
            exif[270] = "private"
        Image.new("RGB", size, "navy").save(preview, "JPEG", exif=exif if metadata else b"")
        jpeg = preview.getvalue()
        raw = b"Exif\0\0II*\0" + struct.pack("<IH", 8, 1)
        raw += struct.pack("<HHIII", 274, 3, 1, orientation, 26)
        raw += struct.pack("<H", 2) + struct.pack("<HHII", 513, 4, 1, 56)
        raw += struct.pack("<HHIII", 514, 4, 1, len(jpeg), 0) + jpeg
        Image.new("RGB", (3000, 2000), "teal").save(self.camera / "camera.jpg", exif=raw)
        return self.publish()["camera.jpg"], jpeg

    def test_only_requested_embedded_and_persistent(self):
        Image.new("RGB", (10, 20)).save(self.camera / "offline.jpg")
        Image.new("RGB", (10, 20)).save(self.camera / "other.jpg")
        key, jpeg = self.camera_file(1, (240, 160))
        other = {i["name"]: i["id"] for i in self.live.index()["items"]}
        self.assertFalse(self.live.thumb_cache.exists())
        with patch.object(cache, "_checked_file", wraps=cache._checked_file) as checked:
            offline = self.live.thumbnail(other["offline.jpg"])
            checked.assert_not_called()
            self.assertEqual(self.live.thumbnails([key, "bad", other["offline.jpg"], key]),
                             [jpeg, b"", offline, jpeg])
            checked.assert_called_once()
        (self.camera / "camera.jpg").unlink()
        self.assertEqual(CloudDrive(self.root).thumbnail(key), jpeg)
        with closing(self.live._db()) as db:
            self.assertIsNone(db.execute("SELECT thumb FROM photos WHERE id=?", (key,)).fetchone()[0])

    def test_camera_crop_rotation_and_privacy(self):
        key, jpeg = self.camera_file(6, (160, 120), True)
        data = self.live.thumbnail(key)
        self.assertNotEqual(data, jpeg)
        self.assertNotIn(b"private", data)
        with Image.open(BytesIO(data)) as image:
            self.assertEqual(image.size, (106, 160))
            self.assertFalse(image.getexif())
            self.assertGreater(image.getpixel((50, 50))[2], 100)

    def test_private_preview_and_read_only_cache(self):
        key, jpeg = self.camera_file(1, (240, 160), True)
        self.live.thumb_cache.mkdir()
        data = self.live.thumbnail(key)
        self.assertNotEqual(data, jpeg)
        self.assertNotIn(b"private", data)
        self.assertTrue(data.startswith(b"\xff\xd8\xff"))

    def test_redirected_parent(self):
        key, _ = self.camera_file(1, (240, 160))
        moved = self.root / "moved"
        self.camera.rename(moved)
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(moved), str(self.camera))
        else:
            self.camera.symlink_to(moved, target_is_directory=True)
        self.assertRaises(FileNotFoundError, self.live.thumbnail, key)

    def test_invalid_or_changed_source(self):
        path = self.camera / "a.jpg"
        Image.new("RGB", (1200, 900), "red").save(path)
        key = self.publish()["a.jpg"]
        info = path.stat()
        data = bytearray(path.read_bytes())
        data[15] ^= 1
        path.write_bytes(data)
        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
        self.assertRaises(FileNotFoundError, self.live.thumbnail, key)
        self.publish()
        with closing(sqlite3.connect(self.live.path)) as db, db:
            db.execute("UPDATE photos SET digest=zeroblob(32)")
        self.assertEqual(self.live.thumbnails([self.live.index()["items"][0]["id"]]), [b""])
        path.unlink()
        self.assertEqual(self.live.thumbnails([key]), [b""])

    def test_cache_hit_during_cold_duplicate_requests(self):
        for name in ("a.jpg", "b.jpg"):
            Image.new("RGB", (800, 600), "red").save(self.camera / name)
        keys = self.publish()
        warm = self.live.thumbnail(keys["a.jpg"])
        started, release = threading.Event(), threading.Event()
        original = cache._generate

        def slow(row):
            started.set()
            release.wait(5)
            return original(row)

        with patch.object(cache, "_generate", side_effect=slow) as generate, ThreadPoolExecutor(3) as pool:
            jobs = [pool.submit(self.live.thumbnail, keys["b.jpg"]) for _ in range(2)]
            try:
                self.assertTrue(started.wait(3))
                self.assertEqual(pool.submit(self.live.thumbnail, keys["a.jpg"]).result(2), warm)
            finally:
                release.set()
            self.assertEqual(jobs[0].result(), jobs[1].result())
            generate.assert_called_once()

    def test_full_decode_and_eviction(self):
        exif = Image.Exif()
        exif[274] = 6
        for name in ("a.jpg", "b.jpg"):
            Image.new("RGB", (1200, 900), "red").save(self.camera / name, exif=exif)
        keys = self.publish()
        with patch.object(cache, "MAX_ENTRIES", 1):
            for key in keys.values():
                with Image.open(BytesIO(self.live.thumbnail(key))) as photo:
                    self.assertEqual(photo.size, (360, 480))
                    self.assertEqual(photo.format, "JPEG")
        with closing(sqlite3.connect(self.live.thumb_cache)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM previews").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
