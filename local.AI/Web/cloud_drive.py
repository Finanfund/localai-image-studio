"""Build the read-only camera album locally. Only the CLI enumerates directories."""

import argparse
from contextlib import closing, contextmanager, nullcontext
from datetime import datetime
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import struct
import tempfile
from threading import Lock
import time
from typing import BinaryIO

from PIL import Image, ImageOps, JpegImagePlugin


MAX_ORIGINAL = 128 * 1024 * 1024
MAX_THUMB = 256 * 1024
EDGE = 480
SUFFIXES = (".jpg", ".jpeg")
ITEM_ID = re.compile("[0-9a-f]{32}")
HEADER_SIZE = 65536
# SQLite's json_extract converts unsigned 64-bit NTFS serials to floats.
# The -> operator returns the exact JSON spelling instead.
VOLUME_COLUMNS = "upper(substr(folder,1,2)), identity -> '$[0]'"


def _mount_target(drive):
    """Read the DOS device mapping without opening a directory or waking a disk."""
    import ctypes
    target = ctypes.create_unicode_buffer(1024)
    if ctypes.windll.kernel32.QueryDosDeviceW(drive, target, len(target)):
        return target.value
    return None


def _read_volumes(db):
    # The published index also includes rows added outside the camera inventory.
    volumes = {}
    for key, drive, serial in db.execute("SELECT id," + VOLUME_COLUMNS + " FROM photos"):
        volumes.setdefault((drive, serial), []).append(key)
    return volumes


@contextmanager
def indexed_jpeg(source, edge=None):
    """Parse only a verified camera stream and bound libjpeg's *decoded* size.

    Large stitched JPEGs may exceed Pillow's general-purpose open limit.
    Enforce a separate header ceiling here, then request DCT downsampling
    before any call can load pixels. Never relax the global upload limits.
    """
    with (source.open("rb") if isinstance(source, Path) else nullcontext(source)) as stream:
        with JpegImagePlugin.jpeg_factory(stream) as photo:
            width, height = photo.size
            if width * height > 240_000_000 or max(width, height) > 32768:
                raise ValueError("Camera original exceeds the panorama limit")
            if edge:
                photo.draft("RGB", tuple(max(1, v * edge // max(photo.size)) for v in photo.size))
            elif width * height > 89_478_485 or max(width, height) > 16_384:
                photo.draft("RGB", (max(1, width // 2), max(1, height // 2)))
            if photo.width * photo.height > 89_478_485 or max(photo.size) > 16_384:
                raise ValueError("Unsafe JPEG decoder dimensions")
            yield photo


def header_stamp(stream, header):
    # The offline camera inventory already identifies each source. Bind its
    # NTFS file identity to ChangeTime and a bounded read of the JPEG header.
    # A thumbnail must not require hashing hundreds of GB of original pixels.
    if os.name == "nt":
        import ctypes
        import msvcrt
        basic = (ctypes.c_longlong * 5)()
        handle = ctypes.c_void_p(msvcrt.get_osfhandle(stream.fileno()))
        if not ctypes.windll.kernel32.GetFileInformationByHandleEx(handle, 0, ctypes.byref(basic), ctypes.sizeof(basic)):
            raise OSError("Cannot verify file change time")
        changed = basic[3]
    else:
        changed = os.fstat(stream.fileno()).st_ctime_ns
    return b"JPG1" + struct.pack(">q", changed) + hashlib.sha256(header).digest()


def _directory(folder: Path):
    # Do not resolve links before checking them, including junctions above the root.
    if not folder.is_absolute() or ".." in folder.parts:
        raise FileNotFoundError
    if os.name == "nt":
        import ctypes
        if not re.fullmatch("[A-Za-z]:", folder.drive) or ctypes.windll.kernel32.GetDriveTypeW(
                folder.anchor) not in (2, 3):
            raise FileNotFoundError
    for component in (*reversed(folder.parents), folder):
        info = component.lstat()
        if not stat.S_ISDIR(info.st_mode) or _reparse(info):
            raise FileNotFoundError


def _reparse(info):
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _identity(info):
    if (_reparse(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or not 0 < info.st_size <= MAX_ORIGINAL):
        raise FileNotFoundError
    return (info.st_dev, info.st_ino, getattr(info, "st_birthtime_ns", 0),
            info.st_size, info.st_mtime_ns)


def _open_readonly(path, flags):
    if os.name != "nt":
        return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0))

    # Windows: keep the checked file open for the entire send. Share only reads,
    # denying both overwrites and replacements, and never follow a final link.
    import ctypes
    from ctypes import wintypes
    import msvcrt
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    create.restype = wintypes.HANDLE
    handle = create(path, 0x80000000, 1, None, 3, 0x00200000, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise


def _checked_file(folder: Path, name: str, expected=None) -> BinaryIO:
    leaf = Path(name)
    if (leaf.name != name or ":" in name or "\\" in name
            or leaf.suffix.lower() not in SUFFIXES):
        raise FileNotFoundError
    _directory(folder)
    path = folder / name
    identity = _identity(path.lstat())
    if expected is not None and identity != expected:
        raise FileNotFoundError
    stream = open(path, "rb", opener=_open_readonly)
    try:
        if _identity(os.fstat(stream.fileno())) != identity:
            raise FileNotFoundError
        return stream
    except BaseException:
        stream.close()
        raise


def _created(photo, fallback):
    exif = photo.getexif()
    try:
        details = exif.get_ifd(34665)
    except (ValueError, TypeError, OSError, KeyError, SyntaxError):
        details = {}
    for date, offset in ((36867, 36881), (36868, 36882), (306, 36880)):
        value = details.get(date) or exif.get(date)
        zone = details.get(offset) or exif.get(offset)
        try:
            when = datetime.strptime(str(value).strip(" \0"), "%Y:%m:%d %H:%M:%S")
            if zone and re.fullmatch(r"[+-]\d\d:\d\d", str(zone)):
                when = when.replace(tzinfo=datetime.strptime(zone, "%z").tzinfo)
            return int(when.timestamp())
        except (ValueError, TypeError, OSError, OverflowError):
            continue
    return int(fallback)


def _preview(data: bytes, modified: float, gpu=None):
    with Image.open(BytesIO(data), formats=["JPEG"]) as photo:
        width, height = photo.size
        created = _created(photo, modified)
        if photo.getexif().get(274) in (5, 6, 7, 8):
            width, height = height, width
        # Ask libjpeg to downsample during decoding, before orientation or resize.
        photo.draft("RGB", tuple(max(1, v * EDGE // max(photo.size)) for v in photo.size))
        if gpu is not None:
            return width, height, created, gpu.encode(ImageOps.exif_transpose(photo))
        photo.thumbnail((EDGE, EDGE), Image.Resampling.LANCZOS)
        thumb = ImageOps.exif_transpose(photo).convert("RGB")
        thumb.info.clear()
        buffer = BytesIO()
        thumb.save(buffer, "WEBP", quality=78, method=3)
        if buffer.tell() > MAX_THUMB:
            raise ValueError("Oversized thumbnail")
        return width, height, created, buffer.getvalue()


def _record(folder, name, gpu=None):
    with _checked_file(folder, name) as stream:
        info = os.fstat(stream.fileno())
        identity = _identity(info)
        data = stream.read(info.st_size + 1)
        if len(data) != info.st_size or _identity((folder / name).lstat()) != identity:
            raise FileNotFoundError
    try:
        width, height, created, thumb = _preview(data, info.st_mtime, gpu)
    except (OSError, Image.DecompressionBombError, ValueError, SyntaxError, TypeError, OverflowError):
        # Damaged JPEG data is local to one record. Disk and SQLite I/O errors
        # outside the in-memory decoder must abort publication instead.
        raise ValueError("Invalid JPEG") from None
    digest = hashlib.sha256(data).digest()
    key = json.dumps([str(folder), name, identity]).encode()
    item_id = hashlib.sha256(key + digest).hexdigest()[:32]
    return (item_id, name, width, height, created, info.st_size,
            str(folder), json.dumps(identity), digest, thumb)


def _populate(db, folders, progress):
    db.executescript("""
        CREATE TABLE album(revision TEXT);
        CREATE TABLE photos(id TEXT PRIMARY KEY, name TEXT, width INTEGER, height INTEGER,
                            created INTEGER, size INTEGER, folder TEXT, identity TEXT,
                            digest BLOB, thumb BLOB);
    """)
    indexed = skipped = total = 0
    revision = hashlib.sha256()
    for folder in folders:
        _directory(folder)
        for path in sorted(folder.iterdir()):
            if path.suffix.lower() not in SUFFIXES:
                continue
            try:
                row = _record(folder, path.name)
            except (FileNotFoundError, ValueError):
                skipped += 1
                continue
            db.execute("INSERT INTO photos VALUES (?,?,?,?,?,?,?,?,?,?)", row)
            revision.update(json.dumps(row[:6]).encode())
            indexed += 1
            total += row[5]
            if progress and indexed % 100 == 0:
                progress(indexed, total)
    version = revision.hexdigest()[:32]
    db.execute("CREATE INDEX timeline ON photos(created DESC,name DESC,id,width,height,size)")
    db.execute("INSERT INTO album VALUES (?)", (version,))
    db.commit()
    return dict(revision=version, indexed=indexed, skipped=skipped, bytes=total)


def build_index(state: Path, folders: list[Path], progress=None):
    """Replace the album from the immediate JPEG children of explicit local folders."""
    if not folders:
        raise ValueError("Specify at least one camera folder")
    roots = sorted({folder.absolute() for folder in folders})
    cache = state / "cloud-drive"
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=cache, suffix=".tmp", delete=False) as temporary:
        staging = Path(temporary.name)
    try:
        with closing(sqlite3.connect(staging)) as db:
            summary = _populate(db, roots, progress)
        # Windows readers may briefly block rename. Never remove the old file first.
        for attempt in range(101):
            try:
                staging.replace(cache / "index.sqlite")
                return summary
            except PermissionError:
                if attempt == 100:
                    raise
                time.sleep(0.05)
    finally:
        staging.unlink(missing_ok=True)


class CloudDrive:
    """Read a published snapshot. Browsing never opens or scans a source folder."""

    def __init__(self, state: Path):
        self.path = state / "cloud-drive" / "index.sqlite"
        self.uri = self.path.absolute().as_uri() + "?mode=ro&immutable=1"
        self.thumb_cache = self.path.with_name("thumbs-v1.sqlite")
        self.volume_cache = self.path.with_name("volumes-v1.cache")
        self._volume_lock = Lock()
        self._volume_snapshot = (None, {})
        self._mounted = {}

    def _db(self):
        db = sqlite3.connect(self.uri, uri=True)
        db.row_factory = sqlite3.Row
        return db

    def prepare_volumes(self):
        """Optional publication step. Read only SSD index metadata, never the source drives."""
        with closing(self._db()) as db:
            revision = db.execute("SELECT revision FROM album").fetchone()[0]
            volumes = _read_volumes(db)
        payload = json.dumps([revision, [[*v, ids] for v, ids in volumes.items()]],
                             separators=(",", ":")).encode()
        with tempfile.NamedTemporaryFile(dir=self.path.parent, suffix=".tmp", delete=False) as tmp:
            staging = Path(tmp.name)
        try:
            staging.write_bytes(hashlib.sha256(payload).hexdigest().encode() + b"\n" + payload)
            staging.replace(self.volume_cache)
        finally:
            staging.unlink(missing_ok=True)
        return sum(map(len, volumes.values()))

    def _volumes(self, db, revision):
        # A cold scan of the legacy table also pages through GB of thumbnails.
        # Load the optional compact map once, then reuse it across index polls.
        with self._volume_lock:
            version, volumes = self._volume_snapshot
            if version == revision:
                return volumes
            try:
                checksum, payload = self.volume_cache.read_bytes().split(b"\n", 1)
                if hashlib.sha256(payload).hexdigest().encode() != checksum:
                    raise ValueError
                version, rows = json.loads(payload)
                if version != revision:
                    raise ValueError
                volumes = {(drive, serial): ids for drive, serial, ids in rows}
            except (OSError, ValueError, TypeError):
                volumes = _read_volumes(db)
            self._volume_snapshot = revision, volumes
            return volumes

    def _device(self, drive):
        # Windows assigns a device name at mount. Check the full st_dev once
        # per mapping, including after a drive letter disappears or is reused.
        target = _mount_target(drive)
        if not target or not target.startswith("\\Device\\HarddiskVolume"):
            self._mounted.pop(drive, None)
            return None
        previous, serial = self._mounted.get(drive, (None, None))
        if previous != target:
            self._mounted.pop(drive, None)
            try:
                serial = str(os.stat(drive + "\\").st_dev)
            except OSError:
                return None
            self._mounted[drive] = target, serial
        return serial

    def _available(self, drive, serial, checked):
        if os.name != "nt":
            return True
        if not re.fullmatch("[A-Z]:", drive):
            return False
        if drive not in checked:
            checked[drive] = self._device(drive)
        return checked[drive] is not None and checked[drive] == serial

    def require_available(self, key):
        """Validate a cloud request before consulting an independent preview pack."""
        with closing(self._db()) as db:
            row = db.execute("SELECT " + VOLUME_COLUMNS + " FROM photos WHERE id=?", (key,)).fetchone()
        if not row or not self._available(*row, {}):
            raise FileNotFoundError

    def index(self, revision: str | None = None):
        if not self.path.is_file():
            return {"revision": "", "items": []}
        with closing(self._db()) as db:
            base = db.execute("SELECT revision FROM album").fetchone()[0]
            volumes = self._volumes(db, base)
            checked = {}
            offline = sorted(v for v in volumes if not self._available(*v, checked))
            current = hashlib.sha256(json.dumps([base, offline]).encode()).hexdigest()[:32]
            if current == revision:
                return {"revision": current, "unchanged": True}
            hidden = {key for v in offline for key in volumes[v]}
            extra = ",date,camera,duplicateOf" if any(
                row[1] == "duplicateOf" for row in db.execute("PRAGMA table_info(photos)")) else ""
            rows = db.execute("SELECT id,name,width,height,created,size" + extra + " FROM photos "
                              "ORDER BY created DESC,name DESC,id")
            items = [dict(row) for row in rows if row[0] not in hidden]
            if extra and hidden:
                # Preserve every online ID when duplicate grouping is disabled.
                # When enabled, pick one surviving copy for each absent primary.
                promoted = {}
                for item in items:
                    primary = item["duplicateOf"]
                    if primary in hidden:
                        replacement = promoted.setdefault(primary, item["id"])
                        item["duplicateOf"] = "" if replacement == item["id"] else replacement
            return {"revision": current, "items": items}

    def thumbnails(self, ids: list[str]) -> list[bytes]:
        """One snapshot per batch, with empty slots for missing thumbnails."""
        if len(ids) > 32:
            raise ValueError("Too many thumbnails")
        result = [b""] * len(ids)
        missing = {}
        checked = {}
        try:
            with closing(self._db()) as db:
                for position, key in enumerate(ids):
                    if not isinstance(key, str) or not ITEM_ID.fullmatch(key):
                        continue
                    row = db.execute("SELECT thumb," + VOLUME_COLUMNS + " FROM photos WHERE id=? AND "
                                     "(thumb IS NULL OR length(thumb) BETWEEN 13 AND ?)",
                                     (key, MAX_THUMB)).fetchone()
                    if not row or not self._available(row[1], row[2], checked):
                        continue
                    if row[0] is None:
                        if key not in missing:
                            missing[key] = db.execute("SELECT id,folder,name,identity,digest,header,width,height FROM photos "
                                                      "WHERE id=?", (key,)).fetchone()
                    elif ((row[0][:4] == b"RIFF" and row[0][8:12] == b"WEBP")
                          or (row[0].startswith(b"\xff\xd8\xff") and row[0].endswith(b"\xff\xd9"))):
                        result[position] = row[0]
        except sqlite3.Error:
            pass
        # Release the immutable snapshot before doing any camera I/O.
        if missing:
            from cloud_thumb_cache import previews
            ready = previews(self.thumb_cache, missing)
            for position, key in enumerate(ids):
                if isinstance(key, str) and key in ready:
                    result[position] = ready[key]
        return result

    def thumbnail(self, item_id: str) -> bytes:
        data = self.thumbnails([item_id])[0]
        if not data:
            raise FileNotFoundError
        return data

    def open_original(self, item_id: str) -> BinaryIO:
        """Return a checked and rewound stream. The caller must close it."""
        if not isinstance(item_id, str) or not ITEM_ID.fullmatch(item_id):
            raise FileNotFoundError
        try:
            with closing(self._db()) as db:
                row = db.execute("SELECT folder,name,identity,digest FROM photos WHERE id=?",
                                 (item_id,)).fetchone()
            if row is None:
                raise FileNotFoundError
            folder, name, identity, digest = row
            expected = tuple(json.loads(identity))
            if not self._available(folder[:2].upper(), str(expected[0]), {}):
                raise FileNotFoundError
            stream = _checked_file(Path(folder), name, expected)
            try:
                current = (header_stamp(stream, stream.read(HEADER_SIZE))
                           if len(digest) == 44 and digest.startswith(b"JPG1")
                           else hashlib.file_digest(stream, "sha256").digest())
                if current != digest:
                    raise FileNotFoundError
                stream.seek(0)
                return stream
            except BaseException:
                stream.close()
                raise
        except (OSError, ValueError, TypeError, sqlite3.Error):
            raise FileNotFoundError from None

    def source(self, item_id: str) -> Path:
        with self.open_original(item_id) as stream:
            return Path(stream.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Replace the local camera album (JPEG, non-recursive)")
    parser.add_argument("--state", type=Path, default=Path(__file__).resolve().parents[1] / "state")
    parser.add_argument("folders", type=Path, nargs="+")
    args = parser.parse_args()
    start = time.monotonic()

    def report(count, size):
        print(f"{count} JPEG, {size / 1e9:.2f} GB, {time.monotonic() - start:.1f}s", flush=True)

    result = build_index(args.state, args.folders, report)
    report(result["indexed"], result["bytes"])
    print(json.dumps(result))
