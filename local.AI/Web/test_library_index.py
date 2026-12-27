"""Synthetic, metadata-only album index checks. No server, inference or real workspace."""
import asyncio
from collections import Counter
import gzip
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

WEB = Path(__file__).resolve().parent
sys.path[:0] = [str(WEB), str(WEB / ".deps")]
from aiohttp.test_utils import make_mocked_request

import media_library
from server import Studio
import test_queue_review
from workspace import Workspace, new_document


class LibraryIndexTest(unittest.IsolatedAsyncioTestCase):
    fake_document = test_queue_review.QueueReviewTest.fake_document
    call = test_queue_review.QueueReviewTest.call
    submit = test_queue_review.QueueReviewTest.submit

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        s = self.studio = Studio.__new__(Studio)
        s.root = s.app_root = s.state = Path(tmp.name)
        (s.root / "dist/assets").mkdir(parents=True)
        s.control = s.active_job = None
        s.pending_jobs, s.jobs_available = [], asyncio.Event()
        s.media_slots = asyncio.Semaphore(2)
        s.hosts, s.signed_in = {"localhost"}, lambda _: True
        s.store = Workspace(s.state / "studio.sqlite")
        self.addCleanup(s.store.close)
        s.sensor = SimpleNamespace(snapshot={})
        s.model_cache_status = lambda: {}
        s.deletions = SimpleNamespace(bin=SimpleNamespace(lock=asyncio.Lock()))
        s.previews, s.uploads = Mock(root=s.root), Counter()
        self.app = s.app()
        self.app.freeze()
        self.project = s.store.projects()[0]["id"]
        self.path = f"/api/projects/{self.project}/jobs"
        self.document = self.fake_document(self.project)
        self.document["settings"].update(count=3, condition=True)
        for path in (s.root / "input").glob("*/*/asset.json"):
            path.with_name("image.png").touch()

    async def index(self, revision=None):
        path = "/api/library/index" + ("?revision=" + revision if revision else "")
        return await self.call("GET", path=path)

    def result(self, version, slot, generated):
        filename = f"{self.project}/{version}/{slot}.png"
        path = self.studio.root / "output" / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        return dict(slot=slot, generatedAt=generated, filename=filename, seed=42, width=32, height=64)

    async def test_index_matches_flat_pages_and_delta_replay(self):
        s = self.studio
        initial = await self.index()
        first = await self.submit()
        key = first.split("/")[1]
        s.transition_job(key, "running", {}, [self.result(key, 1, 42)])
        await self.submit()
        additions = await self.index(initial["revision"])
        album = await self.index()
        self.assertEqual(additions["changes"], [item for item in album["items"] if item["kind"] == "output"])
        self.assertEqual(album["revision"], (await self.call("GET", path="/api/status?gallery=album"))["libraryRevision"])
        self.assertEqual(album["revision"], (await self.call("GET", path="/api/gallery?pending=1"))["libraryRevision"])
        rows, before = [], None
        while True:
            page = media_library.library_page(s.root, s.state / "studio.sqlite", before, pending=True,
                                              queued=True, sort="desc", limit=2)
            rows.extend(page["items"])
            before = page["next"]
            if not before:
                break
        self.assertEqual(rows, album["items"])
        self.assertEqual([item["index"] for item in rows if item.get("version") == key], [2, 0, 1])
        with patch("media_library._index_items", side_effect=AssertionError("unexpected scan")):
            self.assertEqual(await self.index(album["revision"]), {"revision": album["revision"], "unchanged": True})
        with patch("media_library.list_assets", side_effect=AssertionError("scanned old assets")):
            s.transition_job(key, "complete", {}, [self.result(key, 1, 42)])
            delta = await self.index(album["revision"])
        self.assertEqual(delta["removed"], [f"output:{self.project}:{key}:{i}" for i in (0, 2)])
        self.assertEqual([x["created"] for x in delta["changes"]], [42])
        self.assertNotIn("running", delta["changes"][0])
        await self.call("PATCH", path=f"/api/projects/{self.project}/versions/{key}", body={"name":"v", "tags":[]})
        renamed = await self.index(delta["revision"])
        self.assertEqual(renamed["changes"], [])
        self.assertNotEqual(renamed["revision"], delta["revision"])
        visibility = f"/api/projects/{self.project}/visibility"
        await self.call("POST", path=visibility, body={"hidden": True})
        hidden = await self.index(album["revision"])
        self.assertEqual(set(hidden["removed"]), set(map(media_library._index_key, rows)))
        self.assertEqual(hidden["changes"], [])
        s.album.invalidate(project=self.project, assets=["f" * 32])
        hidden_update = await self.index(hidden["revision"])
        self.assertEqual((hidden_update["changes"], hidden_update["removed"]), ([], []))
        await self.call("POST", path=visibility, body={"hidden": False})
        visible = await self.index(hidden["revision"])
        self.assertEqual(visible["changes"], (await self.index("unknown"))["items"])
        self.assertEqual(visible["baseRevision"], hidden["revision"])
        s.signed_in = lambda _: False
        await self.call("GET", path="/api/library/index", status=401)

    async def test_card_changes_do_not_reread_historical_assets(self):
        s = self.studio
        route = "/api/gallery?pending=1"
        first = (await self.submit()).split("/")[1]
        initial = await self.call("GET", path=route)
        base = initial["galleryRevision"]
        status = await self.call("GET", path="/api/status")
        self.assertEqual(base, status["galleryRevision"])
        self.assertEqual(status["projectsRevision"], (await self.call("GET", path="/api/projects"))["projectsRevision"])
        s.album.invalidate(project=self.project, assets=["f" * 32])
        with patch.object(s, "selected_assets", side_effect=AssertionError("unexpected input read")):
            same = await self.call("GET", path=route + "&since=" + base)
        self.assertEqual((same["galleryRevision"], same["changed"], same["projects"]), (base, [], []))
        second = (await self.submit()).split("/")[1]
        delta = await self.call("GET", path=route + "&since=" + base)
        self.assertEqual(delta["changed"], [second])
        self.assertEqual([v["id"] for v in delta["projects"][0]["versions"]], [second])
        s.transition_job(first, "cancelled", {})
        removed = await self.call("GET", path=route + "&since=" + delta["galleryRevision"])
        self.assertEqual((removed["changed"], removed["projects"]), ([first], []))
        s.album.invalidate()
        full = await self.call("GET", path=route + "&since=" + base)
        self.assertNotIn("changed", full)
        self.assertEqual(len(full["projects"][0]["versions"]), 1)

    async def test_sampling_and_prompts_skip_refresh(self):
        s = self.studio
        review = await self.submit()
        before = await self.index()
        edit = await self.call("GET", review)
        doc = edit["document"]
        doc["prompts"][0]["text"] = "synthetic text"
        await self.call("PUT", path=self.path[:-5], body={"revision": 0, "document": doc})
        edit = await self.call("PATCH", review, {"document": doc, "editToken": edit["editToken"]})
        self.assertTrue((await self.index(before["revision"]))["unchanged"])
        doc["settings"].update(condition=False, noise=100)
        edit = await self.call("PATCH", review, {"document": doc, "editToken": edit["editToken"]})
        inputs = await self.index(before["revision"])
        self.assertTrue(inputs["changes"])
        self.assertTrue(all(row["inputIds"] == ["a" * 32] for row in inputs["changes"]))
        doc["settings"]["count"] = 2
        edit = await self.call("PATCH", review, {"document": doc, "editToken": edit["editToken"]})
        delta = await self.index(inputs["revision"])
        key = edit["id"]
        self.assertEqual(delta["removed"], [f"output:{self.project}:{key}:2"])
        s.transition_job(key, "running", {})
        live = await self.index(delta["revision"])
        self.assertEqual([x["jobState"] for x in live["changes"]], ["running"] * 2)

        async def run(job, report):
            report({"step": 2, "steps": 10})
            self.assertTrue((await self.index(live["revision"]))["unchanged"])
            result = self.result(key, 0, 123)
            report({"result": result})
            updates = await self.index(live["revision"])
            self.assertEqual([i["index"] for i in updates["changes"]], [1, 0])
            self.assertEqual(updates["changes"][1]["created"], 123)
            return [result]

        s.engine = SimpleNamespace(run=run)
        await s.generate_job(s.pending_jobs[0], 0, {})
        self.assertEqual((await self.index(live["revision"]))["removed"], [f"output:{self.project}:{key}:1"])

    async def test_asset_addition_and_missing_files(self):
        s = self.studio
        initial = await self.index()
        prior, added = "a" * 32, "d" * 32
        directory = s.root / "input" / self.project
        data = (directory / prior / "asset.json").read_text().replace(prior, added)
        (directory / added).mkdir()
        (directory / added / "asset.json").write_text(data)
        (directory / added / "image.png").touch()
        with patch("server.upload_assets", AsyncMock(return_value=[json.loads(data)])), \
                patch("media_library.list_assets", side_effect=AssertionError("scanned old assets")):
            await self.call("POST", path=f"/api/projects/{self.project}/assets", status=201)
            delta = await self.index(initial["revision"])
        self.assertEqual([item["assetId"] for item in delta["changes"]], [added])
        (directory / added / "image.png").unlink()
        s.album.invalidate()
        self.assertEqual((await self.index(delta["revision"]))["removed"], [f"input:{self.project}:{added}"])

    async def test_mid_scan_write_and_concurrent_readers(self):
        s = self.studio
        started, resume = asyncio.Event(), asyncio.Event()
        original = asyncio.to_thread

        async def delay(function, *args, **kwargs):
            result = await original(function, *args, **kwargs)
            if function == media_library._index_items and not started.is_set():
                started.set()
                await resume.wait()
            return result

        with patch("media_library.asyncio.to_thread", delay):
            first = asyncio.create_task(self.index())
            await asyncio.wait_for(started.wait(), 5)
            await self.submit()
            second = asyncio.create_task(self.index())
            resume.set()
            one, two = await asyncio.gather(first, second)
        self.assertEqual(one, two)
        self.assertEqual(one["revision"], s.album.revision)
        self.assertEqual(sum(bool(item.get("pending")) for item in one["items"]), 3)

    async def test_board_reorder_does_not_load_draft_or_old_history(self):
        s = self.studio
        for _ in range(4):
            await self.submit()
        for _ in range(2):
            s.transition_job(s.pending_jobs.pop(0)["id"], "complete", {})
        before = [job["id"] for job in s.pending_jobs]
        with patch.object(s.store, "project", side_effect=AssertionError("decoded draft")):
            board = await self.call("POST", "/reorder?board=1", {"order": before[::-1], "before": before})
            self.assertEqual(board, await self.call("GET", "?board=1"))
            self.assertEqual(len(board["jobs"]), 3)
            self.assertEqual({j["id"]: j["queuePosition"] for j in board["jobs"] if "queuePosition" in j},
                             {before[1]: 0, before[0]: 1})
            legacy = await self.call("POST", "/reorder", {"before": before[::-1], "order": before})
            self.assertEqual(set(legacy), {"jobs"})
            self.assertEqual(len(legacy["jobs"]), 4)
            await self.call("GET", path="/api/projects/notanid/jobs", status=400)
            await self.call("GET", path=f"/api/projects/{'e' * 32}/jobs", status=404)

    async def test_output_reads_project_scoped_results_only(self):
        s = self.studio
        key = (await self.submit()).split("/")[1]
        result = self.result(key, 2, 123)
        (s.root / "output" / result["filename"]).with_suffix(".webp").touch()
        s.transition_job(key, "complete", {}, [result])
        base = f"/api/projects/{self.project}/versions/{key}/outputs"
        queries = []
        s.store.db.set_trace_callback(queries.append)
        with patch.object(s, "heic_response", return_value=SimpleNamespace(headers={}, status=200)):
            for suffix in ("", "/thumb", "/download", "/heic"):
                request = make_mocked_request("GET", base + "/2" + suffix,
                                              headers={"Host": "localhost"}, app=self.app)
                self.assertEqual((await self.app._handle(request)).status, 200)
        self.assertEqual(len(queries), 4)
        self.assertTrue(all(q.startswith("SELECT results FROM jobs WHERE project=") for q in queries))
        await self.call("GET", path=base + "/0", status=404)
        await self.call("GET", path=base.replace(self.project, "e" * 32) + "/2", status=404)
        s.signed_in = lambda _: False
        await self.call("GET", path=base + "/2", status=401)

    async def test_targeted_snapshot_and_submitted_primary(self):
        s = self.studio
        key = (await self.submit()).split("/")[1]
        s.transition_job(key, "complete", {}, [self.result(key, 0, 123)])
        s.store.save_project(self.project, 0, new_document())
        path = f"/api/projects/{self.project}/versions/{key}"
        folder = s.root / "input" / self.project
        newest = folder / ("c" * 32) / "asset.json"
        newest.write_text(newest.read_text().replace("2026-01-01", "2026-12-31"))
        expected = {"primaryKnown": True, "primaryAsset": "a" * 32,
                    "primaryUrl": f"/api/projects/{self.project}/assets/{'a' * 32}/image"}
        with patch("server.list_assets", side_effect=AssertionError("scanned unrelated assets")), \
                patch.object(s.store, "project", side_effect=AssertionError("decoded draft")):
            snapshot = await self.call("GET", path=path)
            self.assertEqual([x["id"] for x in snapshot["assets"]], [c * 32 for c in "cab"])
            self.assertTrue(expected.items() <= snapshot["outputs"][0].items())
            (folder / ("b" * 32) / "asset.json").unlink()
            review = await self.call("GET", f"/{key}/review")
            self.assertEqual([x["id"] for x in review["assets"]], [c * 32 for c in "ac"])
            self.assertTrue(expected.items() <= review["outputs"][0].items())
        doc = new_document()
        no_primary = "d" * 32
        s.store.add_job({"id": no_primary, "project_id": self.project}, {"document": doc, "inputIds": []})
        s.transition_job(no_primary, "complete", {}, [self.result(no_primary, 0, 99)])
        gallery = await self.call("GET", path="/api/gallery?pending=1")
        versions = {v["id"]: v for v in gallery["projects"][0]["versions"]}
        self.assertTrue(expected.items() <= versions[key].items())
        self.assertNotIn("primaryUrl", versions[key]["outputs"][0])
        self.assertTrue(versions[no_primary]["primaryKnown"])
        self.assertNotIn("primaryAsset", versions[no_primary])
        output = next(x for x in (await self.index())["items"] if x.get("version") == no_primary)
        self.assertTrue(output["primaryKnown"])
        self.assertNotIn("primaryUrl", output)
        self.assertEqual(media_library.primary_metadata(self.project, {}), {})
        self.assertEqual(media_library.primary_metadata(self.project, {"primary": "bad"}), {})

    async def test_thousand_outputs_two_queries_and_gzip(self):
        s = self.studio
        snapshot = json.dumps({"inputIds": ["a" * 32], "document": self.document})

        def records():
            for i in range(125):
                key = f"{i:032x}"
                outputs = [self.result(key, slot, 8 * i + slot) for slot in range(8)]
                yield key, self.project, i, json.dumps(outputs), snapshot

        rows = await asyncio.to_thread(lambda: list(records()))
        with s.store.db:
            s.store.db.executemany("""INSERT INTO jobs(id,project,created,results,snapshot,state,progress)
                                      VALUES(?,?,?,?,?,'complete','{}')""", rows)
        queries = []
        connect = sqlite3.connect

        def trace(*args, **kwargs):
            db = connect(*args, **kwargs)
            db.set_trace_callback(queries.append)
            return db

        async def get(query="", encoding="gzip"):
            request = make_mocked_request("GET", "/api/library/index" + query, app=self.app,
                                          headers={"Host":"localhost", "Accept-Encoding":encoding})
            start = perf_counter()
            response = await self.app._handle(request)
            return response, (perf_counter() - start) * 1000

        with patch("media_library.sqlite3.connect", trace):
            response, cold = await get()
        self.assertEqual(len([q for q in queries if q.strip().startswith("SELECT")]), 2)
        self.assertEqual(response.headers["Content-Encoding"], "gzip")
        body = gzip.decompress(response.body)
        manifest = json.loads(body)
        self.assertEqual(len(manifest["items"]), 1002)
        query = "?revision=" + manifest["revision"]
        plain, warm = await get(encoding="gzip;q=0")
        self.assertEqual(plain.body, body)
        unchanged, hit = await get(query)
        self.assertTrue(json.loads(unchanged.body)["unchanged"])
        await self.submit()
        delta, change = await get(query)
        data = gzip.decompress(delta.body) if "Content-Encoding" in delta.headers else delta.body
        self.assertEqual(len(json.loads(data)["changes"]), 3)
        print(f"1002 rows: cold {cold:.1f} ms, cached plain {warm:.1f} ms, {len(body)} -> {len(response.body)} B; "
              f"unchanged {hit:.2f} ms/{len(unchanged.body)} B; queued delta {change:.1f} ms/{len(delta.body)} B")
