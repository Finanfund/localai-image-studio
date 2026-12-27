"""Restore archived records atomically and purge only explicitly selected archive snapshots."""
import asyncio
from contextlib import suppress
from io import BytesIO
import json
import logging
import os
from pathlib import Path
import sqlite3
import stat

from aiohttp import payload, web
from PIL import Image

from assets import get_asset
from media_library import (group_metadata, input_timestamp, output_relative_path,
                           output_timestamp, primary_asset, submitted_inputs)
from workspace import document_asset_ids, identifier, indexed_results, version_asset_ids


LOG = logging.getLogger("local.AI")
INVALID = "回收站文件与归档记录不符，已停止操作。"
CONFLICT = "原位置已有同名项目、版本或文件，无法覆盖恢复。"
MEDIA_ERRORS = (ValueError, TypeError, KeyError, AttributeError, OSError, web.HTTPConflict,
                Image.DecompressionBombError)


def require(condition, message=INVALID):
    if not condition:
        raise web.HTTPConflict(text=message)


def identity(path):
    """Do not follow links, including Windows junctions and other reparse points."""
    info = path.lstat()
    require(not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    if stat.S_ISDIR(info.st_mode):
        return [info.st_dev, info.st_ino]
    require(stat.S_ISREG(info.st_mode))
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def inventory(folder):
    result = {}

    def visit(path):
        token = result[path.relative_to(folder).as_posix()] = identity(path)
        if len(token) == 2:
            for child in path.iterdir():
                visit(child)

    visit(folder)
    return result


def archive_size(folder):
    """Logical bytes in the entry, including thumbnails, masks and its manifest."""
    require(len(identity(folder)) == 2)
    total = 0
    with os.scandir(folder) as children:
        for child in children:
            info = child.stat(follow_symlinks=False)
            require(not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            if stat.S_ISDIR(info.st_mode):
                total += archive_size(Path(child.path))
            else:
                require(stat.S_ISREG(info.st_mode))
                total += info.st_size
    return total


def archive_kind(row):
    if "output" in row["records"]:
        return "output"
    if "input" in row["records"]:
        return "input"
    return "version" if row["version"] else "project"


def jobs(row):
    records = row["records"]
    return [records["job"]] if "job" in records else records.get("jobs", [])


def preview_sources(row, staged):
    """Derive stable slots only from recorded IDs, never directory listings or file availability."""
    project, records = identifier(row["project"]), row["records"]
    kind = archive_kind(row)
    inputs = {}

    def references(document):
        for group in document["groups"]:
            for item in group["items"]:
                inputs[item["assetId"]] = None

    def output(version, result, slot, model=None):
        path = output_relative_path(project, identifier(version), result["filename"])
        require(path and path.as_posix() == result["filename"] and not os.path.isreserved(path.name)
                and path.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"))
        if kind == "output":
            image = staged[f"output/{path.as_posix()}"]
            thumb = staged.get(f"output/{path.with_suffix('.webp').as_posix()}")
        else:
            base = staged.get(f"output/{project}/{version}") if kind == "version" else staged.get(f"output/{project}")
            if not base:
                return None
            image = base / path.name if kind == "version" else base / version / path.name
            thumb = image.with_suffix(".webp")
        return image, thumb, result, f"图像 {slot + 1}", model, {
            "kind": "output", "project": project, "version": version, "index": slot,
        }

    if kind == "output":
        yield output(row["version"], records["output"], records["output"]["slot"])
        return
    if kind == "project":
        require(records["project"]["id"] == project)
        references(records["project"]["document"])
        for share in records.get("androidShares", []):
            inputs[share["asset_id"]] = None
    elif kind == "input":
        inputs[records["input"]["id"]] = None
    for job in jobs(row):
        require(job["project"] == project and (kind != "version" or job["id"] == row["version"]))
        snapshot = job["snapshot"]
        document = snapshot["document"]
        for slot, result in indexed_results(job["results"]).items():
            yield output(job["id"], result, slot, document.get("settings", {}).get("model"))
        references(document)
        inputs.update(dict.fromkeys(snapshot.get("inputIds") or ()))
    for key in inputs:
        identifier(key)
        if kind == "project":
            base = staged.get(f"input/{project}")
            directory = base / key if base else None
        else:
            directory = staged.get(f"input/{project}/{key}")
        if directory:
            yield directory, key


class RecycleBin:
    def __init__(self, deletions):
        self.files = deletions
        self.store = deletions.store
        self.lock = asyncio.Lock()
        self.preview_index = {}

    def folder(self, key):
        root = self.files.archive / identifier(key)
        require(root.resolve() == root)
        return root

    def entry(self, key):
        row = next(self.store.recycled(key), None)
        if row is None:
            raise web.HTTPNotFound(text="回收站条目已变化，请刷新后重试。")
        return row

    def restore_blocked(self, row):
        project, version, kind = row["project"], row["version"], archive_kind(row)
        if kind != "project" and not self.store.exists(project, None):
            return "请先恢复所属项目。"
        if kind == "output":
            if not self.store.exists(project, version):
                return "请先恢复所属版本。"
            if row["records"]["output"]["slot"] in indexed_results(self.store.job(project, version)["results"]):
                return CONFLICT
        elif kind != "input" and self.store.exists(project, version):
            return CONFLICT
        return ""

    async def items(self):
        names = {project["id"]: project["name"] for project in self.store.projects()}
        hidden = {entry["id"] for entry in self.store.projects(hidden=True)}
        rows = [row for row in self.store.recycled() if row["project"] not in hidden]
        previews, sizes = await asyncio.to_thread(self.list_previews, rows)
        self.link_primaries(rows, previews, names)
        for row in rows:
            if archive_kind(row) == "project":
                names.setdefault(row["project"], row["records"]["project"]["name"])
        result = []
        for row in rows:
            key, project, version = row["id"], row["project"], row["version"]
            history = jobs(row)
            name = names.get(project, "已删除项目")
            kind = archive_kind(row)
            if kind == "output":
                output = row["records"]["output"]
                title = f"图像 {output['slot'] + 1} · {output['seed']}"
            elif kind == "input":
                title = row["records"]["input"]["name"]
            else:
                title = (history[0]["name"] or "未命名版本") if version else name
            blocked = purge = ""
            if row["action"] == "purge":
                blocked = "永久删除尚未完成，请重试删除。"
            elif row["action"] or not (self.files.archive / identifier(key) / "manifest.json").is_file():
                blocked = purge = "归档尚未完成，请重启工作台后重试。"
            else:
                blocked = self.restore_blocked(row)
            result.append({"archiveId": key, "project": project, "version": version, "deleted": row["deleted"],
                           "kind": kind, "projectName": name, "name": title,
                           "versionCount": sum(job["state"] == "complete" or
                                               (job["state"] == "cancelled" and bool(job["results"])) for job in history),
                           "outputCount": 1 if kind == "output" else sum(len(job["results"]) for job in history),
                           "restoreBlocked": blocked, "purgeBlocked": purge, "previews": previews.get(key, []),
                           "sizeBytes": sizes.get(key)})
        return result

    def link_primaries(self, rows, previews, live_projects):
        # Single-image archives omit the snapshot. The parent version may
        # still be live, or may have been archived separately afterwards.
        inputs, primaries = {}, {}

        def submitted(job):
            snapshot = job["snapshot"]
            return primary_asset(snapshot["document"]), job.get("created"), submitted_inputs(snapshot)

        for row in rows:
            if row["id"] not in previews:
                continue
            project = row["project"]
            for job in jobs(row):
                primaries[project, job["id"]] = submitted(job)
            for item in previews[row["id"]]:
                if item["kind"] == "input":
                    inputs[project, item["assetId"]] = item["url"]
        for images in previews.values():
            for item in images:
                if item["kind"] != "output":
                    continue
                project, version = item["project"], item["version"]
                if (project, version) not in primaries:
                    try:
                        job = self.store.job(project, version)
                        primaries[project, version] = submitted(job)
                    except KeyError:
                        primaries[project, version] = None, None, ()
                key, submission, keys = primaries[project, version]
                item.update(group_metadata(project, keys))
                if submission is not None:
                    item["submitted"] = submission
                if key:
                    item["primaryAsset"] = key
                    url = inputs.get((project, key))
                    if not url and project in live_projects:
                        url = f"/api/projects/{project}/assets/{key}/image"
                    item["primaryUrl"] = url

    def checked_file(self, path):
        # Check each component before descending, including state and recycle-bin.
        directory = self.files.root
        for part in path.relative_to(directory).parts[:-1]:
            directory /= part
            require(len(identity(directory)) == 2)
        token = identity(path)
        require(len(token) == 4 and path.lstat().st_nlink == 1)
        return token

    def preview_input(self, row, directory, key):
        metadata = directory / "asset.json"
        require(self.checked_file(metadata)[2] <= 65536)
        asset = json.loads(metadata.read_text(encoding="utf-8"))
        if "input" in row["records"]:
            require(asset == row["records"]["input"])
        prefix = f"{row['project']}/{key}/"
        require(asset["kind"] == "image" and asset["id"] == key and asset["preview"] == asset["filename"]
                and asset["preview"] in (prefix + "image.png", prefix + "image.jpg")
                and asset["thumb"] == prefix + "thumb.webp")
        return directory / Path(asset["preview"]).name, directory / "thumb.webp", asset, "参考图", None, {
            "kind": "input", "project": row["project"], "assetId": key,
        }

    def catalog(self, row):
        require(row["action"] is None)
        key = identifier(row["id"])
        folder = self.files.archive / key
        path = folder / "manifest.json"
        token = self.checked_file(path)
        manifest = json.loads(path.read_text(encoding="utf-8"))
        require(manifest["archiveId"] == key and all(
            manifest[field] == row[field] for field in ("project", "version", "deleted", "records")))
        expected = {relative: f"files/{i}" for i, relative in enumerate(manifest["paths"])}
        require(len(expected) == len(manifest["paths"]) and manifest["files"] == expected)
        tuple(self.files.targets(manifest, validate_live=False))
        staged = {relative: folder / location for relative, location in expected.items()}
        slots, public = {}, []
        for index, source in enumerate(preview_sources(row, staged)):
            if not source:
                continue
            try:
                if len(source) == 2:
                    source = self.preview_input(row, *source)
                image, thumb, data, name, model, metadata = source
                original = self.checked_file(image)
                metadata["created"] = original[3] / 1_000_000_000
                if metadata["kind"] == "input":
                    with suppress(KeyError, TypeError, ValueError, OverflowError, OSError):
                        metadata["created"] = input_timestamp(data)
                else:
                    metadata["created"] = output_timestamp(data, metadata["created"])
                base = f"/api/recycle-bin/{key}/media/{index}"
                public.append({**metadata, "url": base + "/image", "thumb": base + "/thumb", "name": name,
                               "width": data["width"], "height": data["height"], "model": model})
                slots[index] = image, original, thumb
            except MEDIA_ERRORS:
                continue
        return token, slots, public

    def list_previews(self, rows):
        self.preview_index.clear()
        result, sizes = {}, {}
        for row in rows:
            with suppress(*MEDIA_ERRORS):
                sizes[row["id"]] = archive_size(self.folder(row["id"]))
            with suppress(*MEDIA_ERRORS):
                token, slots, result[row["id"]] = self.catalog(row)
                self.preview_index[row["id"]] = token, slots
        return result, sizes

    async def media(self, key, index, thumb):
        try:
            async with self.lock:
                if key not in self.preview_index:
                    token, slots, _ = await asyncio.to_thread(self.catalog, self.entry(key))
                    self.preview_index[key] = token, slots
                require(self.store.archived(key) and not self.store.recycle_plan(key))
                token, slots = self.preview_index[key]
                require(self.checked_file(self.files.archive / key / "manifest.json") == token)
                image, original, small = slots[index]
                require(self.checked_file(image) == original)
                fallback = thumb
                if thumb and small and small != image:
                    with suppress(FileNotFoundError):
                        original = self.checked_file(small)
                        image, fallback = small, False
                stream = image.open("rb")
            try:
                info = os.fstat(stream.fileno())
                require([info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns] == original)
                return await asyncio.to_thread(self.image_response, stream, fallback)
            except BaseException:
                stream.close()
                raise
        except MEDIA_ERRORS as exc:
            raise web.HTTPNotFound(text="回收站图片不可用。") from exc

    @staticmethod
    def image_response(stream, fallback):
        # Single-file archives use numeric names. Detect the image from the already verified handle.
        with Image.open(stream, formats=("PNG", "JPEG", "WEBP")) as image:
            if fallback:
                with stream, BytesIO() as buffer:
                    image.thumbnail((480, 480), Image.Resampling.LANCZOS)
                    image.save(buffer, "WEBP", quality=85)
                    return web.Response(body=buffer.getvalue(), content_type="image/webp")
            mime = Image.MIME[image.format]
        stream.seek(0)
        return web.Response(body=payload.IOBasePayload(stream, filename=None, content_type=mime))

    def inspect(self, row):
        """Cross-check the archive against SQLite before touching any file."""
        require(row["action"] is None, "此条目正在处理中，请刷新后重试。")
        folder = self.folder(row["id"])
        try:
            tree = inventory(folder)
            require(len(tree["manifest.json"]) == 4 and len(tree["files"]) == 2)
            manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
            require(manifest["archiveId"] == row["id"] and all(
                manifest[key] == row[key] for key in ("project", "version", "deleted", "records")))
            paths = manifest["paths"]
            expected = {path: f"files/{i}" for i, path in enumerate(paths)}
            require(len(paths) == len(expected) and manifest["files"] == expected)
            targets = list(self.files.targets(manifest, validate_live=False))
            allowed = {".", "manifest.json", "files", *expected.values()}
            require({path for path in tree if path.count("/") < 2} == allowed)
            kind = archive_kind(row)
            require(all(len(tree[path]) == (4 if kind == "output" else 2) for path in expected.values()))
            for job in jobs(row):
                require(job["project"] == row["project"] and identifier(job["id"])
                        and job["state"] not in ("queued", "running", "stopping"))
            if kind == "version":
                job = row["records"]["job"]
                require(job["id"] == row["version"])
                assets = version_asset_ids(job["snapshot"])
                require(all(t.name in assets for t in targets if t.parent.parent.name == "input"))
            elif kind == "project":
                require(row["records"]["project"]["id"] == row["project"])
            return {"paths": paths, "tree": tree}
        except (ValueError, TypeError, KeyError, OSError) as exc:
            raise web.HTTPConflict(text=INVALID) from exc

    def verify_media(self, row):
        project = row["project"]
        kind = archive_kind(row)
        if kind == "output":
            return  # Each file, including the required original, was checked before moving.
        assets = set()
        if kind == "project":
            assets.update(document_asset_ids(row["records"]["project"]["document"]))
        if kind == "input":
            assets.add(row["records"]["input"]["id"])
        for job in jobs(row):
            assets.update(version_asset_ids(job["snapshot"]))
            for result in job["results"]:
                relative = output_relative_path(project, job["id"], result["filename"])
                require(relative is not None)
                path = self.files.root / "output" / relative
                require(path.resolve() == path and path.is_file(), "归档缺少输出图，无法完整恢复。")
        for key in assets:
            directory = self.files.root / "input" / project / identifier(key)
            metadata = directory / "asset.json"
            require(metadata.resolve() == metadata)
            asset = get_asset(self.files.root, project, key)
            if kind == "input":
                require(asset == row["records"]["input"])
            path = self.files.root / "input" / asset["filename"]
            require(path.resolve() == path and path.is_file(), "缺少参考图或蒙版，请先恢复同项目中较晚删除的版本。")

    def restore(self, row, plan):
        key, project, version = row["id"], row["project"], row["version"]
        blocked = self.restore_blocked(row)
        require(not blocked, blocked)
        targets = list(self.files.targets(row | plan))
        if archive_kind(row) == "version":
            require(not os.path.lexists(self.files.root / "output" / project / version), CONFLICT)
        elif archive_kind(row) == "project":
            require(all(not os.path.lexists(self.files.root / area / project) for area in ("input", "output")), CONFLICT)
        require(not any(os.path.lexists(path) for path in targets), CONFLICT)
        folder = self.folder(key)
        require(identity(folder) == plan["tree"]["."])
        # Recovery only needs the identities of the moved directories and their container.
        self.store.begin_recycle_operation(key, "restore", {
            "paths": plan["paths"], "tree": {k: v for k, v in plan["tree"].items() if k.count("/") < 2}})
        try:
            for i, target in enumerate(targets):
                staged = folder / "files" / str(i)
                require(identity(staged) == plan["tree"][f"files/{i}"] and staged.resolve() == staged)
                target.parent.mkdir(parents=True, exist_ok=True)
                staged.rename(target)
            self.verify_media(row)
            self.store.restore_records(row)
        except BaseException as exc:
            self.rollback(row, plan)
            if isinstance(exc, (KeyError, FileNotFoundError)):
                raise web.HTTPConflict(text="归档缺少素材，请先恢复同项目中较晚删除的版本。") from exc
            if isinstance(exc, (FileExistsError, sqlite3.IntegrityError)):
                raise web.HTTPConflict(text=CONFLICT) from exc
            raise
        try:
            self.clean_restore(key, plan)
        except (OSError, web.HTTPConflict):
            LOG.exception("Will retry cleanup of restored archive %s at startup", key)

    def rollback(self, row, plan):
        folder = self.folder(row["id"])
        require(identity(folder) == plan["tree"]["."])
        for i, target in enumerate(self.files.targets(row | plan)):
            source = folder / "files" / str(i)
            require(source.resolve() == source)
            token = plan["tree"][f"files/{i}"]
            if os.path.lexists(source):
                require(identity(source) == token)
            else:
                # Never move an unrelated file created at a restored path after interruption.
                require(identity(target) == token)
                target.rename(source)
        self.store.finish_recycle_operation(row["id"])

    def clean_restore(self, key, plan):
        folder = self.folder(key)
        if folder.exists():
            require(identity(folder) == plan["tree"]["."])
            for name in ("files", "manifest.json"):
                path = folder / name
                if os.path.lexists(path):
                    require(identity(path) == plan["tree"][name])
                    if name == "files":
                        path.rmdir()
                    else:
                        path.unlink()
            folder.rmdir()
        self.store.finish_recycle_operation(key)

    def recover(self):
        for row in self.store.restore_operations():
            try:
                key = row["id"]
                plan = self.store.recycle_plan(key)
                if self.store.archived(key):
                    self.rollback(self.entry(key), plan)
                else:
                    self.clean_restore(key, plan)
            except (OSError, ValueError, TypeError, KeyError, web.HTTPConflict):
                LOG.exception("Could not recover interrupted recycle bin restore")

    def check_dependencies(self, selected):
        """A later deletion can contain the only copy of inputs shared by earlier versions."""
        selected_projects = {row["project"] for row, _ in selected.values()}
        needed = {}
        needed_versions = set()
        for other in self.store.recycled():
            if other["id"] in selected or other["project"] not in selected_projects or other["action"] == "purge":
                continue
            required = needed.setdefault(other["project"], set())
            if archive_kind(other) == "version":
                required.update(version_asset_ids(other["records"]["job"]["snapshot"]))
            elif archive_kind(other) == "output":
                needed_versions.add((other["project"], other["version"]))
        for row, plan in selected.values():
            project = row["project"]
            if project in needed:
                require(archive_kind(row) != "project"
                        and not (archive_kind(row) == "version" and (project, row["version"]) in needed_versions)
                        and all(f"input/{project}/{key}" not in plan["paths"] for key in needed[project]),
                        "还有回收站条目依赖此项目、版本或素材，请一起删除。")

    def remove_files(self, key, plan, retry):
        folder = self.folder(key)
        try:
            folder.lstat()
        except FileNotFoundError:
            require(retry)
            return
        # Only visit names actually present beneath this verified folder, even on retry.
        current = inventory(folder)
        require(retry or len(plan["tree"]) == len(current))
        require(all(plan["tree"].get(name) == token for name, token in current.items()))
        for name, token in reversed(current.items()):
            path = folder / name
            require(path.resolve() == path and identity(path) == token)
            if len(token) == 2:
                path.rmdir()
            else:
                path.unlink()

    async def purge(self, keys):
        selected = {}
        for key in keys:
            row = self.entry(key)
            plan = self.store.recycle_plan(key) if row["action"] == "purge" else await asyncio.to_thread(self.inspect, row)
            selected[key] = row, plan
        self.check_dependencies(selected)
        # Purge children first so an interrupted batch leaves their parents recoverable.
        order = {"input": 0, "output": 0, "version": 1, "project": 2}
        for key in sorted(selected, key=lambda k: order[archive_kind(selected[k][0])]):
            row, plan = selected[key]
            if row["action"] != "purge":
                self.store.begin_recycle_operation(key, "purge", plan)
            task = asyncio.create_task(asyncio.to_thread(self.remove_files, key, plan, row["action"] == "purge"))
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                with suppress(Exception):
                    await task
                raise
            except OSError as exc:
                raise web.HTTPConflict(text="部分文件未能永久删除，请刷新回收站后重试。") from exc
            self.store.finish_recycle_operation(key, purge=True)
