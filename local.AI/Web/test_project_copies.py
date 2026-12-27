"""Historical project copies, using temporary SQLite and synthetic media only."""
import asyncio
from collections import defaultdict
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

WEB = Path(__file__).resolve().parent
sys.path[:0] = [str(WEB), str(WEB / ".deps")]
from aiohttp import web
from assets import get_asset
from project_copies import ProjectCopies
from server import Studio
from workspace import Workspace, new_document


IMAGE, MASK, OTHER, FIRST, LAST, ACTIVE = (c * 32 for c in "abcdef")


class BranchTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        app = self.app = Studio.__new__(Studio)
        app.root = self.root = Path(tmp.name).resolve()
        app.store = self.store = Workspace(self.root / "test.sqlite")
        self.addCleanup(self.store.close)
        app.project_copies = ProjectCopies(self.root, self.store)
        app.uploads = defaultdict(int)
        app.media_slots = asyncio.Semaphore(1)
        self.source = self.store.projects()[0]["id"]
        for key in (IMAGE, MASK, OTHER):
            base = f"{self.source}/{key}"
            folder = self.root / "input" / base
            folder.mkdir(parents=True)
            asset = dict(id=key, kind="mask" if key == MASK else "image", width=2, height=2,
                         name=key, created="2026", filename=f"{base}/image.png",
                         preview=f"{base}/image.png", thumb=f"{base}/thumb.webp")
            (folder / "asset.json").write_text(json.dumps(asset), encoding="utf-8")
            for filename in ("image.png", "thumb.webp"):
                (folder / filename).write_bytes(key.encode())
        self.doc = new_document()
        self.doc["groups"][0]["items"] = [dict(id=IMAGE, assetId=IMAGE, maskId=MASK, maskMode="keep")]
        self.doc["primary"] = IMAGE
        self.doc["prompts"][0].update(text="first", enabled=False)
        self.doc["settings"].update(seed="123", maskNoise={"removed": 75, "kept": 15})
        self.draft = new_document()
        self.draft["groups"][0]["items"] = [dict(id=OTHER, assetId=OTHER)]
        self.draft["primary"] = OTHER
        for key, state, doc in [(FIRST, "cancelled", self.doc), (LAST, "complete", self.draft),
                                (ACTIVE, "running", self.draft)]:
            self.store.add_job(dict(id=key, project_id=self.source, settings=doc["settings"]),
                               dict(document=doc, inputIds=[doc["primary"]]))
            path = f"{self.source}/{key}/out.png"
            file = self.root / "output" / path
            file.parent.mkdir(parents=True)
            file.write_bytes(key.encode())
            self.store.update_job(key, state, {}, [dict(filename=path, width=2, height=2, seed=1, slot=3)])
        self.store.save_project(self.source, 0, self.draft)

    async def copy(self, **data):
        request = SimpleNamespace(match_info={"project": self.source}, can_read_body=True, json=AsyncMock(return_value=data))
        response = await self.app.copy_project(request)
        self.assertEqual(response.status, 201)
        return json.loads(response.text)

    async def test_capability_and_default_branch(self):
        request = SimpleNamespace(method="GET", match_info={"project": self.source, "job": FIRST})
        detail = json.loads((await self.app.version(request)).text)
        self.assertIs(detail["versionBranching"], True)
        before = self.store.project(self.source)
        branch = await self.copy(fromVersion=FIRST)
        self.assertEqual(branch["document"], self.doc)
        self.assertEqual(branch["revision"], 0)
        project = branch["id"]
        self.assertCountEqual(self.app.project_copies.asset_ids(project), [IMAGE, MASK])
        self.assertEqual(self.store.project_jobs(project), [])
        self.assertEqual(list((self.root / "output" / project).iterdir()), [])
        for key in (IMAGE, MASK):
            path = self.root / "input" / get_asset(self.root, project, key)["filename"]
            self.assertEqual(path.read_bytes(), key.encode())
            self.assertFalse(path.samefile(self.root / "input" / self.source / key / "image.png"))
        self.assertEqual(self.store.project(self.source), before)

    async def test_whole_history_and_standard_copy(self):
        for options, document in [({"fromVersion": FIRST, "includeHistory": True}, self.doc), ({}, self.draft)]:
            branch = await self.copy(**options)
            project = branch["id"]
            self.assertEqual(branch["document"], document)
            self.assertCountEqual(self.app.project_copies.asset_ids(project), [IMAGE, MASK, OTHER])
            jobs = self.store.project_jobs(project)
            self.assertCountEqual([j["state"] for j in jobs], ["complete", "cancelled"])
            for job in jobs:
                self.assertNotIn(job["id"], (FIRST, LAST, ACTIVE))
                output, = job["results"]
                self.assertEqual(output["slot"], 3)
                self.assertEqual(output["filename"], f"{project}/{job['id']}/out.png")
                expected = FIRST if job["state"] == "cancelled" else LAST
                self.assertEqual((self.root / "output" / output["filename"]).read_bytes(), expected.encode())

    async def test_invalid_branch(self):
        other = self.store.create_project("other")["id"]
        foreign = "1" * 32
        self.store.add_job(dict(id=foreign, project_id=other, settings=self.doc["settings"]), dict(document=new_document()))
        self.store.update_job(foreign, "complete", {})
        with self.assertRaises(KeyError):
            await self.copy(fromVersion=foreign)
        with self.assertRaises(web.HTTPNotFound):
            await self.copy(fromVersion=ACTIVE)
        for options in ({"includeHistory": 1}, {"includeReferences": False}):
            with self.assertRaises(ValueError):
                await self.copy(fromVersion=FIRST, **options)
        with self.assertRaises(web.HTTPConflict):
            await self.copy(fromVersion=FIRST, revision=0)
        self.assertEqual(len(self.store.projects()), 2)

    async def test_missing_media_does_not_publish(self):
        for path, history in [(f"output/{self.source}/{LAST}/out.png", True),
                              (f"input/{self.source}/{MASK}/image.png", False)]:
            (self.root / path).unlink()
            with self.assertRaises(web.HTTPConflict):
                await self.copy(fromVersion=FIRST, includeHistory=history)
            self.assertEqual(len(self.store.projects()), 1)
            for area in ("input", "output"):
                self.assertEqual([p.name for p in (self.root / area).iterdir()], [self.source])
            self.assertEqual(list(self.app.project_copies.staging.iterdir()), [])
            self.assertFalse(self.app.uploads)

    async def test_asset_must_belong_to_source(self):
        metadata = self.root / "input" / self.source / IMAGE / "asset.json"
        asset = json.loads(metadata.read_text(encoding="utf-8"))
        asset["filename"] = f"{'0' * 32}/{IMAGE}/image.png"
        metadata.write_text(json.dumps(asset), encoding="utf-8")
        with self.assertRaises(ValueError):
            await self.copy(fromVersion=FIRST)
        self.assertEqual(len(self.store.projects()), 1)
        self.assertFalse(self.app.uploads)
        self.assertEqual(list(self.app.project_copies.staging.iterdir()), [])

    async def test_concurrent_edit_and_copy(self):
        async with self.app.media_slots:
            task = asyncio.create_task(self.copy(fromVersion=FIRST, includeHistory=False))
            await asyncio.sleep(0)
            self.assertTrue(self.app.uploads.get(self.source))
            with self.assertRaises(web.HTTPConflict):
                await self.copy(fromVersion=FIRST)
            saved = self.store.save_project(self.source, 1, new_document())
        self.assertEqual((await task)["document"], self.doc)
        self.assertEqual(self.store.project(self.source), saved)
        self.assertFalse(self.app.uploads)


if __name__ == "__main__":
    unittest.main()
