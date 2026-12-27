import sqlite3
import unittest
from unittest.mock import patch

import numpy as np

if __package__:
    from .cluster import cluster
else:
    from cluster import cluster


class ClusterTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE faces(id INTEGER PRIMARY KEY, photo_id TEXT, "
                        "x1, y1, x2, y2, score, embedding BLOB, person_id INTEGER)")
        cpu = patch("torch.cuda.is_available", return_value=False)
        cpu.start()
        self.addCleanup(cpu.stop)

    def add(self, photo, angle=0, score=0.95, side=100):
        vector = np.zeros(512, dtype="<f4")
        vector[:2] = np.cos(np.radians(angle)), np.sin(np.radians(angle))
        self.db.execute("INSERT INTO faces VALUES(NULL, ?, 0, 0, ?, ?, ?, ?, 99)",
                        (photo, side, side, score, vector.tobytes()))

    def labels(self):
        return [row[0] for row in self.db.execute("SELECT person_id FROM faces ORDER BY id")]

    def rebuild(self, checkpoint=lambda: None):
        self.db.commit()
        return cluster(self.db, checkpoint, lambda done, total: self.assertLessEqual(done, total))

    def test_quality_and_same_photo(self):
        for i in range(3):
            self.add(i)
        self.add(0, 5)
        self.add(4, 4, 0.68, 40)
        self.add(5, 4, 0.60)
        self.add(6, 4, side=32)
        self.add(7, 55, 0.70)
        self.assertEqual(self.rebuild(), {"people": 1, "assigned": 4, "unassigned": 4})
        self.assertEqual(self.labels(), [1, 1, 1, None, 1, None, None, None])

    def test_no_chain_or_ambiguous_border(self):
        for i, angle in enumerate([0, 1, 2, 88, 89, 90, 45]):
            self.add(i, angle)
        self.rebuild()
        self.assertEqual(self.labels(), [1, 1, 1, 2, 2, 2, None])

    def test_no_weak_core(self):
        for i in range(4):
            self.add(i, score=0.70)
        self.assertEqual(self.rebuild()["unassigned"], 4)
        self.assertEqual(self.labels(), [None] * 4)

    def test_large_group_and_rerun(self):
        for i in range(105):
            self.add(i, i / 100)
        for _ in range(2):
            self.assertEqual(self.rebuild()["assigned"], 105)
            self.assertEqual(self.labels(), [1] * 105)

    def test_rollback(self):
        for i in range(3):
            self.add(i)

        def cancel():
            if self.db.in_transaction and self.labels()[0] == 1:
                raise InterruptedError()

        with self.assertRaises(InterruptedError):
            self.rebuild(cancel)
        self.assertEqual(self.labels(), [99] * 3)
