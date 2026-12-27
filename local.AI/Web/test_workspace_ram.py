"""Synthetic workspace and queue tests without a worker or inference engine."""
import unittest

import test_queue_review
from media_library import branch_metadata
from project_copies import without_references
from workspace import new_document, validate_document


class RamSettingsTest(unittest.TestCase):
    def settings(self, **changes):
        doc = new_document()
        doc["settings"].update(**changes)
        return validate_document(None, None, doc)["settings"]

    def test_legacy_boolean_and_component_selection(self):
        for enabled in (True, False):
            old = self.settings(ram=enabled)
            self.assertNotIn("ramParts", old)
            self.assertIs(old["ram"], enabled)
        for enabled, parts, expected in (
                (True, ["vae", "main", "encoder"], ["main", "encoder", "vae"]),
                (True, ["vae", "main"], ["main", "vae"]),
                (True, ["encoder"], ["encoder"]),
                (True, [], []),
                (False, ["main"], [])):
            settings = self.settings(ram=enabled, ramParts=parts)
            self.assertEqual(settings["ramParts"], expected)
            self.assertIs(settings["ram"], bool(expected))

    def test_reject_invalid_selections_even_when_disabled(self):
        for value in (None, 1, "main", {}, ["bad"], [False], [[]], ["main", "main"], ["vae"] * 4):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.settings(ram=False, ramParts=value)

    def test_branch_groups_match_legacy_endpoints_and_distinguish_subsets(self):
        def key(**changes):
            return branch_metadata(new_document() | {"settings": self.settings(**changes)})["groupKey"]
        self.assertEqual(key(ram=True), key(ramParts=["main", "encoder", "vae"]))
        self.assertEqual(key(ram=False), key(ramParts=[]))
        self.assertEqual(len({key(ramParts=parts) for parts in (
            [], ["main"], ["encoder"], ["vae"], ["main", "encoder"], ["main", "vae"],
            ["encoder", "vae"], ["main", "encoder", "vae"])}), 8)


class RamQueueTest(unittest.IsolatedAsyncioTestCase):
    setUp = test_queue_review.QueueReviewTest.setUp
    fake_document = test_queue_review.QueueReviewTest.fake_document
    call = test_queue_review.QueueReviewTest.call
    submit = test_queue_review.QueueReviewTest.submit

    async def test_save_copy_snapshot_queue_edit_and_restart(self):
        studio = self.studio
        self.document["settings"]["ramParts"] = ["vae", "encoder"]
        saved = await self.call("PUT", body={"document": self.document, "revision": 0},
                                path=f"/api/projects/{self.project}")
        expected = ["encoder", "vae"]
        self.assertEqual(saved["document"]["settings"]["ramParts"], expected)
        self.assertEqual(without_references(saved["document"])["settings"]["ramParts"], expected)
        url = await self.submit()
        review = await self.call("GET", url)
        self.assertEqual(review["document"]["settings"]["ramParts"], expected)
        self.assertEqual(studio.pending_jobs[0]["settings"]["ramParts"], expected)
        review["document"]["settings"]["ramParts"] = []
        await self.call("PATCH", url, {"editToken": review["editToken"], "document": review["document"]})
        self.assertEqual(studio.store.project(self.project)["document"]["settings"]["ramParts"], expected)
        studio.store.save_handoff(studio.pending_jobs)
        studio.pending_jobs.clear()
        studio.restore_queue()
        updated = (await self.call("GET", url))["document"]["settings"]
        self.assertEqual(updated["ramParts"], [])
        self.assertIs(updated["ram"], False)
        self.assertEqual(studio.pending_jobs[0]["settings"], updated)
