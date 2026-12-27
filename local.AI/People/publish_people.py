"""Explicit ADB provision of one data-only map to an already authorized handset."""
import argparse
import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent))
from original_export import HEADER, ENTRY
from original_manifest import ROOT
from people_config import require_enabled, device_command

# Android's applicationId owns external app files; its Java namespace does not.
PACKAGE = "app.localai.android.community"
FOLDER = f"/sdcard/Android/data/{PACKAGE}/files"


def validate(payload):
    magic, revision, cloud, phone = HEADER.unpack_from(payload)
    if magic not in (b"LFP1",b"LFPP") or max(cloud,phone) > 250_000 or len(payload) != HEADER.size+(cloud+phone)*ENTRY.size:
        raise ValueError("Unexpected index length")
    if revision != hashlib.sha256(payload[20:]).digest()[:16]:
        raise ValueError("Revision mismatch")
    for offset, count in ((HEADER.size,cloud),(HEADER.size+ENTRY.size*cloud,phone)):
        last = None
        for i in range(count):
            key, person, x1,y1,x2,y2,_ = ENTRY.unpack_from(payload, offset+i*ENTRY.size)
            if not 0 < person < 2**31 or x1 >= x2 or y1 >= y2 or last and last >= (key,person):
                raise ValueError("Invalid phone map row")
            last = key,person
    return cloud,phone


def push(serial, hardware):
    adb = device_command(serial)
    def run(*args):
        return subprocess.run(adb+list(args), capture_output=True, timeout=20, check=True,
                              creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)).stdout.decode("utf8", "replace").strip()
    if not hardware or hardware.lower() == "unknown" or run("shell","getprop","ro.serialno") != hardware:
        raise RuntimeError("Incorrect device")
    if run("shell","am","get-current-user") != "0":
        raise RuntimeError("Only the primary Android user is supported")
    installed = run("shell", "pm", "list", "packages", "--user", "0", PACKAGE)
    if f"package:{PACKAGE}" not in installed.splitlines():
        raise RuntimeError("The community Android package is not installed")
    build = run("shell",f"dumpsys package {PACKAGE} | grep -m 1 'versionCode='")
    match = re.search(r'\bversionCode=(\d+)',build)
    if not match or int(match[1]) < 81:
        raise RuntimeError("Update the Android app first")
    payload = (ROOT/"people-v1.bin").read_bytes()
    cloud, phone = validate(payload)
    digest = hashlib.sha256(payload).hexdigest()
    dst = FOLDER+"/people-v1.bin"
    tmp = dst+"."+digest[:16]+".partial"
    if run("shell",f"test -d {FOLDER} && test -w {FOLDER} && echo ready") != "ready":
        raise RuntimeError("Community app external files are unavailable or read-only")
    with tempfile.TemporaryDirectory(dir=ROOT) as tempdir:
        local = Path(tempdir)/"snapshot.bin"
        local.write_bytes(payload)
        run("push",str(local),tmp)
        if run("shell","sha256sum",tmp).split()[0] != digest:
            raise RuntimeError("Incomplete transfer")
        run("shell","mv","-f",tmp,dst)
        if run("shell","sha256sum",dst).split()[0] != digest:
            raise RuntimeError("Publication not verified")
    print(f"Verified associations cloud={cloud} phone={phone} bytes={len(payload)}")


if __name__ == "__main__":
    require_enabled()
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--serial",required=True)
    p.add_argument("--hardware",required=True)
    a=p.parse_args()
    push(a.serial,a.hardware)
