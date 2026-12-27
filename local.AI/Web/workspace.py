"""Project documents and persisted job history."""
import json
import re
import sqlite3
import time
from uuid import uuid4

from assets import get_asset, source_seed


DEFAULTS = {"model": "qwen-turbo", "precision": "int8", "ram": True, "noise": 100,
            "condition": True, "resolution": 768, "ratio": "follow", "seed": "42",
             "count": 1, "includeComments": False, "maskNoise": None}
ID = re.compile(r"[0-9a-f]{32}")
MAX_SEED = (1 << 64) - 1
MAX_IMAGE_RESOLUTION = 8192
MASK_SOURCE_FIELDS = ("baseSource", "referenceSource")
RAM_PARTS = ("main", "encoder", "vae")


def identifier(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("无效的项目或文件编号。")
    return value


def text(value, size):
    if not isinstance(value, str) or len(value) > size:
        raise ValueError(f"文字长度上限为 {size} 字。")
    return value


def number(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"请输入 {low} 至 {high} 之间的整数。")
    return value


def boolean(value):
    if type(value) is not bool:
        raise ValueError("无效的开关设置。")
    return value


def choice(value, options):
    if value not in options:
        raise ValueError("无效的选项。")
    return value


def list_of(value, limit=None):
    if not isinstance(value, list):
        raise ValueError("需要列表。")
    if limit is not None and len(value) > limit:
        raise ValueError(f"列表最多容纳 {limit} 项。")
    return value


def new_document():
    return {
        "groups": [{"id": uuid4().hex, "title": "参考组 1", "items": []}],
        "primary": None,
        "prompts": [{"id": uuid4().hex, "title": "修改指令", "text": "", "enabled": True}],
        "dual": False,
        "settings": dict(DEFAULTS),
    }


def validate_document(root, project, document):
    settings = document["settings"]
    seed = text(settings["seed"], 20)
    if not seed.isascii() or not seed.isdecimal() or int(seed) > MAX_SEED:
        raise ValueError("Seed 必须是 0 至 18446744073709551615 的整数。")
    ratio = text(settings["ratio"], 12)
    if ratio != "follow" and not re.fullmatch(r"[1-9]\d{0,2}:[1-9]\d{0,2}", ratio):
        raise ValueError("输出比例应为「跟随主图」或形如 16:9 的整数比例。")
    clean = {
        "model": choice(settings["model"], ("qwen-turbo", "qwen-base", "h3")),
        "precision": choice(settings["precision"], ("int8", "bf16")),
        "ram": boolean(settings["ram"]), "noise": number(settings["noise"], 0, 100),
        "condition": boolean(settings["condition"]), "resolution": number(settings["resolution"], 0, MAX_IMAGE_RESOLUTION),
        "ratio": ratio, "seed": seed, "count": number(settings["count"], 1, 16),
        "includeComments": boolean(settings["includeComments"]),
    }
    # Leave legacy boolean-only snapshots in their original shape. A master
    # switch still turned off by an older editor wins over stale selections.
    if "ramParts" in settings:
        parts = list_of(settings["ramParts"], len(RAM_PARTS))
        ordered = [part for part in RAM_PARTS if part in parts]
        if len(ordered) != len(parts):
            raise ValueError("RAM 组件无效或重复。")
        clean["ramParts"] = ordered if clean["ram"] else []
        clean["ram"] = bool(clean["ramParts"])
    groups, item_ids, all_ids = [], set(), set()
    for group in list_of(document["groups"]):
        group_id = identifier(group["id"])
        if group_id in all_ids:
            raise ValueError("参考组编号重复。")
        all_ids.add(group_id)
        items = []
        for item in list_of(group["items"]):
            item_id = identifier(item["id"])
            if item_id in item_ids:
                raise ValueError("参考图编号重复。")
            item_ids.add(item_id)
            asset = get_asset(root, project, identifier(item["assetId"]))
            if asset["kind"] != "image":
                raise ValueError("参考图必须是图像。")
            mask_id, resolution = item.get("maskId"), item.get("resolution")
            if mask_id is not None:
                mask = get_asset(root, project, identifier(mask_id))
                if mask["kind"] != "mask" or any(mask[key] != asset[key] for key in ("width", "height")):
                    raise ValueError("蒙版必须与参考图尺寸一致。")
            clean_item = {"id": item_id, "assetId": asset["id"], "maskId": mask_id,
                          "comment": text(item.get("comment", ""), 1500),
                          "maskMode": choice(item.get("maskMode", "edit"), ("edit", "keep", "remove")),
                          "resolution": None if resolution is None else number(resolution, 0, MAX_IMAGE_RESOLUTION)}
            if mask_id is not None:
                for field in MASK_SOURCE_FIELDS:
                    if field in item:
                        clean_item[field] = choice(item[field], ("original", "mask"))
            items.append(clean_item)
        groups.append({"id": group_id, "title": text(group["title"], 80), "items": items})
    if not groups:
        raise ValueError("至少保留一个参考组。")
    primary = document.get("primary")
    if item_ids and primary not in item_ids or not item_ids and primary is not None:
        raise ValueError("请选择一张已添加的图片作为主图。")
    region_noise = settings.get("maskNoise")
    clean["maskNoise"] = None
    if region_noise is not None:
        if not isinstance(region_noise, dict) or set(region_noise) != {"removed", "kept"}:
            raise ValueError("蒙版噪声需要灰色区域和保留区域两个数值。")
        region_noise = {region: number(value, 0, 100) for region, value in region_noise.items()}
        if any(item["id"] == primary and item["maskId"] for group in groups for item in group["items"]):
            clean["maskNoise"] = region_noise
    prompts, prompt_ids = [], set()
    for item in list_of(document["prompts"], 256):
        item_id = identifier(item["id"])
        if item_id in prompt_ids:
            raise ValueError("提示词模块编号重复。")
        prompt_ids.add(item_id)
        prompts.append({"id": item_id, "title": text(item["title"], 80),
                        "text": text(item["text"], 12000), "enabled": boolean(item["enabled"])})
    if "referencePosition" in settings:
        clean["referencePosition"] = min(len(prompts), number(settings["referencePosition"], 0, 256))
    result = {"groups": groups, "primary": primary, "prompts": prompts, "settings": clean,
              "dual": boolean(document["dual"])}
    if "branch" in document:
        branch = document["branch"]
        if not isinstance(branch, dict):
            raise ValueError("无效的分支设置。")
        result["branch"] = {"enabled": boolean(branch.get("enabled")),
                            "inherit": choice(branch.get("inherit"), ("parent", "latest")), "parent": None}
        parent = branch.get("parent")
        if parent is not None:
            if not isinstance(parent, dict):
                raise ValueError("无效的分支来源。")
            link = {"version": identifier(parent.get("version")), "index": number(parent.get("index"), 0, 2**31 - 1),
                    "assetId": identifier(parent.get("assetId"))}
            if any(item["id"] == primary and item["assetId"] == link["assetId"]
                   for group in groups for item in group["items"]):
                result["branch"]["parent"] = link
    return result


def ordered_references(doc):
    items = [item for group in doc["groups"] for item in group["items"]]
    return sorted(items, key=lambda item: item["id"] != doc["primary"])


def version_reference_items(doc):
    items = ordered_references(doc)
    settings = doc["settings"]
    if items and not settings["condition"]:
        primary = items[0]
        # Full noise ignores source pixels unless the final image is composited through a mask.
        uses_primary = settings["noise"] < 100 or (primary.get("maskId") and
                       (settings.get("maskNoise") is not None or primary.get("maskMode") == "edit"))
        items = [primary] if uses_primary else []
    return items


def version_input_ids(doc):
    return list(dict.fromkeys(item["assetId"] for item in version_reference_items(doc)))


def document_asset_ids(document):
    return {item[field] for group in document["groups"] for item in group["items"]
            for field in ("assetId", "maskId") if item.get(field)}


def version_asset_ids(snapshot):
    return document_asset_ids(snapshot["document"]) | set(snapshot.get("inputIds") or ())


def indexed_results(results):
    """Preserve original URL indices even when earlier images have been removed."""
    slots = {}
    for position, result in enumerate(results):
        index = result.get("slot", position)
        if type(index) is not int or index < 0 or index in slots:
            raise ValueError("版本中的图片编号无效。")
        slots[index] = result
    return slots


def variant_seeds(base, count, reference_seeds):
    """Keep every safe slot stable, including across repeated submissions."""
    # CPU torch.randn initializes MT19937 from only the low 32 bits.
    blocked = {seed & 0xffffffff for seed in reference_seeds}
    seeds = [(base + i) & MAX_SEED for i in range(count)]
    candidate = (base + count) & MAX_SEED
    for i, seed in enumerate(seeds):
        if (seed & 0xffffffff) in blocked:
            # Start beyond the entire batch, so a replacement never takes
            # a later slot's seed. Batches and input lists are bounded.
            while (candidate & 0xffffffff) in blocked:
                candidate = (candidate + 1) & MAX_SEED
            seeds[i] = candidate
            candidate = (candidate + 1) & MAX_SEED
    return [str(seed) for seed in seeds]


def generation_prompt(doc, items=None):
    settings = doc["settings"]
    lines = [item["text"].strip() if item["enabled"] else "" for item in doc["prompts"]]
    if settings["condition"] and settings["includeComments"]:
        comments = []
        # Number all conditioning slots, including those without notes.
        for index, item in enumerate(items if items is not None else ordered_references(doc), 1):
            comment = item["comment"].strip()
            if not comment:
                continue
            marker = f"<Picture {index}>" if settings["model"] == "h3" else f"<image{index}>"
            role = "（主图）" if item["id"] == doc["primary"] and comment != "主图" else ""
            comments.append(f"{marker}{role}：{comment}")
        if comments:
            lines.insert(settings.get("referencePosition", len(lines)), "参考图用途：\n" + "\n".join(comments))
    return "\n\n".join(filter(None, lines))


def generation_payload(root, project, doc):
    settings = doc["settings"]
    items = ordered_references(doc)
    if not items:
        raise ValueError("先添加至少一张参考图。")
    if len(items) > 16 and settings["condition"]:
        raise ValueError("Qwen 和 H3 这套工作流最多接收 16 张参考图。")
    refs = []
    used = set(version_input_ids(doc))
    reference_seeds = set()
    primary_seed = None
    for item in items:
        asset = get_asset(root, project, item["assetId"])
        if item["assetId"] in used and (seed := source_seed(asset)) is not None:
            reference_seeds.add(seed)
            if item["id"] == doc["primary"]:
                primary_seed = str(seed)
        mask = get_asset(root, project, item["maskId"]) if item["maskId"] else None
        primary = item["id"] == doc["primary"]
        if mask and item["maskMode"] == "edit" and not primary:
            raise ValueError(f"「{asset['name']}」的局部修改蒙版需要用在主图上。请选择主图或切换蒙版用途。")
        ref = {"filename": asset["filename"], "name": asset["name"], "primary": primary,
               "mask": mask["filename"] if mask else None, "maskMode": item["maskMode"],
               "feather": 0, "resolution": item["resolution"], "width": asset["width"],
               "height": asset["height"]}
        if mask:
            if primary and "baseSource" in item:
                ref["baseSource"] = item["baseSource"]
            if "referenceSource" in item:
                ref["referenceSource"] = item["referenceSource"]
        refs.append(ref)
    job = {"id": uuid4().hex, "project_id": project, "settings": settings,
           "refs": refs, "prompt": generation_prompt(doc, items)}
    region = settings.get("maskNoise")
    if not (any(region.values()) if region is not None else settings["noise"]):
        # No random contribution. Preserve the original provenance on re-import.
        reference_seeds.clear()
        job["sourceSeed"] = primary_seed
    job["variantSeeds"] = variant_seeds(int(settings["seed"]), settings["count"], reference_seeds)
    return job


class Workspace:
    def __init__(self, path):
        new_database = not path.exists()
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        with self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, updated REAL NOT NULL,
                    revision INTEGER NOT NULL, document TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, project TEXT NOT NULL, created REAL NOT NULL,
                    state TEXT NOT NULL, progress TEXT NOT NULL, results TEXT NOT NULL,
                    snapshot TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]');
                CREATE INDEX IF NOT EXISTS project_jobs ON jobs (project, created DESC);
                CREATE TABLE IF NOT EXISTS android_shares (
                    project TEXT NOT NULL, batch TEXT NOT NULL, item INTEGER NOT NULL,
                    group_id TEXT NOT NULL, asset_id TEXT NOT NULL,
                    PRIMARY KEY (project, batch, item));
                CREATE TABLE IF NOT EXISTS recycled_records (
                    id TEXT PRIMARY KEY, project TEXT NOT NULL, version TEXT,
                    deleted REAL NOT NULL, records TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS recycle_operations (
                    id TEXT PRIMARY KEY, action TEXT NOT NULL, plan TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, value INTEGER);
            """)
            # Only an orderly updater can hand off a pending queue. Never
            # restart a running batch or resurrect work from a crash.
            self.db.execute("""UPDATE jobs SET state='error', progress=?,
                            snapshot=json_remove(snapshot,'$._promptEdits')
                            WHERE state IN ('running','stopping') OR (state='queued' AND NOT EXISTS
                            (SELECT 1 FROM preferences WHERE name='handoff:' || jobs.id))""",
                            (json.dumps({"message": "网页服务上次退出，任务已中止。"}),))
        if new_database:
            self.create_project("未命名项目")

    def queue_paused(self):
        return bool(self.db.execute("SELECT 1 FROM preferences WHERE name='queue_paused'").fetchone())

    def set_queue_paused(self, paused):
        with self.db:
            if paused:
                self.db.execute("INSERT OR IGNORE INTO preferences (name,value) VALUES ('queue_paused',1)")
            else:
                self.db.execute("DELETE FROM preferences WHERE name='queue_paused'")

    def save_handoff(self, queue):
        ids = [entry["id"] for entry in queue]
        with self.db:
            waiting = {row[0] for row in self.db.execute("SELECT id FROM jobs WHERE state='queued'")}
            if len(ids) != len(waiting) or set(ids) != waiting:
                raise RuntimeError("Queue changed before handoff")
            self.clear_handoff()
            self.db.executemany("INSERT INTO preferences(name,value) VALUES (?,?)",
                                (("handoff:" + key, i) for i, key in enumerate(ids)))

    def handoff_jobs(self):
        return [self.decode_job(row) for row in self.db.execute("""
            SELECT j.id,j.project,j.snapshot FROM jobs j JOIN preferences p ON p.name='handoff:' || j.id
            WHERE j.state='queued' ORDER BY p.value
        """)]

    def clear_handoff(self):
        self.db.execute("DELETE FROM preferences WHERE name GLOB 'handoff:*'")

    def model_retention(self):
        row = self.db.execute("SELECT value FROM preferences WHERE name='model_retention_seconds'").fetchone()
        return row["value"] if row else None

    def set_model_retention(self, seconds):
        with self.db:
            self.db.execute("INSERT INTO preferences (name, value) VALUES ('model_retention_seconds', ?) "
                            "ON CONFLICT (name) DO UPDATE SET value=excluded.value", (seconds,))

    def projects(self, hidden=False):
        return [dict(row) for row in self.db.execute("""
            SELECT id,name,updated,revision FROM projects
            WHERE EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || projects.id)=?
            ORDER BY updated DESC
        """, (int(hidden),))]

    def set_hidden(self, project, hidden):
        # A keyed preference only. Never rewrite the draft, history or assets.
        key = "hidden:" + identifier(project)
        with self.db:
            if not self.exists(project, None):
                raise KeyError(project)
            if boolean(hidden):
                self.db.execute("INSERT OR IGNORE INTO preferences (name,value) VALUES (?,1)", (key,))
            else:
                self.db.execute("DELETE FROM preferences WHERE name=?", (key,))

    def hidden(self, project):
        return self.db.execute("SELECT 1 FROM preferences WHERE name=?", ("hidden:" + identifier(project),)).fetchone() is not None

    def project(self, project):
        row = self.db.execute("SELECT * FROM projects WHERE id=?", (identifier(project),)).fetchone()
        if row is None:
            raise KeyError(project)
        return {**dict(row), "document": json.loads(row["document"])}

    def project_name(self, project):
        row = self.db.execute("SELECT name FROM projects WHERE id=?", (identifier(project),)).fetchone()
        if row is None:
            raise KeyError(project)
        return row["name"]

    def project_prompts(self, project, known_revision=None):
        # Board polls normally need only the revision. Never read the asset
        # list or decode the rest of a possibly large project here.
        row = self.db.execute("""
            SELECT revision, CASE WHEN revision IS NOT ? THEN json_extract(document,'$.prompts') END
            FROM projects WHERE id=?""", (known_revision, identifier(project))).fetchone()
        if row is None:
            raise KeyError(project)
        return row[0], json.loads(row[1]) if row[1] is not None else None

    def create_project(self, name):
        name = text(name, 80).strip()
        if not name:
            raise ValueError("请输入项目名称。")
        project = uuid4().hex
        with self.db:
            self.db.execute("INSERT INTO projects VALUES (?,?,?,?,?)",
                            (project, name, time.time(), 0, json.dumps(new_document(), ensure_ascii=False)))
        return self.project(project)

    def save_project(self, project, revision, document):
        with self.db:
            saved = self._update_project(project, revision, document)
        return self.project(project) if saved else None

    def _update_project(self, project, revision, document):
        cur = self.db.execute("UPDATE projects SET document=?, updated=?, revision=revision+1 WHERE id=? AND revision=?",
                              (json.dumps(document, ensure_ascii=False), time.time(), project, revision))
        return cur.rowcount == 1

    def project_jobs(self, project, *, terminal_only=False):
        query = "SELECT * FROM jobs WHERE project=?"
        if terminal_only:
            query += " AND state NOT IN ('queued','running','stopping')"
        return [self.decode_job(row) for row in self.db.execute(query + " ORDER BY created DESC", (project,))]

    def project_copy_records(self, project, name, document, jobs):
        with self.db:
            self.db.execute("INSERT INTO projects VALUES (?,?,?,?,?)",
                            (project, name, time.time(), 0, json.dumps(document, ensure_ascii=False)))
            self._insert_jobs(project, jobs)

    def _insert_jobs(self, project, jobs):
        self.db.executemany(
            "INSERT INTO jobs (id,project,created,state,progress,results,snapshot,name,tags) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            ((job["id"], project, job["created"], job["state"], json.dumps(job["progress"], ensure_ascii=False),
              json.dumps(job["results"], ensure_ascii=False), json.dumps(job["snapshot"], ensure_ascii=False),
              job["name"], json.dumps(job["tags"], ensure_ascii=False)) for job in jobs),
        )

    def project_archive_records(self, project, record):
        return {
            "project": record,
            "jobs": self.project_jobs(project),
            "androidShares": [dict(row) for row in self.db.execute(
                "SELECT * FROM android_shares WHERE project=? ORDER BY batch,item", (project,))],
        }

    def android_share(self, project, batch, item):
        return self.db.execute(
            "SELECT group_id, asset_id FROM android_shares WHERE project=? AND batch=? AND item=?",
            (project, batch, item)).fetchone()

    def append_android_share(self, record, batch, item, asset_id):
        project, revision, document = record["id"], record["revision"], record["document"]
        reference = {"id": uuid4().hex, "assetId": asset_id, "maskId": None, "comment": "",
                     "maskMode": "edit", "resolution": None}
        group = {"id": uuid4().hex, "title": f"参考组 {len(document['groups']) + 1}", "items": [reference]}
        document["groups"].append(group)
        if document["primary"] is None:
            document["primary"] = reference["id"]
        with self.db:
            if not self._update_project(project, revision, document):
                return None
            self.db.execute("INSERT INTO android_shares (project, batch, item, group_id, asset_id) VALUES (?,?,?,?,?)",
                            (project, batch, item, group["id"], asset_id))
        return group

    @staticmethod
    def task_name(document):
        settings = document.get("settings", {})
        titles = [(module.get("title", "").strip() or "未命名模块")
                  if module.get("enabled") and module.get("text", "").strip() else ""
                  for module in document.get("prompts", [])]
        if settings.get("condition") and settings.get("includeComments") and any(
                item.get("comment", "").strip() for group in document.get("groups", []) for item in group["items"]):
            titles.insert(settings.get("referencePosition", len(titles)), "参考图说明")
        return "+".join(filter(None, titles))

    @staticmethod
    def queued_progress(document):
        return json.dumps({"message": "等待生成", "completed": 0, "total": document["settings"]["count"],
                           "queueName": Workspace.task_name(document)}, ensure_ascii=False)

    def add_job(self, job, snapshot):
        with self.db:
            self.db.execute("INSERT INTO jobs (id,project,created,state,progress,results,snapshot) VALUES (?,?,?,?,?,?,?)",
                            (job["id"], job["project_id"], time.time(), "queued",
                             self.queued_progress(snapshot["document"]), "[]", json.dumps(snapshot, ensure_ascii=False)))

    def edit_queued_job(self, job, snapshot):
        with self.db:
            updated = self.db.execute(
                "UPDATE jobs SET snapshot=?, progress=? WHERE project=? AND id=? AND state='queued'",
                (json.dumps(snapshot, ensure_ascii=False), self.queued_progress(snapshot["document"]),
                 job["project_id"], job["id"]))
        return updated.rowcount == 1

    def update_job(self, key, state, progress, results=None, *, progress_only=False):
        with self.db:
            # Only the first transition out of the queue can have undo data.
            # Do not touch the snapshot on sampling progress updates.
            if not progress_only and state != "queued":
                self.db.execute("""UPDATE jobs SET snapshot=json_remove(snapshot,'$._promptEdits')
                                WHERE id=? AND state='queued' AND json_type(snapshot,'$._promptEdits') IS NOT NULL""",
                                (key,))
            self.db.execute("UPDATE jobs SET state=?, progress=?, results=COALESCE(?, results) WHERE id=?",
                            (state, json.dumps(progress, ensure_ascii=False), json.dumps(results) if results is not None else None, key))

    def jobs(self, project, limit=-1, *, board_ids=None):
        restrict, params = "", ()
        if board_ids is not None:
            # A long-reordered running job can be older than recent history.
            # Read known live IDs plus the latest terminal row, not a date cut-off.
            latest = self.db.execute(
                "SELECT id FROM jobs WHERE project=? AND state NOT IN ('queued','running','stopping') "
                "ORDER BY created DESC LIMIT 1", (project,)).fetchone()
            params = (*board_ids, latest["id"]) if latest else tuple(board_ids)
            if not params:
                return []
            restrict = " AND id IN (" + ",".join("?" for _ in params) + ")"
        rows = self.db.execute(
            "SELECT id,project,created,state,progress,results,name,tags,"
            "CASE WHEN state IN ('queued','running','stopping') THEN json_extract(snapshot,'$.inputIds') END AS inputIds,"
            "json_extract(snapshot, '$.document.settings.model') AS model FROM jobs WHERE project=?" + restrict +
            " ORDER BY created DESC LIMIT ?", (project, *params, limit))
        return [self.decode_job(row) for row in rows]

    def gallery_progress(self, ids, *, with_outputs=False):
        # At most one running job and 16 queued. Use the primary key instead
        # of scanning history or deserializing the submitted documents.
        if not ids:
            return []
        extra = ",created,name,tags,results,json_extract(snapshot,'$.document.settings.model') AS model" if with_outputs else ""
        rows = self.db.execute("""
            SELECT id,project,state,progress""" + extra + """ FROM jobs
            WHERE id IN (""" + ",".join("?" for _ in ids) + """)
            AND state IN ('queued','running','stopping')
            AND NOT EXISTS (SELECT 1 FROM preferences WHERE name='hidden:' || jobs.project)
            ORDER BY created DESC, id
        """, ids)
        return [self.decode_job(row) for row in rows]

    def versions(self, project, *, pending=False, changed=None):
        if changed is not None and not changed:
            return []
        subset = " AND id IN (" + ",".join("?" for _ in changed) + ")" if changed else ""
        rows = self.db.execute(
            "SELECT * FROM jobs WHERE project=? AND (state='complete' OR (state='cancelled' AND results!='[]') "
            "OR (? AND state IN ('queued','running','stopping')))" + subset + " ORDER BY created DESC",
            (project, pending, *(changed or ())))
        return [self.decode_job(row) for row in rows]

    def busy(self, project):
        return self.db.execute("SELECT 1 FROM jobs WHERE project=? AND state IN ('queued','running','stopping') LIMIT 1",
                               (project,)).fetchone() is not None

    def exists(self, project, version):
        if version is None:
            return self.db.execute("SELECT 1 FROM projects WHERE id=?", (project,)).fetchone() is not None
        return self.db.execute("SELECT 1 FROM jobs WHERE project=? AND id=?", (project, version)).fetchone() is not None

    def archived(self, archive_id):
        return self.db.execute("SELECT 1 FROM recycled_records WHERE id=?", (archive_id,)).fetchone() is not None

    def recycled(self, archive_id=None):
        query = "SELECT r.*,o.action FROM recycled_records r LEFT JOIN recycle_operations o ON r.id=o.id"
        if archive_id is None:
            rows = self.db.execute(query + " ORDER BY r.deleted DESC")
        else:
            rows = self.db.execute(query + " WHERE r.id=?", (archive_id,))
        for row in rows:
            yield {**dict(row), "records": json.loads(row["records"])}

    def recycle_plan(self, key):
        row = self.db.execute("SELECT plan FROM recycle_operations WHERE id=?", (key,)).fetchone()
        return json.loads(row["plan"]) if row else None

    def begin_recycle_operation(self, key, action, plan):
        with self.db:
            self.db.execute("INSERT INTO recycle_operations VALUES (?,?,?)", (key, action, json.dumps(plan)))

    def restore_operations(self):
        return self.db.execute("SELECT id FROM recycle_operations WHERE action='restore'").fetchall()

    def finish_recycle_operation(self, key, *, purge=False):
        with self.db:
            if purge:
                self.db.execute("DELETE FROM recycled_records WHERE id=?", (key,))
            self.db.execute("DELETE FROM recycle_operations WHERE id=?", (key,))

    def restore_records(self, row):
        project, records = row["project"], row["records"]
        with self.db:
            if "output" in records:
                restored = records["output"]
                job = self.job(project, row["version"])
                slots = indexed_results(job["results"])
                if restored["slot"] in slots:
                    raise FileExistsError("该图像位置已有内容。")
                slots[restored["slot"]] = restored
                self._save_slots(job, slots)
            elif "input" in records:
                if not self.exists(project, None):
                    raise ValueError("请先恢复所属项目。")
            elif row["version"] is None:
                record = records["project"]
                self.db.execute("INSERT INTO projects VALUES (?,?,?,?,?)",
                                (project, record["name"], record["updated"], record["revision"] + 1,
                                 json.dumps(record["document"], ensure_ascii=False)))
                self._insert_jobs(project, records["jobs"])
                self.db.executemany("INSERT INTO android_shares VALUES (?,?,?,?,?)",
                                    ((project, item["batch"], item["item"], item["group_id"], item["asset_id"])
                                     for item in records.get("androidShares", [])))
            else:
                if not self.exists(project, None):
                    raise ValueError("请先恢复所属项目。")
                self._insert_jobs(project, [records["job"]])
            if self.db.execute("DELETE FROM recycled_records WHERE id=?", (row["id"],)).rowcount != 1:
                raise KeyError(row["id"])

    def _archive(self, manifest):
        self.db.execute("INSERT INTO recycled_records (id,project,version,deleted,records) VALUES (?,?,?,?,?)",
                        (manifest["archiveId"], manifest["project"], manifest["version"], manifest["deleted"],
                         json.dumps(manifest["records"], ensure_ascii=False)))

    def delete_project(self, project, manifest):
        with self.db:
            self._archive(manifest)
            self.db.execute("DELETE FROM jobs WHERE project=?", (project,))
            self.db.execute("DELETE FROM android_shares WHERE project=?", (project,))
            self.db.execute("DELETE FROM projects WHERE id=?", (project,))

    def retained_asset_ids(self, project, deleted_version=None):
        retained = document_asset_ids(self.project(project)["document"])
        rows = self.db.execute("SELECT snapshot FROM jobs WHERE project=? AND id IS NOT ?", (project, deleted_version))
        for row in rows:
            retained.update(version_asset_ids(json.loads(row["snapshot"])))
        return retained

    def delete_version(self, project, version, manifest):
        with self.db:
            self._archive(manifest)
            self.db.execute("DELETE FROM jobs WHERE project=? AND id=?", (project, version))

    def _save_slots(self, job, slots):
        results = [slots[index] | {"slot": index} for index in sorted(slots)]
        updated = self.db.execute("UPDATE jobs SET results=? WHERE project=? AND id=? "
                                  "AND state NOT IN ('queued','running','stopping')",
                                  (json.dumps(results), job["project"], job["id"]))
        if updated.rowcount != 1:
            raise ValueError("任务已变化，请刷新后重试。")

    def delete_image(self, manifest):
        with self.db:
            self._archive(manifest)
            if "output" in manifest["records"]:
                job = self.job(manifest["project"], manifest["version"])
                slots = indexed_results(job["results"])
                output = manifest["records"]["output"]
                index = output["slot"]
                if (slots.pop(index) | {"slot": index}) != output:
                    raise ValueError("该图像已变化，请刷新后重试。")
                self._save_slots(job, slots)

    def image_in_use(self, project, asset):
        if asset in self.retained_asset_ids(project):
            return True
        rows = self.db.execute("SELECT records FROM recycled_records WHERE project=? AND version IS NOT NULL", (project,))
        for row in rows:
            job = json.loads(row["records"]).get("job")
            if job and asset in version_asset_ids(job["snapshot"]):
                return True
        return False

    @staticmethod
    def decode_job(row):
        job = dict(row)
        for key in ("progress", "results", "tags", "snapshot"):
            if key in job:
                job[key] = json.loads(job[key])
        if "_promptEdits" in job.get("snapshot", {}):
            job["_promptEdits"] = job["snapshot"].pop("_promptEdits")
        return job

    def job(self, project, key, *, status_only=False, results_only=False):
        fields = "id,state,progress" if status_only else "results" if results_only else "*"
        row = self.db.execute(f"SELECT {fields} FROM jobs WHERE project=? AND id=?", (project, identifier(key))).fetchone()
        if not row:
            raise KeyError(key)
        return self.decode_job(row)

    def name_version(self, project, job, data):
        name = text(data["name"], 80).strip()
        tags = list(dict.fromkeys(tag for tag in (text(value, 32).strip()
                                 for value in list_of(data["tags"], 16)) if tag))
        with self.db:
            cur = self.db.execute("UPDATE jobs SET name=?,tags=? WHERE id=? AND project=? "
                                  "AND (state='complete' OR (state='cancelled' AND results!='[]'))",
                                  (name, json.dumps(tags, ensure_ascii=False), identifier(job), project))
        if cur.rowcount != 1:
            raise KeyError(job)
        return self.job(project, job)

    def close(self):
        self.db.close()
