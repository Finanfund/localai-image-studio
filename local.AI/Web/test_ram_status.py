"""Worker events for model-cache status, without user data or a live worker."""
from pathlib import Path
import unittest
from unittest.mock import Mock

from inference import ImageProgress, Inference, RAM_WEIGHTS, SSD_WEIGHTS
from server import Studio


class RamStatusTest(unittest.TestCase):
    def setUp(self):
        self.studio = Studio.__new__(Studio)
        self.studio.active_job = None
        self.studio.pending_jobs = []
        self.engine = self.studio.engine = Inference(Path.cwd())
        self.engine._process = Mock()
        self.engine._process.poll.return_value = None

    def record(self, output):
        progress = ImageProgress(lambda event: None, 0, 1, {})
        if output is not None:
            progress.event("executed", dict(node="1", output=output))
        self.engine._record_resident_weights(("qwen-turbo", "int8", True), progress)
        return self.studio.model_cache_status()

    def test_partial_cache_reuse_and_worker_exit(self):
        data = self.record(dict(weight_source=[RAM_WEIGHTS], weight_bytes=[12345],
                                weight_components=["encoder", "vae", "unknown"]))
        self.assertEqual(data["ramWeightBytes"], 12345)
        self.assertEqual(data["ramComponents"], ("encoder", "vae"))
        self.assertEqual(self.record(None), data)
        self.engine._process.poll.return_value = 0
        data = self.studio.model_cache_status()
        self.assertFalse(data["loaded"])
        self.assertEqual(data["ramWeightBytes"], 0)
        self.assertEqual(data["ramComponents"], ())

    def test_disk_fallback_clears_counts(self):
        self.record(dict(weight_source=[RAM_WEIGHTS], weight_bytes=[123], weight_components=["main"]))
        data = self.record(dict(weight_source=[SSD_WEIGHTS], weight_bytes=[123], weight_components=["main"]))
        self.assertTrue(data["loaded"])
        self.assertEqual(data["ramWeightBytes"], 0)
        self.assertEqual(data["ramComponents"], ())


if __name__ == "__main__":
    unittest.main()
