"""Synthetic tests only. No real worker, server, queues or photo library."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # Embedded Python does not add the script directory.
import guard


class GuardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        config = patch.dict(os.environ, {"LOCALAI_PEOPLE_QUEUE_PORTS":""})
        config.start()
        self.addCleanup(config.stop)
        self.g = guard.Guard(self.state)
        self.g.folder.mkdir()
        self.g.gpu_reason = Mock(return_value="")

    def status(self):
        return json.loads((self.g.folder / "guard.json").read_text(encoding="utf-8"))

    def test_database_handoff_and_stale_controller(self):
        status = self.state / "controller-status.json"
        info = dict(pid=os.getpid(), queueHandoff=True, queueUpdating=False, busy=False)
        status.write_text(json.dumps(info))
        db = sqlite3.connect(self.state / "studio.sqlite")
        self.addCleanup(db.close)
        db.executescript("CREATE TABLE jobs(state); CREATE TABLE preferences(name);")
        self.assertFalse(guard.local_reason(self.state, set()))
        for flag in ("queueUpdating", "busy"):
            status.write_text(json.dumps(info | {flag: True}))
            self.assertTrue(guard.local_reason(self.state, set()))
        status.write_text(json.dumps(info))
        for state in ("running", "queued", "stopping"):
            with db:
                db.execute("DELETE FROM jobs")
                db.execute("INSERT INTO jobs VALUES (?)", (state,))
            self.assertTrue(guard.local_reason(self.state, set()))
        status.write_text(json.dumps(info | dict(busy=True)))
        os.utime(status, (1, 1))  # PID now belongs to a newer process.
        self.assertFalse(guard.local_reason(self.state, set()))
        with db:
            db.execute("INSERT INTO preferences VALUES ('handoff:synthetic')")
        self.assertTrue(guard.local_reason(self.state, set()))

    @patch.object(guard.psutil, "net_connections")
    @patch.object(guard, "comfy_busy")
    def test_comfy_offline_busy_and_unknown(self, probe, connections):
        connections.return_value = []
        self.assertFalse(guard.queue_reason(self.state))
        connections.assert_not_called()
        probe.assert_not_called()
        with patch.dict(os.environ, {"LOCALAI_PEOPLE_QUEUE_PORTS": "19101,19102"}):
            self.check_mock_ports(probe, connections)

    def check_mock_ports(self, probe, connections):
        for port in (19101, 19102):
            connections.return_value = [Mock(status="LISTEN", laddr=Mock(port=port, ip="127.0.0.1"))]
            probe.return_value = True
            self.assertTrue(guard.queue_reason(self.state))
            probe.assert_called_with(port)
            probe.return_value = False
            self.assertFalse(guard.queue_reason(self.state))
        probe.side_effect = TimeoutError
        self.assertTrue(guard.queue_reason(self.state))

    @patch.object(guard, "launch")
    @patch.object(guard, "queue_reason", return_value="")
    @patch.object(guard, "memory", return_value=(8 * guard.GB, guard.GB, 32 * guard.GB))
    def test_auto_resume_and_resource_pressure(self, memory, queue, launch):
        child = launch.return_value
        child.pid = 345
        child.poll.return_value = None
        child.wait.return_value = 75
        self.g.step()
        self.assertEqual(self.status()["worker_pid"], 345)
        queue.return_value = "busy"
        self.g.step()
        self.assertTrue(self.g.stop.exists())
        self.assertEqual(self.status()["state"], "waiting")
        child.kill.assert_not_called()
        queue.return_value = ""
        self.g.step()
        self.assertEqual(launch.call_count, 1)
        self.g.ready_at = 0
        self.g.step()
        self.assertFalse(self.g.stop.exists())
        self.assertEqual(launch.call_count, 2)
        for free, rss in ((4 * guard.GB, guard.GB), (8 * guard.GB, guard.RSS_LIMIT)):
            memory.return_value = free, rss, 32 * guard.GB
            self.g.step()
            self.assertEqual(self.status()["worker_pid"], 0)
            self.assertTrue(self.g.stop.exists())
            memory.return_value = guard.START_FREE - 1, guard.GB, 32 * guard.GB
            self.g.ready_at = 0
            self.g.step()
            self.assertIsNone(self.g.child)
            memory.return_value = guard.START_FREE, guard.GB, 32 * guard.GB
            self.g.ready_at = 0
            self.g.step()
            self.assertIs(self.g.child, child)
        child.poll.return_value = 0
        self.assertEqual(self.g.step(), 0)
        self.assertEqual(self.status()["state"], "finished")

    def test_low_vram_blocks_start_only(self):
        with patch.object(guard, "launch") as launch, patch.object(guard, "queue_reason", return_value=""), \
                patch.object(guard, "memory", return_value=(10**10, 10**8, 6*10**10)):
            self.g.gpu_reason.return_value = "VRAM"
            self.g.step()
            launch.assert_not_called()
            self.assertEqual(self.status()["reason"], "VRAM")
            self.g.gpu_reason.return_value = ""
            launch.return_value.pid = 42
            self.g.step()
            launch.assert_called_once()

    def test_unresponsive_worker_and_quit(self):
        child = self.g.child = Mock(pid=345)
        child.poll.return_value = None
        child.wait.side_effect = [subprocess.TimeoutExpired("worker", 1), 1]
        (self.g.folder / "pause").touch()
        self.g.step()
        child.kill.assert_called_once()
        self.assertTrue(self.g.stop.exists())
        self.assertEqual(self.status()["state"], "paused")
        (self.g.folder / "quit").touch()
        self.assertEqual(self.g.step(), 0)

    def test_real_worker_yields_to_fake_queue_and_resumes(self):
        # The synthetic worker has no access to a material directory or GPU.
        (self.state / "worker.py").write_text("""
import sys, time
from pathlib import Path
folder = Path('people')
if (folder / 'checkpoint').exists():
    (folder / 'resumed').touch()
    sys.exit(0)
(folder / 'ready').touch()
for _ in range(400):
    if (folder / 'stop.worker').exists():
        (folder / 'checkpoint').touch()
        sys.exit(75)
    time.sleep(.01)
sys.exit(2)
""")
        with closing(sqlite3.connect(self.state / "studio.sqlite")) as db:
            db.executescript("CREATE TABLE jobs(state);CREATE TABLE preferences(name);")
            with patch.object(guard, "PEOPLE", self.state), \
                 patch.object(guard.psutil, "net_connections", return_value=[]), \
                 patch.object(guard, "memory", return_value=(10**10, 10**8, 6*10**10)):
                self.addCleanup(self.g.stop_child)
                self.g.step()
                for _ in range(150):
                    if (self.g.folder / "ready").exists():
                        break
                    time.sleep(.02)
                self.assertTrue((self.g.folder / "ready").exists())
                with db:
                    db.execute("INSERT INTO jobs VALUES('queued')")
                self.g.step()
                self.assertIsNone(self.g.child)
                self.assertTrue((self.g.folder / "checkpoint").exists())
                with db:
                    db.execute("UPDATE jobs SET state='running'")
                self.g.ready_at = 0
                self.g.step()
                self.assertIsNone(self.g.child)
                with db:
                    db.execute("UPDATE jobs SET state='finished'")
                self.g.ready_at = 0
                self.g.step()
                self.assertEqual(self.g.child.wait(timeout=5), 0)
                self.assertEqual(self.g.step(), 0)
                self.assertTrue((self.g.folder / "resumed").exists())

    def test_real_job_limit_inherited_by_synthetic_child(self):
        self.assertLess(guard.JOB_LIMIT, 10 * guard.GB)
        # A small test-only limit proves Windows rejects the request before
        # allocating. Run in an isolated supervisor so this test stays uncapped.
        (self.state / "worker.py").write_text("""
import sys
try:
    data = bytearray(160_000_000)
except MemoryError:
    sys.exit(0)
sys.exit(1)
""")
        result = subprocess.run([sys.executable, "-B", "-c", """
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import guard
guard.PEOPLE = Path.cwd()
guard.Guard.gpu_reason = lambda self: ""
guard.JOB_LIMIT = 96_000_000
guard.queue_reason = lambda state: ""
guard.memory = lambda: (8 * guard.GB, 0, 32 * guard.GB)
sys.exit(guard.Guard(Path.cwd()).run())
""", str(HERE)], cwd=self.state, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.status()["state"], "finished")


if __name__ == "__main__":
    unittest.main()
