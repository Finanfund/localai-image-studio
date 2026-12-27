"""Synthetic camera inventory, embedded preview and atomic merge checks."""
from io import BytesIO
from pathlib import Path
import os
import sqlite3
import struct
import sys
import tempfile
import unittest

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import build_index, CloudDrive
from cloud_inventory import inventory_rows, publish, stage


def synthetic_camera(path):
    with Image.new("RGB", (160, 120), "navy") as preview, BytesIO() as buf:
        preview.save(buf, "JPEG")
        thumb = buf.getvalue()
    # One orientation field in IFD0, then the IFD1 thumbnail offsets.
    exif = b"Exif\0\0II*\0" + struct.pack("<IH", 8, 1)
    exif += struct.pack("<HHIII", 274, 3, 1, 6, 26)
    exif += struct.pack("<H", 2) + struct.pack("<HHII", 513, 4, 1, 56)
    exif += struct.pack("<HHIII", 514, 4, 1, len(thumb), 0) + thumb
    with Image.new("RGB", (900, 600), "teal") as image:
        image.save(path, "JPEG", exif=exif)


class InventoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.drive = self.root.drive.upper()
        self.dest = self.root / "cloud-drive" / "index.sqlite"
        self.stage = self.dest.with_name("building.sqlite")
        self.source = self.root / "media.sqlite"
        self.img = self.root / "camera.jpg"
        empty = self.root / "empty"
        empty.mkdir()
        build_index(self.root, [empty])
        synthetic_camera(self.img)
        db = sqlite3.connect(self.source)
        with db:
            db.executescript("""
                CREATE TABLE files(id INTEGER,path TEXT,size INTEGER,mtime INTEGER,kind TEXT,ext TEXT);
                CREATE TABLE camera(id INTEGER,role TEXT,model TEXT,dt TEXT);
                CREATE TABLE prior(id INTEGER,width INTEGER,height INTEGER);
                CREATE TABLE meta(id INTEGER,width INTEGER,height INTEGER);
            """)
            for i, (model, role, ext) in enumerate([
                    ("Cam A", "camera_numbered", "jpg"), ("Cam A", "video_cover", "jpg"),
                    ("Cam A", "camera_other", "png"), ("other", "video_cover", "jpg")]):
                s = self.img.stat()
                db.execute("INSERT INTO camera VALUES (?,?,?,'2022-08-17 13:00:00')", (i, role, model))
                db.execute("INSERT INTO files VALUES (?,?,?,?,'photo',?)",
                           (i, str(self.img), s.st_size, s.st_mtime_ns, ext))
                db.execute("INSERT INTO meta VALUES (?,900,600)", (i,))
        db.close()

    def test_indexed_only_orientation_and_resume(self):
        self.assertEqual(len(inventory_rows(self.source)), 1)
        live = CloudDrive(self.root)
        before = live.index()
        self.assertEqual(stage(self.source, self.dest, self.stage, self.drive), 1)
        self.assertEqual(stage(self.source, self.dest, self.stage, self.drive), 1)
        self.assertEqual(before, live.index())
        publish(self.source, self.dest, self.stage, self.dest, self.drive)
        after = live.index()
        self.assertNotEqual(before["revision"], after["revision"])
        item, = after["items"]
        self.assertEqual((item["width"], item["height"]), (600, 900))
        self.assertEqual(self.img, live.source(item["id"]))
        with Image.open(BytesIO(live.thumbnail(item["id"]))) as thumb:
            self.assertEqual(thumb.size, (106, 160))
        original = self.img.stat()
        data = bytearray(self.img.read_bytes())
        data[-12] ^= 1
        self.img.write_bytes(data)
        os.utime(self.img, ns=(original.st_atime_ns, original.st_mtime_ns))
        with self.assertRaises(FileNotFoundError):
            live.open_original(item["id"])

    def test_missing_item_cannot_publish(self):
        before = self.dest.read_bytes()
        self.img.unlink()
        stage(self.source, self.dest, self.stage, self.drive)
        with self.assertRaises(ValueError):
            publish(self.source, self.dest, self.stage, self.dest, self.drive)
        self.assertEqual(before, self.dest.read_bytes())

    def test_inventory_or_unrelated_database_cannot_be_used_as_staging(self):
        before = self.source.read_bytes()
        with self.assertRaises(ValueError):
            stage(self.source, self.dest, self.source, self.drive)
        self.assertEqual(self.source.read_bytes(), before)
        self.stage.write_bytes(before)
        with self.assertRaises(ValueError):
            stage(self.source, self.dest, self.stage, self.drive)
        self.assertEqual(self.stage.read_bytes(), before)

    def test_no_embedded_thumb_falls_back_to_jpeg(self):
        with Image.new("RGB", (900, 600), "navy") as photo:
            photo.save(self.img, "JPEG")
        stat = self.img.stat()
        db = sqlite3.connect(self.source)
        with db:
            db.execute("UPDATE files SET size=?,mtime=?", (stat.st_size, stat.st_mtime_ns))
        db.close()
        stage(self.source, self.dest, self.stage, self.drive)
        publish(self.source, self.dest, self.stage, self.dest, self.drive)
        live = CloudDrive(self.root)
        item, = live.index()["items"]
        with Image.open(BytesIO(live.thumbnail(item["id"]))) as photo:
            self.assertEqual(photo.size, (480, 320))
        self.assertEqual(live.source(item["id"]), self.img)
