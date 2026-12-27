"""Compact app-side index of local groups. No filenames, pixels or embeddings."""
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from original_manifest import ROOT

ENTRY = struct.Struct(">16sI5H")
HEADER = struct.Struct(">4s16sII")


def encode(entries, partial=False):
    data = bytearray()
    counts = []
    for source in ("cloud", "phone"):
        start = len(data)
        last = None
        for key, person, x1, y1, x2, y2, score in entries[source]:
            raw = bytes.fromhex(key)
            if len(raw) != 16 or not 0 < person < 2**31 or last is not None and (raw,person) <= last:
                raise ValueError("Invalid or unordered association")
            last = raw, person
            if not (0 <= x1 < x2 <= 1 and 0 <= y1 < y2 <= 1 and 0 <= score <= 1):
                raise ValueError("Invalid normalized face")
            fields = [round(v * 65535) for v in (x1,y1,x2,y2,score)]
            if fields[0]>=fields[2] or fields[1]>=fields[3]:
                raise ValueError("Face below coordinate precision")
            data += ENTRY.pack(raw,person,*fields)
        counts.append((len(data)-start)//ENTRY.size)
    if max(counts)>250_000:
        raise ValueError("Too many rows for this app version")
    revision = hashlib.sha256(struct.pack(">II", *counts)+data).digest()[:16]
    return HEADER.pack(b"LFPP" if partial else b"LFP1", revision, *counts)+data


def export(root=ROOT, check=lambda: None):
    with closing(sqlite3.connect((root/"people.sqlite").as_uri()+"?mode=ro",uri=True)) as db:
        db.execute("pragma temp_store=memory")
        db.execute("pragma query_only=on")
        db.execute("attach database ? as src",((root/"sources.sqlite").as_uri()+"?mode=ro",))
        db.execute("begin")
        def rows(source):
            for i, r in enumerate(db.execute("""
                select l.handle,f.person_id,f.x1/p.width,f.y1/p.height,f.x2/p.width,f.y2/p.height,f.score
                from src.links l join main.photos p on p.id=l.hash join main.faces f on f.photo_id=p.id
                where l.source=? and f.person_id is not null and p.status='ok'
                order by l.handle,f.person_id""",(source,))):
                if i%1024 == 0:
                    check()
                yield r
        partial = db.execute("select count(*) from photos where status='ok'").fetchone()[0] < \
            db.execute("select count(*) from src.sources").fetchone()[0]
        payload = encode({"cloud":rows("cloud"),"phone":rows("phone")}, partial)
    check()
    target = root/"people-v1.bin"
    temp = target.with_suffix(".part")
    temp.write_bytes(payload)
    temp.replace(target)
    return HEADER.unpack_from(payload)[2:]


if __name__ == "__main__":
    from people_config import require_enabled
    require_enabled()
    print(export())
