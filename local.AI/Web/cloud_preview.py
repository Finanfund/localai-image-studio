"""Camera previews from an optional SSD pack or on-demand primary JPEG decoding."""

from contextlib import closing, suppress
from io import BytesIO
import sqlite3
import struct

from PIL import Image, ImageOps
from cloud_drive import indexed_jpeg


EDGE = 1920
MAX_BYTES = 2 * 1024 * 1024
MAX_ENTRIES = 64  # At most 128 MiB of JPEG payloads, plus SQLite overhead.


def _encode(stream):
    # Pillow can expose camera JPEGs as MPO even with this format filter.
    # Stay on frame zero: an appended thumbnail can depict different pixels.
    with indexed_jpeg(stream, EDGE) as photo:
        photo.thumbnail((EDGE, EDGE), Image.Resampling.LANCZOS)
        pixels = ImageOps.exif_transpose(photo).convert("RGB")
    pixels.info.clear()
    for quality in (87, 74, 55):
        buf = BytesIO()
        pixels.save(buf, "JPEG", quality=quality)
        if buf.tell() <= MAX_BYTES:
            return buf.getvalue()
    raise FileNotFoundError


def preview(drive, key):
    # IDs bind path, file identity and digest. Never serve an evicted album
    # item from the independent SSD cache, even after a snapshot replacement.
    try:
        drive.require_available(key)
    except sqlite3.Error:
        raise FileNotFoundError from None

    return cached_preview(drive, key, lambda: drive.open_original(key))


def _read_jpeg(db, key):
    row = db.execute("SELECT data FROM previews WHERE id=? AND typeof(data)='blob' AND length(data) BETWEEN 4 AND ?",
                     (key, MAX_BYTES)).fetchone()
    if row and row[0].startswith(b"\xff\xd8\xff") and row[0].endswith(b"\xff\xd9"):
        return row[0]


def _packed_preview(drive, key):
    # Reopen per request so atomic publication takes effect on the next read.
    path = drive.path.with_name("previews-ssd-v1.sqlite")
    uri = path.absolute().as_uri() + "?mode=ro&immutable=1"
    with suppress(sqlite3.Error), closing(sqlite3.connect(uri, uri=True, timeout=0)) as pack:
        alias = pack.execute("SELECT target FROM aliases WHERE id=?", (key,)).fetchone()
        return _read_jpeg(pack, alias[0] if alias else key)


def cached_preview(drive, key, open_source):
    """Both callers validate membership before sharing the immutable JPEG derivative."""
    packed = _packed_preview(drive, key)
    if packed:
        return packed

    path = drive.path.with_name("previews-1920-v1.sqlite")
    with suppress(sqlite3.Error), closing(sqlite3.connect(path, timeout=0.25)) as cache:
        cache.execute("CREATE TABLE IF NOT EXISTS previews(id TEXT UNIQUE, data BLOB)")
        cached = _read_jpeg(cache, key)
        if cached:
            return cached

    try:
        with open_source() as stream:
            data = _encode(stream)
    except (OSError, ValueError, SyntaxError, TypeError, OverflowError, struct.error, Image.DecompressionBombError):
        raise FileNotFoundError from None

    # Single writer, FIFO eviction. A full or read-only cache is optional.
    with suppress(sqlite3.Error), closing(sqlite3.connect(path, timeout=0.25)) as cache, cache:
        seq = cache.execute("INSERT OR REPLACE INTO previews VALUES (?,?)", (key, data)).lastrowid
        cache.execute("DELETE FROM previews WHERE rowid<=?", (seq - MAX_ENTRIES,))
    return data
