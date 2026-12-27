"""Audit counts, ordering, source references and the mobile export without opening an image."""
from contextlib import closing
import json
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from original_manifest import ro, ROOT
from publish_people import validate


def check(root=ROOT):
    with closing(ro(root/"people.sqlite")) as db:
        db.execute("pragma query_only=on")
        db.execute("attach database ? as src",((root/"sources.sqlite").as_uri()+"?mode=ro",))
        db.execute("begin")
        def value(query):
            return db.execute(query).fetchone()[0]

        population = value("select count(*) from src.sources")
        scanned = value("select count(*) from photos")
        errors = value("select count(*) from photos where status!='ok'")
        people = value("select count(distinct person_id) from faces")
        complete = value("select ready from run") and scanned == population
        out = dict(unique=population, scanned=scanned, errors=errors, ready=bool(complete), people=people)
        for side in ("cloud","phone"):
            n,ok,missing = db.execute("""
                select count(*),count(case when p.status='ok' then 1 end),count(case when s.hash is null then 1 end)
                from src.links l left join src.sources s on l.hash=s.hash
                left join photos p on l.hash=p.id where l.source=?""",(side,)).fetchone()
            if missing:
                raise ValueError("Bad photo association")
            out[side] = dict(links=n,processed=ok)
        # Completion order is not read order. Earlier high-resolution frames
        # could finish before a queued batch even though all reads are serial.
        out["media"], out["out_of_order_commits"] = db.execute("""
            select count(*),count(case when lcn<previous then 1 end)
            from (select s.lcn,lag(s.lcn) over(order by p.rowid) previous
            from photos p join src.sources s on p.id=s.hash where s.drive='media' and lcn>0)""").fetchone()
        out["media_pending_before_checkpoint"] = value("""
            select count(*) from src.sources where drive='media' and lcn>0 and hash not in (select id from photos)
            and lcn < (select max(lcn) from src.sources join photos on hash=id where drive='media' and lcn>0)""")
        if complete and out["media_pending_before_checkpoint"]:
            raise ValueError("Missing media records")
        if value("select count(*) from photos where lower(hex(sha256))!=id or id not in (select hash from src.sources)"):
            raise ValueError("Photo key mismatch")
        if (root/"people-v1.bin").is_file():
            out["published_counts"] = validate((root/"people-v1.bin").read_bytes())
        if complete:
            if value("pragma main.integrity_check") != "ok" or db.execute("pragma main.foreign_key_check").fetchone():
                raise ValueError("Database integrity error")
            if db.execute("""select person_id from faces where person_id is not null group by person_id
                            having count(*)!=count(distinct photo_id) or count(*)<3 limit 1""").fetchone():
                raise ValueError("Group integrity error")
            expected = tuple(db.execute("""select count(*) from src.links l join faces f on l.hash=f.photo_id
                where l.source=? and f.person_id is not null""",(side,)).fetchone()[0] for side in ("cloud","phone"))
            if out.get("published_counts") != expected:
                raise ValueError("Published map out of date")
            out.update(faces=value("select count(*) from faces"),
                       assigned=value("select count(person_id) from faces"),
                       with_faces=value("select count(distinct photo_id) from faces"),
                       effective_seconds=round(value("select elapsed from run"),1))
        return out


if __name__ == "__main__":
    from people_config import require_enabled
    require_enabled()
    print(json.dumps(check(),indent=2))
