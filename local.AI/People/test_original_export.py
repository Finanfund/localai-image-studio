import hashlib
import json
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
import unittest
import original_export as ex
import original_manifest as om
from phone_delta import check
from phone_snapshot import parse
from publish_people import validate
from original_worker import ordered, raw_batches, prefetched
from unittest.mock import patch
from types import SimpleNamespace
import io


class ExportTests(unittest.TestCase):
    def test_media_query_does_not_accept_path_escape_or_truncated_rows(self):
        data = (b"Row: 0 _id=1234, _size=1024, date_modified=100, mime_type=image/jpeg, "
                b"width=64, height=48, relative_path=DCIM/Camera/Test/, _display_name=example, 1.jpg")
        item, = parse(data)
        self.assertEqual(item["name"], "example, 1.jpg")
        for bad in (data.replace(b"Camera",b"Screenshots"), data.replace(b"Test",b".."),
                    data.replace(b"Row: 0",b"Row: 1"), data[:-30]):
            with self.assertRaises(ValueError):
                list(parse(bad))

    def test_read_order_across_huge_frames_and_prefetch(self):
        approved = patch("original_worker.m.approved_original", side_effect=Path)
        approved.start()
        self.addCleanup(approved.stop)
        opened = []
        class FakeFile(io.BytesIO):
            def fileno(self):
                return 9
        def fake_open(path, mode):
            opened.append(path.name)
            return FakeFile(b"test")
        rows = [(f"{index:064x}",str(Path("synthetic", str(index)).absolute()),4,"media",index+1,width,4000)
                for index,width in enumerate([6000]*9+[24000,23000]+[6000]*8+[17000])]
        with patch.object(Path,"open",fake_open), patch("original_worker.os.fstat",return_value=SimpleNamespace(st_size=4)), \
                patch("original_worker.w.checkpoint"), patch("original_worker.decode",return_value=None):
            batches = list(raw_batches(rows))
        self.assertEqual(opened, [str(i) for i in range(len(rows))])
        self.assertEqual([r[0] for batch in batches for r in batch], [r[0] for r in rows])
        opened.clear()
        stats = dict(read=0, bytes=0)
        with patch.object(Path,"open",fake_open), patch("original_worker.os.fstat",return_value=SimpleNamespace(st_size=4)), \
                patch("original_worker.w.checkpoint"), patch("original_worker.decode",return_value=None):
            batches = list(prefetched(rows,stats))
        self.assertEqual(stats["bytes"],4*len(rows))
        self.assertEqual(opened, [str(i) for i in range(len(rows))])
        self.assertEqual([r[0] for batch in batches for r in batch], [r[0] for r in rows])
        with patch("original_worker.w.checkpoint", side_effect=InterruptedError()):
            with self.assertRaises(InterruptedError):
                list(prefetched(rows,stats))

    def test_source_order_is_stable_when_sort_keys_repeat(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("create table sources(hash,file,size,drive,lcn,w,h)")
            db.executemany("insert into sources values(?,null,0,?,?,0,0)",
                           [("album","media",3), ("frame","media",2), ("new","phone",0),
                            ("first","media",0), ("old","media",1)])
            self.assertEqual([r[0] for r in ordered(db)], ["first","old","frame","album","new"])
            db.execute("insert into sources values('other',null,0,'media',2,0,0)")
            self.assertEqual([r[0] for r in ordered(db)][2:4], ["frame", "other"])

    def test_keys_and_failures(self):
        entry = dict(id=122, size=555, modified=987, name="sample.heic", path="DCIM/Camera/")
        k = check(entry)
        self.assertEqual(k, hashlib.sha256(b"122\n555\n987").hexdigest()[:32])
        for bad in ("DCIM/Camera/../else/", "DCIM/Other/", "/DCIM/Camera/"):
            with self.assertRaises(ValueError):
                check(entry | {"path":bad})
        row = (k,1,0.,0.,.5,.5,1.)
        for partial in (False, True):
            payload = ex.encode(dict(cloud=[row],phone=[row]),partial)
            self.assertEqual(validate(payload), (1,1))
            with self.assertRaises(ValueError):
                validate(payload[:-1] + b"x")
        for rows in ([row,row], [(k,0,*row[2:])], [(k,1,1,0,.5,.5,1)]):
            with self.assertRaises(ValueError):
                ex.encode(dict(cloud=rows,phone=[]))

    def test_alias_and_phone_binary(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with closing(sqlite3.connect(root / "people.sqlite")) as db:
                db.executescript("""
                create table photos(id,width,height,status);
                insert into photos values('one',800,400,'ok');
                create table faces(photo_id,person_id,x1 real,y1 real,x2 real,y2 real,score);
                insert into faces values('one',11,200,100,600,300,0.9);
                insert into faces values('one',null,200,100,600,300,0.9);
                """)
            with closing(sqlite3.connect(root / "sources.sqlite")) as db, db:
                db.execute("create table links(source,handle,hash)")
                db.executescript("create table sources(hash); insert into sources values('one');")
                for source, key in [('cloud','e'),('cloud','a'),('phone','b')]:
                    db.execute("insert into links values(?,?,'one')",(source,key*32))
            self.assertEqual(ex.export(root), (2,1))
            data = (root / "people-v1.bin").read_bytes()
            self.assertEqual(len(data), 118)
            magic, rev, a, b = ex.HEADER.unpack_from(data)
            self.assertEqual((magic,a,b), (b"LFP1",2,1))
            self.assertEqual(ex.ENTRY.unpack_from(data,28),
                             (b"\xaa"*16,11,16384,16384,49151,49151,58982))
            self.assertEqual(ex.ENTRY.unpack_from(data,88)[0],b"\xbb"*16)
            with closing(sqlite3.connect(root / "sources.sqlite")) as db, db:
                db.execute("insert into sources values('pending')")
            ex.export(root)
            self.assertEqual((root / "people-v1.bin").read_bytes()[:4],b"LFPP")
