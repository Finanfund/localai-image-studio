"""On-demand previews for inventory rows without an offline thumbnail."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import struct
from threading import Lock

from PIL import Image, ImageOps

from cloud_drive import EDGE, HEADER_SIZE, MAX_THUMB, _checked_file, indexed_jpeg
from cloud_inventory import camera_header, embedded_jpeg


# Shared across HTTP batches. Never queue background work for the rest of an album.
_workers = ThreadPoolExecutor(max_workers=2, thread_name_prefix="album-preview")
_locks = [Lock() for _ in range(64)]
MAX_ENTRIES = 16384
INVALID = (OSError, ValueError, TypeError, SyntaxError, OverflowError, IndexError,
           KeyError, struct.error, Image.DecompressionBombError)


def _encode(photo):
    photo.thumbnail((EDGE, EDGE), Image.Resampling.LANCZOS)
    thumb = ImageOps.exif_transpose(photo).convert("RGB")
    thumb.info.clear()
    target = BytesIO()
    thumb.save(target, "JPEG", quality=84)
    if target.tell() > MAX_THUMB:
        raise ValueError("Oversized preview")
    return target.getvalue()


def _embedded(header, width, height):
    # The catalog stores display dimensions. Recover sensor dimensions when
    # camera_header can read APP1 directly (even if SOF lies beyond 64 KiB).
    _, _, orientation, exif = camera_header(header, width, height)
    if orientation in (5, 6, 7, 8):
        width, height = height, width
    jpeg = embedded_jpeg(exif)
    if not jpeg:
        return None
    with Image.open(BytesIO(jpeg), formats=["JPEG"]) as thumb:
        if min(thumb.size) < 64 or max(thumb.size) > 1536:
            return None
        thumb.load()
        # A 160x120 IFD1 contains black bars around a 3:2 image.
        if thumb.size == (160, 120) and width * 2 == height * 3:
            thumb = thumb.crop((0, 7, 160, 113))
        elif (orientation == 1 and max(thumb.size) <= EDGE and jpeg.endswith(b"\xff\xd9")
              and all(tag == "APP0" and payload.startswith(b"JFIF\0")
                      for tag, payload in thumb.applist)):
            return jpeg
        thumb.getexif()[274] = orientation
        return _encode(thumb)


def _generate(row):
    identity = tuple(json.loads(row["identity"]))
    with _checked_file(Path(row["folder"]), row["name"], identity) as stream:
        header = stream.read(HEADER_SIZE)
        if row["header"]:
            if hashlib.sha256(header).digest() != row["header"]:
                return b""
            try:
                preview = _embedded(header, row["width"], row["height"])
            except INVALID:
                preview = None
            if preview:
                return preview
        # Hash the remaining bytes once, without buffering an entire original.
        digest = hashlib.sha256(header)
        while block := stream.read(256 * 1024):
            digest.update(block)
        if digest.digest() != row["digest"]:
            return b""
        stream.seek(0)
        with indexed_jpeg(stream, EDGE) as photo:
            return _encode(photo)


def _load(path, row):
    key = row["id"]
    # Coalesce simultaneous requests, including requests from different sessions.
    # Cache hits never queue behind HDD reads.
    with _locks[int(key[:4], 16) % len(_locks)]:
        try:
            with closing(sqlite3.connect(path, timeout=0.25)) as db:
                existing = _read(db, key)
                if existing:
                    return existing
        except sqlite3.Error:
            pass
        try:
            data = _generate(row)
        except INVALID:
            return b""
        if data:
            try:
                with closing(sqlite3.connect(path, timeout=0.25)) as db, db:
                    seq = db.execute("INSERT OR REPLACE INTO previews(id,data) VALUES (?,?)",
                                     (key, data)).lastrowid
                    if seq > MAX_ENTRIES:
                        db.execute("DELETE FROM previews WHERE rowid<=?", (seq - MAX_ENTRIES,))
            except sqlite3.Error:
                pass
        return data


def _read(db, key):
    row = db.execute("SELECT data FROM previews WHERE id=? AND length(data) BETWEEN 13 AND ?",
                     (key, MAX_THUMB)).fetchone()
    if row and isinstance(row[0], bytes) and row[0].startswith(b"\xff\xd8\xff") and row[0].endswith(b"\xff\xd9"):
        return row[0]
    return b""


def previews(path, rows):
    ready = {}
    try:
        with closing(sqlite3.connect(path, timeout=0.25)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS previews(id TEXT UNIQUE, data BLOB)")
            for key in rows:
                if data := _read(db, key):
                    ready[key] = data
    except sqlite3.Error:
        pass  # A read-only state directory can still serve checked JPEGs.
    pending = {key: _workers.submit(_load, path, row) for key, row in rows.items() if key not in ready}
    for key, job in pending.items():
        ready[key] = job.result()
    return ready
