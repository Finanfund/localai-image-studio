"""Original-size HEIC previews for published Studio media."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import asynccontextmanager, closing, suppress
from dataclasses import dataclass
from itertools import islice
import json
import logging
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time


LOG = logging.getLogger("local.AI")
IO_BATCH = 32
REQUEST_QUEUE_SIZE = 128
SCAN_INTERVAL = 45
ENCODE_INTERVAL = 0.8
BUSY_POLL_INTERVAL = 0.5
RETRY_INTERVAL = 3
MIN_AVAILABLE_RAM = 6 * 1024 ** 3
DERIVATIVE_SUFFIX = ".preview-v1.heic"


def file_stat(path):
    try:
        # Reject junctions and symlinks in both the file and its parent directories.
        if path.resolve() == path:
            info = path.stat()
            if stat.S_ISREG(info.st_mode) and info.st_size:
                return info
    except OSError:
        pass
    return None


def same_file(path, previous):
    current = file_stat(path)
    return current is not None and (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns) == (
        previous.st_dev, previous.st_ino, previous.st_size, previous.st_mtime_ns)


@dataclass(frozen=True)
class Media:
    source: Path
    derivative: Path
    native: Path | None = None

    def inspect(self):
        source = file_stat(self.source)
        if source is None:
            return "missing", None, None
        if self.native is not None and file_stat(self.native) is not None:
            return "native", self.native, source
        derivative = file_stat(self.derivative)
        if derivative is not None and derivative.st_mtime_ns >= source.st_mtime_ns:
            return "ready", self.derivative, source
        return "pending", None, source


def asset_media(root, asset):
    source = root / "input" / asset["preview"]
    return Media(source, source.with_name("preview-v1.heic"), source.with_name("original.heic"))


def output_media(root, filename):
    source = root / "output" / filename
    return Media(source, source.with_name(source.name + DERIVATIVE_SUFFIX))


def _discover(root, database):
    from assets import get_asset
    from media_library import output_relative_path
    from workspace import ID

    uri = database.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
        projects = [row[0] for row in db.execute("SELECT id FROM projects")]
    for project in projects:
        directory = root / "input" / project
        if not ID.fullmatch(project) or directory.resolve() != directory:
            continue
        try:
            for path in directory.iterdir():
                media = None
                if not ID.fullmatch(path.name) or path.resolve() != path:
                    continue
                try:
                    record = get_asset(root, project, path.name)
                    if record.get("kind") == "image" and not record.get("cloudId"):
                        media = asset_media(root, record)
                except (ValueError, OSError, KeyError):
                    pass
                yield media
        except FileNotFoundError:
            continue

    last = ""
    while True:
        with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
            jobs = db.execute("""
                SELECT jobs.id, jobs.project, jobs.results FROM jobs JOIN projects ON projects.id=jobs.project
                WHERE jobs.id > ? AND jobs.results != '[]' ORDER BY jobs.id LIMIT ?
            """, (last, IO_BATCH)).fetchall()
        if not jobs:
            return
        for version, project, results in jobs:
            try:
                if not (ID.fullmatch(project) and ID.fullmatch(version)):
                    continue
                for result in json.loads(results):
                    filename = output_relative_path(project, version, result["filename"])
                    yield output_media(root, filename) if filename is not None else None
            except (ValueError, TypeError, KeyError):
                yield None
        last = jobs[-1][0]


def _encode(source, temporary):
    import warnings

    sys.path.append(str(Path(__file__).resolve().parent / ".deps"))
    import psutil
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener

    register_heif_opener(decode_threads=1, thumbnails=False, depth_images=False, aux_images=False)
    with warnings.catch_warnings():
        # Studio uploads already enforce their own dimensions, including images
        # just above Pillow's decompression-bomb warning threshold.
        warnings.simplefilter("ignore", Image.DecompressionBombWarning)
        with Image.open(source) as original:
            width, height = original.size
            pixels = width * height
            if max(width, height) > 16384 or pixels > 100_000_000:
                raise ValueError("Unsupported image dimensions")
            if psutil.virtual_memory().available < MIN_AVAILABLE_RAM + 24 * pixels:
                return 75
            ImageOps.exif_transpose(original, in_place=True)
            alpha = original.mode in ("RGBA", "LA") or "transparency" in original.info
            image = original.convert("RGBA" if alpha else "RGB")
        # The canonical originals may carry rendering profiles. The preview
        # needs no EXIF, XMP, or generation metadata.
        profile = image.info.get("icc_profile")
        image.info.clear()
        image.save(temporary, format="HEIF", quality=70, chroma="420", tile_size=0,
                   icc_profile=profile, enc_params={"preset": "ultrafast", "x265:pools": "none",
                                                   "x265:frame-threads": "1"})
    return 0


class HeicPreviews:
    def __init__(self, root, generation_busy):
        self.root = root.resolve()
        self.database = self.root / "state" / "studio.sqlite"
        self.temporary = self.root / "state" / ".heic-preview.tmp"
        self.generation_busy = generation_busy
        self.requested = OrderedDict()
        self.available = asyncio.Event()
        self.retry_after = {}
        self.scan = None
        self.last_scan = None
        self.written = 0
        self.active = False
        self.deferred = False
        self.encoding = None
        self.archives = 0
        self.archive_complete = asyncio.Event()
        self.archive_complete.set()

    def status(self):
        return {"active": self.active, "deferred": self.deferred, "queued": len(self.requested),
                "written": self.written, "currentScan": self.scan, "lastScan": self.last_scan}

    def enqueue(self, media):
        self.requested[media.source] = media
        self.requested.move_to_end(media.source)
        if len(self.requested) > REQUEST_QUEUE_SIZE:
            self.requested.popitem(last=False)
        self.available.set()

    @asynccontextmanager
    async def archiving(self, project):
        self.archives += 1
        self.archive_complete.clear()
        try:
            if self.encoding is not None and self.encoding[0] == project:
                encoding = self.encoding[1]
                if not encoding.cancelling():
                    encoding.cancel()
                # Windows blocks a directory rename while any descendant is
                # open. Reap the encoder before moving the project files.
                await asyncio.shield(asyncio.gather(encoding, return_exceptions=True))
            yield
        finally:
            self.archives -= 1
            if not self.archives:
                self.archive_complete.set()

    async def _idle(self):
        import psutil

        return (psutil.virtual_memory().available >= MIN_AVAILABLE_RAM and not await self.generation_busy())

    async def _encode_one(self, media, source):
        while not await self._idle():
            self.deferred = True
            await asyncio.sleep(RETRY_INTERVAL)
            if not same_file(media.source, source):
                self.deferred = False
                return "missing"
        self.deferred = False
        self.active = True
        try:
            self.temporary.unlink(missing_ok=True)
            args = {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
            environment = {name: value for name, value in os.environ.items() if name != "LOCALAI_WEB_PASSWORD"}
            starting = asyncio.create_task(asyncio.create_subprocess_exec(
                sys.executable, "-B", str(Path(__file__).resolve()), str(media.source), str(self.temporary),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env=environment, **args,
            ))
            try:
                process = await asyncio.shield(starting)
            except asyncio.CancelledError:
                with suppress(OSError):
                    await stop_process(await starting)
                raise
            result = asyncio.create_task(process.wait())
            try:
                while not result.done():
                    try:
                        await asyncio.wait_for(asyncio.shield(result), timeout=BUSY_POLL_INTERVAL)
                    except TimeoutError:
                        if not await self._idle():
                            return "deferred"
            finally:
                await stop_process(process)
                await result
            if result.result() == 75:
                return "deferred"
            if not same_file(media.source, source):
                return "missing"
            if result.result() != 0 or file_stat(self.temporary) is None:
                return "failed"
            # Synchronous publication is a single rename and cannot interleave
            # with the server's synchronous archive/DB commit.
            os.replace(self.temporary, media.derivative)
            self.written += 1
            return "ready"
        except OSError:
            return "failed"
        finally:
            self.active = False
            with suppress(OSError):
                self.temporary.unlink(missing_ok=True)

    async def _process(self, media):
        status, _, source = await asyncio.to_thread(media.inspect)
        if status != "pending":
            return status
        delay = self.retry_after.get(media.source)
        if delay and delay[0] > time.monotonic():
            return delay[1]
        await self.archive_complete.wait()
        if not same_file(media.source, source):
            return "missing"
        task = asyncio.create_task(self._encode_one(media, source))
        self.encoding = (media.source.relative_to(self.root).parts[1], task)
        try:
            status = await asyncio.shield(task)
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                if not task.cancelling():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                raise
            status = "deferred"
        finally:
            self.encoding = None
            self.deferred = False
        if status in ("failed", "deferred"):
            # Persistently invalid sources must not stall subsequent backfills.
            pause = 300 if status == "failed" else RETRY_INTERVAL
            self.retry_after[media.source] = (time.monotonic() + pause, status)
        await asyncio.sleep(ENCODE_INTERVAL)
        return status

    async def _process_requested(self):
        if self.requested:
            _, media = self.requested.popitem(last=False)
            await self._process(media)

    async def run(self):
        discovery = None
        next_scan = 0
        while True:
            await self._process_requested()
            now = time.monotonic()
            if discovery is None and now >= next_scan:
                self.retry_after = {key: value for key, value in self.retry_after.items() if value[0] > now}
                discovery = _discover(self.root, self.database)
                self.scan = dict.fromkeys(("ready", "native", "failed", "missing", "deferred"), 0)
            if discovery is not None:
                try:
                    batch = await asyncio.to_thread(list, islice(discovery, IO_BATCH))
                except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as error:
                    LOG.warning("HEIC preview discovery retry (%s)", type(error).__name__)
                    batch = None
                if batch:
                    for media in batch:
                        if media is not None:
                            await self._process_requested()
                            status = await self._process(media)
                            self.scan[status] += 1
                    continue
                if batch == []:
                    if self.scan != self.last_scan:
                        LOG.info("HEIC preview scan counts: %s", self.scan)
                    self.last_scan = self.scan
                self.scan = None
                discovery.close()
                discovery = None
                next_scan = time.monotonic() + SCAN_INTERVAL
            if not self.requested:
                self.available.clear()
                with suppress(TimeoutError):
                    await asyncio.wait_for(self.available.wait(), timeout=max(0, next_scan - time.monotonic()))


async def stop_process(process):
    if process.returncode is None:
        with suppress(ProcessLookupError):
            process.kill()
    await process.wait()


if __name__ == "__main__":
    sys.exit(_encode(Path(sys.argv[1]), Path(sys.argv[2])))
