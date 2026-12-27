"""Authentic API requests with disposable projects, assets and job snapshots."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_cloud_api
from media_library import prompt_bindings
from workspace import new_document


class BindingTest(unittest.IsolatedAsyncioTestCase):
    setUp = test_cloud_api.CloudApiTest.setUp

    async def json(self, path, data=None, status=200, **kwargs):
        response = await test_cloud_api.CloudApiTest.call(self, path, data, status=status, **kwargs)
        return json.loads(response.body)

    async def asyncSetUp(self):
        self.route = "/api/projects/" + self.project
        self.bindings = self.route + "/prompt-bindings"
        s = self.studio
        s.pending_jobs, s.jobs_available, s.queue_paused, s.active_job = [], asyncio.Event(), True, None
        self.a, self.b = [(await self.json(self.destination, self.body | {"importId": key * 32}, 201))
                          ["asset"]["id"] for key in ("c", "d")]
        self.doc = new_document()
        self.doc["prompts"] = [{"id": key * 32, "title": "title-" + key, "text": "private prompt-" + key,
                                "enabled": key == "a"} for key in ("a", "b", "c")]

    async def submit(self, asset, enabled, *, single=True, extra=None, status=202):
        doc = deepcopy(self.doc)
        items = [{"assetId": asset, "id": "0" * 32}]
        if extra:
            items.append({"assetId": extra, "id": "1" * 32})
        doc["groups"][0]["items"] = items
        doc["primary"] = items[0]["id"]
        for index, module in enumerate(doc["prompts"]):
            module["enabled"] = index in enabled
        data = {"document": doc}
        if single is not None:
            data["singleImage"] = single
        return await self.json(self.route + "/jobs", data, status)

    async def test_only_module_ids_and_latest_accepted_single_use_in_this_project(self):
        self.assertEqual(await self.json(self.bindings), {"bindings": {}})
        await self.submit(self.a, [0], single=None)
        b = await self.submit(self.b, [1], single=None)
        a = await self.submit(self.a, [2, 0])
        await self.submit(self.a, [1], single=False)
        await self.submit(self.a, [1], single=None, extra=self.b)
        await self.submit(self.a, [1], single=1, status=400)
        self.assertEqual(self.studio.store.project(self.project)["revision"], 0)
        rows = (await self.json(self.bindings))["bindings"]
        self.assertEqual(set(rows), {self.a, self.b})
        self.assertEqual(rows[self.a], {"created": a["created"], "jobId": a["id"],
                         "modules": [c*32 for c in "abc"], "enabled": [c*32 for c in "ac"]})
        self.assertEqual(rows[self.b]["enabled"], ["b"*32])
        self.assertEqual(rows[self.b]["jobId"], b["id"])
        self.assertNotIn("private prompt", json.dumps(rows))
        self.assertNotIn("title-", json.dumps(rows))
        other = self.studio.store.create_project("Other")["id"]
        self.assertEqual(await self.json("/api/projects/" + other + "/prompt-bindings"), {"bindings": {}})
        await self.json(self.bindings, Cookie="", status=401)
        self.studio.store.set_hidden(self.project, True)
        await self.json(self.bindings, status=404)
        self.assertEqual(prompt_bindings(self.studio.state / "studio.sqlite", self.project), {})

    async def test_queue_changes_cancellations_and_output_free_jobs(self):
        job = await self.submit(self.a, [1])
        self.studio.transition_job(job["id"], "complete", {})
        latest = await self.submit(self.a, [0,2])
        edit = self.route + "/jobs/" + latest["id"] + "/review"
        review = await self.json(edit)
        for m in review["document"]["prompts"]:
            m["enabled"] = False
        await self.json(edit, {"document": review["document"], "editToken": review["editToken"]}, method="PATCH")
        self.assertEqual((await self.json(self.bindings))["bindings"][self.a]["enabled"], [])
        self.studio.transition_job(latest["id"], "cancelled", {})
        self.assertEqual((await self.json(self.bindings))["bindings"][self.a]["enabled"], ["b"*32])
        self.doc["settings"].update(condition=False, noise=100)
        unused = await self.submit(self.a, [2])
        self.assertEqual(unused["inputIds"], [])
        self.assertEqual((await self.json(self.bindings))["bindings"][self.a]["jobId"], job["id"])
        self.doc["settings"]["condition"] = True
        failed = await self.submit(self.a, [0])
        self.studio.transition_job(failed["id"], "error", {})
        self.assertEqual((await self.json(self.bindings))["bindings"][self.a]["jobId"], job["id"])
        self.studio.transition_job(failed["id"], "cancelled", {}, [{"index":0}])
        self.assertEqual((await self.json(self.bindings))["bindings"][self.a]["jobId"], failed["id"])

    async def test_reload_uses_history_without_reading_images_or_rewriting_the_draft(self):
        before = self.studio.store.project(self.project)
        with patch("workspace.time.time", return_value=1712000000):
            await self.submit(self.b, [2])
            latest = await self.submit(self.b, [0])
        with patch("media_library.get_asset", side_effect=AssertionError("media read")):
            self.assertEqual((await self.json(self.bindings))["bindings"][self.b]["jobId"], latest["id"])
        self.assertEqual(self.studio.store.project(self.project), before)
