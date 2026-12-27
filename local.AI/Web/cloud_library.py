"""Prepare a new album from a completed media library without reading image pixels."""
import argparse
from contextlib import closing
from datetime import datetime
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cloud_drive import _directory, _identity, MAX_ORIGINAL, SUFFIXES


def capture(value, offset):
    if not value:
        return 0, ""
    when = datetime.fromisoformat(value)
    if offset and when.tzinfo is None:
        when = when.replace(tzinfo=datetime.strptime(offset, "%z").tzinfo)
    return int(when.timestamp()), when.date().isoformat()


def camera_name(make, model):
    if not model:
        return ""
    if make and not model.casefold().startswith(make.casefold()):
        return f"{make} {model}"
    return model


def inventory(library):
    return library.execute("""
        SELECT a.sha256,a.captured,a.utc_offset,a.make,a.model,a.width,a.height,a.orientation,
               f.path,f.ntfs_id,f.birth_ns,f.size,f.mtime_ns,f.head_sha256
        FROM assets a JOIN files f ON f.file_id=a.best_id AND f.asset_key=a.asset_key
        WHERE a.primary_role IN ('camera_numbered','camera_other') AND a.format='JPEG'
          AND f.ext IN ('jpg','jpeg') AND f.state='full' AND f.nlinks=1
          AND f.sha256=a.sha256 AND f.read_error IS NULL AND f.size BETWEEN 1 AND ?
          AND NOT EXISTS (SELECT 1 FROM decoder_checks d
                          WHERE d.sha256=a.sha256 AND d.decode='decode_error')
          AND NOT EXISTS (SELECT 1 FROM image_probe p
                          WHERE p.digest=a.sha256 AND p.result='failed')
        ORDER BY f.drive,f.lcn
    """, (MAX_ORIGINAL,)).fetchall()


def merge(db, library):
    known = {}
    volumes = {}
    old = db.execute("SELECT id,folder,name,identity,digest FROM photos ORDER BY id")
    for key, folder, name, identity, digest in old:
        folder = Path(folder)
        device, inode, birth, size, modified = json.loads(identity)
        volumes[folder.drive] = device
        entry = library.execute("""SELECT sha256,head_sha256 FROM files
            WHERE path=? AND size=? AND mtime_ns=? AND birth_ns=? AND ntfs_id=? AND state='full'""",
            (str(folder / name), size, modified, birth, f"{inode:016x}")).fetchone()
        if not entry or not (digest == bytes.fromhex(entry[0]) or
                             (digest.startswith(b"JPG1") and digest[12:] == bytes.fromhex(entry[1]))):
            raise ValueError(f"Library mismatch for {key}")
        known.setdefault(entry[0], []).append((folder.drive, key))

    db.execute("DROP INDEX IF EXISTS timeline")
    columns = {row[1] for row in db.execute("PRAGMA table_info(photos)")}
    for column in ("date TEXT", "camera TEXT", "duplicateOf TEXT", "header BLOB"):
        if column.split()[0] not in columns:
            db.execute(f"ALTER TABLE photos ADD COLUMN {column}")
    rows = inventory(library)
    if not rows:
        raise ValueError("Empty camera inventory")
    added = duplicates = 0
    folders = set()
    revision = hashlib.sha256()
    for sha, value, offset, make, model, w, h, orientation, path, ntfs, birth, size, modified, head in rows:
        created, date = capture(value, offset)
        camera = camera_name(make, model)
        if sha in known:
            copies = sorted(known.pop(sha))
            for i, (_, key) in enumerate(copies):
                duplicate = copies[0][1] if i else ""
                db.execute("UPDATE photos SET created=?,date=?,camera=?,duplicateOf=? WHERE id=?",
                           (created, date, camera, duplicate, key))
                duplicates += bool(i)
        else:
            path = Path(path)
            if path.drive not in volumes or path.suffix.lower() not in SUFFIXES or ":" in path.name:
                raise ValueError("Unexpected file outside the camera volumes")
            if path.parent not in folders:
                _directory(path.parent)
                folders.add(path.parent)
            identity = _identity(path.lstat())
            if identity != (volumes[path.drive], int(ntfs, 16), birth, size, modified):
                raise ValueError("Original changed after inventory")
            if orientation in (5, 6, 7, 8):
                w, h = h, w
            digest = bytes.fromhex(sha)
            header = bytes.fromhex(head)
            if len(digest) != 32 or len(header) != 32 or min(w,h) <= 0:
                raise ValueError("Incomplete library metadata")
            seed = json.dumps([str(path.parent), path.name, identity]).encode()
            key = hashlib.sha256(seed + digest).hexdigest()[:32]
            db.execute("""INSERT INTO photos(id,name,width,height,created,size,folder,identity,
                           digest,thumb,date,camera,duplicateOf,header)
                           VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,'',?)""",
                       (key, path.name, w, h, created, size, str(path.parent),
                        json.dumps(identity), digest, date, camera, header))
            added += 1
    if known:
        raise ValueError("Existing album contains entries outside the selected library")
    db.execute("""CREATE INDEX timeline ON photos(
        created DESC,name DESC,id,width,height,size,date,camera,duplicateOf)""")
    for row in db.execute("SELECT id,name,width,height,created,size,date,camera,duplicateOf FROM photos ORDER BY created DESC,name DESC,id"):
        revision.update(json.dumps(row).encode())
    token = revision.hexdigest()[:32]
    db.execute("UPDATE album SET revision=?", (token,))
    db.commit()
    return dict(unique=len(rows), added=added, duplicates=duplicates, revision=token)


def stage(source, base, output):
    for path in (source, base):
        wal = path.with_name(path.name + "-wal")
        if wal.exists() and wal.stat().st_size:
            raise ValueError("Use a completed snapshot without pending WAL writes")
    output.touch(exist_ok=False)
    try:
        with closing(sqlite3.connect(output)) as db:
            with closing(sqlite3.connect(base.resolve().as_uri() + "?mode=ro", uri=True)) as prior:
                prior.backup(db)
            with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as library:
                result = merge(db, library)
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Staging integrity failure")
            return result
    except BaseException:
        # A failed backup can otherwise look like a publishable (stale) album.
        output.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("base", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(stage(args.source, args.base, args.output)))
