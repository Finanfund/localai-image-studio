import assert from "node:assert/strict";
import test from "node:test";
import {albumPreview, albumView, createAlbumIndex, mergeAlbumIndex} from "../workbench/src/albumIndex.js";

const projects = [{id: "p"}, {id: "q"}];
const input = (assetId, created, project = "p") => Object.freeze({
  kind: "input", project, assetId, created, url: project + "/" + assetId,
});
const output = (version, created, inputIds, extra = {}) => Object.freeze({
  kind: "output", project: "p", version, created, submitted: created, index: 0, inputIds,
  groupKey: inputIds.length ? "p:" + inputIds.join("") : "unmatched", url: version, ...extra,
});
const slot = (version, submitted, index, ids = []) => output(version, submitted, ids,
  {running: true, pending: true, index, url: undefined});

test("one shared initial read, conditional deltas only on a changed status token", async () => {
  const calls = [];
  const a = input("a", 1), b = input("b", 2);
  const cache = createAlbumIndex(async revision => {
    calls.push(revision);
    return revision ? {baseRevision: revision, revision: "3", changes: [b], removed: []}
      : {revision: "1", items: [a]};
  });
  await Promise.all([cache.load(), cache.load()]);
  await cache.load("1");
  const first = cache.getSnapshot().items;
  await cache.load("2");
  await cache.load("2");
  await cache.load("3");
  await cache.load();
  assert.deepEqual(calls, [null, "1"]);
  assert.deepEqual(cache.getSnapshot().items, [b, a]);
  assert.equal(cache.getSnapshot().items[1], first[0]);
  assert.equal(mergeAlbumIndex(cache.getSnapshot(), {revision: "3", unchanged: true}), cache.getSnapshot().items);
});

test("delta replaces slots, handles equal timestamps, removes deleted keys and keeps old identities", () => {
  const a = input("a", 5), b = input("b", 5), z = input("z", 6);
  const old = output("old", 1, []), pending = slot("j", 4, 1);
  const done = output("j", 5, [], {index: 1});
  const items = mergeAlbumIndex({revision: "x", items: [pending, z, a, old]},
    {baseRevision: "x", revision: "y", changes: [slot("k", 6, 2), done, b], removed: ["input:p:z"]});
  assert.deepEqual(items, [slot("k", 6, 2), done, b, a, old]);
  assert.equal(items.at(-1), old);
  assert.throws(() => mergeAlbumIndex({revision: "1", items}, {baseRevision: "2", changes: [], removed: []}));
});

test("local removals win over an in-flight reply and never permanently mask a restored URL", async () => {
  const a = input("a", 5), b = input("b", 4, "q"), v = output("v", 1, []);
  let resolve;
  const cache = createAlbumIndex(async revision => revision === "1" ? new Promise(done => {resolve = done;})
    : {revision: "1", items: [a, b, v]});
  await cache.load("1");
  const stale = cache.load("2");
  const removal = {project: "p", version: "v"};
  cache.remove(removal, a);
  resolve({revision: "2", items: [a, b, v]});
  await stale;
  assert.deepEqual(cache.getSnapshot().items, [b]);
  const fresh = cache.load("3");
  resolve({revision: "3", items: [a, b]});
  await fresh;
  cache.remove(removal, a);
  assert.deepEqual(cache.getSnapshot().items, [a, b]);
  cache.remove({project: "q"}, a);
  assert.deepEqual(cache.getSnapshot().items, [a]);
});

test("refresh failure retains data and older servers fall back to pages once", async () => {
  const photos = [input("a", 5)];
  const cache = createAlbumIndex(async revision => {
    if (revision) throw new Error("offline");
    return {items: photos, revision: "1"};
  });
  await cache.load();
  await cache.load("2");
  assert.equal(cache.getSnapshot().items, photos);
  assert.equal(cache.getSnapshot().error, "offline");
  let calls = 0;
  const old = createAlbumIndex(async () => {calls++; throw Object.assign(new Error(), {status: 404});});
  await old.load();
  await old.load();
  assert.equal(calls, 1);
  assert.equal(old.getSnapshot().paged, true);
});

test("flat views constrain projects, reverse V3 order and skip layout on unrelated deltas", () => {
  const a = input("a", 5), b = input("b", 4, "q");
  const items = [slot("x", 3, 2), slot("x", 3, 1), input("x", 100, "hidden"), a, b];
  const select = albumView("input", "", "asc", projects);
  const selected = select(items);
  assert.deepEqual(selected, [b, a]);
  assert.equal(select([slot("y", 7, 0), ...items]), selected);
  assert.deepEqual(albumView("all", "p", "desc", projects)(items), [items[0], items[1], a]);
  assert.deepEqual(albumView("output", "", "asc", projects)(items), [items[1], items[0]]);
  assert.deepEqual(albumView("all", "", "desc", [])(items), []);
});

test("latest promotes newer submissions over partial results, first uses earliest generated time", () => {
  const a = input("a", 1), b = input("b", 2), c = input("c", 3), solo = input("d", 15);
  const ab = ["a", "b"], ac = ["a", "c"];
  const partial = output("old", 50, ab, {submitted: 20, running: true});
  const items = [slot("new", 30, 2, ac), slot("new", 30, 1, ac), slot("old", 20, 1, ab), partial,
    solo, output("history", 10, ab), c, b, a];
  const latest = albumView("grouped", "", "latest", projects)(items);
  assert.deepEqual(latest.map(i => i.assetId ?? i.version + i.index),
    ["a", "c", "new2", "new1", "a", "b", "old1", "old0", "history0", "d"]);
  assert.deepEqual(latest.filter(i => i.groupStart).map(i => i.groupKey), ["p:ac", "p:ab", "p:d"]);
  assert.deepEqual(albumView("grouped", "", "first", projects)(items)
    .filter(i => i.groupStart).map(i => i.groupKey), ["p:ac", "p:d", "p:ab"]);
  assert.equal(a.groupKey, undefined);
});

test("text-only active submissions split only in latest, unmatched history stays last", () => {
  const items = [slot("v", 5, 2), output("v", 20, [], {running: true}), output("h", 100, []), input("a", 1)];
  const keys = sort => albumView("grouped", "", sort, projects)(items).map(i => i.groupKey);
  assert.deepEqual(keys("latest"), ["p:job:v", "p:job:v", "p:a", "unmatched"]);
  assert.deepEqual(keys("first"), ["p:a", "unmatched", "unmatched", "unmatched"]);
});

test("large preview window keeps selected occurrence at both edges and excludes unfilled slots", () => {
  const same = input("repeat", 1);
  assert.equal(albumPreview([same, slot("x", 10, 0), same], 2, true, true).index, 1);
  const items = [slot("x", 10, 0), ...Array.from({length: 10000}, (_, i) => input("a", i))];
  for (const i of [1, 5000, 10000]) {
    const preview = albumPreview(items, i, true, true);
    assert.ok(preview.items.length <= 4096);
    assert.equal(preview.items[preview.index], items[i]);
    assert.equal(preview.items.some(item => item.pending), false);
  }
  assert.equal(albumPreview(items, 5000, true, false).items.length, 10000);
  assert.deepEqual(albumPreview(items, 5000, false, true), {items: [items[5000]], index: 0});
});
