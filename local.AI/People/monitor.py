"""Read-only status display except for explicit pause/resume requests."""
import ctypes as ct
import json
import msvcrt
import shutil
import sys
import time
import unicodedata

from people_config import ROOT
STATE = ROOT
ORIGINALS = "--originals" in sys.argv[1:]
if ORIGINALS and STATE:
    STATE /= "originals"
LABEL = "原图" if ORIGINALS else "预览"
PAUSE = STATE / "pause" if STATE else None
kernel = ct.WinDLL("kernel32")


def read_status(name, previous):
    try:
        value = json.loads((STATE / name).read_bytes())
        if isinstance(value, dict):
            return value
    except (OSError, ValueError):
        pass
    return previous


class Hardware:
    def __init__(self):
        self.last = None
        self.library = None
        try:
            lib = ct.CDLL("nvml.dll")
            if lib.nvmlInit_v2() == 0:
                self.library = lib
                self.device = ct.c_void_p()
                if lib.nvmlDeviceGetHandleByIndex_v2(0, ct.byref(self.device)):
                    self.close()
        except (OSError, AttributeError):
            self.close()

    def close(self):
        if self.library:
            self.library.nvmlShutdown()
            self.library = None

    def gpu(self):
        parts = ["GPU"]
        if self.library:
            def query(name, buf, *args):
                func = getattr(self.library, "nvmlDeviceGet" + name, None)
                return func and func(self.device, *args, ct.byref(buf)) == 0

            util = (ct.c_uint * 2)()
            memory = (ct.c_uint64 * 3)()
            value = ct.c_uint()
            if query("UtilizationRates", util):
                parts.append(f"{util[0]}%")
            if query("MemoryInfo", memory):
                parts.append(f"显存 {memory[2]/2**30:.1f}/{memory[0]/2**30:.1f} GB")
            if query("PowerUsage", value):
                parts.append(f"{value.value/1000:.0f} W")
            if query("Temperature", value, 0):
                parts.append(f"{value.value}°C")
        return "   ".join(parts) if len(parts) > 1 else "GPU   暂无遥测"

    def system(self, guard):
        idle, system, user = ct.c_uint64(), ct.c_uint64(), ct.c_uint64()
        cpu = "--"
        if kernel.GetSystemTimes(ct.byref(idle), ct.byref(system), ct.byref(user)):
            total = system.value + user.value
            if self.last and total > self.last[0]:
                cpu = f"{1 - (idle.value-self.last[1])/(total-self.last[0]):.0%}"
            self.last = total, idle.value
        ram = "--"
        if guard.get("total_gb"):
            ram = (f"可用 {guard['available_gb']:.1f} / {guard['total_gb']:.1f} GB"
                   f"    索引进程 {guard['ram_gb']:.2f} GB")
        return f"CPU   {cpu}     内存 {ram}"


def duration(seconds):
    hours, rest = divmod(int(seconds), 3600)
    return f"{hours:02}:{rest//60:02}:{rest%60:02}"


def dashboard(g, p, paused, notice):
    state = g.get("state", "waiting")
    stage = p.get("stage", "loading")
    label = dict(waiting="等待中", paused="已暂停", finished="已完成", error="发生错误",
                 running="运行中").get(state, "等待中")
    phase = dict(index="扫描照片", cluster="归并人物", done="统计结果",
                 error="处理异常", loading="准备模型").get(stage, "准备中")
    lines = [f"{LABEL}  /  人物索引     {label}    {phase}"]
    if state in ("waiting", "paused", "error") and g.get("reason"):
        lines.append("  " + g["reason"])
    if paused and state in ("waiting", "running"):
        lines.append("  已请求暂停")
    if state in ("waiting", "running", "paused") and g.get("heartbeat"):
        age = time.time() - g["heartbeat"]
        if age > 30:
            lines.append(f"  调度状态已 {int(age)} 秒未更新")

    cluster = stage == "cluster"
    done = int(p.get("cluster_done" if cluster else "done", 0))
    total = int(p.get("cluster_total" if cluster else "total", 0))
    if total:
        ratio = min(1, done / total)
        filled = int(24 * ratio)
        bar = "━" * filled + "·" * (24 - filled)
        lines.append(f"{bar}  {ratio:5.1%}   {done:,} / {total:,}")
    lines.append("照片 {done:,}    人脸 {faces:,}    跳过 {skipped:,}".format(
        **{key: int(p.get(key, 0)) for key in ("done", "faces", "skipped")}))
    lines.append(f"人物 {p.get('people', 0):,}    已归类 {p.get('assigned', 0):,}    待归类 {p.get('unassigned', 0):,}")
    timing = "有效用时 " + duration(p.get("effective_seconds", 0))
    rate = p.get("rate", 0)
    if stage == "index" and state == "running" and rate > 0:
        timing += f"    {rate:.2f} 张/秒"
        if total > done:
            timing += "    扫描剩余约 " + duration((total-done)/rate)
    lines.append(timing)
    if notice:
        lines.append(notice)
    return lines


def fit(line, width):
    for index, char in enumerate(line):
        width -= 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
        if width < 0 or not char.isprintable():
            return line[:index]
    return line


def monitor():
    guard, progress = {}, {}
    if not sys.stdout.isatty() or not sys.stdin.isatty():
        print("\n".join(dashboard(read_status("guard.json", {}), read_status("progress.json", {}), False, "")))
        return
    kernel.SetConsoleTitleW(f"Local AI  |  {LABEL}人物索引")
    kernel.GetStdHandle.restype = ct.c_void_p
    handle = ct.c_void_p(kernel.GetStdHandle(-11))
    mode = ct.c_uint()
    if not kernel.GetConsoleMode(handle, ct.byref(mode)) or not kernel.SetConsoleMode(handle, mode.value | 4):
        print("当前终端不支持动态显示")
        return
    hardware = Hardware()
    notice = ""
    try:
        print("\033[2J\033[?25l", end="")
        while True:
            guard = read_status("guard.json", guard)
            progress = read_status("progress.json", progress)
            ended = guard.get("state") in ("finished", "error")
            lines = dashboard(guard, progress, PAUSE.exists(), notice)
            if not ended:
                lines.extend(["", hardware.gpu(), hardware.system(guard)])
            lines.extend(["", "Q 关闭监控" if ended else "P 暂停    R 恢复    Q 关闭监控"])
            width, height = shutil.get_terminal_size()
            color = "91" if guard.get("state") == "error" else "96"
            lines = [fit(line, width-2) for line in lines[:max(1, height-1)]]
            lines[0] = f"\033[1;{color}m{lines[0]}\033[0m"
            print("\033[H" + "\033[K\n".join(lines) + "\033[J", end="", flush=True)
            for _ in range(10):
                if msvcrt.kbhit():
                    key = msvcrt.getwch().lower()
                    if key in ("\0", "\xe0"):
                        msvcrt.getwch()
                    elif key == "q":
                        return
                    elif not ended and key in ("p", "r"):
                        try:
                            if key == "p":
                                PAUSE.touch()
                            else:
                                PAUSE.unlink(missing_ok=True)
                            notice = ""
                        except OSError:
                            notice = "无法更新暂停标记，请重试"
                        break
                time.sleep(0.1)
    finally:
        print("\033[0m\033[?25h")
        kernel.SetConsoleMode(handle, mode.value)
        hardware.close()


if __name__ == "__main__":
    from people_config import require_enabled
    require_enabled()
    try:
        monitor()
    except (KeyboardInterrupt, BrokenPipeError):
        pass
