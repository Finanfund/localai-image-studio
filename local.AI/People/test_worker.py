import sqlite3
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

import cv2
import numpy as np
import worker as w
from verify import verify


class FakeEngine:
    def run(self, images):
        return [[((10, 12, 85, 92), .95, np.eye(1, 512, dtype=np.float32)[0])] for _ in images]


def process(db, engine, batch, elapsed):
    result, = w.pipeline(db, engine, [batch], lambda: elapsed)
    return result[1]


class WorkerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        scoped = patch.object(w, "ROOT", self.root)
        scoped.start()
        self.addCleanup(scoped.stop)
        self.db = sqlite3.connect(":memory:")
        self.pack = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.addCleanup(self.pack.close)
        self.pack.executescript("create table previews(id,data);create table aliases(id,target);"
                                "insert into aliases values('copy','1');")
        data = cv2.imencode(".jpg", np.zeros((100, 150, 3), np.uint8))[1].tobytes()
        self.pack.executemany("insert into previews values(?,?)", [(str(i), data) for i in range(19)])
        self.pack.execute("insert into previews values('bad',X'00')")
        self.ids = {str(i) for i in range(19)} | {"bad"}

    def test_checkpoint_and_aliases(self):
        args = self.db, "revision", self.ids, {"copy": "1"}
        self.assertEqual(w.initialize(*args), set())
        gen = w.batches(self.pack, set())
        self.assertEqual(process(self.db, FakeEngine(), next(gen), 1), (16, 0))
        gen.close()
        done = w.initialize(*args)
        self.assertEqual(len(done), 16)
        remaining, = w.batches(self.pack, done)
        (self.root / "stop.worker").touch()
        with self.assertRaises(w.Pause):
            process(self.db, FakeEngine(), remaining, 2)
        (self.root / "stop.worker").unlink()
        self.assertEqual(process(self.db, FakeEngine(), remaining, 2), (3, 1))
        self.assertEqual(w.initialize(*args), self.ids)
        self.db.execute("update faces set person_id=1")
        self.assertEqual(self.db.execute("select count(*) from photo_people").fetchone(), (20,))
        self.assertEqual(self.db.execute("select photos from people").fetchone(), (19,))
        with self.assertRaises(RuntimeError):
            w.initialize(self.db, "changed", self.ids, {"copy": "1"})

    def test_unindexed_preview_rejected(self):
        path = self.root / "index.sqlite"
        db = sqlite3.connect(path)
        db.executescript("create table album(revision);insert into album values('test');"
                         "create table photos(id,duplicateOf);insert into photos values('1','');")
        db.close()
        with self.assertRaises(ValueError):
            w.source(self.pack, path)

    def test_early_yield_flushes_progress_and_nonprefix_skip(self):
        import json
        db = sqlite3.connect(self.root / "people.sqlite")
        self.addCleanup(db.close)
        w.initialize(db, "rev", self.ids, {})
        generator = w.batches(self.pack, {"0", "1", "4"}, size=3)
        batch = next(generator)
        generator.close()
        self.assertEqual([row[0] for row in batch], ["2", "3", "5"])
        w.publish(dict(stage="index", done=0, faces=0))
        process(db, FakeEngine(), batch, 3.5)
        w.publish_checkpoint()
        status = json.loads((self.root / "progress.json").read_text())
        self.assertEqual((status["done"], status["faces"], status["effective_seconds"]), (3, 3, 3.5))

    def test_invalid_face_rolls_back(self):
        w.initialize(self.db, "rev", self.ids, {})
        batch = next(w.batches(self.pack, set()))
        engine = FakeEngine()
        rows = engine.run(batch)
        rows[-1][0][2][:] = 0
        with patch.object(engine, "run", return_value=rows), self.assertRaises(ValueError):
            process(self.db, engine, batch, 1)
        self.assertEqual(self.db.execute("select count(*) from photos").fetchone(), (0,))

    def test_read_only_verifier_on_complete_and_incomplete_databases(self):
        folder = self.root / "people"
        folder.mkdir()
        cloud = self.root / "cloud-drive"
        cloud.mkdir()
        with sqlite3.connect(cloud / "index.sqlite") as catalog:
            catalog.executescript("create table album(revision);insert into album values('rev');")
        catalog.close()
        self.pack.commit()
        target = sqlite3.connect(cloud / "previews-ssd-v1.sqlite")
        self.pack.backup(target)
        target.close()
        w.initialize(self.db, "rev", self.ids, {"copy": "1"})
        results = list(w.pipeline(self.db, FakeEngine(), w.batches(self.pack, set()), lambda: 2))
        self.assertEqual([r[0] for r in results], [16, 4])
        index = sqlite3.connect(folder / "people.sqlite")
        self.addCleanup(index.close)
        self.db.backup(index)
        with self.assertRaisesRegex(ValueError, "not finished"):
            verify(self.root)
        with index:
            index.execute("update faces set person_id=1")
            index.execute("update run set ready=1")
        summary = verify(self.root)
        self.assertEqual((summary["people"], summary["photos"], summary["faces"], summary["bad"]),
                         (1, 20, 19, 1))
