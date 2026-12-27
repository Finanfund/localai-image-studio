"""Visible, read-only progress viewer. Closing it leaves the import running."""
from pathlib import Path
import json
import sys
import tkinter as tk

log = Path(sys.argv[1])
result = Path(sys.argv[2]) if len(sys.argv) > 2 else None
root = tk.Tk()
root.title("LocalAI 云盘 · 相片索引")
root.configure(bg="#101b2b")
root.resizable(True, True)
root.option_add("*Font", "{Microsoft YaHei UI} 11")


def label(text, size=11, color="#f2f6fe", bold=False):
    widget = tk.Label(root, text=text, anchor="w", fg=color, bg="#101b2b",
                      font=("Microsoft YaHei UI", size, "bold" if bold else "normal"))
    widget.pack(fill="x", padx=24, pady=4)
    return widget


label("LocalAI    /    本地相册索引", 11, "#8bc2fc").pack_configure(pady=(18, 6))
stage = label("正在生成相册预览", 16, bold=True)
progress = tk.Canvas(root, bg="#253a54", width=470, height=10, highlightthickness=0)
progress.pack(fill="x", padx=25, pady=10)
count = label("正在读取进度", 14, bold=True)
detail = label("", 11, "#dce6f2")
foot = label("关闭窗口不会停止后台任务。", 10, "#98b0ca")
foot.pack_configure(pady=(8, 20))
root.update_idletasks()
def present():
    width, height = max(560, root.winfo_reqwidth()+56), max(288, root.winfo_reqheight()+36)
    root.minsize(width, height)
    root.geometry(f"{width}x{height}+{max(0,(root.winfo_screenwidth()-width)//2)}+"
                  f"{max(0,(root.winfo_screenheight()-height)//2)}")

present()
root.deiconify()
root.after(500, present)


def update():
    try:
        lines = log.read_text(encoding="utf-8-sig").splitlines()
        meta = next(json.loads(line) for line in lines if '"candidates"' in line)
        row = next(json.loads(line) for line in reversed(lines) if '"processed"' in line)
        n, total = row["processed"], meta["candidates"]
        rate = (n - meta["resumed"]) / max(1, row["seconds"])
        m, s = divmod(round((total - n) / max(rate, 0.1)), 60)
        progress.delete("all")
        progress.create_rectangle(0, 0, progress.winfo_width()*n/total, 10, fill="#55adff", outline="")
        count.configure(text=f"{n:,} / {total:,} 张       {n/total:.1%}")
        detail.configure(text=f"{rate:.1f} 张/秒    ·    预计还需 {m} 分 {s} 秒    ·    跳过 {row['skipped']} 张")
        foot.configure(text=f"nvJPEG 已编码 {row.get('cuda', 0):,} 张。关闭窗口不影响后台处理。")
        if n == total:
            stage.configure(text="正在校验并合并索引")
            detail.configure(text="逐张检查缩略图，通过后发布到云盘。")
        if (result and result.exists()) or (not result and lines[-1].startswith('{"total"')):
            done = json.loads(result.read_text(encoding="utf-8-sig") if result else lines[-1])
            ok = bool(done.get("total"))
            stage.configure(text="云盘相册已就绪" if ok else "未通过校验，原索引已保留")
            detail.configure(text=f"相册共 {done['total']:,} 张。在手机云盘页点刷新即可查看。" if ok else "请查看构建日志。")
            foot.configure(text="本次索引未移动、改写或删除原片。")
            return
    except (OSError, ValueError, KeyError, StopIteration):
        pass
    root.after(1500, update)


update()
root.mainloop()
