"""Capture the permitted Camera inventory without reading pixels or printing filenames."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import original_manifest as m
from people_config import require_enabled, device_command

PROJECTION = "_id:_size:date_modified:mime_type:width:height:relative_path:_display_name"
MIMES = {"image/"+ext for ext in ("jpeg","jpg","heic","heif","png","webp","gif","bmp","x-ms-bmp","tiff")}
ROW = re.compile(r"Row: (\d+) _id=(\d+), _size=(\d+), date_modified=(\d+), mime_type=(\S+), "
                 r"width=(\d+|NULL), height=(\d+|NULL), relative_path=(.+?), _display_name=(.*)")


def parse(data):
    seen = set()
    for i, text in enumerate(data.decode("utf-8").splitlines()):
        match = ROW.fullmatch(text)
        if not match or int(match[1]) != i:
            raise ValueError(f"Unrecognized MediaStore row {i}")
        _, key, size, modified, mime, w, h, path, name = match.groups()
        if mime.lower() not in MIMES:
            continue
        if not path.startswith("DCIM/Camera/") or not path.endswith("/") or "/" in name or "\\" in name \
                or ".." in path.split("/") or key in seen:
            raise ValueError("Invalid camera record")
        seen.add(key)
        yield dict(id=int(key),name=name,size=int(size),modified=int(modified),path=path,mime=mime,
                   width=int(w) if w.isdigit() else 0,height=int(h) if h.isdigit() else 0)


def capture(serial):
    adb = device_command(serial)
    where = "relative_path LIKE 'DCIM/Camera/%' AND is_pending=0 AND is_trashed=0 AND _size>0"
    command = f'content query --uri content://media/external/images/media --projection {PROJECTION} --where "{where}"'
    data = subprocess.check_output(adb + ["exec-out", command], timeout=90)
    return list(parse(data))


if __name__ == "__main__":
    require_enabled()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--serial",required=True)
    args = parser.parse_args()
    rows = capture(args.serial)
    if not rows:
        raise ValueError("Empty camera inventory")
    m.ROOT.mkdir(parents=True, exist_ok=True)
    path = m.ROOT / "phone.jsonl"
    with path.open("x",encoding="utf8") as f:
        for row in rows:
            f.write(json.dumps(row,ensure_ascii=False)+"\n")
    print("Camera entries",len(rows))
