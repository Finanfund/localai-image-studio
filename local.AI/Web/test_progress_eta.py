"""Exercise progress events and public countdowns without a worker or database."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from inference import ImageProgress
from server import Studio


class ProgressEtaTest(unittest.TestCase):
    def setUp(self):
        self.clock = self.enterContext(patch("time.monotonic", return_value=100))
        self.studio = Studio.__new__(Studio)
        self.studio.active_job = ("job", None, 100)
        self.reports = []

    def public(self, now, state="running"):
        self.clock.return_value = now
        job = {"id": "job", "state": state, "progress": self.reports[-1]}
        result = self.studio.public_progress(job)
        self.assertFalse(any(key.endswith("Deadline") for key in result))
        return result

    def step(self, progress, now, value, node="11", steps=5):
        self.clock.return_value = now
        progress.event("progress", {"node": node, "value": value, "max": steps})

    def test_first_image_only_has_sampling_estimate(self):
        progress = ImageProgress(self.reports.append, 0, 2, {})
        progress.event("executing", {"node": "11"})
        self.step(progress, 101, 1)
        self.assertNotIn("sampleEtaSeconds", self.public(101))
        self.step(progress, 103, 2)
        result = self.public(104)
        self.assertEqual(result["sampleEtaSeconds"], 5)
        self.assertEqual(result["etaSeconds"], 5)
        self.assertEqual(result["etaScope"], "sample")
        self.assertNotIn("taskEtaSeconds", result)
        self.step(progress, 109, 5)
        self.assertNotIn("sampleEtaSeconds", self.public(109))
        self.assertNotIn("etaSeconds", self.public(109))

    def test_prior_timings_and_live_step_rate(self):
        timing = {"image": 30, "11": 15, "after_sampling": 4, "12": 3}
        progress = ImageProgress(self.reports.append, 1, 3, timing)
        progress.event("executing", {"node": "11"})
        self.step(progress, 101, 1)
        self.assertEqual(self.public(101)["taskEtaSeconds"], 44)
        self.assertNotIn("sampleEtaSeconds", self.public(101))
        self.step(progress, 103, 2)
        for now, sample, task in [(103, 6, 40), (104.5, 4.5, 38.5), (110, 0, 33)]:
            result = self.public(now)
            self.assertEqual(result["sampleEtaSeconds"], sample)
            self.assertEqual(result["taskEtaSeconds"], task)
            self.assertEqual(result["etaSeconds"], task)
            self.assertNotIn("etaScope", result)
        for state in ("stopping", "cancelled", "error", "complete"):
            self.assertFalse({"etaSeconds", "sampleEtaSeconds", "taskEtaSeconds"} & self.public(110, state).keys())
        self.step(progress, 111, 5)
        self.assertNotIn("sampleEtaSeconds", self.public(111))
        self.assertEqual(self.public(111)["taskEtaSeconds"], 34)
        self.clock.return_value = 112
        progress.event("executing", {"node": "12"})
        self.assertNotIn("sampleEtaSeconds", self.public(113))
        self.assertEqual(self.public(113)["taskEtaSeconds"], 32)

    def test_sampling_covers_all_regions_and_clears_on_decode(self):
        progress = ImageProgress(self.reports.append, 0, 1, {}, ("11", "14"))
        progress.event("executing", {"node": "11.0.0.sample"})
        self.step(progress, 101, 1, steps=2)
        self.step(progress, 103, 2, steps=2)
        self.assertEqual(self.public(103)["sampleEtaSeconds"], 4)
        self.step(progress, 105, 1, node="14", steps=2)
        self.assertEqual(self.public(105)["sampleEtaSeconds"], 2)
        # Decoding can start even if the final progress event was missed.
        progress.event("executing", {"node": "12"})
        self.assertNotIn("sampleEtaSeconds", self.public(106))

    def test_legacy_sample_report_is_not_a_task_estimate(self):
        self.reports.append({"etaDeadline": 105, "etaScope": "sample"})
        result = self.public(101)
        self.assertEqual(result["sampleEtaSeconds"], 4)
        self.assertNotIn("taskEtaSeconds", result)


if __name__ == "__main__":
    unittest.main()
