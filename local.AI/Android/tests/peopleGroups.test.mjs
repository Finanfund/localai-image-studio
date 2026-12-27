import test from "node:test";
import assert from "node:assert/strict";
import {avatarCrop, groupPeople, orderPeople, peopleAnchor, peopleOffset, peopleWindow} from "../workbench/src/peopleGroups.js";
import {cloudCollection, cloudOrder, filterCloud} from "../workbench/src/cloudTimeline.js";
import {cloudPreview} from "../workbench/src/cloudPhotos.js";
import {appendPhotos} from "../workbench/src/albumGroups.js";
import {applyDeviceBatch, phonePhotos} from "../workbench/src/phonePhotos.js";

const id = n => n.toString(16).padStart(32, "0");
const photo = (n, camera, date) => ({id: id(n), kind: "cloud", url: "/" + n, thumb: "/" + n + "/thumb", camera, date});
const a = photo(1, "A", "2026-06-15"), b = photo(2, "B", "2026-05-29"), c = photo(3, "A", "2025-05-21");
const face = person => [person, .1, .2, .3, .6, .9];
const index = {revision: "v1", items: {
  [a.id]: [face(3), face(5), face(5)],
  [b.id]: [[5, .1, .1, .8, .8, .98], face(2)],
  [c.id]: [face(5)],
  [id(4)]: [face(999)],
}};
const group = (rows, page = index) => groupPeople(rows, page, new AbortController().signal);

test("ordering people by their timeline keeps the frequency order intact and unknown dates last", async () => {
  const {list} = await group([{...a,created: 10}, {...b,created: 20}, {...c,created: 5}]);
  assert.deepEqual(orderPeople(list, "latest").map(g => g.id), [5, 2, 3]);
  assert.deepEqual(orderPeople(list, "first").map(g => g.id), [5, 3, 2]);
  assert.deepEqual(list.map(g => g.id), [5, 2, 3]);
  const missing = await group([{...a,created: 10}, {...b,created: 0}, {...c,created: 5}]);
  assert.equal(orderPeople(missing.list, "latest").at(-1).id, 2);
  assert.equal(orderPeople(missing.list, "first").at(-1).id, 2);
});

test("frequency counts photos once, breaks ties by ID and picks a large confident face", async () => {
  const result = await group([a, b, c]);
  assert.deepEqual(result.list.map(g => [g.id, g.photos.length]), [[5, 3], [2, 1], [3, 1]]);
  assert.equal(result.groups.get(5).cover, b);
  assert.deepEqual(result.groups.get(5).photos, [a, b, c]);
  assert.equal(result.groups.has(999), false);
});

test("disconnected drives and merged copies cannot provide stale covers or preview rows", async () => {
  const copy = {...b, duplicateOf: a.id};
  const reduced = await group(cloudCollection([a, copy, c], true));
  assert.equal(reduced.groups.get(5).cover, a);
  assert.equal(reduced.groups.has(2), false);
  const detached = await group([c]);
  assert.equal(detached.groups.get(5).cover, c);
  assert.deepEqual(detached.list.map(g => g.id), [5]);
});

test("list and detail filters, preview order and cross-album multi-selection agree", async () => {
  const rows = [a, b, c];
  const list = await group(filterCloud(rows, ["A"], "2026").items);
  assert.equal(list.groups.get(5).cover, a);
  const all = await group(rows);
  const narrowed = filterCloud(all.groups.get(5).photos, ["A"], "");
  const items = cloudOrder(narrowed.items, "time", "oldest");
  assert.deepEqual(items, [c, a]);
  assert.deepEqual(cloudPreview(items, 1, true, true).items, [c, a]);
  assert.deepEqual(appendPhotos([a, b], items), [a, b, c]);
  assert.equal(narrowed.cameraCounts.get("B"), 1);
});

test("phone access and live camera updates use only the current phone handles", async () => {
  const item = (n, place) => ({id: id(n), name: n + ".jpg", place, created: 1700000000 - n, size: 1024});
  const full = phonePhotos({access:"full", revision:"full", items:[item(1, "North"), item(2, "South")]});
  const limited = phonePhotos({access:"limited", revision:"limited", items:[item(1, "North")]}, full);
  const album = await group(limited.timeline);
  assert.equal(album.groups.get(5).cover, limited.items[0]);
  assert.equal(album.groups.has(2), false);
  const updated = applyDeviceBatch(limited, new Map([[id(1), "Camera A"]]), 1);
  const rows = album.groups.get(5).photos.map(photo => updated.items[photo.phoneIndex]);
  assert.deepEqual(filterCloud(rows, ["Camera A"], "", ["North"]).items, updated.items);
  assert.deepEqual((await group(phonePhotos({access:"none"}, limited).items)).list, []);
});

test("empty, corrupt and aborted reads never create a person from invalid data", async () => {
  assert.deepEqual((await group([a], {revision:"", items:{}})).list, []);
  const broken = [null, [], [1, 0, 0, 0, 1, 1], [2, -.1, 0, 1, 1, 1], [3, 0, 0, 1, 1, NaN], face(-1)];
  assert.deepEqual((await group([a], {revision:"r", items:{[a.id]: broken}})).list, []);
  await assert.rejects(group([a], {items:[]}), /索引/);
  await assert.rejects(groupPeople([a], index, AbortSignal.abort()), {name:"AbortError"});
});

test("the oriented thumbnail covers the circle without distortion, even at the edges", () => {
  for (const [w, h] of [[300, 400], [400, 300], [240, 240]]) {
    for (const box of [[1,.4,.4,.6,.6], [1,0,.91,.08,1], [1,.99,0,1,.01]]) {
      const {width, height, left, top} = avatarCrop(box, w, h);
      const [x, y, dx, dy] = [left, top, width, height].map(parseFloat);
      assert.ok(x <= 0 && y <= 0 && x + dx >= 99.99 && y + dy >= 99.99);
      assert.ok(Math.abs(dx / dy - w / h) < .00001);
      if (box[1] === .4) assert.ok(Math.abs(x + dx / 2 - 50) < .01 && Math.abs(y + dy / 2 - 50) < .01);
    }
  }
});

test("phone and tablet virtual windows stay bounded across long jumps and partially filled rows", () => {
  for (const width of [300, 400, 753, 1181]) {
    const first = peopleWindow(50003, width, 0, 720);
    assert.equal(first.start, 0);
    assert.ok(first.end < 70);
    const last = peopleWindow(50003, width, first.height - 720, first.height);
    assert.equal(last.end, 50003);
    assert.ok(last.start > 49930);
    assert.equal(last.start % last.columns, 0);
    const middle = peopleWindow(50003, width, first.pitch * 11, first.pitch * 12 - 1);
    assert.equal(middle.end - middle.start, first.columns);
  }
});

test("tablet portrait, landscape and split-screen reflow keep the same person visible", () => {
  for (const scale of [.8, .9, 1, 1.2]) {
    const count = 3507;
    const portrait = peopleWindow(count, 753 / scale, 0, 1181 / scale);
    const top = 46.375 * portrait.pitch;
    const anchor = peopleAnchor(portrait, top);
    for (const [width,height] of [[1181,753],[589,753],[320,753],[753,1181]]) {
      const next = peopleWindow(count, width / scale, 0, height / scale);
      const y = peopleOffset(anchor, next, count);
      const visible = peopleWindow(count, width / scale, y, y + height / scale);
      assert.ok(visible.start <= anchor.index && anchor.index < visible.end);
      assert.ok(Math.abs(peopleAnchor(next,y).fraction - .375) < 1e-8);
    }
    assert.equal(peopleOffset(anchor, portrait, count), top);
    assert.equal(peopleOffset(anchor, portrait, 0), 0);
    assert.ok(peopleOffset(anchor, portrait, 3) < portrait.pitch);
  }
});
