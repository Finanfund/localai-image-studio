"""Synthetic receipt chains. Never open media or the workstation catalog."""

from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

import phone_manifest as manifest


class PhoneMapping(unittest.TestCase):
    def setUp(self):
        self.row = dict(id=4, name="sample.heic", path="DCIM/Camera/", modified=99,
                        size=300, mime="image/heic", width=16, height=20)
        self.evidence = {(4, "sample.heic", 300, 99): "c"*64}
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            create table files(file_id,sha256,size,path,drive,lcn,state,read_bytes,read_error,asset_key);
            create table assets(asset_key,sha256,size,width,height,media_kind,best_id,parse_error);
            create table verified_versions(dst_file,src_file,root_file,receipt_id,kind,steps,dst_hash,root_hash);
            create table receipts(id,kind,src_file,dst_file,src_hash,dst_hash,verification);
            create table decoder_checks(sha256,decode);
            create table image_probe(digest);
        """)
        for i, letter in enumerate("abc", 1):
            h = letter * 64
            self.db.execute("insert into files values(?,?,?,?,'media',?,'full',?,null,?)",
                            (i, h, i*100, str(Path(letter).absolute()), i, i*100, h))
            self.db.execute("insert into assets values(?,?,?,20,16,'image',?,null)", (h,h,i*100,i))
            if i > 1:
                kind = "jpeg_to_heif" if i == 2 else "heif_rewrap"
                self.db.execute("insert into verified_versions values(?,?,1,?,?,?,?,?)",
                                (i, i-1, i, kind, i-1, h, "a"*64))
                self.db.execute("insert into receipts values(?,?,?,?,?,?,'both_checked')",
                                (i, kind, i-1, i, "abc"[i-2]*64, h))

    def one(self, **changes):
        with patch.object(manifest, "rows", return_value=[self.row | changes]):
            return list(manifest.build(self.db, None, self.evidence))[0]

    def test_earliest_checked_source(self):
        row = self.one()
        self.assertEqual((row["phone_sha256"], row["sha256"], row["lcn"]), ("c"*64, "a"*64, 1))
        self.assertTrue(self.row.items() <= row.items())

    def test_name_and_size_are_insufficient(self):
        for change in (dict(id=5), dict(modified=100), dict(path="DCIM/Other/"),
                       dict(name="SAMPLE.HEIC"), dict(size=301)):
            self.assertNotIn(manifest.identity(self.row | change), self.evidence)

    def test_changed_crop_uses_exact(self):
        self.db.execute("update assets set width=19 where best_id=1")
        self.assertEqual(self.one()["sha256"], "c"*64)

    def test_broken_intermediate_receipt_uses_exact(self):
        self.db.execute("update receipts set verification='output_only' where id=2")
        self.assertEqual(self.one()["lcn"], 3)

    def test_conflicting_roots_use_exact(self):
        self.db.execute("insert into verified_versions values(9,8,8,8,'heif_rewrap',1,?,?)",
                        ("c"*64,"b"*64))
        self.assertEqual(self.one()["lcn"], 3)

    def test_warned_root_uses_exact(self):
        self.db.execute("insert into decoder_checks values(?,'decoder_warning')", ("a"*64,))
        self.assertEqual(self.one()["lcn"], 3)

    def test_missing_full_copy_unresolved(self):
        self.db.execute("update files set read_bytes=10 where file_id=3")
        self.assertEqual(self.one(), self.row | {"file": None})

    def test_duplicate_phone_entries_rejected(self):
        with patch.object(manifest, "rows", return_value=[self.row, self.row]):
            with self.assertRaises(ValueError):
                list(manifest.build(self.db, None, self.evidence))


if __name__ == "__main__":
    unittest.main()
