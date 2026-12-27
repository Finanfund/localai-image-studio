"""Explicit, process-local configuration. Never discover a personal library."""
import os
from pathlib import Path


def configured_path(name):
    value = os.environ.get("LOCALAI_PEOPLE_" + name)
    if value and Path(value).is_absolute():
        return Path(value)
    raise ValueError(f"Set LOCALAI_PEOPLE_{name} to an absolute path.")


def require_enabled():
    if os.environ.get("LOCALAI_PEOPLE_ENABLE") != "1":
        raise SystemExit("People is disabled. Read People/SETUP.md before opting in.")
    state = configured_path("STATE")
    if state == state.parent:
        raise ValueError("Choose a dedicated state directory rather than a filesystem root.")
    return state


def duplicate_column(catalog):
    # Extended exports include aliases. Web/cloud_drive.py's basic index
    # has no duplicateOf column; every entry there represents an original.
    columns = {row[1] for row in catalog.execute("PRAGMA table_info(photos)")}
    return "duplicateOf" if "duplicateOf" in columns else "NULL"


def approved_original(value):
    root = configured_path("MEDIA_ROOT").resolve()
    path = Path(value)
    if root == root.parent or not path.is_absolute():
        raise ValueError("Choose a specific media directory and absolute file paths.")
    target = path.resolve()
    if target == root or not target.is_relative_to(root):
        raise ValueError("Original outside the configured media directory.")
    return target


def device_command(serial):
    require_enabled()
    if os.environ.get("LOCALAI_PEOPLE_DEVICE") != "1":
        raise SystemExit("Device operations are disabled. See People/SETUP.md.")
    if not serial or serial.startswith("-") or any(c.isspace() for c in serial):
        raise ValueError("Supply an explicit device selector.")
    return [str(configured_path("ADB")), "-s", serial]


# Library functions and synthetic tests can import the modules without
# resolving any local state, touching photos or loading generation models.
STATE = require_enabled() if os.environ.get("LOCALAI_PEOPLE_ENABLE") == "1" else None
ROOT = STATE / "people" if STATE is not None else None
