"""Stage independent project media before making a copy visible."""
from contextlib import contextmanager
import json
import logging
from pathlib import Path
import shutil
from uuid import uuid4

from assets import get_asset
from media_library import output_relative_path
from workspace import (ID, boolean, document_asset_ids, identifier, new_document,
                       validate_document, version_asset_ids)


LOG = logging.getLogger("local.AI")
AREAS = ("input", "output")


def without_references(document):
    return document | {
        "groups": new_document()["groups"],
        "primary": None,
        "settings": document["settings"] | {"maskNoise": None},
    }


def remap_branch(document, versions):
    """Copied assets keep their IDs, but outputs belong to newly assigned jobs."""
    parent = document.get("branch", {}).get("parent")
    if not parent:
        return document
    version = versions.get(parent["version"]) if document.get("primary") else None
    link = parent | {"version": version} if version else None
    return document | {"branch": document["branch"] | {"parent": link}}


def checked_directory(path):
    if path.resolve() != path or (path.exists() and not path.is_dir()):
        raise ValueError("复制目标必须是网页数据目录内的实际目录。")
    return path


def reject_nonlocal_entries(directory, names):
    for name in names:
        path = Path(directory) / name
        if path.resolve() != path or not (path.is_dir() or path.is_file()):
            raise ValueError("项目包含无法安全复制的文件。")
    return []


class ProjectCopies:
    def __init__(self, root, store):
        self.root = root.resolve()
        self.staging = checked_directory(self.root / "state" / ".project-copies")
        self.store = store

    def paths(self, project):
        project = identifier(project)
        return [checked_directory(self.root / area / project) for area in AREAS]

    def asset_ids(self, project):
        source = checked_directory(self.root / "input" / identifier(project))
        if not source.exists():
            return []
        return [entry.name for entry in source.iterdir() if ID.fullmatch(entry.name)]

    def select(self, record, options, *, version=None):
        source = record["id"]
        history = boolean(options.get("includeHistory", version is None))
        references = boolean(options.get("includeReferences", True))
        if version and not references:
            raise ValueError("从历史版本创建分支时必须保留参考图和蒙版。")
        jobs = self.store.project_jobs(source, terminal_only=True) if history else []
        document = version["snapshot"]["document"] if version else record["document"]
        if references:
            # A references-only copy should not also carry historical inputs
            # or images removed from the current draft.
            assets = self.asset_ids(source) if history else sorted(document_asset_ids(document))
            return document, assets, jobs
        # Historical versions can become the active draft on restore.
        for job in jobs:
            snapshot = job["snapshot"]
            job["snapshot"] = snapshot | {"document": without_references(snapshot["document"]), "inputIds": []}
        return without_references(document), [], jobs

    def stage(self, source, project, asset_ids, jobs, *, branch_document=None):
        source_input, source_output = self.paths(source)
        folder = self.staging / identifier(project)
        folder.mkdir(parents=True)
        try:
            for area in AREAS:
                (folder / area).mkdir()
            for asset_id in asset_ids:
                source_dir = checked_directory(source_input / identifier(asset_id))
                destination = folder / "input" / asset_id
                shutil.copytree(source_dir, destination, ignore=reject_nonlocal_entries)
                asset = get_asset(self.root, source, asset_id)
                for field in ("filename", "preview", "thumb"):
                    asset[field] = f"{project}/{asset[field].split('/', 1)[1]}"
                    if branch_document is not None and not (destination / Path(asset[field]).name).is_file():
                        raise FileNotFoundError(asset[field])
                (destination / "asset.json").write_text(json.dumps(asset, ensure_ascii=False), encoding="utf-8")
            if branch_document is not None:
                # Validate without normalizing the historical document saved in the new draft.
                validate_document(self.root, source, branch_document)
                available = set(asset_ids)
                if document_asset_ids(branch_document) - available or any(
                        version_asset_ids(job["snapshot"]) - available for job in jobs):
                    raise FileNotFoundError("历史版本的参考图或蒙版缺失。")
            copies = []
            versions = {job["id"]: uuid4().hex for job in jobs}
            for job in jobs:
                source_id, copy_id = identifier(job["id"]), versions[job["id"]]
                source_dir = checked_directory(source_output / source_id)
                destination = folder / "output" / copy_id
                if source_dir.exists():
                    shutil.copytree(source_dir, destination, ignore=reject_nonlocal_entries)
                results = []
                for result in job["results"]:
                    path = output_relative_path(source, source_id, result["filename"])
                    if path is None:
                        raise ValueError("项目输出路径无效。")
                    if branch_document is not None and not (destination / path.name).is_file():
                        raise FileNotFoundError(path.name)
                    results.append(result | {"filename": f"{project}/{copy_id}/{path.name}"})
                snapshot = job["snapshot"]
                snapshot = snapshot | {"document": remap_branch(snapshot["document"], versions)}
                copies.append(job | {"id": copy_id, "project": project, "results": results, "snapshot": snapshot})
            return copies, versions
        except BaseException:
            self.clean(project)
            raise

    def rollback(self, project, targets):
        folder = self.staging / project
        for target in targets:
            staged = checked_directory(folder / target.parent.name)
            if not staged.exists() and target.exists():
                target.rename(staged)
        (folder / "publishing").unlink()

    @contextmanager
    def publish(self, project):
        targets = self.paths(project)
        if any(target.exists() for target in targets):
            raise FileExistsError("项目副本文件目录已存在。")
        folder = checked_directory(self.staging / project)
        (folder / "publishing").touch(exist_ok=False)
        try:
            for target in targets:
                (folder / target.parent.name).rename(target)
            yield
        except BaseException:
            self.rollback(project, targets)
            raise

    def clean(self, project):
        folder = checked_directory(self.staging / identifier(project))
        if folder.exists():
            try:
                shutil.rmtree(folder)
            except OSError:
                LOG.exception("Could not clean staged project copy %s", project)

    def can_clean(self, project):
        folder = self.staging / identifier(project)
        return self.store.exists(project, None) or not (folder / "publishing").exists()

    def recover(self):
        if not self.staging.exists():
            return
        for folder in self.staging.iterdir():
            project = folder.name
            if not ID.fullmatch(project) or folder.resolve() != folder or not folder.is_dir():
                continue
            try:
                if not self.can_clean(project):
                    self.rollback(project, self.paths(project))
                self.clean(project)
            except (OSError, ValueError):
                LOG.exception("Could not recover interrupted project copy %s", project)
