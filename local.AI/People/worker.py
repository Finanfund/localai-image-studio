"""Checkpointed CUDA index for the approved local preview pack only."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
import os
import sqlite3
import sys
import time
import traceback

from people_config import ROOT, STATE, duplicate_column, require_enabled

MODELS = {
    "det_10g.onnx": "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
    "w600k_r50.onnx": "4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43",
}
BATCH = 16
VERSION = "buffalo_l:640:fp16:v1"


def configure_runtime():
    cache = require_enabled() / "people" / "tmp"
    cache.mkdir(parents=True, exist_ok=True)
    for name in ("TEMP", "TMP", "CUDA_CACHE_PATH", "TORCH_HOME", "TORCHINDUCTOR_CACHE_DIR"):
        os.environ[name] = str(cache)
    for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
        os.environ[name] = "1"
    os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "4194304"
    os.environ["OPENCV_OPENCL_RUNTIME"] = "disabled"


class Pause(Exception):
    pass


def checkpoint():
    if (ROOT / "stop.worker").exists():
        raise Pause()


def readonly(path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)


def source(pack, catalog):
    pack.execute("PRAGMA query_only=ON")
    pack.execute("PRAGMA cache_size=-16384")
    with closing(readonly(catalog)) as db:
        revision, = db.execute("select revision from album").fetchone()
        photos = dict(db.execute(f"select id,{duplicate_column(db)} from photos"))
    originals = {key for key, target in photos.items() if not target}
    aliases = {key: target for key, target in photos.items() if target}
    if not originals or originals != {key for key, in pack.execute("select id from previews")}:
        raise ValueError("Local previews out of sync with cloud index")
    if dict(pack.execute("select id,target from aliases")) != aliases or not set(aliases.values()) <= originals:
        raise ValueError("Local aliases out of sync with cloud index")
    return revision, originals, aliases


def initialize(db, revision, originals, aliases):
    db.executescript("""
        PRAGMA foreign_keys=ON;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA cache_size=-32768;
        PRAGMA wal_autocheckpoint=1024;
        PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS run(version TEXT,revision TEXT,elapsed REAL,ready INTEGER);
        CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY,width INTEGER,height INTEGER,sha256 BLOB,status TEXT);
        CREATE TABLE IF NOT EXISTS aliases(id TEXT PRIMARY KEY,target TEXT);
        CREATE TABLE IF NOT EXISTS faces(
            id INTEGER PRIMARY KEY, photo_id TEXT NOT NULL REFERENCES photos(id),
            x1 REAL,y1 REAL,x2 REAL,y2 REAL,score REAL,embedding BLOB NOT NULL CHECK(length(embedding)=2048),
            person_id INTEGER);
        CREATE INDEX IF NOT EXISTS by_photo ON faces(photo_id);
        CREATE UNIQUE INDEX IF NOT EXISTS person_photo ON faces(person_id,photo_id) WHERE person_id IS NOT NULL;
        CREATE VIEW IF NOT EXISTS photo_people AS
            SELECT photo_id,person_id,id AS face_id FROM faces WHERE person_id IS NOT NULL
            UNION ALL
            SELECT a.id,f.person_id,f.id FROM aliases a JOIN faces f ON a.target=f.photo_id
            WHERE f.person_id IS NOT NULL;
        CREATE VIEW IF NOT EXISTS people AS
            SELECT person_id,count(*) AS photos,id AS cover_face_id,
            max(score*min(x2-x1,y2-y1)) AS cover_quality FROM faces
            WHERE person_id IS NOT NULL GROUP BY person_id;
    """)
    # Leave room for WAL and checkpoint transactions inside the 10 GB budget.
    db.execute("PRAGMA max_page_count=" + str(3_900_000_000 // db.execute("pragma page_size").fetchone()[0]))
    current = db.execute("select version,revision from run").fetchone()
    if not current:
        with db:
            db.execute("insert into run values(?,?,0,0)", (VERSION, revision))
            db.executemany("insert into aliases values(?,?)", aliases.items())
    elif current != (VERSION, revision):
        raise RuntimeError("Source or model revision changed. Keep this checkpoint separate.")
    if dict(db.execute("select * from aliases")) != aliases:
        raise ValueError("Alias map changed")
    done = {row[0] for row in db.execute("select id from photos")}
    if not done <= originals:
        raise ValueError("Checkpoint source mismatch")
    return done


def decode(data):
    import cv2
    import numpy as np
    if 4 <= len(data) <= 2_097_152 and data[:2] == b"\xff\xd8":
        try:
            return cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        except cv2.error:
            pass


def batches(pack, done, size=BATCH):
    pending = deque()
    # The persisted batches are always a rowid-ordered prefix. A fallback
    # membership check also handles a repacked database with the same IDs.
    prefix = 0
    if done:
        for rowid, key in pack.execute("select rowid,id from previews order by rowid"):
            if key not in done:
                break
            prefix = rowid
    with ThreadPoolExecutor(max_workers=8) as pool:
        for key, data in pack.execute("select id,data from previews where rowid>? order by rowid", (prefix,)):
            if key in done:
                continue
            checkpoint()
            pending.append((key, hashlib.sha256(data).digest(), pool.submit(decode, data)))
            if len(pending) == size * 3:
                yield [pending.popleft() for _ in range(size)]
        while pending:
            yield [pending.popleft() for _ in range(min(size, len(pending)))]


def infer(engine, batch):
    frames = [(key, digest, future.result()) for key, digest, future in batch]
    images = [im for _, _, im in frames if im is not None]
    checkpoint()
    before = time.monotonic()
    result = engine.run(images) if images else []
    after = time.monotonic()
    if len(result) != len(images):
        raise ValueError("Image count mismatch")
    checkpoint()
    return frames, result, after - before


def save(db, frames, result, elapsed):
    import numpy as np
    rows = iter(result)
    count = skipped = 0
    with db:
        for key, digest, image in frames:
            if image is None:
                db.execute("insert into photos values(?,0,0,?,'decode_error')", (key, digest))
                skipped += 1
                continue
            h, w = image.shape[:2]
            db.execute("insert into photos values(?,?,?,?,'ok')", (key, w, h, digest))
            for box, score, embedding in next(rows):
                x1, y1, x2, y2 = map(float, box)
                v = np.asarray(embedding, dtype="<f4")
                if not (0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h and 0 <= score <= 1
                        and v.shape == (512,) and .99 <= np.linalg.norm(v) <= 1.01):
                    raise ValueError("Invalid face result")
                db.execute("insert into faces values(NULL,?,?,?,?,?,?,?,NULL)",
                           (key, x1, y1, x2, y2, float(score), v.tobytes()))
                count += 1
        db.execute("update run set elapsed=?,ready=0", (elapsed,))
    return count, skipped


def pipeline(db, engine, batches_in, elapsed, run=infer):
    # Only one thread calls CUDA. The main thread owns both SQLite connections
    # and commits the previous batch while the next is on the GPU.
    with ThreadPoolExecutor(max_workers=1) as gpu:
        current = None
        for batch in batches_in:
            checkpoint()
            next_job = gpu.submit(run, engine, batch)
            if current is not None:
                frames, result, seconds = current.result()
                before = time.monotonic()
                counts = save(db, frames, result, elapsed())
                n = len(frames)
                del frames, result, current
                yield n, counts, seconds, time.monotonic() - before
            current = next_job
        if current is not None:
            frames, result, seconds = current.result()
            before = time.monotonic()
            counts = save(db, frames, result, elapsed())
            yield len(frames), counts, seconds, time.monotonic() - before


def publish(status):
    status["heartbeat"] = time.time()
    tmp = ROOT / "progress.json.tmp"
    tmp.write_text(json.dumps(status), encoding="utf-8")
    for retry in range(6):
        try:
            tmp.replace(ROOT / "progress.json")
            return
        except PermissionError:
            time.sleep(.01)


def publish_checkpoint():
    """Flush the final, possibly sub-second batch to the monitor on yield."""
    try:
        report = json.loads((ROOT / "progress.json").read_bytes())
        with closing(readonly(ROOT / "people.sqlite")) as db:
            done, skipped = db.execute("select count(*),count(*) filter(where status!='ok') from photos").fetchone()
            faces = db.execute("select count(*) from faces").fetchone()[0]
            elapsed = db.execute("select elapsed from run").fetchone()
            if elapsed:
                report.update(done=done, skipped=skipped, faces=faces, effective_seconds=elapsed[0])
                publish(report)
    except (ValueError, OSError, sqlite3.Error):
        pass  # The durable SQLite checkpoint always takes priority.


def work(pack, db):
    checkpoint()
    revision, originals, aliases = source(pack, STATE / "cloud-drive" / "index.sqlite")
    done = initialize(db, revision, originals, aliases)
    previous, ready = db.execute("select elapsed,ready from run").fetchone()
    status = dict(stage="loading", done=len(done), total=len(originals), rate=0,
                  skipped=db.execute("select count(*) from photos where status!='ok'").fetchone()[0],
                  faces=db.execute("select count(*) from faces").fetchone()[0],
                  effective_seconds=previous, aliases=len(aliases))
    publish(status)
    if not ready:
        for name, expected in MODELS.items():
            with (ROOT / "models" / name).open("rb") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != expected:
                    raise ValueError("Invalid model digest")
        checkpoint()
        import cv2
        import torch
        from inference import Engine
        from cluster import cluster
        torch.set_num_threads(1)
        cv2.setNumThreads(2)
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA required")
        checkpoint()
        if len(done) != len(originals):
            free_gpu = torch.cuda.mem_get_info()[0]
            size = BATCH if free_gpu > 2400 * 2**20 else 8 if free_gpu > 1500 * 2**20 else 4
            engine = Engine(ROOT / "models")
            checkpoint()
            start = last = time.monotonic()
            last_count = status["done"]
            status["stage"] = "index"
            timings = dict(inference=0.0, storage=0.0)
            pipeline_out = pipeline(db, engine, batches(pack, done, size),
                                    lambda: previous + time.monotonic() - start)
            for n, (faces, skipped), inference_time, storage_time in pipeline_out:
                timings["inference"] += inference_time
                timings["storage"] += storage_time
                status["done"] += n
                status["faces"] += faces
                status["skipped"] += skipped
                now = time.monotonic()
                if now - last > .75 or status["done"] == len(originals):
                    rate = (status["done"] - last_count) / max(.001, now - last)
                    if status["rate"] and status["done"] != len(originals):
                        rate = .3 * rate + .7 * status["rate"]
                    status.update(effective_seconds=previous + now - start, rate=rate,
                                  engine_seconds=round(timings["inference"], 3),
                                  commit_seconds=round(timings["storage"], 3),
                                  pipeline_seconds=round(now - start, 3))
                    publish(status)
                    last, last_count = now, status["done"]
            del engine
            torch.cuda.empty_cache()
        if status["done"] != len(originals) or status["skipped"] == status["total"]:
            raise RuntimeError("Preview extraction incomplete")
        checkpoint()
        last = 0
        status.update(stage="cluster", cluster_done=0, cluster_total=0)
        started, elapsed = time.monotonic(), status["effective_seconds"]

        def progress(n, total):
            nonlocal last
            now = time.monotonic()
            status.update(cluster_done=n, cluster_total=total, effective_seconds=elapsed + now - started)
            if now - last >= .5 or n == total:
                publish(status)
                last = now

        publish(status)
        status.update(cluster(db, checkpoint, progress))
        with db:
            db.execute("update run set ready=1,elapsed=?", (status["effective_seconds"],))
    if status["done"] != len(originals):
        raise RuntimeError("Incomplete index")
    people, assigned = db.execute("select count(distinct person_id),count(person_id) from faces").fetchone()
    status.update(stage="done", people=people, assigned=assigned, unassigned=status["faces"]-assigned)
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    publish(status)


if __name__ == "__main__":
    configure_runtime()
    try:
        with closing(readonly(STATE / "cloud-drive" / "previews-ssd-v1.sqlite")) as pack, \
                closing(sqlite3.connect(ROOT / "people.sqlite")) as db:
            work(pack, db)
    except Pause:
        publish_checkpoint()
        sys.exit(75)
    except Exception as error:
        (ROOT / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
        publish(dict(stage="error", error=type(error).__name__))
        sys.exit(1)
