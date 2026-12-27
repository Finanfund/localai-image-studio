"""Album grouping regression checks using only temporary records and empty files."""

from contextlib import closing
from itertools import groupby
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

WEB = Path(__file__).resolve().parent
sys.path[:0] = [str(WEB), str(WEB / ".deps")]
from media_library import _cursor, _file_stat, group_metadata, library_page, reference_times, submitted_inputs
from recycle_bin import RecycleBin


PROJECT, HIDDEN, A, B, C, D = (char * 32 for char in "efabcd")


def snapshot(keys):
    # Primary is deliberately last in the document.
    items = [{"id": key, "assetId": key} for key in (B, C, A)]
    return {"inputIds": keys, "document": {"groups": [{"items": items}], "primary": A,
                                           "settings": {"condition": True, "noise": 100, "count": 3}}}


class GroupedAlbumTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "test.sqlite"
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript("""
                CREATE TABLE projects(id,name);
                CREATE TABLE preferences(name);
                CREATE TABLE jobs(id,project,created,results,snapshot,state);
            """)
            db.executemany("INSERT INTO projects VALUES(?,?)", [(PROJECT, "visible"), (HIDDEN, "hidden")])
            db.execute("INSERT INTO preferences VALUES(?)", ("hidden:" + HIDDEN,))
            for project, keys in [(PROJECT, (A, B, C, D)), (HIDDEN, (A,))]:
                for key in keys:
                    folder = self.root / "input" / project / key
                    folder.mkdir(parents=True)
                    image = f"{project}/{key}/image.png"
                    record = dict(kind="image", id=key, width=1, height=1, name=key,
                                  filename=image, preview=image, thumb=f"{project}/{key}/thumb.webp",
                                  created="2026-01-01T00:00:00Z")
                    (folder / "asset.json").write_text(json.dumps(record), encoding="utf-8")
                    (folder / "image.png").touch()
            for n, keys in enumerate(([A, B], [A, B], [A, C, B], [A, B, C], [], [A]), 1):
                project = HIDDEN if n == 6 else PROJECT
                version = str(n) * 32
                folder = self.root / "output" / project / version
                folder.mkdir(parents=True)
                results = []
                for slot in ([3, 1] if n == 2 else [0]):
                    (folder / f"{slot}.png").touch()
                    results.append(dict(filename=f"{project}/{version}/{slot}.png",
                                        width=1, height=1, seed=n, slot=slot, generatedAt=10 - n))
                db.execute("INSERT INTO jobs VALUES(?,?,?,?,?,'complete')",
                           (version, project, 10 - n, json.dumps(results), json.dumps(snapshot(keys))))
            db.commit()

    def pages(self, limit, *, grouped=True, **options):
        before, items = None, []
        while True:
            page = library_page(self.root, self.db, before, grouped=grouped, limit=limit, **options)
            self.assertEqual(page.get("sort"), options.get("sort"))
            self.assertLessEqual(len(page["items"]), limit)
            items.extend(page["items"])
            self.assertLess(len(items), 30)
            before = page["next"]
            if not before:
                return items
            self.assertLessEqual(len(before), 320)

    def test_last_reference_use_uses_output_time_not_queue_time(self):
        self.assertEqual(reference_times(self.db, PROJECT), {A: 9, B: 9, C: 7})
        self.assertEqual(reference_times(self.db, HIDDEN), {})
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='queued',created=88,results='[]' WHERE id=?", ("1" * 32,))
            db.execute("UPDATE jobs SET state='running',results=? WHERE id=?",
                       (json.dumps([{"generatedAt": 52}, {"generatedAt": 34}]), "3" * 32))
            db.commit()
        self.assertEqual(reference_times(self.db, PROJECT), {A: 52, B: 52, C: 52})

    def test_groups_and_paging(self):
        items = self.pages(144)
        for size in (1, 2, 3, 5):
            self.assertEqual(self.pages(size), items)
        groups = {}
        for _, chunk in groupby(items, key=lambda item: item["groupKey"]):
            row = list(chunk)
            self.assertEqual([bool(item.get("groupStart")) for item in row], [True] + [False] * (len(row) - 1))
            self.assertTrue(all(item["project"] == PROJECT for item in row))
            ids = tuple(row[0]["inputIds"])
            self.assertEqual([item["assetId"] for item in row[:len(ids)]], list(ids))
            groups[ids] = [(item["created"], item["index"]) for item in row[len(ids):]]
        self.assertEqual(groups, {(D,): [], (A, B): [(9, 0), (8, 3), (8, 1)], (A, C, B): [(7, 0)],
                                  (A, B, C): [(6, 0)], (): [(5, 0)]})
        self.assertEqual(len(items), 15)
        outputs = library_page(self.root, self.db, None, kind="output")["items"]
        self.assertEqual({(i["url"], i["groupKey"]) for i in outputs},
                         {(i["url"], i["groupKey"]) for i in items if i["kind"] == "output"})
        secondary = library_page(self.root, self.db, None, kind="output", source_project=PROJECT, primary_asset_id=B)
        self.assertFalse(secondary["items"])

    def test_legacy_inputs(self):
        data = snapshot([])
        self.assertEqual(submitted_inputs(data), ())
        del data["inputIds"]
        self.assertEqual(submitted_inputs(data), (A, B, C))
        data["document"]["settings"]["condition"] = False
        self.assertEqual(submitted_inputs(data), ())

    def test_timeline_sort(self):
        for kind in ("all", "input", "output"):
            options = dict(grouped=False, project=PROJECT, kind=kind)
            legacy = self.pages(144, **options)
            for sort, expected in (("asc", legacy[::-1]), ("desc", legacy)):
                for size in (1, 3, 144):
                    self.assertEqual(self.pages(size, sort=sort, **options), expected)
        for grouped, sort in ((True, "asc"), (False, "first"), (False, "invalid")):
            with self.assertRaises(ValueError):
                self.pages(1, grouped=grouped, sort=sort)

    def test_group_sort(self):
        # The A+B combination spans another group's creation and a much
        # newer pending submission. D has no outputs and uses upload time.
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET created=4,results=json_set(results,'$[0].generatedAt',4,'$[1].generatedAt',5) WHERE id=?",
                       ("2" * 32,))
            db.execute("INSERT INTO jobs VALUES(?,?,100,'[]',?,'running')",
                       ("7" * 32, PROJECT, json.dumps(snapshot([A, B]))))
            db.commit()
        for sort, expected in (("latest", [(A, B), (D,), (A, C, B), (A, B, C), ()]),
                               ("first", [(D,), (A, C, B), (A, B, C), (A, B), ()])):
            options = dict(sort=sort, pending=True, project=PROJECT)
            items = self.pages(144, **options)
            self.assertEqual([tuple(i["inputIds"]) for i in items if i.get("groupStart")], expected)
            self.assertEqual([(i["submitted"], i["index"]) for i in items
                              if i["inputIds"] == [A, B] and i["kind"] == "output"],
                             [(100, 0), (100, 1), (100, 2), (9, 0), (4, 1), (4, 3)])
            for size in (1, 2, 4, 7):
                self.assertEqual(self.pages(size, **options), items)
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET results=json_set(results,'$[0].generatedAt',12) WHERE id=?", ("3" * 32,))
            db.commit()
        recent = self.pages(1, sort="latest", pending=True)
        self.assertEqual([i["inputIds"] for i in recent if i.get("groupStart")][:3], [[A, B], [D], [A, C, B]])
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET created=1 WHERE id=?", ("7" * 32,))
            db.commit()
        items = self.pages(1, sort="first", pending=True)
        self.assertEqual([i["submitted"] for i in items if i["inputIds"] == [A, B] and i["kind"] == "output"],
                         [1, 1, 1, 9, 4, 4])

    def test_generation_order_after_queue_move(self):
        # Version 2 submitted before 1, but ran after it. Version 3 was
        # submitted before both and generated between them.
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET results=json_set(results,'$[0].generatedAt',20) WHERE id=?", ("1" * 32,))
            db.execute("UPDATE jobs SET results=json_set(results,'$[0].generatedAt',30,'$[1].generatedAt',35) WHERE id=?",
                       ("2" * 32,))
            db.execute("UPDATE jobs SET results=json_set(results,'$[0].generatedAt',25) WHERE id=?", ("3" * 32,))
            db.commit()
        for sort, combos in (("first", [[A, C, B], [A, B]]), ("latest", [[A, B], [A, C, B]])):
            items = self.pages(1, sort=sort)
            self.assertEqual([i["inputIds"] for i in items if i.get("groupStart")][1:3], combos)
            self.assertEqual([(i["submitted"], i["index"]) for i in items
                              if i["kind"] == "output" and i["inputIds"] == [A, B]],
                             [(8, 1), (8, 3), (9, 0)])
            self.assertEqual(items, self.pages(144, sort=sort))
        legacy = self.pages(1)
        self.assertEqual([i["submitted"] for i in legacy if i["kind"] == "output" and i["inputIds"] == [A, B]],
                         [8, 8, 9])

    def test_interleaved_sparse_running_and_deleted_slots(self):
        # Later submission finishes between the first and last outputs of
        # version 2. Neither the slot ID nor the array position encodes time.
        version = "2" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("""UPDATE jobs SET state='running',
                          snapshot=json_set(snapshot,'$.document.settings.count',4),
                          results=json_set(results,'$[0].generatedAt',13,'$[1].generatedAt',5)
                          WHERE id=?""", (version,))
            db.commit()
            for sort in ("latest", "first", None):
                options = dict(sort=sort, pending=True)
                items = self.pages(1, **options)
                self.assertEqual(items, self.pages(144, **options))
                outputs = [i for i in items if i["kind"] == "output" and i["inputIds"] == [A, B]]
                self.assertEqual([(i["created"], i["index"], bool(i.get("pending"))) for i in outputs],
                                 [(8, 0, True), (8, 2, True), (13, 3, False), (9, 0, False), (5, 1, False)])
                self.assertEqual(outputs[2]["url"], f"/api/projects/{PROJECT}/versions/{version}/outputs/3")
            db.execute("UPDATE jobs SET state='complete',results=json_remove(results,'$[1]') WHERE id=?", (version,))
            db.commit()
        for sort in ("latest", "first", None):
            items = self.pages(1, sort=sort, pending=True)
            self.assertEqual([(i["created"], i["index"]) for i in items
                              if i["kind"] == "output" and i["inputIds"] == [A, B]], [(13, 3), (9, 0)])

    def test_generation_fallback(self):
        version = "2" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET results=json_remove(results,'$[0].generatedAt','$[1].generatedAt') WHERE id=?",
                       (version,))
            db.execute("UPDATE jobs SET results=json_set(results,'$[0].generatedAt',12) WHERE id=?", ("3" * 32,))
            db.commit()
        for slot, timestamp in ((3, 4), (1, 15)):
            os.utime(self.root / "output" / PROJECT / version / f"{slot}.png", (timestamp, timestamp))
        newest = self.pages(2, sort="latest")
        first = self.pages(2, sort="first")
        self.assertEqual([i["inputIds"] for i in newest if i.get("groupStart")][1], [A, B])
        self.assertEqual([i["inputIds"] for i in first if i.get("groupStart")][1:4], [[A, C, B], [A, B, C], [A, B]])
        for sort in ("latest", "first", None):
            items = self.pages(1, sort=sort)
            self.assertEqual([(i["created"], i["index"]) for i in items
                              if i["kind"] == "output" and i["inputIds"] == [A, B]], [(15, 1), (9, 0), (4, 3)])
            self.assertEqual(items, self.pages(144, sort=sort))
        # No valid file or generatedAt. A missing record falls back to its
        # submission time, without generating a phantom output tile.
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET created=16,results=? WHERE id=?",
                       (json.dumps([{"filename": f"{PROJECT}/{version}/missing.png"}]), version))
            db.commit()
        items = self.pages(1, sort="latest")
        self.assertEqual([i["inputIds"] for i in items if i.get("groupStart")][1], [A, B])
        self.assertFalse(any(i.get("version") == version for i in items))

    def test_group_file_checks(self):
        # Page one and its lookahead contain only input tiles. Timestamped
        # results need no checks yet, even for the first-generation sort.
        def checked_outputs(limit):
            with patch("media_library._file_stat", wraps=_file_stat) as checked:
                library_page(self.root, self.db, None, grouped=True, sort="first", limit=limit)
            return [path for (root, path), _ in checked.call_args_list if root.name == "output"]

        self.assertEqual(checked_outputs(1), [])
        version = "2" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET results=json_remove(results,'$[0].generatedAt','$[1].generatedAt') WHERE id=?",
                       (version,))
            db.commit()
        self.assertEqual(checked_outputs(1), [Path(PROJECT, version, "3.png")])
        paths = checked_outputs(144)
        self.assertEqual(len(paths), 6)
        self.assertEqual(len(set(paths)), 6)

    def test_bulk_trace_matches_paging_across_projects(self):
        copied = "7" * 32
        data = snapshot([B])
        data["document"]["primary"] = B
        data["primaryOrigin"] = A
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("INSERT INTO projects VALUES(?,?)", (copied, "copy"))
            for n in range(9):
                version = f"{n:032x}"
                folder = self.root / "output" / copied / version
                folder.mkdir(parents=True)
                results = []
                for slot in range(16):
                    (folder / f"{slot}.png").touch()
                    results.append(dict(filename=f"{copied}/{version}/{slot}.png",
                                        width=1, height=1, seed=n, slot=slot, generatedAt=n))
                db.execute("INSERT INTO jobs VALUES(?,?,?,?,?,'complete')",
                           (version, copied, n, json.dumps(results), json.dumps(data)))
            db.commit()
        options = dict(kind="output", source_project=PROJECT, primary_asset_id=A, sort="desc", limit=144)
        first = library_page(self.root, self.db, None, **options)
        self.assertIsNotNone(first["next"])
        second = library_page(self.root, self.db, first["next"], **options)
        with patch("media_library._attach_primaries", side_effect=AssertionError("duplicate snapshot read")):
            bulk = library_page(self.root, self.db, None, trace_all=True, **options)
        self.assertEqual(bulk, {**first, "items": first["items"] + second["items"], "next": None})
        self.assertEqual(len(bulk["items"]), 150)
        self.assertEqual({item["project"] for item in bulk["items"]}, {PROJECT, copied})
        hidden = library_page(self.root, self.db, None, trace_all=True, **{**options, "source_project": HIDDEN})
        self.assertFalse(hidden["items"])
        self.assertEqual(library_page(self.root, self.db, None, kind="output", trace_all=True, limit=1),
                         library_page(self.root, self.db, None, kind="output", limit=1))

    def test_trace_and_timeline_generation_times(self):
        # A matching running job has two persisted results whose timestamps
        # disagree with the order of both their slots and their file mtimes.
        version = "2" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("""UPDATE jobs SET state='running',
                          snapshot=json_set(snapshot,'$.document.settings.count',4),
                          results=json_set(results,'$[0].generatedAt',23,'$[1].generatedAt',28)
                          WHERE id=?""", (version,))
            db.execute("UPDATE jobs SET results=json_remove(results,'$[0].generatedAt') WHERE id=?", ("1" * 32,))
            db.commit()
        for job, slot, timestamp in ((version, 3, 100), (version, 1, 10), ("1" * 32, 0, 25)):
            os.utime(self.root / "output" / PROJECT / job / f"{slot}.png", (timestamp, timestamp))
        options = dict(grouped=False, kind="output", project=PROJECT)
        timeline = self.pages(144, **options)
        self.assertEqual([i["created"] for i in timeline], [28, 25, 23, 7, 6, 5])
        self.assertEqual([i["submitted"] for i in timeline[:3]], [8, 9, 8])
        for extra in ({}, dict(source_project=PROJECT, primary_asset_id=A)):
            for sort in (None, "desc", "asc"):
                self.assertEqual(self.pages(1, sort=sort, **options, **extra),
                                 timeline[::-1] if sort == "asc" else timeline)
        for sort in (None, "desc", "asc"):
            page = self.pages(1, pending=True, sort=sort, **options)
            self.assertEqual(page, self.pages(144, pending=True, sort=sort, **options))
            active = page[-4:] if sort == "asc" else page[:4]
            self.assertEqual([i["index"] for i in active], [3, 1, 0, 2] if sort == "asc" else [0, 2, 1, 3])
            self.assertTrue(all(i.get("running") for i in active))
            pending = active[-2:] if sort == "asc" else active[:2]
            self.assertTrue(all(i.get("pending") for i in pending))

    def test_ascending_running_slots(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?", ("1" * 32,))
            db.commit()
        options = dict(grouped=False, pending=True, sort="asc")
        items = self.pages(144, **options)
        self.assertEqual([i["index"] for i in items[-3:]], [0, 1, 2])
        self.assertTrue(all(i.get("running") for i in items[-3:]))
        self.assertEqual(self.pages(1, **options), items)

    def test_pending_cursor_compatibility(self):
        version = "1" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?", (version,))
            db.commit()
        # An open pre-update view already showed the running real output.
        # It must still see slots 1 and 2 exactly once in their old positions.
        group_head = (9, PROJECT, group_metadata(PROJECT, [A, B])["groupOrder"])
        for options, last_key in ((dict(kind="output"), (2, 9, "output", PROJECT, version, 0)),
                                  (dict(grouped=True, sort="latest"), (group_head, (9, version, 0)))):
            cursor = _cursor(last_key, legacy=True)
            rest = []
            while cursor:
                page = library_page(self.root, self.db, cursor, pending=True, limit=1, **options)
                rest.extend(page["items"])
                cursor = page["next"]
                self.assertLess(len(rest), 20)
            self.assertEqual([i["index"] for i in rest if i.get("version") == version], [1, 2])
        for invalid in ((2, 9, "output", PROJECT, version, 1),  # descending pending slots use -index
                        (1, 9, "output", PROJECT, version, -1), (2, 9, "output", PROJECT, version, -16)):
            with self.assertRaises(ValueError):
                library_page(self.root, self.db, _cursor(invalid), pending=True)
        with self.assertRaises(ValueError):
            library_page(self.root, self.db, _cursor(((1, *group_head), (None, version, 1))),
                         grouped=True, pending=True, sort="latest")

    def test_multiple_pending_submissions_in_same_group(self):
        newest = "7" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?", ("1" * 32,))
            db.execute("INSERT INTO jobs VALUES(?,?,100,'[]',?,'running')",
                       (newest, PROJECT, json.dumps(snapshot([A, B]))))
            db.commit()
        for options in (dict(grouped=False), dict(sort="first"), dict(sort="latest")):
            items = self.pages(1, pending=True, **options)
            self.assertEqual(items, self.pages(144, pending=True, **options))
            outputs = [i for i in items if i["kind"] == "output" and i["inputIds"] == [A, B]]
            self.assertEqual([(i["submitted"], i["index"]) for i in outputs[:5]],
                             [(100, 0), (100, 1), (100, 2), (9, 1), (9, 2)])
            self.assertTrue(all(i.get("pending") for i in outputs[:5]))
            self.assertFalse(any(i.get("pending") for i in outputs[5:]))

    def test_latest_floats_only_active_text_to_image_jobs(self):
        older, newer, history = (digit * 32 for digit in "574")
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?", (older,))
            db.execute("UPDATE jobs SET snapshot=? WHERE id=?", (json.dumps(snapshot([])), history))
            db.execute("INSERT INTO jobs VALUES(?,?,100,'[]',?,'running')",
                       (newer, PROJECT, json.dumps(snapshot([]))))
            db.commit()
        opts = dict(pending=True, sort="latest")
        items = self.pages(144, **opts)
        expected = [(newer, i, True) for i in (0, 1, 2)] + [(older, 1, True), (older, 2, True), (older, 0, False)]
        self.assertEqual([(i["version"], i["index"], bool(i.get("pending"))) for i in items[:6]], expected)
        self.assertEqual([i["groupKey"] for i in items[:6]],
                         [f"{PROJECT}:job:{newer}"] * 3 + [f"{PROJECT}:job:{older}"] * 3)
        self.assertEqual([i for i, item in enumerate(items[:6]) if item.get("groupStart")], [0, 3])
        self.assertEqual(items[6]["kind"], "input")
        self.assertEqual((items[-1]["groupKey"], items[-1]["version"]), ("unmatched", history))
        for size in (1, 2, 3, 5):
            self.assertEqual(self.pages(size, **opts), items)
        for options in (dict(sort="first", pending=True), dict(pending=True), dict(sort="latest")):
            items = self.pages(1, **options)
            self.assertEqual(items[0]["kind"], "input")
            self.assertEqual({i["groupKey"] for i in items if not i["inputIds"]}, {"unmatched"})
            self.assertEqual(items[-1]["groupKey"], "unmatched")

    def test_running_slots(self):
        version = "1" * 32
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=? OR project=?", (version, HIDDEN))
            db.execute("UPDATE jobs SET state='queued' WHERE id=?", ("2" * 32,))
            db.commit()
        for options in ({}, {"kind": "output"}, {"grouped": True}):
            legacy = library_page(self.root, self.db, None, **options)
            self.assertFalse(any(item.get("pending") for item in legacy["items"]))
            page = library_page(self.root, self.db, None, pending=True, **options)
            self.assertEqual(page["running"], [version])
            slots = [item for item in page["items"] if item.get("running")]
            self.assertEqual([item["index"] for item in slots], [1, 2, 0])
            self.assertIn("url", slots[-1])
            for slot in slots[:2]:
                self.assertTrue(slot["pending"])
                self.assertEqual(slot["name"], "正在执行")
                self.assertFalse({"url", "thumb", "deleteUrl", "heicUrl"} & slot.keys())
                self.assertEqual(slot["groupKey"], slots[-1]["groupKey"])
            if not options.get("grouped"):
                self.assertEqual(page["items"][:3], slots)
            items, cursor = [], None
            for _ in range(20):
                part = library_page(self.root, self.db, cursor, limit=1, pending=True, **options)
                items.extend(part["items"])
                cursor = part["next"]
                if not cursor:
                    break
            self.assertEqual(items, page["items"])
        self.assertFalse(library_page(self.root, self.db, None, kind="input", pending=True)["running"])
        self.assertFalse(library_page(self.root, self.db, None, project=HIDDEN, pending=True)["items"])

    def test_queued_slots_and_cursors(self):
        queued, running, standalone = (n * 32 for n in "125")
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='queued',results='[]' WHERE id=? OR id=? OR project=?",
                       (queued, standalone, HIDDEN))
            db.execute("UPDATE jobs SET state='running' WHERE id=?", (running,))
            db.commit()
        for grouped, sort in ((False, "asc"), (False, "desc"), (True, "first"), (True, "latest")):
            opts = dict(grouped=grouped, sort=sort)
            old = library_page(self.root, self.db, None, pending=True, **opts)
            self.assertEqual(old["running"], [running])
            self.assertFalse(any("jobState" in i for i in old["items"]))
            self.assertEqual(library_page(self.root, self.db, None, queued=True, **opts),
                             library_page(self.root, self.db, None, **opts))
            opts.update(pending=True, queued=True)
            page = library_page(self.root, self.db, None, limit=1, **opts)
            self.assertCountEqual(page["running"], [queued, running, standalone])
            items = self.pages(144, **opts)
            self.assertEqual(self.pages(1, **opts), items)
            slots = [i for i in items if i.get("pending")]
            self.assertCountEqual([(i["version"], i["index"]) for i in slots],
                                  [(v, n) for v in (queued, standalone) for n in range(3)] +
                                  [(running, 0), (running, 2)])
            for item in slots:
                active = item["version"] == running
                self.assertEqual(item["jobState"], "running" if active else "queued")
                self.assertEqual(item["name"], "正在执行" if active else "排队中")
            self.assertFalse(library_page(self.root, self.db, None, project=HIDDEN, **opts)["items"])
        for options in (dict(kind="input"), dict(kind="output", source_project=PROJECT, primary_asset_id=A)):
            page = library_page(self.root, self.db, None, pending=True, queued=True, **options)
            self.assertEqual(page["running"], [])
            self.assertFalse(any(i.get("pending") for i in page["items"]))

    def test_queued_submission_order_after_partial_output(self):
        running, queued = (n * 32 for n in "13")
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE jobs SET state='running',created=20,results=json_set(results,'$[0].generatedAt',40) WHERE id=?",
                       (running,))
            db.execute("UPDATE jobs SET state='queued',created=30,results='[]' WHERE id=?", (queued,))
            db.commit()
        opts = dict(pending=True, queued=True)
        for grouped, sort in ((True, "latest"), (True, "first"), (False, "desc"), (False, "asc")):
            options = dict(grouped=grouped, sort=sort, **opts)
            items = self.pages(144, **options)
            for limit in (1, 2, 4):
                self.assertEqual(self.pages(limit, **options), items)
            active = [(i["version"], i["index"]) for i in items if i.get("running")]
            expected = [(v, i) for v in (queued, running) for i in (2, 1, 0)]
            if sort == "asc":
                expected.reverse()
            self.assertEqual(active, expected)
            if sort == "first":
                # The running group has a historical generation at 8.
                self.assertEqual(items[0]["assetId"], D)
            if sort == "latest":
                self.assertEqual([i["assetId"] for i in items[:3]], [A, C, B])
                self.assertEqual([i["assetId"] for i in items[6:8]], [A, B])

        # v2 had already shown running slot 1 before slot 2 in both views.
        head = (1, 40, PROJECT, group_metadata(PROJECT, [A, B])["groupOrder"])
        for grouped, sort, key in ((True, "latest", (head, (None, running, 1, 20))),
                                   (False, "desc", (2, 20, "output", PROJECT, running, -1))):
            page = library_page(self.root, self.db, _cursor(key), grouped=grouped, sort=sort, limit=1, **opts)
            self.assertTrue(page["next"].startswith("v2."))
            self.assertEqual((page["items"][0]["version"], page["items"][0]["index"]), (running, 2))

    def test_queued_count_bounds(self):
        with closing(sqlite3.connect(self.db)) as db:
            for count in (None, True, 0, -1, 17, "3", 1, 16):
                data = snapshot([A])
                data["document"]["settings"]["count"] = count
                db.execute("UPDATE jobs SET state='queued',results='[]',snapshot=? WHERE id=?",
                           (json.dumps(data), "1" * 32))
                db.commit()
                for grouped in (False, True):
                    page = library_page(self.root, self.db, None, grouped=grouped, pending=True, queued=True)
                    expected = count if type(count) is int and count in (1, 16) else 0
                    self.assertEqual(sum(bool(i.get("pending")) for i in page["items"]), expected)

    def test_empty_sparse_and_stopped(self):
        version = "1" * 32
        with closing(sqlite3.connect(self.db)) as db:
            row = json.loads(db.execute("SELECT results FROM jobs WHERE id=?", (version,)).fetchone()[0])
            row[0]["slot"] = 1
            for state, results, expected in (("running", [], [0, 1, 2]), ("running", row, [0, 2]),
                                              ("stopping", row, []), ("cancelled", row, []),
                                              ("complete", row, []), ("error", [], [])):
                db.execute("UPDATE jobs SET state=?,results=? WHERE id=?", (state, json.dumps(results), version))
                db.commit()
                for grouped in (True, False):
                    page = library_page(self.root, self.db, None, grouped=grouped, pending=True)
                    self.assertEqual([item["index"] for item in page["items"] if item.get("pending")], expected)
                    self.assertEqual(page["running"], [version] if state == "running" else [])

    def test_archive_generation_times(self):
        files = Mock(root=self.root, archive=self.root / "archive")
        files.targets.return_value = []
        archive = RecycleBin(files)
        version = "2" * 32
        folder = files.archive / A
        images = folder / "files" / "0"
        images.mkdir(parents=True)
        with closing(sqlite3.connect(self.db)) as db:
            results = json.loads(db.execute("SELECT results FROM jobs WHERE id=?", (version,)).fetchone()[0])
        results[0]["generatedAt"] = 30
        del results[1]["generatedAt"]
        for result in results:
            image = images / Path(result["filename"]).name
            image.touch()
            os.utime(image, (20, 20))
        job = dict(id=version, project=PROJECT, snapshot=snapshot([A, B]), created=2, results=results)
        row = dict(id=A, project=PROJECT, version=version, records={"job": job}, deleted=99, action=None)
        path = f"output/{PROJECT}/{version}"
        manifest = dict(row, archiveId=A, paths=[path], files={path: "files/0"})
        (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        _, _, previews = archive.catalog(row)
        archive.link_primaries([row], {A: previews}, {PROJECT: "visible"})
        self.assertEqual([(item["index"], item["created"], item["submitted"]) for item in previews],
                         [(3, 30, 2), (1, 20, 2)])

    def test_archive_links(self):
        archive = RecycleBin.__new__(RecycleBin)
        archive.store = Mock()
        archive.store.job.return_value = {"snapshot": snapshot([A, C]), "created": 2}
        job = {"id": "v", "snapshot": snapshot([A, B]), "created": 1}
        rows = [{"id": "version", "project": PROJECT, "records": {"job": job}}]
        previews = {"version": [dict(kind="input", assetId=A, url="archive-image")],
                    "single": [dict(kind="output", project=PROJECT, version=v) for v in ("v", "live")]}
        archive.link_primaries(rows, previews, {PROJECT: "visible"})
        self.assertEqual([photo["inputIds"] for photo in previews["single"]], [[A, B], [A, C]])
        self.assertTrue(all(photo["primaryUrl"] == "archive-image" for photo in previews["single"]))
        archive.store.job.assert_called_once_with(PROJECT, "live")


if __name__ == "__main__":
    unittest.main()
