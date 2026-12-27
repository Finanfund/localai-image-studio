"""Stage just the Camera originals without verified disk receipts over an explicitly authorized device connection."""
import argparse
import hashlib
import io
import json
import shlex
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
from contextlib import closing

sys.path.insert(0, str(Path(__file__).resolve().parent))
import original_manifest as m
from people_config import require_enabled, device_command


def check(row):
    path = PurePosixPath(row["path"])
    name = row["name"]
    if (path.parts[:2] != ("DCIM", "Camera") or ".." in path.parts or not name
            or "/" in name or "\\" in name or name in (".","..")
            or not 0 < row["size"] <= 256 << 20 or row["id"] <= 0):
        raise ValueError("Invalid MediaStore record")
    return m.phone_key(row)


def read_original(adb, row):
    # Read by numeric MediaStore ID, never interpolate a filename into a shell.
    check(row)
    uri = "content://media/external/images/media/" + str(int(row["id"]))
    def command(*args):
        q = subprocess.run(adb + ["exec-out", "content", *args], stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=90, creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        if q.returncode:
            raise IOError("ADB request failed")
        return q.stdout
    def validate():
        record = command("query", "--uri", uri, "--projection", "_size:date_modified:relative_path:_display_name")
        expected = ("Row: 0 _size={size}, date_modified={modified}, relative_path={path}, _display_name={name}"
                    .format(**row)).encode()
        if record.rstrip(b"\r\n") != expected:
            raise IOError("MediaStore entry changed")
    validate()
    data = command("read", "--uri", uri)
    if len(data) != row["size"]:
        raise IOError("Read length mismatch")
    validate()
    return data


def transferred(adb, serial, rows):
    # Windows adb shell can translate newlines: only exec-out is safe here.
    # Compare against fresh metadata and an on-device digest before storing.
    from phone_snapshot import capture
    current = {check(r):r for r in capture(serial)}
    for first in range(0,len(rows),8):
        chunk = rows[first:first+8]
        wanted = {}
        for row in chunk:
            match = current.get(check(row))
            if not match or any(row[f] != match[f] for f in ("name","path","mime")):
                raise ValueError("Changed camera inventory")
            wanted[row["path"]+row["name"]] = row
        if any("\n" in path or "\r" in path or "\0" in path for path in wanted):
            raise ValueError("Unsupported camera filename")
        paths = " ".join(shlex.quote(path) for path in wanted)
        cmd = "cd /sdcard && set -- " + paths + ' && for f do sha256sum "$f" | cut -c1-64; done; toybox tar --no-recursion -cf - -- "$@"'
        process = subprocess.run(adb+["exec-out",cmd],capture_output=True,timeout=150,
                                 creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        if process.returncode:
            raise IOError("Cannot read the requested camera items")
        stream = io.BytesIO(process.stdout)
        hashes = {p:stream.readline(65).strip() for p in wanted}
        with tarfile.open(mode="r:",fileobj=stream) as archive:
            for item in archive:
                row = wanted.pop(item.name,None)
                if (not row or not item.isfile() or item.size != row["size"]
                        or int(item.mtime) != row["modified"]):
                    raise ValueError("Unexpected camera member")
                with archive.extractfile(item) as entry:
                    data = entry.read(item.size)
                if len(data)!=row["size"] or hashlib.sha256(data).hexdigest().encode() != hashes[item.name]:
                    raise IOError("Camera read verification failed")
                yield row,data
        if wanted:
            raise IOError("Missing camera members")


def main(serial, single=False):
    adb = device_command(serial)
    target = m.ROOT / "incoming"
    target.mkdir(parents=True, exist_ok=True)
    with closing(m.manifest()) as db:
        known = {k for k, in db.execute("select handle from links where source='phone'")}
        missing = []
        with (m.ROOT/"phone-mapped.jsonl").open(encoding="utf8") as src:
            for line in src:
                r = json.loads(line)
                if not r["file"] and check(r) not in known:
                    missing.append(r)
        print("Missing",len(missing),"bytes",sum(r["size"] for r in missing),flush=True)
        pairs = ((r,read_original(adb,r)) for r in missing) if single else transferred(adb,serial,missing)
        for i,(row,data) in enumerate(pairs):
            sha = hashlib.sha256(data).hexdigest()
            f = target/sha
            with db:
                if not db.execute("select 1 from sources where hash=?",(sha,)).fetchone():
                    t = f.with_suffix(".partial")
                    t.write_bytes(data)
                    t.replace(f)
                    db.execute("insert into sources values(?,?,?,?,?,?,?)",
                               (sha,str(f),len(data),"phone",i,row["width"],row["height"]))
                db.execute("insert into links values('phone',?,?)",(check(row),sha))
            if (i+1)%20 == 0 or i+1 == len(missing):
                print("Transferred",i+1,flush=True)
        with db:
            db.execute("insert or replace into status values('phone',?)", (str(len(known) + len(missing)),))
        print(db.execute("select source,count(*),count(distinct hash) from links group by source").fetchall())


if __name__ == "__main__":
    require_enabled()
    parser = argparse.ArgumentParser()
    parser.add_argument("--serial",required=True)
    parser.add_argument("--single",action="store_true")
    args = parser.parse_args()
    main(args.serial,args.single)
