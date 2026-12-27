"""Archive deleted project files and recover interrupted moves."""
from contextlib import contextmanager
import json
import logging
import os
from pathlib import PurePosixPath
import time
from uuid import uuid4

from heic_previews import DERIVATIVE_SUFFIX
from media_library import output_relative_path
from recycle_bin import RecycleBin, inventory
from workspace import identifier


LOG = logging.getLogger("local.AI")


def output_paths(project, version, output):
    relative = output_relative_path(project, version, output["filename"])
    if relative is None or any(char in relative.name for char in ':*?"<>|') or relative.name.endswith((" ", ".")):
        raise ValueError("输出图片路径无效。")
    source = PurePosixPath("output", *relative.parts)
    return list(dict.fromkeys((str(source), str(source.with_suffix(".webp")), str(source) + DERIVATIVE_SUFFIX)))


class FileDeletions:
    def __init__(self, root, store):
        self.root = root.resolve()
        self.journal = self.root / "state" / ".deletions"
        self.archive = self.root / "state" / "recycle-bin"
        self.store = store
        self.bin = RecycleBin(self)
        if any(folder.resolve() != folder for folder in (self.journal, self.archive)):
            raise ValueError("回收站目录超出网页数据目录。")

    def targets(self, manifest, *, validate_live=True):
        project = identifier(manifest["project"])
        version = manifest["version"]
        if version is not None:
            identifier(version)
        records = manifest.get("records", {})
        if "output" in records or "input" in records:
            single_file = "output" in records
            if single_file != bool(version):
                raise ValueError("图片归档缺少正确的项目或版本。")
            if single_file:
                allowed = output_paths(project, version, records["output"])
            else:
                allowed = [f"input/{project}/{identifier(records['input']['id'])}"]
            paths = manifest["paths"]
            if allowed[0] not in paths or paths != [path for path in allowed if path in paths]:
                raise ValueError("图片删除目标超出范围。")
            for relative in paths:
                target = self.root.joinpath(*PurePosixPath(relative).parts)
                if validate_live and (target.resolve() != target or (os.path.lexists(target) and
                                      not (target.is_file() if single_file else target.is_dir()))):
                    raise ValueError("图片路径不是项目内的实际文件或目录。")
                yield target
            return
        expected_length = 3 if version else 2
        for relative in manifest["paths"]:
            parts = PurePosixPath(relative).parts
            if (len(parts) != expected_length or "/".join(parts) != relative
                    or parts[0] not in ("input", "output") or parts[1] != project
                    or (version and parts[0] == "output" and parts[2] != version)):
                raise ValueError("删除目标超出项目数据目录。")
            if version:
                identifier(parts[2])
            target = self.root.joinpath(*parts)
            if validate_live and (target.resolve() != target or (target.exists() and not target.is_dir())):
                raise ValueError("删除目标必须是项目内的实际目录。")
            yield target

    def clear_empty_stage(self, folder):
        files = folder / "files"
        if files.exists():
            if files.resolve() != files:
                raise ValueError("删除暂存文件路径无效。")
            files.rmdir()
        (folder / "manifest.json.tmp").unlink(missing_ok=True)
        (folder / "manifest.json").unlink(missing_ok=True)
        folder.rmdir()

    def restore(self, folder, targets):
        files = folder / "files"
        if files.resolve() != files:
            raise ValueError("删除暂存文件路径无效。")
        for index, target in enumerate(targets):
            staged = files / str(index)
            if staged.exists():
                if staged.resolve() != staged or target.exists():
                    raise ValueError("暂存目录与恢复目标冲突。")
                target.parent.mkdir(parents=True, exist_ok=True)
                staged.rename(target)
        self.clear_empty_stage(folder)

    def finish(self, folder):
        target = self.archive / identifier(folder.name)
        if (folder.parent != self.journal or folder.resolve() != folder
                or target.resolve() != target or target.exists()):
            raise ValueError("回收站目标路径无效。")
        self.archive.mkdir(parents=True, exist_ok=True)
        folder.rename(target)

    def recover(self):
        self.bin.recover()
        if not self.journal.exists():
            return
        for folder in self.journal.iterdir():
            if not folder.is_dir() or folder.resolve() != folder:
                continue
            try:
                manifest_path = folder / "manifest.json"
                if not manifest_path.is_file():
                    files = folder / "files"
                    if not files.exists() or not any(files.iterdir()):
                        self.clear_empty_stage(folder)
                    continue
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                targets = tuple(self.targets(manifest))
                if "archiveId" in manifest:
                    if manifest["archiveId"] != folder.name:
                        raise ValueError("回收站编号无效。")
                    committed = self.store.archived(folder.name)
                else:
                    # Old journals did not store archived SQLite metadata.
                    committed = not self.store.exists(manifest["project"], manifest["version"])
                if committed:
                    self.finish(folder)
                else:
                    self.restore(folder, targets)
            except (OSError, ValueError, KeyError):
                LOG.exception("Could not recover interrupted file deletion")

    @contextmanager
    def stage(self, project, version, paths, records):
        manifest = {"archiveId": uuid4().hex, "project": project, "version": version,
                    "deleted": time.time(), "paths": paths, "records": records}
        targets = tuple(target for target in self.targets(manifest) if target.exists())
        if ("input" in records or "output" in records) and (not targets or targets[0] != self.root / paths[0]):
            raise FileNotFoundError("待删除图片不存在。")
        if "input" in records:
            # Refuse to archive broken or redirected inputs that cannot be restored.
            inventory(targets[0])
            if not (self.root / "input" / records["input"]["filename"]).is_file():
                raise FileNotFoundError("原始图片不存在。")
        manifest["paths"] = [target.relative_to(self.root).as_posix() for target in targets]
        manifest["files"] = {relative: f"files/{index}" for index, relative in enumerate(manifest["paths"])}
        folder = self.journal / manifest["archiveId"]
        files = folder / "files"
        files.mkdir(parents=True)
        try:
            # Persist the move plan before any project data leaves its original path.
            with (folder / "manifest.json.tmp").open("x", encoding="utf-8") as stream:
                json.dump(manifest, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            (folder / "manifest.json.tmp").rename(folder / "manifest.json")
            for index, target in enumerate(targets):
                target.rename(files / str(index))
            yield folder, manifest
        except BaseException:
            self.restore(folder, targets)
            raise
