"""Exercise the offline camera album using synthetic JPEGs and disposable state."""

from contextlib import closing
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import CloudDrive, build_index, MAX_THUMB, _record
import cloud_preview


class CloudDriveTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "state"
        self.camera = self.root / "camera"
        self.camera.mkdir()
        self.photo = self.camera / "a.JPG"
        self.album = CloudDrive(self.state)
        exif = Image.Exif()
        exif[274] = 6
        exif[306] = "2025:01:01 00:00:00"
        exif[34665] = {36867: "2019:01:01 00:00:00", 36881: "+08:00"}
        Image.new("RGB", (1200, 900), "red").save(self.photo, exif=exif)

    def publish(self):
        build_index(self.state, [self.camera])
        return self.album.index()["items"][0]["id"]

    def test_metadata_and_offline_browsing(self):
        self.assertEqual(self.album.index()["items"], [])
        self.assertFalse(self.state.exists())
        key = self.publish()
        self.assertRegex(key, "^[0-9a-f]{32}$")
        self.assertEqual(self.album.source(key), self.photo)
        with self.album.open_original(key) as stream:
            self.assertEqual(Path(stream.name).name, "a.JPG")
            self.assertEqual(stream.read(), self.photo.read_bytes())
        self.assertEqual(self.publish(), key)
        size = self.photo.stat().st_size
        self.photo.unlink()
        index = self.album.index()
        self.assertEqual(index["items"], [
            dict(id=key, name="a.JPG", width=900, height=1200, size=size, created=1546272000)
        ])
        rev = index["revision"]
        self.assertEqual(self.album.index(rev), {"revision": rev, "unchanged": True})
        data = self.album.thumbnail(key)
        self.assertLessEqual(len(data), MAX_THUMB)
        with Image.open(BytesIO(data)) as thumb:
            self.assertEqual(thumb.format, "WEBP")
            self.assertEqual(thumb.size, (360, 480))
            self.assertFalse(thumb.getexif())
        self.assertRaises(FileNotFoundError, self.album.source, key)

    def test_gpu_thumbnail_keeps_original_identity_date_and_rotation(self):
        normal = _record(self.camera, self.photo.name)
        gpu = Mock()
        gpu.encode.return_value = b"encoded thumbnail"
        accelerated = _record(self.camera, self.photo.name, gpu)
        self.assertEqual(normal[:-1], accelerated[:-1])
        self.assertEqual(accelerated[-1], gpu.encode.return_value)
        gpu.encode.assert_called_once()
        image, = gpu.encode.call_args.args
        self.assertLess(image.width, image.height)

    def test_explicit_folders_nonrecursive_and_fallback_date(self):
        nested = self.camera / "nested"
        nested.mkdir()
        other = nested / self.photo.name
        Image.new("RGB", (20, 15)).save(other)
        os.utime(other, (1700000000, 1700000000))
        Image.new("RGB", (10, 20)).save(self.camera / "bad.jpeg", "PNG")
        (self.camera / "broken.jpg").write_bytes(self.photo.read_bytes()[:-500])
        shutil.copy(self.photo, self.camera / "raw.ARW")
        result = build_index(self.state, [self.camera, self.camera])
        self.assertEqual((result["indexed"], result["skipped"]), (1, 2))
        initial = self.album.index()
        build_index(self.state, [nested, self.camera])
        latest = self.album.index(initial["revision"])
        self.assertNotEqual(initial["revision"], latest["revision"])
        first, second = latest["items"]
        self.assertEqual(first["created"], 1700000000)
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(second, initial["items"][0])
        self.assertEqual(self.album.source(first["id"]), other)

    def test_no_path_or_unindexed_access(self):
        key = self.publish()
        for bad in (None, "", str(self.photo), "../a.JPG", key.upper(), "0" * 32, key + ".jpg"):
            self.assertRaises(FileNotFoundError, self.album.thumbnail, bad)
            self.assertRaises(FileNotFoundError, self.album.source, bad)
        shutil.copy(self.photo, self.camera / "new.jpeg")
        self.assertEqual(len(self.album.index()["items"]), 1)

    def test_batch_preserves_missing_and_duplicate_slots(self):
        key = self.publish()
        expected = self.album.thumbnail(key)
        with patch.object(self.album, "_db", wraps=self.album._db) as connect:
            self.assertEqual(self.album.thumbnails([key, "0" * 32, "../bad", key]),
                             [expected, b"", b"", expected])
            connect.assert_called_once()
        self.assertRaises(ValueError, self.album.thumbnails, [key] * 33)

    @unittest.skipUnless(os.name == "nt", "Windows drive letters")
    def test_disconnected_volume_promotes_alias_and_restores_snapshot(self):
        primary = self.publish()
        first, second, extra = ("1" * 32, "2" * 32, "3" * 32)
        serial = str(2**64 - 7)
        with closing(sqlite3.connect(self.album.path)) as db, db:
            db.executescript(r"""
                ALTER TABLE photos ADD COLUMN date TEXT DEFAULT '';
                ALTER TABLE photos ADD COLUMN camera TEXT DEFAULT '';
                ALTER TABLE photos ADD COLUMN duplicateOf TEXT DEFAULT '';
                ALTER TABLE photos ADD COLUMN header BLOB;
                UPDATE photos SET folder='X:\camera';
                UPDATE album SET revision='new-publication';
            """)
            db.execute("UPDATE photos SET identity=?", (json.dumps([int(serial), 1, 2, 3, 4]),))
            for key in (first, second, extra):
                db.execute("""INSERT INTO photos
                    SELECT ?,name,width,height,created,size,?,?,digest,thumb,date,camera,?,header
                    FROM photos WHERE id=?""",
                    (key, "Y:\\camera", "[99, 1, 2, 3, 4]", "" if key == extra else primary, primary))
        before = self.album.path.read_bytes()
        devices = {"X:": serial, "Y:": "99"}
        with patch.object(self.album, "_device", side_effect=devices.get) as probe:
            full = self.album.index("new-publication")
            self.assertEqual(len(full["items"]), 4)
            thumb = self.album.thumbnail(primary)
            devices.pop("X:")
            partial = self.album.index(full["revision"])
            self.assertNotEqual(partial["revision"], full["revision"])
            self.assertEqual({i["id"]: i["duplicateOf"] for i in partial["items"]},
                             {first: "", second: first, extra: ""})
            self.assertTrue(self.album.index(partial["revision"])["unchanged"])
            probe.reset_mock()
            self.assertEqual(self.album.thumbnails([primary, first, second, primary]),
                             [b"", thumb, thumb, b""])
            self.assertEqual(probe.call_count, 2)
            with patch("cloud_drive._checked_file", side_effect=AssertionError), \
                    patch("cloud_preview.cached_preview", side_effect=AssertionError):
                self.assertRaises(FileNotFoundError, self.album.open_original, primary)
                self.assertRaises(FileNotFoundError, self.album.thumbnail, primary)
                self.assertRaises(FileNotFoundError, cloud_preview.preview, self.album, primary)
            devices["X:"] = str(int(serial) - 1)
            self.assertTrue(self.album.index(partial["revision"])["unchanged"])
            devices.pop("Y:")
            empty = self.album.index(partial["revision"])
            self.assertEqual(empty["items"], [])
            devices.update({"X:": serial, "Y:": "99"})
            self.assertEqual(self.album.index(empty["revision"]), full)
            self.assertEqual(self.album.thumbnail(primary), thumb)
        self.assertEqual(before, self.album.path.read_bytes())

    def test_optional_ssd_volume_cache_is_bound_to_publication(self):
        self.publish()
        with patch.object(self.album, "_device", side_effect=AssertionError):
            self.assertEqual(self.album.prepare_volumes(), 1)
        album = CloudDrive(self.state)
        with patch("cloud_drive._read_volumes", side_effect=AssertionError):
            current = album.index()
            self.assertTrue(album.index(current["revision"])["unchanged"])
        Image.new("RGB", (10, 15)).save(self.camera / "new.jpg")
        build_index(self.state, [self.camera])
        fresh = album.index(current["revision"])
        self.assertEqual(len(fresh["items"]), 2)
        album.volume_cache.write_bytes(b"interrupted")
        self.assertEqual(CloudDrive(self.state).index(), fresh)

    @unittest.skipUnless(os.name == "nt", "Windows mount mapping")
    def test_device_identity_checked_once_per_mount(self):
        with patch("cloud_drive._mount_target", return_value=r"\Device\HarddiskVolume88") as target, \
                patch("cloud_drive.os.stat") as root:
            root.return_value.st_dev = 5
            self.assertEqual(self.album._device("X:"), "5")
            self.assertEqual(self.album._device("X:"), "5")
            root.assert_called_once_with("X:\\")
            target.return_value = None
            self.assertIsNone(self.album._device("X:"))
            target.return_value = r"\Device\HarddiskVolume88"
            root.return_value.st_dev = 6
            self.assertEqual(self.album._device("X:"), "6")
            target.return_value = r"\Device\HarddiskVolume92"
            root.side_effect = OSError
            self.assertIsNone(self.album._device("X:"))

    def test_content_changes_with_same_size_and_timestamp(self):
        key = self.publish()
        info = self.photo.stat()
        # Change the JFIF density while keeping a valid JPEG and the same inode.
        data = bytearray(self.photo.read_bytes())
        data[15] += 1
        self.photo.write_bytes(data)
        os.utime(self.photo, ns=(info.st_atime_ns, info.st_mtime_ns))
        self.assertRaises(FileNotFoundError, self.album.source, key)
        self.assertNotEqual(self.publish(), key)
        self.assertRaises(FileNotFoundError, self.album.thumbnail, key)

    def test_identical_replacement_and_hard_link(self):
        key = self.publish()
        copy = self.camera / "copy.jpg"
        shutil.copy2(self.photo, copy)
        copy.replace(self.photo)
        self.assertRaises(FileNotFoundError, self.album.source, key)
        replacement = self.publish()
        self.assertNotEqual(replacement, key)
        copy.hardlink_to(self.photo)
        self.assertRaises(FileNotFoundError, self.album.open_original, replacement)
        self.assertEqual(build_index(self.state, [self.camera])["indexed"], 0)

    def test_reparse_parent_is_blocked(self):
        key = self.publish()
        other = self.root / "other"
        self.camera.rename(other)
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(other), str(self.camera))
        else:
            self.camera.symlink_to(other, target_is_directory=True)
        self.assertRaises(FileNotFoundError, self.album.source, key)
        self.assertRaises(FileNotFoundError, build_index, self.state, [self.camera])

    def test_failed_rebuild_keeps_previous_album(self):
        key = self.publish()
        with patch("cloud_drive._record", side_effect=OSError("disk offline")):
            self.assertRaises(OSError, build_index, self.state, [self.camera])
        self.assertEqual(self.album.source(key), self.photo)
        self.assertEqual(list(self.album.path.parent.iterdir()), [self.album.path])

    @unittest.skipUnless(os.name == "nt", "Windows file sharing")
    def test_cannot_replace_open_original(self):
        key = self.publish()
        with self.album.open_original(key):
            self.assertRaises(PermissionError, self.photo.unlink)
            self.assertRaises(PermissionError, self.photo.write_bytes, b"new")


if __name__ == "__main__":
    unittest.main()
