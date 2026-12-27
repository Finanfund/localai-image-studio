"""Explicit original allowlist. No disk tree searches."""
from pathlib import Path
from contextlib import closing
import hashlib
import json
import os
import re
import sqlite3
import sys

from people_config import STATE, approved_original, configured_path, duplicate_column, require_enabled

ROOT = STATE / "people/originals" if STATE is not None else None


def ro(path):
    db = sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True)
    db.execute("pragma temp_store=memory")
    return db


def manifest():
    require_enabled()
    ROOT.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(ROOT / "sources.sqlite")
    db.executescript("""
    pragma journal_mode=wal;
    create table if not exists sources(hash text primary key,file text,size integer,drive text,lcn integer,w integer,h integer);
    create table if not exists links(source text,handle text,hash text,primary key(source,handle));
    create index if not exists by_hash on links(hash);
    create table if not exists status(kind text primary key,revision text);
    """)
    return db


def cloud(db, inventory=None):
    with closing(ro(STATE / "cloud-drive/index.sqlite")) as catalog:
        revision = catalog.execute("select revision from album").fetchone()[0]
        old = db.execute("select revision from status where kind='cloud'").fetchone()
        if old and old[0] != revision:
            raise ValueError("Cloud revision changed")
        alias = duplicate_column(catalog)
        rows = catalog.execute(f"select id,folder,name,size,digest,width,height,{alias} from photos").fetchall()
        lookup, roots, sources = {}, {}, []
        for key, folder, name, size, digest, w, h, dup in rows:
            if dup:
                continue
            path = Path(folder) / name
            if path.parent != Path(folder) or name in (".", ".."):
                raise ValueError("Unexpected cloud path")
            lookup[os.path.normcase(path)] = (key, str(approved_original(path)), size, digest, w, h)

        def add(record, sha, lcn):
            key, path, size, digest, w, h = record
            if len(digest) == 32:
                if sha and sha != digest.hex():
                    raise ValueError("Mismatched inventory")
                sha = digest.hex()
            if not sha or not re.fullmatch('[0-9a-f]{64}', sha):
                raise ValueError("Missing file identity")
            sources.append((sha,path,size,"media",lcn or 0,w,h))
            roots[key] = sha

        # The standard Web index already stores full SHA-256 digests.
        # A separate manifest is needed only for partial-hash catalogs.
        if inventory is not None:
            with closing(ro(inventory)) as lib:
                for path, size, sha, lcn in lib.execute("select path,size,sha256,lcn from files where kind='photo' and sha256 is not null"):
                    record = lookup.pop(os.path.normcase(path), None)
                    if record:
                        if size != record[2]:
                            raise ValueError("Mismatched inventory size")
                        add(record,sha,lcn)
        for record in lookup.values():
            add(record,None,0)
        with db:
            db.executemany("insert or ignore into sources values(?,?,?,?,?,?,?)", sources)
            db.executemany("insert or replace into links values('cloud',?,?)",
                           ((r[0], roots[r[7] or r[0]]) for r in rows))
            db.execute("insert or replace into status values('cloud',?)",(revision,))


def phone_key(r):
    return hashlib.sha256(f"{r['id']}\n{r['size']}\n{r['modified']}".encode('ascii')).hexdigest()[:32]


def phone(db):
    rows = [json.loads(line) for line in (ROOT / "phone-mapped.jsonl").open(encoding="utf-8")]
    if len({phone_key(r) for r in rows}) != len(rows):
        raise ValueError("Ambiguous phone keys")
    with db:
        for r in rows:
            if not r["file"]:
                continue
            sha = r["sha256"]
            path = approved_original(r["file"])
            if not re.fullmatch("[0-9a-f]{64}", sha):
                raise ValueError("Unexpected source")
            db.execute("insert or ignore into sources values(?,?,?,?,?,?,?)",
                       (sha, str(path), 0, "media", r.get("lcn") or 0, r["width"],r["height"]))
            db.execute("insert or replace into links values('phone',?,?)", (phone_key(r),sha))
        db.execute("insert or replace into status values('phone',?)",(str(len(rows)),))


if __name__ == "__main__":
    with closing(manifest()) as db:
        if sys.argv[1:] == ["cloud"]:
            cloud(db, configured_path("INVENTORY") if os.environ.get("LOCALAI_PEOPLE_INVENTORY") else None)
        elif sys.argv[1:] == ["phone"]:
            phone(db)
        else:
            raise SystemExit("Usage: original_manifest.py {cloud|phone}")
        print(db.execute("select source,count(*),count(distinct hash) from links group by source").fetchall())
        print(db.execute("select drive,count(*),sum(size) from sources group by drive").fetchall())
