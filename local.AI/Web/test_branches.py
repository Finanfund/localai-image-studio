"""Branch history on an authenticated synthetic workbench, with no inference."""
import asyncio
from copy import deepcopy
import json
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from PIL import Image

import test_cloud_api
from media_library import branch_metadata
from project_copies import ProjectCopies
from workspace import new_document


class BranchHistoryTest(unittest.IsolatedAsyncioTestCase):
    setUp = test_cloud_api.CloudApiTest.setUp

    async def api(self, suffix, data=None, status=200, project=None, **kwargs):
        route = f"/api/projects/{project or self.project}{suffix}"
        response = await test_cloud_api.CloudApiTest.call(self, route, data, status=status, **kwargs)
        return json.loads(response.body)

    async def asyncSetUp(self):
        s = self.studio
        s.pending_jobs, s.jobs_available, s.queue_paused, s.active_job = [], asyncio.Event(), True, None
        s.project_copies = ProjectCopies(s.root, s.store)
        self.asset = (await self.api("/cloud-import", self.body, 201))["asset"]["id"]
        self.doc = new_document()
        self.doc["primary"] = "1" * 32
        self.doc["groups"][0]["items"] = [{"id": self.doc["primary"], "assetId": self.asset}]
        self.doc["prompts"] = [{"id": key * 32, "title": key, "text": " private " + key, "enabled": key == "a"}
                               for key in ("a", "b")]
        self.doc["settings"].update(referencePosition=1, count=3)

    async def submit(self, doc, slots=(), state="complete"):
        key = (await self.api("/jobs", {"document": doc}, 202))["id"]
        if state != "queued":
            self.studio.pending_jobs.pop()
            results = []
            for index in slots:
                name = f"{self.project}/{key}/{index}.png"
                path = self.studio.root / "output" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (4, 3), "red").save(path)
                results.append(dict(slot=index, filename=name, seed="123", width=4, height=3))
            self.studio.transition_job(key, state, {}, results)
        return key

    async def child(self, version, index=2):
        source = dict(project=self.project, kind="output", version=version, index=index)
        asset = (await self.api("/library-import", source, 201))["asset"]["id"]
        doc = deepcopy(self.doc)
        doc["groups"][0]["items"].insert(0, {"id": "2" * 32, "assetId": asset})
        doc["primary"] = "2" * 32
        doc["branch"] = dict(enabled=True, inherit="latest", parent=dict(version=version, index=index, assetId=asset))
        return doc

    async def test_capability_save_review_and_latest_without_output(self):
        projects = await test_cloud_api.CloudApiTest.call(self, "/api/projects")
        self.assertIs(json.loads(projects.body)["branchEditing"], True)
        record = await self.api("")
        self.assertIs(record["branchEditing"], True)
        self.assertNotIn("branch", record["document"])
        self.assertEqual(await self.api("/branches"), {"latest": None, "versions": []})
        root = await self.submit(self.doc, [2])
        doc = await self.child(root)
        saved = await self.api("", dict(document=doc, revision=0), method="PUT")
        self.assertEqual(saved["document"]["branch"], doc["branch"])
        now = saved["updated"] + 10
        with patch("workspace.time.time", return_value=now):
            await self.submit(self.doc, [1])
            latest = await self.submit(doc, state="queued")
            await self.submit(self.doc, state="cancelled")
        route = f"/jobs/{latest}/review"
        review = await self.api(route)
        self.assertEqual(review["document"]["prompts"], doc["prompts"])
        self.assertEqual(review["document"]["settings"]["referencePosition"], 1)
        self.assertEqual(review["document"]["branch"], doc["branch"])
        review["document"].pop("branch")
        edited = await self.api(route, dict(document=review["document"], editToken=review["editToken"]), method="PATCH")
        self.assertEqual(edited["document"]["branch"], doc["branch"])
        history = await self.api("/branches")
        self.assertEqual(history["latest"], latest)
        self.assertEqual(len(history["versions"]), 2)
        self.assertNotIn("private", json.dumps(history))
        self.assertEqual(self.studio.store.project(self.project), saved)

    async def test_import_slot_identity_orphan_and_sibling_grouping(self):
        root = await self.submit(self.doc, [2, 0], state="running")
        a, b = await self.child(root), await self.child(root)
        self.assertNotEqual(a["branch"]["parent"]["assetId"], b["branch"]["parent"]["assetId"])
        first = await self.submit(a, [0])
        b["settings"].update(seed="999", count=1)
        second = await self.submit(b, [0], state="cancelled")
        third = await self.submit(await self.child(root, 0), [1])
        rows = {row["id"]: row for row in (await self.api("/branches"))["versions"]}
        self.assertEqual([(i["version"], i["index"]) for i in rows[root]["outputs"]], [(root, 0), (root, 2)])
        self.assertEqual(rows[first]["parent"], {"version": root, "index": 2})
        self.assertEqual(rows[first]["groupKey"], rows[second]["groupKey"])
        self.assertNotEqual(rows[first]["groupKey"], rows[third]["groupKey"])
        self.assertEqual(rows[first]["primaryAsset"], a["branch"]["parent"]["assetId"])
        self.assertEqual(rows[first]["referenceCount"], 1)
        a["branch"]["enabled"] = False
        self.assertIsNone(branch_metadata(a)["parent"])
        (self.studio.root / "output" / self.project / root / "2.png").unlink()
        rows = {row["id"]: row for row in (await self.api("/branches"))["versions"]}
        self.assertIsNone(rows[first]["parent"])
        self.assertIs(rows[first]["missingParent"], True)
        self.assertEqual(rows[third]["parent"], {"version": root, "index": 0})
        self.assertEqual([i["index"] for i in rows[root]["outputs"]], [0])

    async def test_edit_snapshot_forks_beside_original_continue_forks_below(self):
        root = await self.submit(self.doc, [2])
        parent = await self.child(root)
        first = await self.submit(parent, [0])
        snapshot = (await self.api(f"/jobs/{first}/review"))["document"]
        snapshot["prompts"][0]["enabled"] = False
        snapshot["prompts"][1]["enabled"] = True
        switched = await self.submit(snapshot, [0])
        snapshot["prompts"][0]["text"] += "！"
        edited = await self.submit(snapshot, [0])
        below = await self.submit(await self.child(first, 0), [0])
        rows = {row["id"]: row for row in (await self.api("/branches"))["versions"]}
        self.assertEqual(len({rows[k]["groupKey"] for k in (first, switched, edited)}), 3)
        for key in (first, switched, edited):
            self.assertEqual(rows[key]["parent"], {"version": root, "index": 2})
            self.assertEqual(rows[key]["primaryAsset"], rows[first]["primaryAsset"])
            self.assertEqual(rows[key]["referenceCount"], 1)
        self.assertEqual(rows[first]["promptKey"], rows[switched]["promptKey"])
        self.assertNotEqual(rows[first]["promptKey"], rows[edited]["promptKey"])
        self.assertEqual(rows[below]["parent"], {"version": first, "index": 0})
        original = (await self.api(f"/jobs/{first}/review"))["document"]
        self.assertEqual(original["prompts"], parent["prompts"])

    async def test_validation_isolation_and_primary_changes(self):
        root = await self.submit(self.doc, [2])
        doc = await self.child(root)
        for bad in [None, {}, dict(enabled=1, inherit="parent"), dict(enabled=True, inherit="wrong"),
                    doc["branch"] | {"parent": doc["branch"]["parent"] | {"index": True}}]:
            await self.api("/jobs", {"document": doc | {"branch": bad}}, 400)
        other = self.studio.store.create_project("other")["id"]
        self.assertEqual(await self.api("/branches", project=other), {"latest": None, "versions": []})
        foreign = "f" * 32
        self.studio.store.add_job(dict(id=foreign, project_id=other), {"document": new_document()})
        self.studio.store.update_job(foreign, "complete", {}, [{"slot": 2}])
        for change in ({"index": 1}, {"version": foreign}, {"assetId": self.asset}):
            altered = deepcopy(doc)
            altered["branch"]["parent"].update(change)
            key = await self.submit(altered, [0])
            self.assertIsNone((await self.api(f"/jobs/{key}/review"))["document"]["branch"]["parent"])
        doc["primary"] = self.doc["primary"]
        saved = await self.api("", dict(document=doc, revision=0), method="PUT")
        self.assertIsNone(saved["document"]["branch"]["parent"])
        await self.api("/branches", status=401, Cookie="")
        self.studio.store.set_hidden(self.project, True)
        await self.api("/branches", status=404)

    async def test_restore_old_generation_keeps_current_project_mode(self):
        original = await self.submit(self.doc, [2])
        child = await self.child(original)
        saved = await self.api("", dict(document=child, revision=0), method="PUT")
        restored = await self.api(f"/versions/{original}/restore", dict(revision=saved["revision"]))
        self.assertEqual(restored["document"]["branch"], dict(enabled=True, inherit="latest", parent=None))
        self.assertEqual(restored["document"]["primary"], self.doc["primary"])

    async def test_copy_remaps_parent_in_draft_and_history(self):
        async def copy(options):
            request = SimpleNamespace(match_info={"project": self.project}, can_read_body=True,
                                      json=AsyncMock(return_value=options))
            return json.loads((await self.studio.copy_project(request)).body)

        root = await self.submit(self.doc, [2])
        doc = await self.child(root)
        await self.submit(doc, [1])
        await self.api("", dict(document=doc, revision=0), method="PUT")
        result = await copy({"includeHistory": True})
        child, copied = (await self.api("/branches", project=result["id"]))["versions"]
        self.assertNotEqual(copied["id"], root)
        self.assertEqual(child["parent"], {"version": copied["id"], "index": 2})
        self.assertEqual(result["document"]["branch"]["parent"]["version"], copied["id"])
        for opts in ({"includeHistory": False}, {"includeReferences": False}):
            detached = await copy(opts)
            self.assertIsNone(detached["document"]["branch"]["parent"])
        self.assertEqual(self.studio.store.project(self.project)["document"]["branch"], doc["branch"])

    def test_colour_is_exact_multiset_group_is_ordered(self):
        def keys(doc):
            row = branch_metadata(doc)
            return row["promptKey"], row["groupKey"]

        original = keys(self.doc)
        a, b = self.doc["prompts"]
        for prompts in ([b, a], [a, b | {"enabled": True}]):
            colour, group = keys(self.doc | {"prompts": prompts})
            self.assertEqual(colour, original[0])
            self.assertNotEqual(group, original[1])
        for prompts in ([a], [a, b, b], [a, b | {"text": b["text"].strip()}], [a, b | {"title": "B"}]):
            self.assertNotEqual(keys(self.doc | {"prompts": prompts})[0], original[0])
        self.assertEqual(keys(self.doc | {"dual": True, "prompts": [a, b | {"id": "c" * 32}]}), original)
        self.assertNotEqual(keys(self.doc | {"settings": self.doc["settings"] | {"noise": 90}})[1], original[1])

    def test_group_uses_effective_order_and_input_attributes(self):
        main, = self.doc["groups"][0]["items"]
        a, b = (dict(id=k * 32, assetId=k * 32) for k in "cd")

        def key(*items):
            return branch_metadata(self.doc | {"groups": [{"items": items}]})["groupKey"]

        self.assertEqual(key(main, a, b), key(a, main, b | {"id": "e" * 32}))
        self.assertNotEqual(key(main, a, b), key(main, b, a))
        self.assertNotEqual(key(main, a), key(main, a | {"resolution": 512}))
        self.assertNotEqual(key(main, a), key(main, a | {"maskId": "f" * 32}))
        self.doc["settings"].update(condition=False, noise=50)
        self.assertEqual(key(main), key(main, a, b))


if __name__ == "__main__":
    unittest.main()
