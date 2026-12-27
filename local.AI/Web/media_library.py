"""Page across uploaded images and persisted outputs without opening image data."""

import asyncio
import base64
from collections import deque
from contextlib import closing
from datetime import datetime, timezone
from functools import cache
from hashlib import blake2s
from heapq import nlargest, nsmallest
from itertools import chain
import json
import math
from pathlib import Path
import secrets
import sqlite3
import stat

from assets import cloud_preview_fields, get_asset, list_assets
from workspace import (DEFAULTS, RAM_PARTS, Workspace, identifier, indexed_results, ordered_references,
                       version_input_ids, version_reference_items)


PAGE_SIZE = 48


def primary_asset(document):
    """Resolve the submitted reference ID, independent of order, masks or today's draft."""
    try:
        primary = identifier(document.get("primary"))
        for group in document["groups"]:
            for item in group["items"]:
                if item["id"] == primary:
                    return identifier(item["assetId"])
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
    return None


def primary_metadata(project, document):
    """Only an explicit null establishes a known absence for legacy submissions."""
    key = primary_asset(document)
    if key:
        return {"primaryKnown": True, "primaryAsset": key, "primaryUrl": f"/api/projects/{project}/assets/{key}/image"}
    if isinstance(document, dict) and "primary" in document and document["primary"] is None:
        return {"primaryKnown": True}
    return {}


def submitted_inputs(snapshot):
    """An explicit empty list is a generation with no reference inputs."""
    try:
        keys = snapshot.get("inputIds")
        if keys is None:
            document = snapshot["document"]
            if "condition" in document.get("settings", {}):
                keys = version_input_ids(document)
            else:
                keys = [item["assetId"] for item in ordered_references(document)]
        return tuple(dict.fromkeys(identifier(key) for key in keys))
    except (ValueError, TypeError, KeyError, AttributeError):
        return ()


def _branch_key(value):
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return blake2s(data, digest_size=12).hexdigest()


def branch_metadata(document):
    primary = primary_asset(document)
    branch = document.get("branch") or {}
    link = branch.get("parent") if branch.get("enabled") else None
    parent = None
    if primary and link and link.get("assetId") == primary:
        parent = {"version": link["version"], "index": link["index"]}
    modules = [(m["title"], m["text"], m["enabled"]) for m in document.get("prompts", [])]
    # A colour describes a multiset of exact module contents. The grouping key
    # additionally distinguishes submission order, switches and conditioning.
    colours = sorted((title, text) for title, text, _ in modules)
    settings = DEFAULTS | document.get("settings", {})
    settings.setdefault("referencePosition", len(modules))
    references = []
    for item in version_reference_items(document | {"settings": settings}):
        ref = {k: v for k, v in item.items() if k != "id"}
        if parent and item["id"] == document["primary"]:
            # Re-importing one output allocates a fresh project asset each time.
            ref["assetId"] = parent
        references.append(ref)
    params = {k: settings[k] for k in (*DEFAULTS, "referencePosition") if k not in ("seed", "count")}
    # Keep both legacy group keys stable for equivalent all-RAM and SSD runs.
    if "ramParts" in settings:
        parts = [part for part in RAM_PARTS if settings["ram"] and part in settings["ramParts"]]
        params["ram"] = bool(parts)
        if 0 < len(parts) < len(RAM_PARTS):
            params["ramParts"] = parts
    return {"parent": parent, "primaryAsset": primary, "referenceCount": max(0, len(references) - 1),
            "promptKey": _branch_key(colours), "groupKey": _branch_key([parent or primary, references, modules, params])}


def branch_index(root, database, project, public_job):
    """Project-local history. Never open generated pixels or send prompt text."""
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute("""
            SELECT * FROM jobs WHERE project=?
            AND (state IN ('queued','running','stopping','complete') OR results!='[]')
            AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
            ORDER BY created DESC, rowid DESC
        """, (identifier(project),)).fetchall()
    versions, available, latest = [], set(), None
    output_root = (root / "output").resolve()
    for row in rows:
        job = Workspace.decode_job(row)
        document = job["snapshot"].get("document")
        if not document:
            continue
        key = job["id"]
        if latest is None and isinstance(document.get("prompts"), list):
            latest = key
        results = []
        for index, item in sorted(indexed_results(job["results"]).items()):
            path = output_relative_path(project, key, item.get("filename") or "")
            if path and _file_stat(output_root, path):
                results.append(item | {"slot": index})
                available.add((key, index))
        if not results:
            continue
        version = public_job(job | {"results": results})
        for output in version["outputs"]:
            output["version"] = key
        version.update(branch_metadata(document))
        version["title"] = job["name"] or Workspace.task_name(document) or "未命名任务"
        versions.append(version)
    # Resolve after collecting slots so deletion and restoration of an individual
    # image neither hides its descendants nor changes any sibling's slot.
    for version in versions:
        parent = version["parent"]
        if parent and (parent["version"], parent["index"]) not in available:
            version["parent"] = None
            version["missingParent"] = True
    return {"versions": versions, "latest": latest}


def prompt_bindings(database, project):
    """Read the newest usable single-input selection for each project asset.

    Reuse the accepted snapshot so queue edits, deletions and restores are
    reflected without a second persistent copy of prompts or project state.
    """
    latest = {}
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("""
            SELECT id, created, snapshot FROM jobs
            WHERE project=? AND (state IN ('queued','running','complete') OR results!='[]')
              AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
            ORDER BY created DESC, rowid DESC
        """, (identifier(project),))
        for job_id, created, raw in rows:
            try:
                snapshot = json.loads(raw)
                if snapshot.get("singleImage", True) is not True:
                    continue
                keys = submitted_inputs(snapshot)
                if len(keys) != 1 or keys[0] in latest:
                    continue
                doc = snapshot["document"]
                # Old clients don't record their mode. A single participating
                # image with a matching primary is the only safe legacy match.
                if len(ordered_references(doc)) != 1 or primary_asset(doc) != keys[0]:
                    continue
                choices = doc["prompts"]
                if not choices or any(type(m.get("enabled")) is not bool for m in choices):
                    continue
                modules = [identifier(m["id"]) for m in choices]
                if len(set(modules)) != len(modules):
                    continue
                latest[keys[0]] = {"jobId": job_id, "created": created, "modules": modules,
                                   "enabled": [m["id"] for m in choices if m["enabled"]]}
            except (KeyError, ValueError, TypeError, AttributeError):
                continue
    return latest


def reference_times(database, project):
    """Most recent actual output per submitted image, without opening media files."""
    latest = {}
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        for submitted, generated, raw in db.execute("""
            SELECT created, (SELECT max(json_extract(value,'$.generatedAt')) FROM json_each(jobs.results)),
                CASE WHEN json_type(snapshot,'$.inputIds')='array'
                THEN json_object('inputIds',json_extract(snapshot,'$.inputIds')) ELSE snapshot END
            FROM jobs WHERE project=? AND results!='[]' AND state!='queued'
            AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
        """, (identifier(project),)):
            timestamp = output_timestamp({"generatedAt": generated}, submitted)
            for key in submitted_inputs(json.loads(raw)):
                latest[key] = max(latest.get(key, timestamp), timestamp)
    return latest


def group_metadata(project, keys):
    if not keys:
        return {"inputIds": [], "groupKey": "unmatched"}
    signature = ":".join(keys)
    # Keep cursors bounded even for submissions with many references.
    order = keys[0] if len(keys) == 1 else blake2s(signature.encode("ascii"), digest_size=16).hexdigest()
    return {"inputIds": list(keys), "groupKey": f"{project}:{order}", "groupOrder": order}


def _trace_jobs(db, root, source, asset, project, metadata=None):
    # Only a known source can link projects. Whole-project copies preserve the
    # asset UUID, while library imports persist the original UUID at submission.
    try:
        record = get_asset(root, source, asset)
    except (KeyError, OSError, ValueError):
        record = None
    if record and record.get("kind") != "image":
        return []
    origin = identifier(record.get("originAsset", asset)) if record else asset
    query = """
        SELECT jobs.id,jobs.project,jobs.results,jobs.snapshot,jobs.created
        FROM jobs JOIN projects ON projects.id=jobs.project
        WHERE jobs.results!='[]' AND instr(jobs.snapshot, ?)>0
        AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
    """
    params = [origin]
    if project or not record:
        if not record and project and project != source:
            return []
        query += " AND jobs.project=?"
        params.append(project or source)
    matches = []
    for version, owner, results, raw, created in db.execute(query, params):
        snapshot = json.loads(raw)
        document = snapshot.get("document")
        key = primary_asset(document)
        if key and (key == origin or (record and snapshot.get("primaryOrigin") == origin)):
            matches.append((version, owner, results, document.get("settings", {}).get("model")))
            if metadata is not None:
                metadata[version] = _job_metadata(owner, version, created, snapshot)
    return matches


def _job_metadata(project, version, created, snapshot, active_no_inputs=()):
    metadata = group_metadata(project, submitted_inputs(snapshot))
    metadata["submitted"] = created
    if version in active_no_inputs:
        metadata["groupKey"] = f"{project}:job:{version}"
    metadata.update(primary_metadata(project, snapshot.get("document")))
    return metadata


def _attach_primaries(db, page, active_no_inputs=()):
    # Decode only visible jobs, once per version even for multi-output batches.
    versions = list({item["version"] for item in page if item["kind"] == "output"})
    if not versions:
        return
    query = "SELECT id, project, created, snapshot FROM jobs WHERE id IN (" + ",".join("?" for _ in versions) + ")"
    metadata = {version: _job_metadata(project, version, created, json.loads(raw), active_no_inputs)
                for version, project, created, raw in db.execute(query, versions)}
    for item in page:
        if item.get("version") in metadata:
            item.update(metadata[item["version"]])


def _link_primary_previews(root, rows, *, complete=False):
    # Use the inputs that were already read for a full catalogue. A delta or
    # an output-only page may contain no input rows, so resolve each missing
    # primary at most once, without scanning the project or loading pixels.
    urls = {(item["project"], item["assetId"]): item.get("previewUrl")
            for item in rows if item["kind"] == "input"}
    for item in rows:
        key = item.get("primaryAsset")
        if not key or item.get("pending"):
            continue
        pair = item["project"], key
        if not complete and pair not in urls:
            try:
                urls[pair] = cloud_preview_fields(pair[0], get_asset(root, *pair)).get("previewUrl")
            except (KeyError, ValueError, OSError):
                urls[pair] = None
        if url := urls.get(pair):
            item["primaryPreviewUrl"] = url


def _sort_key(item, ascending=False, legacy=False, v3=False):
    # Pin running jobs at the newest end, with the empty slots newest of all.
    if item.get("running"):
        pending = bool(item.get("pending"))
        rank = 2 if pending else 1
        if legacy and not ascending:
            rank = 3 - rank
        slot = -item["index"] if pending and not ascending and not v3 else item["index"]
        return (rank, item["created"], "output", item["project"], item["version"], slot)
    return (0, item["created"], item["kind"], item["project"],
            item["assetId"] if item["kind"] == "input" else item["version"], item.get("index", 0))


def _cursor(key, legacy=False, v3=False):
    value = json.dumps(key, separators=(",", ":")).encode("ascii")
    token = base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")
    return token if legacy else ("v3." if v3 else "v2.") + token


def _parse_cursor(value, ascending=False, legacy=False, v3=False):
    if value is None:
        return None
    error = ValueError("素材库的翻页位置无效。")
    if not 0 < len(value) <= 256:
        raise error
    try:
        decoded = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        fields = json.loads(decoded)
        if len(fields) == 5:  # Original non-running cursor.
            fields = [0, *fields]
        rank, timestamp, kind, project, key, index = fields
        identifier(project)
        identifier(key)
        pending_rank = 1 if legacy and not ascending else 2
        slot = -index if type(index) is int and rank == pending_rank and not ascending and not v3 else index
        if (type(timestamp) not in (int, float) or not math.isfinite(timestamp) or kind not in ("input", "output")
                or type(rank) is not int or rank not in (0, 1, 2) or type(index) is not int
                or (rank and (kind != "output" or not 0 <= slot <= 15))
                or (not rank and index < 0) or (kind == "input" and index != 0)):
            raise error
    except (ValueError, TypeError, OverflowError) as exc:
        raise ValueError("素材库的翻页位置无效。") from exc
    return rank, timestamp, kind, project, key, index


def _file_stat(root, relative):
    try:
        if Path(relative).name.startswith("."):
            return None
        path = (root / relative).resolve()
        if path.name.startswith(".") or not path.is_relative_to(root):
            return None
        info = path.stat()
        return info if stat.S_ISREG(info.st_mode) else None
    except OSError:
        return None


def input_timestamp(asset):
    created = datetime.fromisoformat(asset["created"])
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return created.timestamp()


def _inputs(root, projects, selected=None):
    input_root = (root / "input").resolve()
    for project in projects if selected is None else projects.keys() & selected.keys():
        name = projects[project]
        if selected is None:
            try:
                assets = list_assets(root, project)
            except FileNotFoundError:
                continue
        else:
            assets = []
            for key in selected[project]:
                try:
                    assets.append(get_asset(root, project, key))
                except (KeyError, ValueError, OSError):
                    continue
        for asset in assets:
            if asset.get("kind") != "image" or _file_stat(input_root, asset["preview"]) is None:
                continue
            try:
                created = input_timestamp(asset)
            except (ValueError, TypeError, KeyError, OSError, OverflowError):
                continue
            base = f"/api/projects/{project}/assets/{asset['id']}"
            yield {field: asset[field] for field in ("name", "width", "height")} | {
                "kind": "input", "project": project, "projectName": name, "assetId": asset["id"],
                "deleteUrl": base + "/image",
                "created": created, "url": base + "/image", "thumb": base + "/thumb", "heicUrl": base + "/heic",
                **cloud_preview_fields(project, asset),
            }


def output_timestamp(result, fallback=None):
    timestamp = result.get("generatedAt")
    return timestamp if type(timestamp) in (float, int) and math.isfinite(timestamp) else fallback


def output_relative_path(project, version, filename):
    path = Path(filename)
    if len(path.parts) == 3 and path.parts[:2] == (project, version) and not path.name.startswith("."):
        return path
    return None


def _outputs(root, jobs, projects, running, file_stat=_file_stat):
    output_root = (root / "output").resolve()
    for version, project, results, model in jobs:
        slots = indexed_results(json.loads(results))
        common = {"kind": "output", "project": project, "projectName": projects[project],
                  "version": version, "model": model}
        if version in running:
            created, count, state = running[version]
            common.update(running=True, created=created)
            if state:
                common["jobState"] = state
            name = "排队中" if state == "queued" else "正在执行"
            size = {key: next(iter(slots.values()))[key] for key in ("width", "height")} if slots else {}
            for index in range(count):
                if index not in slots:
                    yield common | size | {"index": index, "pending": True, "name": name}
        for index, result in slots.items():
            filename = output_relative_path(project, version, result["filename"])
            if filename is None:
                continue
            file = file_stat(output_root, filename)
            if file is None:
                continue
            base = f"/api/projects/{project}/versions/{version}/outputs/{index}"
            yield common | {field: result[field] for field in ("width", "height")} | {
                "index": index, "created": output_timestamp(result, file.st_mtime),
                "name": f"图像 {index + 1} · {result['seed']}",
                "url": base, "deleteUrl": base, "thumb": base + "/thumb", "heicUrl": base + "/heic",
            }


def _group_cursor(value, legacy):
    """Group head, then input count or (generation time, version, slot)."""
    if value is None:
        return None
    error = ValueError("素材库的分组翻页位置无效。")
    try:
        if not 0 < len(value) <= 320:
            raise error
        decoded = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        head, tail = json.loads(decoded)
        if head is None and tail is None:
            raise error
        if head is not None:
            if legacy:
                head = [0, *head]
            active, created, project, key = head
            if type(active) is not int or active not in (0, 1):
                raise error
            if type(created) not in (int, float) or not math.isfinite(created):
                raise error
            if active and isinstance(key, str) and key.startswith("job:"):
                identifier(key[4:])
            else:
                identifier(key)
            head = active, created, identifier(project), key
        if type(tail) is int:
            if head is None or tail <= 0:
                raise error
        elif tail is not None:
            submitted = None
            if not legacy and len(tail) == 4:
                created, version, index, submitted = tail
                if created is not None or type(submitted) not in (float, int) or not math.isfinite(submitted):
                    raise error
            else:
                created, version, index = tail
                if created is None and not legacy:
                    raise error
            if (type(index) is not int or index < 0 or (created is None and index >= 16)
                    or (created is not None and (type(created) not in (int, float) or not math.isfinite(created)))):
                raise error
            tail = created, identifier(version), index
            if submitted is not None:
                tail += (submitted,)
        return head, tail
    except (ValueError, TypeError, OverflowError) as exc:
        raise ValueError("素材库的分组翻页位置无效。") from exc


def _group_outputs(db, root, projects, entries, after, running, file_stat, legacy, v3):
    # Only resolve the remaining legacy timestamps when we reach this group.
    if not entries:
        return
    output_root = (root / "output").resolve()

    def positions():
        for created, version, index in entries:
            if isinstance(created, Path):
                info = file_stat(output_root, created)
                if info is None:
                    continue
                created = info.st_mtime
            yield created, version, index

    # Carry submission time in pending cursors so finishing the job between
    # pages cannot change that boundary.
    def order(entry):
        created, version, index = entry[:3]
        if created is None:
            if legacy:
                return 1, running.get(version, (0, 0))[0], version, index
            submitted = entry[3] if len(entry) == 4 else running[version][0]
            return -1, -submitted, version, -index if v3 else index
        return False, -created, version, -index

    boundary = order(after) if after else None
    keys = sorted((key for key in positions() if boundary is None or order(key) > boundary), key=order)
    for start in range(0, len(keys), PAGE_SIZE):
        batch = keys[start:start + PAGE_SIZE]
        versions = list({version for _, version, _ in batch})
        rows = db.execute("""
            SELECT id, project, results, json_extract(snapshot, '$.document.settings.model')
            FROM jobs WHERE id IN (""" + ",".join("?" for _ in versions) + ")", versions)
        jobs = {row[0]: row for row in rows}
        outputs = {}
        for created, version, index in batch:
            job = jobs.get(version)
            if not job:
                continue
            if version not in outputs:
                outputs[version] = {i["index"]: i for i in _outputs(root, [job], projects, running, file_stat)}
            item = outputs[version].get(index)
            if item and bool(item.get("pending")) == (created is None):
                if created is not None:
                    item["created"] = created
                key = (created, version, index)
                if created is None and not legacy:
                    key += (running[version][0],)
                yield item, key


def _grouped_page(db, root, projects, project, cursor, limit, running, sort, legacy, v3):
    # Identify exact ordered combinations before emitting unused uploads.
    # Read the full snapshot only for legacy jobs.
    entries, used, generated, pending = {}, set(), {}, {}
    active_groups = {}
    active_no_inputs = set()
    output_root = (root / "output").resolve()
    file_stat = cache(_file_stat)
    choose = min if sort == "first" else max
    query = """
        SELECT id,project,created,results,
               CASE WHEN json_type(snapshot,'$.inputIds')='array'
               THEN json_object('inputIds',json_extract(snapshot,'$.inputIds')) ELSE snapshot END
        FROM jobs WHERE (results!='[]' OR (? AND state IN ('running','queued')))
        AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
    """
    params = (bool(running),)
    if project:
        query += " AND project=?"
        params += (project,)
    for version, owner, submitted, results, raw in db.execute(query, params):
        if owner not in projects or (results == "[]" and version not in running):
            continue
        keys = submitted_inputs(json.loads(raw))
        slots = indexed_results(json.loads(results))
        missing = [i for i in range(running[version][1]) if i not in slots] if version in running else []
        promote = missing and sort == "latest" and not legacy
        group = (owner, keys, None) if keys else None
        if promote and not keys:
            group = owner, (), version
            active_no_inputs.add(version)
        group_entries = entries.setdefault(group, [])
        times, legacy_paths = [], []
        for index, result in slots.items():
            timestamp = output_timestamp(result)
            if timestamp is not None:
                times.append(timestamp)
                group_entries.append((timestamp, version, index))
            elif isinstance(result.get("filename"), str):
                path = output_relative_path(owner, version, result["filename"])
                if path is not None:
                    legacy_paths.append(path)
                    group_entries.append((path, version, index))
        group_entries.extend((None, version, i) for i in missing)
        if promote:
            active_groups[group] = max(active_groups.get(group, submitted), submitted)
        if sort and group and slots:
            # For the group head, check just the relevant end of a legacy
            # batch. The worker appended these records in generation order.
            for path in legacy_paths if choose is min else reversed(legacy_paths):
                info = file_stat(output_root, path)
                if info is not None:
                    times.append(info.st_mtime)
                    break
            created = choose(times, default=submitted)
            generated[group] = choose(generated.get(group, created), created)
        elif sort and group:
            pending[group] = choose(pending.get(group, submitted), submitted)
        used.update((owner, key) for key in keys)

    inputs = {(item["project"], item["assetId"]): item for item in _inputs(root, projects)}
    for owner, key in inputs.keys() - used:
        entries[owner, (key,), None] = []

    heads = {}
    for group in entries:
        if group is None:
            continue
        owner, keys, version = group
        first = next((inputs[owner, key] for key in keys if (owner, key) in inputs), None)
        # Legacy callers page by first upload. Sorted clients use the
        # first or last generation across all versions of the combination.
        # A pending-only group has no generated timestamp yet.
        timestamp = first["created"] if first else 0
        if sort:
            timestamp = generated.get(group, pending.get(group, timestamp))
        active = group in active_groups
        if active:
            # A partial output must not move an older submission above later jobs.
            timestamp = active_groups[group] if v3 else max(timestamp, active_groups[group])
        group_id = f"job:{version}" if version else group_metadata(owner, keys)["groupOrder"]
        head = int(active), timestamp, owner, group_id
        if cursor and cursor[0] and head[2:] == cursor[0][2:]:
            # Continue within this group even when its last pending slot just finished.
            head = cursor[0]
        if cursor is None or (cursor[0] is not None and head <= cursor[0]):
            heads[head] = group

    def ordered():
        for head in chain(sorted(heads, reverse=True), [None] if None in entries else []):
            group = heads.get(head)
            resume = cursor is not None and cursor[0] == head
            tail = cursor[1] if resume else None
            start = not resume
            if group and (not resume or isinstance(tail, int)):
                owner, keys, _ = group
                metadata = group_metadata(owner, keys)
                for offset, key in enumerate(keys, 1):
                    if offset <= (tail or 0) or (owner, key) not in inputs:
                        continue
                    item = inputs[owner, key] | metadata
                    if start:
                        item["groupStart"] = True
                        start = False
                    yield item, (head, offset)
            after = tail if isinstance(tail, tuple) else None
            for output, key in _group_outputs(db, root, projects, entries[group], after, running, file_stat, legacy, v3):
                if start:
                    output["groupStart"] = True
                    start = False
                yield output, (head, key)

    items, position, next_cursor = [], None, None
    for item, key in ordered():
        if len(items) == limit:
            head, tail = position
            if legacy and head is not None:
                head = head[1:]
            next_cursor = _cursor((head, tail), legacy, v3)
            break
        items.append(item)
        position = key
    _attach_primaries(db, items, active_no_inputs)
    _link_primary_previews(root, items)
    return {"items": items, "next": next_cursor, "grouped": True}


def _index_items(root, database, versions=None, assets=None):
    """Read all flat v3 rows or only the changed jobs and assets. Never open image data."""
    jobs, running, metadata = [], {}, {}
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        projects = dict(db.execute("""
            SELECT id,name FROM projects
            WHERE NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || projects.id)
        """))
        query = """
            SELECT id,project,created,state,results,snapshot FROM jobs
            WHERE (results!='[]' OR state IN ('running','queued'))
            AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
        """
        params = ()
        if versions is not None:
            query += " AND id IN (SELECT value FROM json_each(?))"
            params = (json.dumps(list(versions)),)
        for version, project, created, state, results, raw in db.execute(query, params):
            if project not in projects:
                continue
            snapshot = json.loads(raw)
            settings = snapshot.get("document", {}).get("settings", {})
            count = settings.get("count")
            if state in ("running", "queued") and type(count) is int and 1 <= count <= 16:
                running[version] = created, count, state
            elif results == "[]":
                continue
            jobs.append((version, project, results, settings.get("model")))
            metadata[version] = _job_metadata(project, version, created, snapshot)
    # Release SQLite before walking the files, just as for paged reads.
    items = list(_inputs(root, projects, assets))
    for item in _outputs(root, jobs, projects, running):
        item.update(metadata[item["version"]])
        items.append(item)
    _link_primary_previews(root, items, complete=assets is None)
    return {_index_key(item): item for item in items}


def _index_key(item):
    if item["kind"] == "input":
        return f"input:{item['project']}:{item['assetId']}"
    return f"output:{item['project']}:{item['version']}:{item['index']}"


def _descending(items):
    return sorted(items, key=lambda item: _sort_key(item, v3=True), reverse=True)


class LibraryIndex:
    """One in-memory album, plus the keys changed between recent published revisions."""

    def __init__(self):
        self.lock = asyncio.Lock()
        self.items = {}
        self.version_keys = {}
        self.history = deque(maxlen=32)
        # Task cards have a different lifetime from album photos. A new
        # unsubmitted input never requires historical task snapshots.
        self.card_history = deque(maxlen=64)
        self.card_revision = None
        self.published = None
        self.versions = set()
        self.assets = {}
        self.invalidate()

    def invalidate(self, *, version=None, project=None, assets=()):
        self.revision = secrets.token_hex(8)
        if not assets:
            self.invalidate_cards(version)
            if version is None:
                self.projects_revision = self.revision
        if version is None and project is None:
            self.rescan = True
        elif not self.rescan:
            if version:
                self.versions.add(version)
            if project:
                self.assets.setdefault(project, set()).update(assets)

    def invalidate_cards(self, version):
        if self.card_revision:
            self.card_history.append((self.card_revision, version))
        self.card_revision = secrets.token_hex(8)

    def changed_cards(self, base):
        if not base:
            return None
        if base == self.card_revision:
            return set()
        changed = set()
        for previous, version in reversed(self.card_history):
            if version is None:
                break  # Visibility, restoration or project membership changed.
            changed.add(version)
            if previous == base:
                return changed
        return None

    def _publish(self, rows):
        if self.rescan:
            previous = self.items.keys()
            self.version_keys.clear()
        else:
            # Only revisit the affected slots, even for a very large album.
            previous = {key for version in self.versions for key in self.version_keys.pop(version, ())}
            for project, assets in self.assets.items():
                for asset in assets:
                    key = f"input:{project}:{asset}"
                    if key in self.items:
                        previous.add(key)
        if self.published:
            removed = previous - rows.keys()
            touched = removed | {key for key, item in rows.items() if self.items.get(key) != item}
            self.history.append((self.published, touched))
            for key in removed:
                self.items.pop(key, None)
        for key, item in rows.items():
            if item["kind"] == "output":
                self.version_keys.setdefault(item["version"], set()).add(key)
        self.items.update(rows)
        self.published = self.revision
        self.rescan = False
        self.versions.clear()
        self.assets.clear()

    async def read(self, root, database, base, slots):
        if base == self.revision:
            return {"revision": base, "unchanged": True}
        async with self.lock:
            while self.published != self.revision:
                async with slots:
                    revision = self.revision
                    versions = None if self.rescan else self.versions.copy()
                    assets = None if self.rescan else {p: keys.copy() for p, keys in self.assets.items()}
                    rows = await asyncio.to_thread(_index_items, root, database, versions, assets)
                # A write during the file walk must never publish a mixed snapshot.
                if revision == self.revision:
                    self._publish(rows)
            touched = set()
            for previous, keys in reversed(self.history) if base else ():
                touched.update(keys)
                if previous == base:
                    return {"revision": self.published, "baseRevision": base,
                            "changes": _descending(self.items[k] for k in touched if k in self.items),
                            "removed": sorted(k for k in touched if k not in self.items)}
            return {"revision": self.published, "items": _descending(self.items.values())}


def library_page(root, database, before, kind="all", project=None, limit=None,
                 source_project=None, primary_asset_id=None, grouped=False, pending=False, sort=None, *,
                 queued=False, trace_all=False):
    if kind not in ("all", "input", "output"):
        raise ValueError("素材库的图片类型无效。")
    if project is not None:
        identifier(project)
    trace = source_project is not None or primary_asset_id is not None
    if trace:
        if kind != "output":
            raise ValueError("主图溯源仅支持输出图片。")
        identifier(source_project)
        identifier(primary_asset_id)
    limit = PAGE_SIZE if limit is None else int(limit)
    if not 1 <= limit <= 3 * PAGE_SIZE:
        raise ValueError("素材库的每页图片数量无效。")
    if grouped and kind != "all":
        raise ValueError("仅「全部」相册支持按输入分组。")
    if sort is not None and sort not in (("latest", "first") if grouped else ("desc", "asc")):
        raise ValueError("素材库的排序方式无效。")
    ascending = sort == "asc"
    # Continue an already-open album with its original ordering until it ends.
    v3 = bool(queued and pending and not trace and kind != "input") if before is None else before.startswith("v3.")
    legacy = before is not None and not v3 and not before.startswith("v2.")
    if before is not None and not legacy:
        before = before[3:]
    cursor = _group_cursor(before, legacy) if grouped else _parse_cursor(before, ascending, legacy, v3)
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        params = () if project is None else (project,)
        projects = dict(db.execute("""
            SELECT id,name FROM projects
            WHERE NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || projects.id)
        """ + (" AND id=?" if params else ""), params))
        running = {}
        if pending and not trace and kind != "input":
            for version, owner, created, count, state, count_type in db.execute("""
                    SELECT id,project,created,json_extract(snapshot,'$.document.settings.count'),state,
                           json_type(snapshot,'$.document.settings.count')
                    FROM jobs WHERE state='running' OR (? AND state='queued')""", (bool(queued),)):
                if owner in projects and count_type == "integer" and type(count) is int and 1 <= count <= 16:
                    running[version] = created, count, state if queued else None
        extra = {"running": list(running)} if pending else {}
        if sort:
            extra["sort"] = sort
        if grouped:
            db.commit()
            return _grouped_page(db, root, projects, project, cursor, limit, running, sort, legacy, v3) | extra
        jobs = []
        # The trace viewer consumes the entire matching set. Reuse the snapshots
        # read for provenance, without an unbounded second SQL IN clause.
        trace_metadata = {} if trace and trace_all and before is None else None
        if trace:
            if not db.execute("SELECT 1 FROM preferences WHERE name=?", ("hidden:" + source_project,)).fetchone():
                jobs = _trace_jobs(db, root, source_project, primary_asset_id, project, trace_metadata)
        elif kind != "input":
            jobs = db.execute("""
                SELECT jobs.id,jobs.project,jobs.results,json_extract(jobs.snapshot, '$.document.settings.model')
                FROM jobs JOIN projects ON projects.id=jobs.project
                WHERE (jobs.results!='[]' OR (? AND jobs.state IN ('running','queued')))
                AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
            """ + (" AND jobs.project=?" if params else ""), (bool(running), *params)).fetchall()
        db.commit()  # Release the read transaction before walking the media files.
        inputs = _inputs(root, projects) if kind != "output" else ()
        outputs = _outputs(root, jobs, projects, running) if kind != "input" else ()
        items = chain(inputs, outputs)

        def key(item):
            return _sort_key(item, ascending, legacy, v3)

        if cursor is not None:
            if ascending:
                items = (item for item in items if key(item) > cursor)
            else:
                items = (item for item in items if key(item) < cursor)
        if trace_metadata is not None:
            page = sorted(items, key=key, reverse=not ascending)
            has_next = False
            for item in page:
                item.update(trace_metadata[item["version"]])
        else:
            page = (nsmallest if ascending else nlargest)(limit + 1, items, key=key)
            has_next = len(page) > limit
            page = page[:limit]
            _attach_primaries(db, page)
    _link_primary_previews(root, page)
    result = {"items": page, "next": _cursor(key(page[-1]), legacy, v3) if has_next else None}
    if trace:
        result.update(sourceProject=source_project, primaryAsset=primary_asset_id)
    return result | extra
