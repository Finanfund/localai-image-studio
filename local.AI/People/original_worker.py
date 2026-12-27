"""Read only approved originals, then checkpoint native-resolution face alignments."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor, Future
from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import time
import traceback

import original_manifest as m
import worker as w


def decode(data, expected):
    import cv2
    import numpy as np
    if hashlib.sha256(data).digest() != expected:
        return None
    if data.startswith(b"\xff\xd8"):
        try:
            image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if image is not None:
                return image
        except cv2.error:
            pass
    from PIL import Image, ImageOps
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 250_000_000:
                return None
            return cv2.cvtColor(np.asarray(ImageOps.exif_transpose(image).convert("RGB")), cv2.COLOR_RGB2BGR)
    except (ValueError, OSError, Image.DecompressionBombError, SyntaxError):
        return None


def ordered(db):
    # Keep one sequential pass over approved sources, independent of album order.
    return db.execute("select * from sources order by drive, lcn, rowid").fetchall()


def raw_batches(rows, stats=None):
    # Only this generator may open files. Worker threads receive byte
    # buffers, never paths. Filter committed hashes before opening anything.
    pending = deque()
    with ThreadPoolExecutor(2) as decoder:
        batch, pixels = [], 0
        for sha, filename, size, drive, _, width, height in rows:
            w.checkpoint()
            area = max(1, width * height)
            if batch and (len(batch) == 5 or pixels + area > 100_000_000):
                pending.append(batch)
                batch, pixels = [], 0
            while pending and (len(pending) >= 2 or area > 45_000_000):
                yield pending.popleft()
            path = Path(filename)
            if drive == "phone":
                if not re.fullmatch("[0-9a-f]{64}", sha) or path.resolve() != (m.ROOT / "incoming").resolve() / sha:
                    raise ValueError("Unexpected staged source")
            elif drive == "media":
                path = m.approved_original(path)
            else:
                raise ValueError("Unrecognized source")
            digest = bytes.fromhex(sha)
            try:
                before_read = time.monotonic()
                with path.open("rb") as f:
                    length = os.fstat(f.fileno()).st_size
                    if not 0 < length <= 256 << 20 or size and length != size:
                        raise OSError("Unexpected original size")
                    data = f.read(length)
                if stats:
                    stats["read"] += time.monotonic()-before_read
                    stats["bytes"] += len(data)
                task = decoder.submit(decode, data, digest)
                del data
            except OSError:
                if drive == "media" and not m.configured_path("MEDIA_ROOT").is_dir():
                    raise w.Pause()
                task = Future()
                task.set_result(None)
            pixels += area
            batch.append((sha, digest, task))
            if area > 45_000_000:
                yield batch
                batch, pixels = [], 0
        yield from pending
        if batch:
            yield batch


def prefetched(rows, stats):
    # The generator is advanced by one dedicated reader, even while SQLite
    # is flushing a transaction. Never have more than one extra batch queued.
    source = raw_batches(rows, stats)
    with ThreadPoolExecutor(max_workers=1) as reader:
        job = reader.submit(next, source, None)
        try:
            while True:
                batch = job.result()
                if batch is None:
                    return
                w.checkpoint()
                job = reader.submit(next, source, None)
                yield batch
        finally:
            reader.submit(source.close).result()


def index_batches(db, engine, rows, elapsed):
    stats = dict(read=0., bytes=0, gpu_wait=0., engine=0., write=0., decode_wait=0.)
    start = last = time.monotonic()
    n = 0

    class Timed:
        def __init__(self):
            self.end = None

        def __call__(self, target, batch):
            begin = time.monotonic()
            if self.end is not None:
                stats["gpu_wait"] += begin - self.end
            result = w.infer(target,batch)
            self.end = time.monotonic()
            stats["decode_wait"] += max(0,self.end-begin-result[2])
            return result
    with closing(prefetched(rows,stats)) as pending:
        for count, counts, forward, commit in w.pipeline(db, engine, pending, elapsed, Timed()):
            n += count
            stats["engine"] += forward
            stats["write"] += commit
            now = time.monotonic()
            if now-last >= 10:
                record = dict(stats,seconds=now-start,photos=n)
                try:
                    (m.ROOT/"performance.json").write_text(json.dumps(record),encoding="utf8")
                except OSError:
                    pass
                last = now
            yield count,counts


def catalog():
    with closing(m.ro(m.ROOT/"sources.sqlite")) as db:
        db.execute("pragma temp_store=memory")
        revision = db.execute("select revision from status order by kind='cloud' desc limit 1").fetchone()
        if not revision:
            raise ValueError("Create a source manifest before indexing")
        revision = revision[0]
        rows = ordered(db)
    return revision, rows


def work(db):
    w.checkpoint()
    revision, rows = catalog()
    done = w.initialize(db, revision, {r[0] for r in rows}, {})
    previous, ready = db.execute("select elapsed,ready from run").fetchone()
    status = dict(stage="loading", done=len(done), total=len(rows), rate=0,
                  skipped=db.execute("select count(*) from photos where status!='ok'").fetchone()[0],
                  faces=db.execute("select count(*) from faces").fetchone()[0], effective_seconds=previous)
    w.publish(status)
    for name, expected in w.MODELS.items():
        with (m.ROOT.parent/"models"/name).open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise ValueError("Model identity")
    w.checkpoint()
    import cv2
    import torch
    import pillow_heif
    from PIL import Image
    from original_engine import OriginalEngine
    from original_export import export
    from cluster import cluster
    torch.set_num_threads(1)
    cv2.setNumThreads(1)
    Image.MAX_IMAGE_PIXELS = 250_000_000
    pillow_heif.register_heif_opener(decode_threads=1)
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA required")
    w.checkpoint()
    engine = OriginalEngine(m.ROOT.parent/"models")
    start = last = time.monotonic()
    last_count = status["done"]
    db.execute("create table if not exists published(n integer)")
    published = db.execute("select coalesce(max(n),0) from published").fetchone()[0]
    interval = 10_000
    milestones = deque(range((published // interval + 1) * interval, len(rows), interval))
    while len(rows) > len(done):
        status.update(stage="index", total=len(rows))
        missing = (r for r in rows if r[0] not in done)
        for n,(faces, skipped) in index_batches(db, engine, missing,
                                               lambda: previous+time.monotonic()-start):
            status["done"] += n
            status["faces"] += faces
            status["skipped"] += skipped
            if milestones and status["done"] >= milestones[0]:
                while milestones and milestones[0] <= status["done"]:
                    milestones.popleft()
                status.update(stage="cluster", cluster_done=0, cluster_total=0)
                w.publish(status)
                summary = cluster(db, w.checkpoint, lambda *_: None)
                counts = export(m.ROOT, w.checkpoint)
                with db:
                    db.execute("insert into published values(?)", (status["done"],))
                status.update(summary, stage="index", published=status["done"], index_rows=counts)

            now = time.monotonic()
            if now - last > 1 or status["done"] == len(rows):
                rate = (status["done"]-last_count)/max(.001, now-last)
                status.update(effective_seconds=previous+now-start, rate=rate if not status["rate"] else
                              .35*rate+.65*status["rate"])
                w.publish(status)
                last, last_count = now, status["done"]
        done = {r[0] for r in db.execute("select id from photos")}
        if len(done) != len(rows):
            raise ValueError("Incomplete scan")
        newer, rows = catalog()
        if newer != revision:
            raise RuntimeError("Index changed")
    del engine
    torch.cuda.empty_cache()
    w.checkpoint()
    last = 0
    status.update(stage="cluster",cluster_done=0,cluster_total=0)
    w.publish(status)

    def progress(n,total):
        nonlocal last
        now = time.monotonic()
        if now-last > .5 or n == total:
            status.update(cluster_done=n, cluster_total=total, effective_seconds=previous+now-start)
            w.publish(status)
            last = now

    status.update(cluster(db,w.checkpoint,progress))
    status.update(published=status["done"], index_rows=export(m.ROOT,w.checkpoint))
    with db:
        db.execute("update run set ready=1,elapsed=?", (status["effective_seconds"],))
    db.execute("pragma wal_checkpoint(truncate)")
    status.update(stage="done")
    w.publish(status)


if __name__ == "__main__":
    w.configure_runtime()
    w.ROOT = m.ROOT
    w.VERSION = "buffalo_l:original:640+1536:fp16:v1"
    os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "250000000"
    try:
        with closing(w.sqlite3.connect(m.ROOT / "people.sqlite")) as db:
            work(db)
    except w.Pause:
        w.publish_checkpoint()
        sys.exit(75)
    except Exception as err:
        (m.ROOT/"error.log").write_text(traceback.format_exc(),encoding="utf-8")
        w.publish(dict(stage="error", error=type(err).__name__))
        sys.exit(1)
