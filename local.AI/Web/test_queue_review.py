"""Exercise the queue API and worker with a temporary database and a fake engine."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from aiohttp.test_utils import make_mocked_request

WEB = Path(__file__).resolve().parent
sys.path.insert(0, str(WEB))
from server import Studio
from inference import Inference
from workspace import Workspace, new_document, variant_seeds


class VariantSeedTest(unittest.TestCase):
    def test_only_conflicting_slots_change(self):
        self.assertEqual(variant_seeds(100, 3, set()), ["100", "101", "102"])
        self.assertEqual(variant_seeds(100, 3, {101}), ["100", "103", "102"])
        self.assertEqual(variant_seeds(100, 3, {100, 102, 103}), ["104", "101", "105"])

    def test_noise_aliases_and_uint64_wrap(self):
        self.assertEqual(variant_seeds(0, 3, {2**32, 2**32 + 3}), ["4", "1", "2"])
        self.assertEqual(variant_seeds(2**64 - 1, 3, {0, 2}), [str(2**64 - 1), "3", "1"])
        self.assertEqual(variant_seeds(2**64 - 1, 1, {2**32 - 1}), ["0"])
        self.assertEqual(variant_seeds(0, 16, range(16)), list(map(str, range(16, 32))))


class QueueReviewTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        s = self.studio = Studio.__new__(Studio)
        s.root = s.app_root = Path(tmp.name)
        (s.root / "dist/assets").mkdir(parents=True)
        s.control = s.active_job = None
        s.pending_jobs, s.jobs_available = [], asyncio.Event()
        s.queue_paused = False
        s.hosts, s.signed_in = {"localhost"}, lambda _: True
        s.store = Workspace(s.root / "test.sqlite")
        self.addCleanup(s.store.close)
        self.app = s.app()
        self.app.freeze()
        self.project = s.store.projects()[0]["id"]
        self.path = f"/api/projects/{self.project}/jobs"
        self.document = self.fake_document(self.project)

    def fake_document(self, project):
        document = new_document()
        image, mask, other = ("a" * 32, "b" * 32, "c" * 32)
        for key in (image, mask, other):
            folder = self.studio.root / "input" / project / key
            folder.mkdir(parents=True)
            file = f"{project}/{key}/image.png"
            metadata = dict(id=key, kind="mask" if key == mask else "image", name=key, width=1, height=1,
                            created="2026-01-01", filename=file, preview=file, thumb=file, originAsset="f" * 32)
            (folder / "asset.json").write_text(json.dumps(metadata), encoding="utf-8")
        document["primary"] = image
        document["groups"][0]["items"] = [
            dict(id=image, assetId=image, maskId=mask, referenceSource="mask", comment="构图"),
            dict(id=other, assetId=other)]
        return document

    async def call(self, method, suffix="", body=None, status=200, *, path=None):
        request = make_mocked_request(method, (path or self.path) + suffix, headers={"Host": "localhost"}, app=self.app)
        request.json = AsyncMock(side_effect=body) if callable(body) else AsyncMock(return_value=body)
        response = await self.app._handle(request)
        if status is None:
            return response.status, json.loads(response.body)
        self.assertEqual(response.status, status, response.text)
        return json.loads(response.body)

    async def submit(self):
        job = await self.call("POST", body={"document": self.document}, status=202)
        self.assertEqual(job["progress"]["total"], self.document["settings"]["count"])
        return "/" + job["id"] + "/review"

    async def set_pause(self, paused, count):
        response = await self.call("PUT", body={"paused": paused}, path="/api/queue")
        self.assertIs(response["queuePaused"], paused)
        self.assertIs(type(response["queuedCount"]), int)
        self.assertEqual(response["queuedCount"], count)

    async def test_pause_empty_queue_and_validate_global_state(self):
        await self.set_pause(True, 0)
        for body in ({}, None, [], {"paused": None}, {"paused": 0}, {"paused": 1}, {"paused": "false"}):
            await self.call("PUT", body=body, status=400, path="/api/queue")
        await self.submit()
        other = self.studio.store.create_project("Other")["id"]
        path = f"/api/projects/{other}/jobs"
        await self.call("POST", body={"document": self.fake_document(other)}, status=202, path=path)
        for project_path in (self.path, path):
            board = await self.call("GET", "?board=1", path=project_path)
            self.assertIs(board["queuePaused"], True)
            self.assertEqual(board["queuedCount"], 2)
            self.assertEqual(len(board["jobs"]), 1)
        await self.set_pause(False, 2)
        self.assertIs((await self.call("GET", "?board=1", path=path))["queuePaused"], False)

    async def test_pause_between_batches_and_resume_edited_queue(self):
        s = self.studio
        started, finish, waiting = asyncio.Event(), asyncio.Event(), asyncio.Event()
        original_wait = s.jobs_available.wait

        async def wait_for_work():
            waiting.set()
            return await original_wait()

        s.jobs_available.wait = wait_for_work
        seen = []

        async def run(job, report):
            seen.append((job["id"], job["settings"]["count"]))
            if len(seen) == 1:
                report({"completed": 1})
                started.set()
                await finish.wait()
                report({"completed": 2})
            return []

        s.engine = SimpleNamespace(run=run)
        self.document["settings"]["count"] = 2
        first = await self.submit()
        cancel = await self.submit()
        worker = asyncio.create_task(s.worker())
        try:
            await asyncio.wait_for(started.wait(), 2)
            await self.set_pause(True, 1)
            await self.set_pause(True, 1)
            finish.set()
            await asyncio.wait_for(waiting.wait(), 2)
            self.assertEqual((await self.call("GET", first + "?status=1"))["state"], "complete")
            self.assertEqual(seen, [(first.split("/")[1], 2)])
            path = await self.submit()
            await asyncio.sleep(0)
            review = await self.call("GET", path)
            review["document"]["settings"]["count"] = 3
            await self.call("PATCH", path, {"document": review["document"], "editToken": review["editToken"]})
            await self.call("POST", cancel.replace("/review", "/stop"))
            self.assertEqual((await self.call("GET", cancel + "?status=1"))["state"], "cancelled")
            waiting.clear()
            await self.set_pause(False, 1)
            await asyncio.wait_for(waiting.wait(), 2)
            await self.set_pause(False, 0)
            self.assertEqual(seen, [(first.split("/")[1], 2), (review["id"], 3)])
            self.assertEqual((await self.call("GET", path + "?status=1"))["state"], "complete")
        finally:
            worker.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await worker

    async def test_board_keeps_older_running_job_and_only_latest_history(self):
        s = self.studio
        for _ in range(4):
            await self.submit()
        keys = [job["id"] for job in s.pending_jobs]
        s.active_job = (keys[0], None, 0)
        s.pending_jobs = s.pending_jobs[-1:]
        for i, key in enumerate(keys):
            s.store.db.execute("UPDATE jobs SET created=?,state=? WHERE id=?",
                               (i, ["running","complete","complete","queued"][i], key))
        s.store.db.commit()
        self.assertEqual([row["id"] for row in (await self.call("GET", "?board=1"))["jobs"]], [keys[3],keys[2],keys[0]])
        self.assertEqual(len((await self.call("GET"))["jobs"]), 4)
        s.active_job, s.pending_jobs = None, []
        self.assertEqual([row["id"] for row in (await self.call("GET", "?board=1"))["jobs"]], [keys[2]])

    async def test_controlled_update_preserves_pause_and_exact_submission_order(self):
        s = self.studio
        self.document["settings"].update(count=2, seed="18446744073709551615")
        one, two = (await self.submit(), await self.submit())
        edit = await self.call("GET", one)
        edit["document"]["settings"]["count"] = 3
        await self.call("PATCH", one, {"document": edit["document"], "editToken": edit["editToken"]})
        before = [one.split("/")[1], two.split("/")[1]]
        await self.call("POST", "/reorder", {"before": before, "order": before[::-1]})
        await self.set_pause(True, 2)
        payloads = [{k:v for k,v in job.items() if k != "editToken"} for job in s.pending_jobs]
        with self.assertRaises(RuntimeError):
            s.store.save_handoff(s.pending_jobs[:1])
        s.store.save_handoff(s.pending_jobs)
        s.store.close()
        s.store = Workspace(s.root / "test.sqlite")
        self.addCleanup(s.store.close)
        s.queue_paused = s.store.queue_paused()
        s.pending_jobs = []
        s.restore_queue()
        self.assertTrue(s.queue_paused)
        self.assertEqual(payloads, [{k:v for k,v in job.items() if k != "editToken"} for job in s.pending_jobs])
        self.assertEqual(s.pending_jobs[1]["variantSeeds"], ["18446744073709551615", "0", "1"])
        # A cancelled update must release only its own hold.
        s.update_request = s.root / "test.request"
        s.update_request.touch()
        s.check_update()
        self.assertTrue(s.queue_updating)
        s.jobs_available.clear()
        s.update_request.unlink()
        s.check_update()
        self.assertTrue(s.jobs_available.is_set())
        self.assertFalse(s.queue_updating)
        self.assertTrue(s.queue_paused)

    async def test_unplanned_shutdown_never_replays_jobs(self):
        s = self.studio
        path = await self.submit()
        s.store.close()
        s.store = Workspace(s.root / "test.sqlite")
        self.addCleanup(s.store.close)
        s.restore_queue()
        self.assertEqual(s.pending_jobs, [])
        self.assertEqual(s.store.job(self.project, path.split("/")[1])["state"], "error")

    async def test_gallery_live_inputs_follow_submission(self):
        store = self.studio.store
        self.document["settings"].update(condition=True)
        job = await self.call("POST", body={"document": self.document}, status=202)
        expected = ["a" * 32, "c" * 32]
        self.assertEqual(job["inputIds"], expected)
        store.save_project(self.project, store.project(self.project)["revision"], new_document())
        self.assertEqual((await self.call("GET"))["jobs"][0]["inputIds"], expected)
        self.path = "/api/gallery"
        self.assertEqual((await self.call("GET"))["projects"][0]["versions"], [])
        for state in ("queued", "running", "stopping"):
            store.update_job(job["id"], state, job["progress"])
            card, = (await self.call("GET", "?pending=1"))["projects"][0]["versions"]
            self.assertEqual((card["id"], card["state"]), (job["id"], state))
            self.assertEqual([item["id"] for item in card["inputs"]], expected)

    async def test_gallery_names_survive_completion_without_sending_prompts(self):
        self.document["prompts"] = [
            dict(id=str(i)*32, enabled=i != 1, title=t, text="private synthetic content")
            for i, t in enumerate(("A","B","C"))]
        job = await self.call("POST", body={"document":self.document}, status=202)
        self.studio.store.update_job(job["id"], "complete", {"message":"done"})
        row, = (await self.call("GET", path="/api/gallery?pending=1"))["projects"][0]["versions"]
        self.assertEqual(row["taskName"], "A+C")
        self.assertNotIn("private synthetic content", json.dumps(row))

    async def test_gallery_status_filters_jobs_and_preserves_slots(self):
        s = self.studio
        s.sensor = SimpleNamespace(snapshot={})
        s.model_cache_status = lambda: {}
        self.document["settings"].update(count=3)
        job = await self.call("POST", body={"document": self.document}, status=202)
        done = await self.call("POST", body={"document": self.document}, status=202)
        s.store.update_job(done["id"], "complete", done["progress"])
        s.active_job = (s.pending_jobs.pop(0)["id"], None, 0)
        progress = dict(total=3, completed=1, step=2, steps=10, message="sampling")
        result = dict(slot=1, seed="42", width=16, height=16)
        s.store.update_job(job["id"], "running", progress | dict(queueName="test", prompt="private"), [result])
        self.path = "/api/status"
        for view in ("album", "project"):
            entry, = (await self.call("GET", "?gallery=" + view))["galleryJobs"]
            self.assertEqual((entry["id"], entry["state"]), (job["id"], "running"))
            self.assertNotIn("private", json.dumps(entry))
            if view == "album":
                self.assertEqual(entry["progress"], progress)
                self.assertNotIn("outputs", entry)
            else:
                self.assertEqual(entry["progress"], progress | dict(queueName="test"))
                self.assertEqual([item["index"] for item in entry["outputs"]], [1])
        s.store.set_hidden(self.project, True)
        self.assertEqual((await self.call("GET", "?gallery=album"))["galleryJobs"], [])

    async def test_seed_plan_follows_queue_edits_and_actual_sampler(self):
        s = self.studio
        draft = s.store.project(self.project)
        for key, update in (("a", {"sourceSeed": "100"}), ("c", {"name": "图像 3 · 102.png"})):
            path = s.root / "input" / self.project / (key * 32) / "asset.json"
            path.write_text(json.dumps(json.loads(path.read_text()) | update), encoding="utf-8")
        self.document["settings"].update(seed="100", count=3, condition=True)
        self.document["groups"][0]["items"][0].update(maskId=None)
        job = await self.call("POST", body={"document": self.document, "variantSeeds": ["0"]}, status=202)
        url = "/" + job["id"] + "/review"
        review = await self.call("GET", url)
        self.assertEqual(review["variantSeeds"], ["103", "101", "104"])
        self.assertEqual(review["document"]["settings"]["seed"], "100")

        async def change(review, **settings):
            doc = deepcopy(review["document"])
            doc["settings"].update(settings)
            return await self.call("PATCH", url, {"editToken": review["editToken"], "document": doc})

        review = await change(review, condition=False, noise=100)
        self.assertEqual(review["variantSeeds"], ["100", "101", "102"])
        review = await change(review, noise=65)
        self.assertEqual(review["variantSeeds"], ["103", "101", "102"])
        review = await change(review, noise=100, condition=True, seed="101", count=4)
        expected = ["101", "105", "103", "104"]
        self.assertEqual(review["variantSeeds"], expected)
        self.assertEqual(s.store.project(self.project), draft)
        payload = s.pending_jobs[0]
        engine = Inference(s.root, install_root=WEB.parents[1])
        engine._require_idle_production = AsyncMock()
        engine._ensure_worker = AsyncMock()
        engine._check_memory = lambda *args, **kwargs: {}
        engine._process = SimpleNamespace(poll=lambda: None)
        engine._prepare_refs = lambda refs, *args: (refs, None)
        seen = []

        async def sample(graph, progress):
            seen.append(str(graph["9"]["inputs"]["noise_seed"]))
            return {}

        engine._generate_image = sample
        engine._finalize_output = lambda image, seed, *args: {"seed": str(seed)}
        try:
            results = await engine.run(payload, lambda event: None)
        finally:
            await engine._cancel_idle()
        self.assertEqual(seen, expected)
        self.assertEqual([result["seed"] for result in results], expected)
        self.assertEqual(s.store.job(self.project, job["id"])["snapshot"]["variantSeeds"], expected)

    async def test_noise_free_copy_keeps_input_provenance(self):
        s = self.studio
        path = s.root / "input" / self.project / ("a" * 32) / "asset.json"
        path.write_text(json.dumps(json.loads(path.read_text()) | {"sourceSeed": "0"}), encoding="utf-8")
        self.document["settings"].update(model="h3", seed="0", maskNoise={"removed": 0, "kept": 0})
        url = await self.submit()
        review = await self.call("GET", url)
        self.assertEqual(review["variantSeeds"], ["0"])
        self.assertEqual(s.pending_jobs[0]["sourceSeed"], "0")
        review["document"]["settings"]["maskNoise"]["removed"] = 50
        updated = await self.call("PATCH", url, {"document": review["document"], "editToken": review["editToken"]})
        self.assertEqual(updated["variantSeeds"], ["1"])
        self.assertNotIn("sourceSeed", s.pending_jobs[0])

    async def test_queue_name_tracks_enabled_content_in_generation_order(self):
        self.document["prompts"] = [
            dict(id=str(i) * 32, enabled=enabled, title=title, text=text)
            for i, (title, enabled, text) in enumerate([
                ("构图", True, "近景"), ("背景", False, "湖水"), ("光线", True, "日落"), ("空白", True, " ")])]
        path = await self.submit()
        original = await self.call("GET", path)
        self.assertEqual(original["progress"]["queueName"], "构图+光线")
        doc = original["document"]
        doc["settings"].update(condition=True, includeComments=True, referencePosition=1)
        doc["prompts"][1]["enabled"] = True
        await self.call("PATCH", path, {"document": doc, "editToken": original["editToken"]})
        queued = (await self.call("GET"))["jobs"][0]
        self.assertEqual(queued["progress"]["queueName"], "构图+参考图说明+背景+光线")
        self.assertEqual(queued["name"], "")

    async def test_prompt_alignment_round_trip_and_worker(self):
        s = self.studio
        self.document["prompts"] = [
            dict(id=str(i) * 32, title="同名", text=value, enabled=i != 2)
            for i, value in enumerate(["原文", "保留", "隐藏", "已删除"])]
        draft = deepcopy(self.document)
        revision = s.store.project(self.project)["revision"]
        saved = s.store.save_project(self.project, revision, draft)
        path = await self.submit()
        sibling = await self.submit()
        sibling_review = await self.call("GET", sibling)
        original = await self.call("GET", path)

        async def board_job(action):
            jobs = (await self.call("GET", "?board=1"))["jobs"]
            job = next(item for item in jobs if item["id"] == original["id"])
            self.assertEqual(job["editToken"], (await self.call("GET", path))["editToken"])
            self.assertEqual(job["promptAction"] or None, action)
            return job["editToken"]

        edited = deepcopy(original["document"])
        edited["settings"]["count"] = 3
        edited["prompts"][0]["text"] = "手动修改"
        await self.call("PATCH", path, {"document": edited, "editToken": original["editToken"]})
        token = await board_job(None)
        await self.call("PATCH", path, dict(promptAction="undo", editToken=token), 409)
        draft["prompts"][0].update(enabled=False, text="对齐内容")
        draft["prompts"][1]["title"] = "新标题"
        draft["prompts"][2]["text"] = "忽略"
        draft["prompts"].pop()
        draft["prompts"].reverse()
        draft["prompts"].append(dict(id="f" * 32, enabled=True, title="同名", text="新增"))
        draft["settings"]["count"] = 5
        draft["groups"][0]["items"].reverse()
        latest = s.store.save_project(self.project, saved["revision"], draft)
        self.assertEqual(await board_job("align"), token)
        align = dict(promptAction="align", editToken=token, revision=latest["revision"])
        await self.call("PATCH", path, dict(align, revision=saved["revision"]), 409)
        await self.call("PATCH", path, dict(align, editToken=original["editToken"]), 409)
        self.assertEqual((await self.call("GET", path))["document"], edited)
        await self.call("PATCH", path, align)
        expected = deepcopy(edited)
        expected["prompts"][0]["text"] = "对齐内容"
        expected["prompts"][1]["title"] = "新标题"
        aligned = await self.call("GET", path)
        self.assertEqual(aligned["document"], expected)
        self.assertNotIn("原文", json.dumps(aligned, ensure_ascii=False))
        self.assertEqual(s.store.project(self.project), latest)
        undo_token = await board_job("undo")
        self.assertNotEqual(undo_token, token)
        draft["prompts"][2]["text"] = "再次更新"
        latest = s.store.save_project(self.project, latest["revision"], draft)
        self.assertEqual(await board_job("undo"), undo_token)
        await self.call("PATCH", path, dict(promptAction="undo", editToken=token), 409)
        await self.call("PATCH", path, dict(align, revision=latest["revision"], editToken=undo_token), 409)
        await self.call("PATCH", path, dict(promptAction="undo", editToken=undo_token))
        edited["prompts"][0]["text"] = "原文"
        self.assertEqual((await self.call("GET", path))["document"], edited)
        align.update(editToken=await board_job("align"), revision=latest["revision"])
        await self.call("PATCH", path, align)
        expected["prompts"][0]["text"] = "再次更新"
        self.assertEqual((await self.call("GET", path))["document"], expected)
        self.assertEqual(await self.call("GET", sibling), sibling_review)
        self.assertEqual(s.store.project(self.project), latest)
        undo = dict(promptAction="undo", editToken=await board_job("undo"))
        started = asyncio.Event()

        async def run(job, report):
            started.set()
            await asyncio.Event().wait()

        s.engine = SimpleNamespace(run=AsyncMock(side_effect=run))
        worker = asyncio.create_task(s.worker())
        try:
            await asyncio.wait_for(started.wait(), 2)
            await self.call("PATCH", path, undo, 409)
            payload = s.engine.run.await_args.args[0]
            self.assertEqual(payload["id"], original["id"])
            self.assertEqual(payload["settings"], expected["settings"])
            self.assertEqual(payload["prompt"], "再次更新\n\n保留\n\n已删除")
            self.assertEqual(payload["refs"], s.pending_jobs[0]["refs"])
        finally:
            worker.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await worker

    async def test_alignment_handoff_keeps_undo_but_not_in_history(self):
        s = self.studio
        self.document["prompts"][0]["text"] = "first"
        self.document["settings"].update(includeComments=True, referencePosition=0)
        path = await self.submit()
        original = await self.call("GET", path)
        draft = deepcopy(self.document)
        draft["prompts"][0]["text"] = "second"
        draft["groups"][0]["items"][0]["comment"] = "do not copy"
        record = s.store.save_project(self.project, 0, draft)
        with patch("workspace.get_asset", side_effect=AssertionError("alignment must not reopen assets")):
            changed = await self.call("PATCH", path, dict(promptAction="align", revision=record["revision"],
                                                         editToken=original["editToken"]))
        self.assertEqual(changed["jobs"][0]["promptAction"], "undo")
        self.assertNotIn("second", json.dumps(changed))
        s.store.save_handoff(s.pending_jobs)
        s.store.close()
        s.store = Workspace(s.root / "test.sqlite")
        self.addCleanup(s.store.close)
        s.restore_queue()
        restored = await self.call("GET", path)
        self.assertEqual(restored["prompt"], original["prompt"].replace("first", "second"))
        self.assertEqual(restored["variantSeeds"], original["variantSeeds"])
        self.assertNotIn("first", json.dumps(restored))
        row, = (await self.call("GET", "?board=1"))["jobs"]
        self.assertEqual(row["promptAction"], "undo")
        await self.call("PATCH", path, dict(promptAction="undo", editToken=row["editToken"]))
        self.assertEqual((await self.call("GET", path))["document"], original["document"])
        row, = (await self.call("GET", "?board=1"))["jobs"]
        await self.call("PATCH", path, dict(promptAction="align", revision=row["promptRevision"],
                                           editToken=row["editToken"]))
        await self.call("POST", "/" + row["id"] + "/stop")
        self.assertNotIn("_promptEdits", s.store.job(self.project, row["id"]))

    async def test_edit_in_place_and_worker_payload(self):
        s = self.studio
        draft = s.store.project(self.project)
        first_path = await self.submit()
        path = await self.submit()
        review = await self.call("GET", path)
        first = deepcopy(s.pending_jobs[0])
        document = review["document"]
        document["settings"].update(model="h3", count=4, seed="18446744073709551615", noise=77,
                                    maskNoise={"removed": 90, "kept": 5}, includeComments=True, referencePosition=1)
        document["prompts"][0]["text"] = "指令"
        document["prompts"].append(dict(id="e" * 32, enabled=False, title="停用", text="隐藏"))
        submitted = {"document": document, "editToken": review["editToken"]}
        updated = await self.call("PATCH", path, submitted)
        self.assertEqual(updated, await self.call("GET", path))
        self.assertNotEqual(updated["editToken"], review["editToken"])
        for key in ("created", "id", "queuePosition", "assets", "primaryOrigin", "projectName", "tags", "name"):
            self.assertEqual(updated[key], review[key])
        self.assertEqual(updated["prompt"], "指令\n\n参考图用途：\n<Picture 1>（主图）：构图")
        self.assertEqual(updated["document"], document)
        self.assertEqual(s.pending_jobs[0], first)
        self.assertEqual(s.store.project(self.project), draft)
        jobs = (await self.call("GET"))["jobs"]
        self.assertEqual(next(j for j in jobs if j["id"] == review["id"])["progress"]["total"], 4)
        stale = await self.call("PATCH", path, submitted, 409)
        self.assertIn("已被修改", stale["error"])
        self.assertEqual(updated, await self.call("GET", path))

        started = asyncio.Event()
        async def run(job, report):
            if job["id"] == review["id"]:
                report({"message": "正在采样", "step": 3, "steps": 8, "completed": 0})
                started.set()
                await asyncio.Event().wait()
            return []

        s.engine = SimpleNamespace(run=AsyncMock(side_effect=run))
        worker = asyncio.create_task(s.worker())
        try:
            async def late_body():
                await asyncio.wait_for(started.wait(), 2)
                return {"document": document, "editToken": updated["editToken"]}
            late = await self.call("PATCH", path, late_body, 409)
            self.assertIn("离开等待队列", late["error"])
            running = await self.call("GET", path)
            self.assertNotIn("editToken", running)
            self.assertEqual(running["state"], "running")
            self.assertEqual((await self.call("GET", first_path + "?status=1"))["state"], "complete")
            status = await self.call("GET", path + "?status=1")
            self.assertEqual(status["state"], "running")
            self.assertIsNone(status["editToken"])
            self.assertEqual(status["progress"]["queueName"], updated["progress"]["queueName"])
            self.assertEqual(status["progress"]["model"], document["settings"]["model"])
            self.assertEqual(status["progress"]["seed"], document["settings"]["seed"])
            self.assertEqual(status["progress"]["total"], 4)
            self.assertEqual(status["progress"]["step"], 3)
            self.assertEqual((await self.call("GET"))["jobs"][0]["progress"]["queueName"],
                             updated["progress"]["queueName"])
            payload = s.engine.run.await_args.args[0]
            self.assertEqual(payload["id"], review["id"])
            self.assertEqual(payload["settings"], document["settings"])
            self.assertEqual(payload["prompt"], updated["prompt"])
            self.assertEqual(payload["refs"], first["refs"])
        finally:
            worker.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await worker

    async def test_locked_references_validation_and_cancellation(self):
        path = await self.submit()
        review = await self.call("GET", path)
        before = deepcopy(self.studio.pending_jobs)
        for field, value in (("primary", "c" * 32), ("title", "重命名"), ("maskId", None), ("count", 0)):
            document = deepcopy(review["document"])
            group = document["groups"][0]
            target = {"primary": document, "title": group, "maskId": group["items"][0], "count": document["settings"]}
            target[field][field] = value
            await self.call("PATCH", path, {"document": document, "editToken": review["editToken"]}, 400)
        self.assertEqual(before, self.studio.pending_jobs)
        self.assertEqual(review, await self.call("GET", path))
        document = review["document"]
        document["settings"]["condition"] = False
        updated = await self.call("PATCH", path, {"document": document, "editToken": review["editToken"]})
        self.assertEqual(updated["inputIds"], ["a" * 32])
        self.assertEqual(updated["document"]["groups"], document["groups"])
        await self.call("POST", "/" + review["id"] + "/stop")
        await self.call("PATCH", path, {"document": document, "editToken": updated["editToken"]}, 409)
        status = await self.call("GET", path + "?status=1")
        self.assertEqual(status["state"], "cancelled")
        self.assertIsNone(status["editToken"])
        self.assertFalse(self.studio.pending_jobs)

    async def test_concurrent_edits_and_lightweight_status(self):
        path = await self.submit()
        review = await self.call("GET", path)
        async def edit(seed):
            doc = deepcopy(review["document"])
            doc["settings"]["seed"] = seed
            return await self.call("PATCH", path, {"document": doc, "editToken": review["editToken"]}, status=None)

        responses = await asyncio.gather(edit("1"), edit("2"))
        self.assertCountEqual([code for code, _ in responses], [200, 409])
        winner = next(result for code, result in responses if code == 200)
        self.assertEqual(winner, await self.call("GET", path))
        self.assertEqual(winner["document"]["settings"], self.studio.pending_jobs[0]["settings"])
        with patch("server.get_asset", side_effect=AssertionError("status must skip assets")):
            status = await self.call("GET", path + "?status=1")
            self.assertEqual(status, {key: winner[key] for key in ("id", "state", "progress", "editToken")})
            await self.call("GET", "/" + "d" * 32 + "/review?status=1", status=404)

    async def test_rejected_database_update_preserves_memory_queue(self):
        path = await self.submit()
        before = deepcopy(self.studio.pending_jobs)
        review = await self.call("GET", path)
        self.studio.store.db.execute("CREATE TEMP TRIGGER skip_update BEFORE UPDATE ON jobs "
                                     "BEGIN SELECT RAISE(IGNORE); END")
        doc = deepcopy(review["document"])
        doc["settings"]["count"] = 8
        await self.call("PATCH", path, {"document": doc, "editToken": review["editToken"]}, 409)
        self.assertEqual(self.studio.pending_jobs, before)
        self.assertEqual(review, await self.call("GET", path))


if __name__ == "__main__":
    unittest.main()
