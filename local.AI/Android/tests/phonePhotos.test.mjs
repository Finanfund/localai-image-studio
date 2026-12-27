import test from "node:test";
import assert from "node:assert/strict";
import {applyDeviceBatch, phonePhotos, phoneOriginal, readPhoneCatalog} from "../workbench/src/phonePhotos.js";
import {cloudPhotos, cloudPreview} from "../workbench/src/cloudPhotos.js";
import {cloudOrder, filterCloud, sectionProvider} from "../workbench/src/cloudTimeline.js";
import {appendPhotos} from "../workbench/src/albumGroups.js";

const id = n => n.toString(16).padStart(32, "0");
const record = n => ({id: id(n), name: "Fixture" + n + ".HEIC", size: 4,
  width: 3024, height: 4032, created: new Date(2026, 11, 24 - n, 12).getTime()/1000, camera: null});
const page = {access: "full", revision: "fixture", items: [1,2,3,4].map(record)};

test("offline cities intersect device and date filters, preserving an unlocated group", () => {
  const {items} = phonePhotos({...page, items: page.items.map((row, i) =>
    ({...row, camera: i % 2 ? "B" : "A", place: ["West", null, "East", "East"][i]}))});
  const result = filterCloud(items, ["A"], "2026-12", ["East"]);
  assert.deepEqual(result.items.map(item=>item.id), [id(3)]);
  assert.equal(result.placeCounts.get("West"),1);
  assert.equal(result.cameraCounts.get("B"),1);
  const groups = sectionProvider(cloudOrder(items, "place", "newest"), "place", "auto")(4);
  assert.deepEqual(groups.map(x=>x.title),["East","West","地点未知"]);
});

test("a restarting media provider can recover without retrying a permission or a missing photo", async () => {
  const signal = new AbortController().signal;
  let attempts = 0;
  const recover = () => {
    if (++attempts <= 2) throw Object.assign(new Error("media service"), {status:503});
    return page;
  };
  assert.equal(await readPhoneCatalog(recover, signal, [0,0]), page);
  assert.equal(attempts, 3);
  for (const status of [403,404,409,503]) {
    let calls = 0;
    await assert.rejects(readPhoneCatalog(() => {
      calls++;
      throw Object.assign(new Error("offline"), {status});
    }, signal, [0,0]));
    assert.equal(calls, status === 503 ? 3 : 1);
  }
});

test("leaving the phone grid cancels a delayed retry immediately", async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = readPhoneCatalog(() => {calls++;throw new TypeError("closed")}, controller.signal);
  controller.abort();
  await assert.rejects(result, {name:"AbortError"});
  assert.equal(calls,1);
});

test("only authorized phone rows, never arbitrary paths or previous grants", () => {
  const first = phonePhotos({...page, items: [{...record(1), url:"/api/projects/not-valid", thumb:"content://other"}]});
  assert.equal(first.items[0].thumb, "/_android/phone/" + id(1) + "/thumb");
  assert.equal(first.items[0].date, "2026-12-23");
  assert.equal(phonePhotos({access:"full", revision:page.revision, unchanged:true}, first), first);
  assert.throws(() => phonePhotos({access:"limited", revision:page.revision, unchanged:true}, first));
  assert.throws(() => phonePhotos({...page, items:[{...record(1),id:"../file"}]}));
  assert.equal(phonePhotos({...page, access:"none"}, first).items.length, 0);
  assert.equal(phonePhotos({...page, access:"limited", items:[]}, first).items.length, 0);
});

test("date and three devices share ordering while delayed models never lose or duplicate photos", () => {
  const first = phonePhotos(page);
  const half = applyDeviceBatch(first, new Map([[id(1),"Xiaomi"],[id(2),"Samsung"]]), 2);
  assert.equal(half.remaining, 2);
  assert.equal(half.items[3], first.items[3]);
  assert.throws(() => applyDeviceBatch(half, new Map([[id(3),"Sony"]]), 2));
  assert.throws(() => applyDeviceBatch(half, new Map([[id(8),"Sony"]]), 3));
  const done = applyDeviceBatch(half, new Map([[id(3),"Xiaomi"],[id(4),"Apple"]]), 4);
  assert.equal(done.remaining, 0);
  assert.equal(done.timeline, first.items);
  assert.equal(done.items[done.timeline[3].phoneIndex].camera, "Apple");
  const sorted = cloudOrder(done.items, "camera","newest");
  const groups = sectionProvider(sorted,"camera","auto")(6);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map(v=>v.count),[2,1,1]);
  assert.equal(filterCloud(done.items,["Xiaomi"],"2026-12-21").items[0].id, id(3));
  assert.equal(cloudPreview(done.items,2,true,true).items[2].id,id(3));
  const unknown = phonePhotos({...page,items:[{...record(1),camera:"",created:0}]});
  assert.equal(unknown.items[0].camera,"未知设备");
  assert.equal(unknown.items[0].date,"");
});

test("cloud and phone items with the same opaque string retain user selection order", () => {
  const local = phonePhotos(page).items;
  const cloud = cloudPhotos(page).items;
  const selected = appendPhotos([local[2],cloud[2]], [local[2],local[0],cloud[2]]);
  assert.deepEqual(selected, [local[2],cloud[2],local[0]]);
});

test("read only the specifically chosen local original with a checked MIME type and byte count", async t => {
  const local = phonePhotos(page).items[2];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    calls.push({path,options});
    return new Response("HEIC", {headers: {"Content-Type":"image/heic"}});
  });
  await assert.rejects(phoneOriginal({...local,url:"https://example.invalid/leak"}));
  assert.equal(calls.length,0);
  const file = await phoneOriginal(local);
  assert.equal(calls.length,1);
  assert.equal(calls[0].path, "/_android/phone/" + local.id + "/image");
  assert.equal(calls[0].options.headers["X-LocalAI-Android-Action"], "phone-original");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(file.name,local.name);
  assert.equal(file.type,"image/heic");
  assert.equal(await file.text(),"HEIC");
  await assert.rejects(phoneOriginal({...local,size:5}));
});
