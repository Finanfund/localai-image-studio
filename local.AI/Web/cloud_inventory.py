"""Merge explicit JPEG entries from a camera inventory into a local cloud index."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
import hashlib
from io import BytesIO
import json
from pathlib import Path
import os
import sqlite3
import struct
import sys
import time
import tempfile
from threading import Lock

from PIL import Image, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import HEADER_SIZE, _checked_file, _identity, _preview, header_stamp, MAX_THUMB


class CudaPreviews:
    """Offline CUDA resize and nvJPEG encoder. Never fall back to a CPU encoder."""
    def __init__(self):
        import torch
        from torchvision.io import encode_jpeg
        self.torch = torch
        self.encode_jpeg = encode_jpeg
        self.lock = Lock()
        self.count = 0
        self.encode(Image.new("RGB", (160, 106), "teal"))
        self.count = 0
        print(json.dumps({"encoder": "nvJPEG", "gpu": torch.cuda.get_device_name()}), flush=True)

    def encode(self, photo):
        torch = self.torch
        width, height = photo.size
        pixels = bytearray(photo.convert("RGB").tobytes())
        with self.lock, torch.inference_mode():
            rgb = torch.frombuffer(pixels, dtype=torch.uint8).view(height, width, 3).cuda().permute(2, 0, 1)
            scale = 480 / max(width, height)
            if scale < 1:
                target = (max(1, round(height * scale)), max(1, round(width * scale)))
                rgb = torch.nn.functional.interpolate(rgb.unsqueeze(0).float(), size=target, mode="bilinear",
                                                     align_corners=False, antialias=True)[0].round().byte()
            encoded = self.encode_jpeg(rgb.contiguous(), quality=90)
            if not encoded.is_cuda:
                raise RuntimeError("Expected CUDA JPEG output")
            data = encoded.cpu().numpy().tobytes()
            if len(data) > MAX_THUMB:
                data = self.encode_jpeg(rgb.contiguous(), quality=78).cpu().numpy().tobytes()
            if not data.startswith(b"\xff\xd8\xff") or not data.endswith(b"\xff\xd9") or len(data) > MAX_THUMB:
                raise RuntimeError("Invalid CUDA thumbnail")
            self.count += 1
            return data


def inventory_rows(source):
    if source.with_name(source.name + "-wal").exists() and source.with_name(source.name + "-wal").stat().st_size:
        raise ValueError("Use a completed inventory with no pending WAL writes")
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        return db.execute("""
            SELECT f.path, f.size, f.mtime, c.dt, COALESCE(p.width, m.width), COALESCE(p.height, m.height)
            FROM camera c JOIN files f USING(id)
            LEFT JOIN prior p USING(id) LEFT JOIN meta m USING(id)
            WHERE f.kind='photo' AND f.ext IN ('jpg','jpeg')
              AND c.role IN ('camera_numbered','camera_other')
            ORDER BY f.path""").fetchall()


def publish(source, base, output, destination, drive):
    """Publish a verified copy, retaining the resumable work file on failure."""
    source, base, output, destination = (path.resolve() for path in (source, base, output, destination))
    if (destination in (source, output) or destination.name != "index.sqlite"
            or output.parent != destination.parent or base in (source, output)):
        raise ValueError("The live index and the staged copy must be separate")
    expected = {path: (size, mtime) for path, size, mtime, *_ in inventory_rows(source)}
    if not expected:
        raise ValueError("Expected a non-empty inventory")
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".ready", delete=False) as handle:
        ready = Path(handle.name)
    try:
        with closing(sqlite3.connect(ready)) as db:
            with closing(sqlite3.connect(output.as_uri() + "?mode=ro", uri=True)) as work:
                work.backup(db)
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Staged index integrity failure")
            with closing(sqlite3.connect(base.as_uri() + "?mode=ro&immutable=1", uri=True)) as prior:
                preserved = {row[0] for row in prior.execute(
                    "SELECT id FROM photos WHERE upper(substr(folder,1,2))<>?", (drive,))}
            count = checked = 0
            revision = hashlib.sha256()
            for row in db.execute("SELECT id,name,width,height,created,size,folder,identity,digest,thumb FROM photos"):
                key, name, width, height, _, size, folder, identity, digest, thumbnail = row
                if not width or not height or len(digest) not in (32, 44) or not thumbnail:
                    raise ValueError("Invalid metadata in staged index")
                if Path(folder).drive.upper() == drive:
                    if expected.pop(str(Path(folder) / name), None) != (size, json.loads(identity)[-1]):
                        raise ValueError("Unexpected HDD record")
                    checked += 1
                else:
                    preserved.remove(key)
                with Image.open(BytesIO(thumbnail), formats=("WEBP", "JPEG")) as image:
                    if max(image.size) > 480:
                        raise ValueError("Unexpected thumbnail size")
                    image.load()
                revision.update(json.dumps(row[:6]).encode())
                count += 1
            if expected or preserved:
                raise ValueError(f"Incomplete index: {len(expected)} missing JPEGs, {len(preserved)} missing existing items")
            token = revision.hexdigest()[:32]
            db.execute("UPDATE album SET revision=?", (token,))
            db.execute("DROP TABLE progress")
            db.commit()
            db.execute("VACUUM")
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Published index integrity failure")
        for attempt in range(101):
            try:
                ready.replace(destination)
                break
            except PermissionError:
                if attempt == 100:
                    raise
                time.sleep(0.05)
        return {"total": count, "camera": checked, "revision": token}
    finally:
        ready.unlink(missing_ok=True)


def embedded_jpeg(exif):
    # IFD1 contains the JPEG thumbnail. Other JPEG markers in the camera maker
    # notes can point to unrelated or incomplete data.
    if not exif or not exif.startswith(b"Exif\0\0"):
        return None
    raw = exif[6:]
    order = "<" if raw[:2] == b"II" else ">"
    def read(fmt, pos):
        return struct.unpack_from(order + fmt, raw, pos)
    start, = read("I", 4)
    count, = read("H", start)
    second, = read("I", start + 2 + 12 * count)
    if not second:
        return None
    count, = read("H", second)
    entries = {}
    for n in range(min(count, 128)):
        tag, kind, length, value = read("HHII", second + 2 + 12 * n)
        if kind == 4 and length == 1:
            entries[tag] = value
    offset, length = entries.get(513), entries.get(514)
    if not offset or not length or offset + length > len(raw):
        return None
    return raw[offset:offset + length]


def embedded(exif, size, orientation, gpu=None):
    jpeg = embedded_jpeg(exif)
    if not jpeg:
        return None
    with Image.open(BytesIO(jpeg), formats=["JPEG"]) as thumb:
        if min(thumb.size) < 64 or max(thumb.size) > 1536:
            return None
        thumb.load()
        # The camera letterboxes a 3:2 camera frame inside a 160 x 120 preview.
        if thumb.size == (160, 120) and size[0] * 2 == size[1] * 3:
            thumb = thumb.crop((0, 7, 160, 113))
        thumb.getexif()[274] = orientation
        image = ImageOps.exif_transpose(thumb).convert("RGB")
        if gpu:
            return gpu.encode(image)
        image.thumbnail((480, 480))
        image.info.clear()
        data = BytesIO()
        image.save(data, "WEBP", quality=88, method=1)
        return data.getvalue()


def camera_header(data, w, h):
    if not data.startswith(b"\xff\xd8\xff"):
        raise ValueError("Not JPEG")
    start = data.find(b"Exif\0\0")
    if w and h and start >= 6 and data[start-4:start-2] == b"\xff\xe1":
        end = start - 2 + int.from_bytes(data[start-2:start], "big")
        if start < end <= len(data):
            raw = data[start:end]
            exif = Image.Exif()
            exif.load(raw)
            return w, h, exif.get(274, 1), raw
    with Image.open(BytesIO(data), formats=["JPEG"]) as photo:
        return *photo.size, photo.getexif().get(274, 1), photo.info.get("exif")


def record(entry, drive, gpu=None):
    path, expected_size, expected_time, capture, w, h = entry
    path = Path(path)
    if path.drive.upper() != drive or not path.is_absolute():
        raise ValueError("Outside selected volume")
    with _checked_file(path.parent, path.name) as stream:
        stat = os.fstat(stream.fileno())
        identity = _identity(stat)
        if (stat.st_size, stat.st_mtime_ns) != (expected_size, expected_time):
            raise ValueError("Changed since inventory")
        data = stream.read(HEADER_SIZE)
        digest = header_stamp(stream, data)
        try:
            width, height, orientation, raw = camera_header(data, w, h)
            thumb = embedded(raw, (width, height), orientation, gpu)
            if orientation in (5, 6, 7, 8):
                width, height = height, width
        except (OSError, ValueError, struct.error, TypeError, SyntaxError, Image.DecompressionBombError):
            thumb = None
        if not thumb:
            data += stream.read()
            width, height, _, thumb = _preview(data, stat.st_mtime, gpu)
            digest = hashlib.sha256(data).digest()
    created = int(datetime.fromisoformat(capture).timestamp()) if capture else int(stat.st_mtime)
    key = json.dumps([str(path.parent), path.name, identity]).encode()
    item_id = hashlib.sha256(key + digest).hexdigest()[:32]
    return (item_id, path.name, width, height, created, stat.st_size, str(path.parent),
            json.dumps(identity), digest, thumb)


def ordered_records(rows, previous, drive, gpu):
    # Keep a short queue of consecutive files in inventory order. A single
    # writer handles SQLite on the SSD. No parallel traversal of folders.
    with ThreadPoolExecutor(max_workers=2) as executor:
        for offset in range(0, len(rows), 8):
            pending = [(i, row, executor.submit(record, row, drive, gpu))
                       for i, row in enumerate(rows[offset:offset+8], offset+1)
                       if row[0] not in previous]
            yield from pending


def stage(source, base, output, drive, gpu=None):
    rows = inventory_rows(source)
    if not rows or output.resolve() in (source.resolve(), base.resolve()) or output.is_symlink():
        raise ValueError("A non-empty inventory and distinct staging file are required")
    if output.exists() and (not output.is_file() or output.stat().st_nlink != 1):
        raise ValueError("Staging must be a regular local file")
    start = time.monotonic()
    with closing(sqlite3.connect(output)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if tables and tables != {"photos", "album", "progress"}:
            raise ValueError("Refusing to overwrite a database that is not a cloud staging file")
        if not tables:
            with closing(sqlite3.connect(base.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as original:
                original.backup(db)
            db.execute("CREATE TABLE progress(path TEXT PRIMARY KEY, reason TEXT)")
            db.execute("DELETE FROM photos WHERE upper(substr(folder,1,2))=?", (drive,))
            db.commit()
        previous = {r[0] for r in db.execute("SELECT path FROM progress WHERE reason=''")}
        skipped = compact = 0
        print(json.dumps(dict(candidates=len(rows), resumed=len(previous))), flush=True)
        for i, entry, future in ordered_records(rows, previous, drive, gpu):
            if output.with_suffix(".stop").exists():
                db.commit()
                raise SystemExit("Paused with checkpoints intact")
            reason = ""
            try:
                row = future.result()
                db.execute("INSERT INTO photos VALUES (?,?,?,?,?,?,?,?,?,?)", row)
                compact += len(row[8]) == 44
            except (FileNotFoundError, ValueError, Image.UnidentifiedImageError, Image.DecompressionBombError) as exc:
                skipped += 1
                reason = type(exc).__name__
            db.execute("INSERT OR REPLACE INTO progress VALUES (?,?)", (entry[0], reason))
            if i % 100 == 0 or i == len(rows):
                db.commit()
                print(json.dumps(dict(processed=i, skipped=skipped, compact=compact, cuda=gpu.count if gpu else 0,
                                      seconds=round(time.monotonic()-start, 2))), flush=True)
        db.commit()
        return db.execute("SELECT count(*) FROM photos").fetchone()[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--drive", required=True, help="Local drive letter with colon")
    parser.add_argument("source", type=Path)
    parser.add_argument("base", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--publish", type=Path, help="Validate and atomically install the completed index")
    parser.add_argument("--publish-only", action="store_true", help="Use a completed staging database")
    parser.add_argument("--cuda", action="store_true", help="Use CUDA resizing and nvJPEG, without CPU encoding fallback")
    args = parser.parse_args()
    args.drive = args.drive.upper()
    if len(args.drive) != 2 or not "A" <= args.drive[0] <= "Z" or args.drive[1] != ":":
        parser.error("Expected a single drive letter followed by a colon")
    if args.publish_only and not args.publish:
        parser.error("--publish-only requires --publish")
    if not args.publish_only:
        print(stage(args.source, args.base, args.output, args.drive, gpu=CudaPreviews() if args.cuda else None), flush=True)
    if args.publish:
        print(json.dumps(publish(args.source, args.base, args.output, args.publish, args.drive)), flush=True)
