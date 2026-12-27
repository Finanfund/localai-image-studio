"""Check album enrichment with disposable JPEGs and a synthetic inventory."""
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import CloudDrive, build_index
from cloud_library import stage


class LibraryTest(unittest.TestCase):
    def test_metadata_duplicates_and_lazy_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "camera"
            folder.mkdir()
            Image.new("RGB", (80, 40), "red").save(folder / "a.jpg")
            (folder / "b.jpg").write_bytes((folder / "a.jpg").read_bytes())
            build_index(root, [folder])
            album = CloudDrive(root)
            old = album.index()
            key = old["items"][0]["id"]
            thumb = album.thumbnail(key)
            source = root / "source.sqlite"
            with closing(sqlite3.connect(source)) as db:
                db.executescript("""
                    CREATE TABLE files(file_id INTEGER PRIMARY KEY,path,ntfs_id,birth_ns,size,
                        mtime_ns,head_sha256,sha256,asset_key,state,ext,nlinks,read_error,drive,lcn);
                    CREATE TABLE assets(best_id,asset_key,sha256,captured,utc_offset,make,model,
                        width,height,orientation,primary_role,format);
                    CREATE TABLE decoder_checks(sha256,decode);
                    CREATE TABLE image_probe(digest,result);
                """)
                for i, name in enumerate(["a.jpg", "b.jpg", "new.jpg", "phone.jpg", "bad.jpg"]):
                    path = folder / name
                    if i >= 2:
                        Image.new("RGB", (40, 20), (0, 0, i * 50)).save(path)
                    stat = path.stat()
                    sha = hashlib.sha256(path.read_bytes()).hexdigest()
                    db.execute("""INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?,'full','jpg',1,NULL,'fixture',?)""",
                               (i, str(path), f"{stat.st_ino:016x}", getattr(stat, "st_birthtime_ns", 0),
                                stat.st_size, stat.st_mtime_ns, sha, sha, sha, i))
                    if i != 1:
                        db.execute("""INSERT INTO assets VALUES(?,?,?,?,'+08:00','Demo','Camera',
                                   40,20,6,?,'JPEG')""",
                                   (i, sha, sha, "2019-01-01 00:00:00" if i == 0 else None,
                                    "phone_capture" if i == 3 else "camera_numbered"))
                db.execute("INSERT INTO decoder_checks VALUES(?,'decode_error')", (sha,))
                db.commit()
            output = root / "staged" / "cloud-drive" / "index.sqlite"
            output.parent.mkdir(parents=True)
            result = stage(source, album.path, output)
            self.assertEqual((result["added"], result["duplicates"]), (1, 1))
            self.assertEqual(old, album.index())
            staged = CloudDrive(root / "staged")
            self.assertEqual(staged.thumbnail(key), thumb)
            first, second, last = staged.index(old["revision"])["items"]
            self.assertEqual(first["camera"], "Demo Camera")
            self.assertEqual((first["date"], first["created"]), ("2019-01-01", 1546272000))
            self.assertEqual({first["duplicateOf"], second["duplicateOf"]}, {"", min(first["id"], second["id"])})
            self.assertEqual((last["date"], last["created"], last["width"], last["height"]), ("", 0, 20, 40))
            self.assertEqual(staged.source(last["id"]), folder / "new.jpg")
            rerun = stage(source, output, root / "again.sqlite")
            self.assertEqual(rerun["added"], 0)
            self.assertEqual(rerun["revision"], result["revision"])
            (folder / "new.jpg").write_bytes(b"changed")
            with self.assertRaises(FileNotFoundError):
                staged.open_original(last["id"])
            with self.assertRaises(FileExistsError):
                stage(source, album.path, output)
            failed = root / "failed.sqlite"
            with self.assertRaises(sqlite3.OperationalError):
                stage(root / "missing.sqlite", album.path, failed)
            self.assertFalse(failed.exists())
