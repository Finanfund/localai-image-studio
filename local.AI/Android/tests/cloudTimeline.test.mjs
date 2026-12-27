import test from "node:test";
import assert from "node:assert/strict";
import {cloudPhotos} from "../workbench/src/cloudPhotos.js";
import {cloudCollection, filterCloud, cloudOrder, sectionProvider} from "../workbench/src/cloudTimeline.js";
import {albumLayout} from "../workbench/src/albumLayout.js";
const id = n => n.toString(16).padStart(32, "0");
const photo = (n, date, camera, duplicateOf) => ({
  id:id(n), name:"IMG" + n + ".jpg", width:1200, height:900, created:1702022300 - n, size:100 + n, date, camera, duplicateOf,
});
const {items} = cloudPhotos({revision:"r", items:[
  photo(1,"2026-12-08","Sony"), photo(2,"2026-12-08","Canon"), photo(3,"2026-12-07","Sony"),
  photo(4,"2026-11-02","Canon"), photo(5,"2025-11-10","Sony"), photo(6,"",""),
  photo(7,"2026-12-08","Sony",id(1)),
]});
const unique = cloudCollection(items, true);
test("only confirmed duplicate paths collapse, and every file remains available", () => {
  assert.equal(unique.length, 6);
  assert.equal(cloudCollection(items,false).length, 7);
  assert.equal(cloudCollection([items.at(-1)],true).length,1);
  assert.ok(unique[0].previewUrl.endsWith("/preview"));
  assert.ok(unique[0].downloadUrl.endsWith("/image"));
});
test("year, month, day, unknown, multi-camera and intersecting facet counts", () => {
  const result = filterCloud(unique, ["Sony"], "2026-12");
  assert.deepEqual(result.items, [items[0],items[2]]);
  assert.equal(result.cameraCounts.get("Canon"),1);
  assert.equal(result.periods.get("2025"),1);
  assert.equal(filterCloud(unique, ["Sony","Canon"], "2026-12-08").items.length,2);
  assert.equal(filterCloud(unique, [], "?").items[0],items[5]);
  assert.equal(filterCloud(unique, [""], "2026").items.length,0);
});
test("pinch only changes heading boundaries and keeps unknown dates at the end", () => {
  for (const sort of ["newest", "oldest"]) {
    const ordered = cloudOrder(unique,"time",sort);
    assert.equal(ordered.at(-1).date,"");
    const levels = sectionProvider(ordered, "time", "auto");
    assert.equal(levels(2).length,5);
    assert.equal(levels(4).length,4);
    assert.equal(levels(8).length,3);
    assert.equal(levels(4), levels(6));
    for (let n=2; n<=8; n++) {
      const layout = albumLayout(ordered,n,380,levels(n));
      assert.equal(layout.tiles.length,6);
      assert.ok(layout.tiles.every(t=>t.height>0));
      assert.equal(levels(n).reduce((s,g)=>s+g.count,0),6);
    }
  }
});
test("camera order is independent of sort within groups, explicit levels survive density changes", () => {
  const ordered = cloudOrder(unique,"camera","largest");
  assert.deepEqual(ordered.map(i=>i.id),[5,3,1,4,2,6].map(id));
  assert.deepEqual(sectionProvider(ordered,"camera","auto")(8).map(x=>x.start),[0,3,5]);
  assert.equal(sectionProvider(ordered,"all","auto"),undefined);
  const fixed=sectionProvider(unique,"time","year");
  assert.equal(fixed(2),fixed(8));
});
