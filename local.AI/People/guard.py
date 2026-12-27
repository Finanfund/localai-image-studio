"""Run a single checkpointable GPU indexer below the local generation queues."""

import ctypes
from contextlib import closing
import http.client
import json
import msvcrt
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

import psutil

from people_config import require_enabled

PEOPLE = Path(__file__).resolve().parent
ORIGINALS = "--originals" in sys.argv[1:]
GB = 1_000_000_000
JOB_LIMIT = 9_200_000_000
RSS_LIMIT = 9 * GB
MIN_FREE = 4_500_000_000
START_FREE = 7 * GB
POLL = 0.25
QUIET = 3.0
GRACE = 1.5


class JobLimits(ctypes.Structure):
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION, including BASIC_LIMIT_INFORMATION
    # and IO_COUNTERS. This installation uses the 64-bit Windows ABI.
    _fields_ = [
        ("times", ctypes.c_int64 * 2), ("flags", ctypes.c_uint32),
        ("working_set", ctypes.c_size_t * 2), ("active", ctypes.c_uint32),
        ("affinity", ctypes.c_size_t), ("priority", ctypes.c_uint32),
        ("schedule", ctypes.c_uint32), ("io", ctypes.c_uint64 * 6),
        ("process_limit", ctypes.c_size_t), ("job_limit", ctypes.c_size_t),
        ("peaks", ctypes.c_size_t * 2),
    ]


def bound_process_tree():
    """Join before Popen, so even the first worker allocation is under the cap."""
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = ctypes.c_void_p
    job = ctypes.c_void_p(kernel.CreateJobObjectW(None, None))
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = JobLimits(flags=0x200 | 0x2000, job_limit=JOB_LIMIT)  # JOB_MEMORY | KILL_ON_JOB_CLOSE
    if not (kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            and kernel.AssignProcessToJobObject(job, ctypes.c_void_p(-1))):
        error = ctypes.get_last_error()
        kernel.CloseHandle(job)
        raise ctypes.WinError(error)
    # The non-inheritable handle intentionally lives until supervisor exit.
    # Windows closes it even on a crash and kills any surviving descendants.
    return job


def local_reason(state, listeners):
    status = state / "controller-status.json"
    stale = False
    if status.exists():
        info = json.loads(status.read_text(encoding="utf-8"))
        try:
            controller = psutil.Process(info["pid"])
            stale = controller.create_time() > status.stat().st_mtime + 1
        except psutil.NoSuchProcess:
            stale = True
        if not stale:
            # queueHandoff is a capability flag, true even while idle.
            if info.get("queueUpdating") or (state / f"update-{controller.pid}.request").exists():
                return "Local AI 正在更新或交接队列"
            if info.get("busy") or info.get("state") in ("starting", "stopping"):
                return "Local AI 工作台忙碌，等待空闲"
    database = state / "studio.sqlite"
    if database.exists():
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=0.08)) as db:
            if db.execute("SELECT 1 FROM preferences WHERE name GLOB 'handoff:*' LIMIT 1").fetchone():
                return "Local AI 正在交接队列"
            # After a controller crash, rows without a handoff are abandoned.
            if not stale or listeners:
                if db.execute("SELECT 1 FROM jobs WHERE state IN ('queued','running','stopping') LIMIT 1").fetchone():
                    return "Local AI 有生成任务正在运行或排队"
    return ""


def comfy_busy(port):
    # Request only the count endpoint on explicitly configured local queues.
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=0.2)) as conn:
        conn.request("GET", "/prompt")
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError("Unexpected ComfyUI status")
            remaining = json.loads(response.read(4096))["exec_info"]["queue_remaining"]
            if type(remaining) is not int or remaining < 0:
                raise ValueError("Invalid queue count")
            return remaining > 0


def queue_reason(state):
    try:
        # Avoid system-wide socket enumeration while generation is busy.
        if local_reason(state, set()):
            return "Local AI 有生成任务或正在交接队列"
        ports = [int(p) for p in os.environ.get("LOCALAI_PEOPLE_QUEUE_PORTS", "").split(",") if p.strip()]
        if any(not 1 <= port <= 65535 for port in ports):
            raise ValueError("Invalid local queue port")
        listeners = {s.laddr.port for s in psutil.net_connections("tcp4")
                     if s.status == psutil.CONN_LISTEN and s.laddr.ip in ("127.0.0.1", "0.0.0.0")
                     and s.laddr.port in ports} if ports else set()
        reason = local_reason(state, listeners)
        if reason:
            return reason
        for port in ports:
            if port in listeners and comfy_busy(port):
                return "ComfyUI 有生成任务正在运行或排队"
        # Leave extra headroom for an explicitly configured local model.
        if listeners.intersection(ports) and psutil.virtual_memory().available < 6 * GB:
            return "为已预载的生图模型保留内存"
        return ""
    except (OSError, KeyError, ValueError, TypeError, sqlite3.Error, http.client.HTTPException, psutil.Error):
        return "暂时无法确认生成队列状态，稍后重试"


def memory():
    system = psutil.virtual_memory()
    parent = psutil.Process()
    rss = parent.memory_info().rss
    for process in parent.children(recursive=True):
        try:
            rss += process.memory_info().rss
        except psutil.NoSuchProcess:
            pass
    return system.available, rss, system.total


def launch():
    return subprocess.Popen(
        [sys.executable, "-B", str(PEOPLE / ("original_worker.py" if ORIGINALS else "worker.py"))], cwd=PEOPLE,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS,
    )


class Guard:
    def __init__(self, state):
        self.state = state
        self.folder = state / "people"
        if ORIGINALS:
            self.folder /= "originals"
        self.stop = self.folder / "stop.worker"
        self.child = None
        self.ready_at = 0
        self.last_write = 0
        self.last_status = None
        self.vram = None

    def gpu_reason(self):
        # Check only before starting. Never interrupt a worker for its own VRAM.
        if self.vram is None:
            from monitor import Hardware
            self.vram = Hardware()
        lib = self.vram.library
        if lib:
            mem = (ctypes.c_uint64 * 3)()
            if not lib.nvmlDeviceGetMemoryInfo(self.vram.device, ctypes.byref(mem)) and mem[1] < 1250 * 2**20:
                return "显存余量过低，等待释放"
        return ""

    def publish(self, state, reason):
        pid = self.child.pid if self.child else 0
        now = time.monotonic()
        if self.last_status == (state, reason, pid) and now - self.last_write < 1:
            return
        free, rss, total = memory()
        data = dict(state=state, reason=reason, pid=os.getpid(), worker_pid=pid,
                    available_gb=round(free / GB, 3), ram_gb=round(rss / GB, 3),
                    total_gb=round(total / GB, 3), heartbeat=time.time())
        tmp = self.folder / "guard.json.tmp"
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        for attempt in range(5):
            try:
                tmp.replace(self.folder / "guard.json")
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.02)
        self.last_status = state, reason, pid
        self.last_write = now

    def stop_child(self):
        if self.child is None:
            return None
        self.stop.touch()
        try:
            result = self.child.wait(timeout=GRACE)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait(timeout=3)
            result = 75  # Resume from the last committed checkpoint.
        self.child = None
        return result

    def step(self):
        quit_requested = (self.folder / "quit").exists()
        paused = (self.folder / "pause").exists()
        reason = ""
        if quit_requested or paused:
            reason = "已停止" if quit_requested else "已手动暂停"
        else:
            free, rss, _ = memory()
            if rss >= RSS_LIMIT:
                reason = "索引占用接近内存上限，释放资源"
            elif free < (MIN_FREE if self.child else START_FREE):
                reason = "系统可用内存不足，等待恢复"
            else:
                reason = queue_reason(self.state)

        result = self.child.poll() if self.child else None
        if result is not None:
            self.child = None
        elif reason:
            result = self.stop_child()
        if result == 0:
            self.publish("finished", "索引已完成")
            return 0
        if result not in (None, 75):
            self.publish("error", f"索引进程异常退出（{result}）")
            return 1
        if reason or result == 75:
            self.ready_at = time.monotonic() + QUIET
            self.publish("paused" if paused or quit_requested else "waiting",
                         reason or "已保存进度，准备继续")
            return 0 if quit_requested else None
        if self.child is None:
            if time.monotonic() < self.ready_at:
                self.publish("waiting", "等待系统和队列保持空闲")
                return None
            reason = self.gpu_reason()
            if reason:
                self.publish("waiting", reason)
                return None
            self.stop.unlink(missing_ok=True)
            self.child = launch()
        self.publish("running", "正在建立人物索引")
        return None

    def run(self):
        self.folder.mkdir(parents=True, exist_ok=True)
        with (self.folder / "guard.lock").open("a+b") as lock:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                return 1  # The existing guard owns all status and control files.
            try:
                if ORIGINALS:
                    # Limit the supervisor and children to two available logical CPUs.
                    process = psutil.Process()
                    process.nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)
                    available = process.cpu_affinity()
                    selected = available[:2]
                    if selected:
                        process.cpu_affinity(selected)
                bound_process_tree()
                while (code := self.step()) is None:
                    time.sleep(POLL)
                return code
            except Exception as exc:
                self.stop_child()
                self.publish("error", f"守护进程异常（{type(exc).__name__}）")
                return 1


if __name__ == "__main__":
    sys.exit(Guard(require_enabled()).run())
