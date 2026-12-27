"""Join a local MediaStore snapshot to checked copies, without reading any photos.

The consumer must verify the selected SHA-256 while reading the actual file.
The archive and the phone can both have changed since the receipts were made.
"""

import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
from tempfile import NamedTemporaryFile

from people_config import configured_path, require_enabled


def rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            yield json.loads(line)


def phone_receipts(path):
    # One independently verified SHA-256 and exact MediaStore tuple per row.
    evidence = {}
    for row in rows(path):
        key = identity(row)
        digest = row["sha256"]
        if key is None or not re.fullmatch("[0-9a-f]{64}", digest) or key in evidence:
            raise ValueError("Invalid or duplicate receipt")
        evidence[key] = digest
    return evidence


def identity(row):
    name = row["name"]
    if (row["path"] != "DCIM/Camera/" or not row["mime"].startswith("image/")
            or not name or "/" in name or "\\" in name or name.startswith(".")
            or row["id"] <= 0 or row["size"] <= 0):
        return None
    return (row["id"], name, row["size"], row["modified"])


# Validate every link back to the first checked file. Only full-frame
# conversions are eligible. A different canvas (including padding) falls
# back to the phone bytes. MediaStore can report an EXIF thumbnail's size,
# so compare the two archive assets, not the phone's width and height.
ROOTS = """
select w.h, v.root_hash, f.path, f.drive, f.lcn, v.kind
from wanted w cross join verified_versions v on v.dst_hash=w.h
join files d on d.file_id=v.dst_file and d.sha256=w.h and d.size=w.n
join files f on f.file_id=v.root_file and f.sha256=v.root_hash
join files s on s.file_id=v.src_file
join receipts r on r.id=v.receipt_id and r.kind=v.kind
    and r.src_file=s.file_id and r.dst_file=d.file_id
    and r.src_hash=s.sha256 and r.dst_hash=d.sha256 and r.verification='both_checked'
join assets a on a.asset_key=f.asset_key and a.sha256=f.sha256 and a.size=f.size
join assets b on b.asset_key=d.asset_key and b.sha256=d.sha256 and b.size=d.size
left join verified_versions p on p.dst_file=v.src_file
left join receipts pr on pr.id=p.receipt_id
left join decoder_checks dc on dc.sha256=f.sha256
left join image_probe ip on ip.digest=f.sha256
where v.kind in ('jpeg_to_heif','jpeg_to_current_heif','heif_rewrap')
    and ((v.steps=1 and s.file_id=f.file_id) or
         (v.steps=2 and v.kind='heif_rewrap' and p.kind='jpeg_to_heif'
          and p.steps=1 and p.src_file=f.file_id and p.root_file=f.file_id
          and p.root_hash=f.sha256 and p.dst_hash=s.sha256
          and pr.verification='both_checked' and pr.kind=p.kind
          and pr.src_hash=f.sha256 and pr.dst_hash=s.sha256
          and pr.src_file=f.file_id and pr.dst_file=s.file_id))
    and f.state='full' and f.read_bytes=f.size and f.read_error is null
    and a.media_kind='image' and b.media_kind='image'
    and a.width>0 and a.height>0
    and ((a.width=b.width and a.height=b.height) or
         (a.width=b.height and a.height=b.width))
    and a.parse_error is null and (dc.sha256 is null or dc.decode='clean')
    and ip.digest is null
    and not exists (select 1 from verified_versions x where x.dst_hash=w.h
                    and x.root_hash<>v.root_hash)
"""

EXACT = """
select w.h, f.sha256, f.path, f.drive, f.lcn, 'exact'
from wanted w cross join files f on f.sha256=w.h and f.size=w.n
join assets a on a.asset_key=f.asset_key and a.sha256=w.h and a.size=w.n
where f.state='full' and f.read_bytes=f.size and f.read_error is null
    and a.media_kind='image'
order by w.h, f.file_id=a.best_id desc, f.file_id
"""


def sources(db, wanted):
    db.execute("pragma temp_store=memory")
    db.execute("create temp table wanted(h text primary key, n integer) without rowid")
    db.executemany("insert into wanted values(?,?)", wanted.items())
    selected = {}
    for sql in (EXACT, ROOTS):
        for h, digest, path, drive, lcn, kind in db.execute(sql):
            if kind == "exact" and h in selected:
                continue
            if kind != "exact" and h not in selected:
                continue
            if re.fullmatch("[0-9a-f]{64}", digest) and Path(path).is_absolute():
                selected[h] = dict(file=path, drive=drive, lcn=lcn or 0, sha256=digest,
                                   phone_sha256=h, evidence="media_id+stat+receipt/" + kind)
    return selected


def build(db, phone, evidence):
    wanted = {}
    ids, names = set(), set()
    for row in rows(phone):
        if row["id"] in ids or (row["path"], row["name"]) in names:
            raise ValueError("Duplicate phone entry")
        ids.add(row["id"])
        names.add((row["path"], row["name"]))
        digest = evidence.get(identity(row))
        if digest and wanted.setdefault(digest, row["size"]) != row["size"]:
            raise ValueError("Inconsistent size for digest")
    selected = sources(db, wanted)
    for row in rows(phone):
        yield row | selected.get(evidence.get(identity(row)), {"file": None})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipts", type=Path, required=True)
    args = parser.parse_args()
    phone = require_enabled() / "people/originals/phone.jsonl"
    target = phone.with_name("phone-mapped.jsonl")
    if phone.resolve() == target.resolve():
        raise ValueError("Phone snapshot must differ from output")
    database = configured_path("INVENTORY")
    counts = Counter()
    before = phone.stat()
    evidence = phone_receipts(args.receipts)
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        out = NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False)
        temp = Path(out.name)
        try:
            with out:
                for row in build(db, phone, evidence):
                    counts[row.get("evidence", "unresolved")] += 1
                    out.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
            after = phone.stat()
            if not counts or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise ValueError("Empty or changed phone snapshot")
            temp.replace(target)
        finally:
            temp.unlink(missing_ok=True)
    print(json.dumps(counts, sort_keys=True))


if __name__ == "__main__":
    main()
