"""Check only local metadata and aggregate statistics, never render a face."""
from contextlib import closing
import json
import sqlite3

from people_config import STATE, require_enabled


def require(condition, failure):
    if not condition:
        raise ValueError(failure)


def verify(state=STATE):
    folder = state / "people"
    uri = (folder / "people.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("pragma query_only=on")
        db.execute("pragma temp_store=memory")
        for name, filename in (("pack", "previews-ssd-v1.sqlite"), ("catalog", "index.sqlite")):
            db.execute("attach database ? as " + name, ((state / "cloud-drive" / filename).as_uri() + "?mode=ro",))
        def one(sql):
            return db.execute(sql).fetchone()[0]

        require(one("select ready from run") == 1, "Job has not finished")
        require(one("select revision from run") == one("select revision from catalog.album"), "Catalog changed")
        require(one("pragma main.quick_check") == "ok", "SQLite check failed")
        require(not db.execute("pragma main.foreign_key_check").fetchone(), "Invalid photo reference")
        for table, fields in (("photos", "id"), ("aliases", "id,target")):
            pack = "pack.previews" if table == "photos" else "pack.aliases"
            a = f"select {fields} from main.{table}"
            b = f"select {fields} from {pack}"
            require(not db.execute(a + " except " + b + " limit 1").fetchone(), "Extra ID")
            require(not db.execute(b + " except " + a + " limit 1").fetchone(), "Missing ID")
        require(not db.execute("""
            select id from main.aliases where target not in (select id from main.photos)
            limit 1""").fetchone(), "Dangling alias")
        require(not db.execute("""
            select f.id from faces f join main.photos p on p.id=f.photo_id
            where p.status!='ok' or f.x1<0 or f.y1<0 or f.x1>=f.x2 or f.y1>=f.y2
            or f.x2>p.width or f.y2>p.height or length(f.embedding)!=2048 or f.score not between 0.5 and 1
            limit 1""").fetchone(), "Invalid face record")
        require(not db.execute("""
            select person_id from faces where person_id is not null group by person_id
            having count(*)<3 or count(*)!=count(distinct photo_id) limit 1""").fetchone(),
            "Invalid group")
        people, assigned = db.execute("select count(*),coalesce(sum(photos),0) from people").fetchone()
        faces = one("select count(*) from faces")
        require(assigned == one("select count(person_id) from faces"), "Inconsistent assignments")
        summary = dict(photos=one("select count(*) from main.photos"),
                       aliases=one("select count(*) from main.aliases"),
                       bad=one("select count(*) from main.photos where status!='ok'"),
                       with_faces=one("select count(distinct photo_id) from faces"),
                       faces=faces, people=people, assigned=assigned, unassigned=faces-assigned,
                       grouped_photos=one("select count(distinct photo_id) from faces where person_id is not null"),
                       seconds=round(one("select elapsed from run"), 1))
    summary["database_bytes"] = (folder / "people.sqlite").stat().st_size
    summary["folder_bytes"] = sum(p.stat().st_size for p in folder.rglob("*") if p.is_file())
    require(summary["folder_bytes"] < 10_000_000_000, "Storage budget exceeded")
    return summary


if __name__ == "__main__":
    require_enabled()
    print(json.dumps(verify(), indent=2))
