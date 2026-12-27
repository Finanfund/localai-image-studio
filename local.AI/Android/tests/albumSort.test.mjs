import assert from "node:assert/strict";
import test from "node:test";
import {
  albumItemKey, albumSort, galleryVersions, groupArchivePhotos, groupRefreshKey,
  joinAlbumPages, mergeRecentOutputs, newestOutputs, orderArchivePhotos,
} from "../workbench/src/albumGroups.js";

const photo = (version, created, extra) => Object.freeze({
  kind: "output", project: "p", version, created, index: 0, ...extra,
});

test("restore only supported orders for this filter", () => {
  for (const kind of ["all", "input", "output"]) {
    assert.equal(albumSort(kind), "desc");
    assert.equal(albumSort(kind, "first"), "desc");
    assert.equal(albumSort(kind, "asc"), "asc");
  }
  assert.equal(albumSort("grouped", "asc"), "latest");
  assert.equal(albumSort("grouped", "first"), "first");
});

test("ascending updates do not jump over unloaded pages or include another project", () => {
  const one = photo("a", 1), two = photo("b", 2), three = photo("c", 3);
  const items = Object.freeze([one, two]);
  const recent = Object.freeze([photo("d", 4, {project: "q"}), three, two]);
  const state = {project: "p", sort: "asc", items};
  assert.equal(mergeRecentOutputs({...state, next: "more"}, recent, []), items);
  assert.deepEqual(mergeRecentOutputs(state, recent, []), [one, two, three]);
  assert.deepEqual(mergeRecentOutputs({...state, sort: "desc", items: [two, one]}, recent, []), [three, two, one]);
});

test("pending slot order follows the selected direction and identity survives completion", () => {
  const old = photo("a", 1), done = photo("z", 4);
  const first = photo("z", 2, {running: true, pending: true});
  const second = photo("z", 2, {running: true, pending: true, index: 1});
  for (const sort of ["asc", "desc"]) {
    const state = {sort, items: [old]};
    const items = mergeRecentOutputs(state, [second, first], ["z"]);
    assert.deepEqual(items, sort === "asc" ? [old, first, second] : [second, first, old]);
    const finished = mergeRecentOutputs({...state, items}, [done], []);
    assert.deepEqual(finished.map(i => i.created), sort === "asc" ? [1, 4] : [4, 1]);
    assert.ok(finished.every(i => !i.pending && !i.running));
  }
});

test("pending slots stay at the newest end as partial results arrive", () => {
  const prior = photo("saved", 20);
  const first = photo("r", 13, {running: true, index: 0});
  const other = photo("s", 14, {running: true, index: 0});
  const last = photo("r", 14, {running: true, index: 3});
  const tied = photo("r", 14, {running: true, index: 2});
  const pending = photo("r", 10, {running: true, pending: true, index: 1});
  const another = photo("s", 11, {running: true, pending: true, index: 1});
  const page = [first, pending, another, tied, last, other];
  const active = ["r", "s"];
  const desc = mergeRecentOutputs({items: [prior], sort: "desc"}, page, active);
  assert.deepEqual(desc, [another, pending, other, last, tied, first, prior]);
  assert.equal(mergeRecentOutputs({items: desc, sort: "desc"}, page, active), desc);
  const asc = mergeRecentOutputs({items: [prior], sort: "asc"}, page, active);
  assert.deepEqual(asc, [prior, first, tied, last, other, pending, another]);
  const generated = photo("r", 15, {running: true, index: 1, url: "/result/1"});
  const next = mergeRecentOutputs({items: desc, sort: "desc"}, [generated], active);
  assert.equal(next[0], another);
  assert.equal(next[1].url, generated.url);
  assert.equal(albumItemKey(next[1]), albumItemKey(pending));
  assert.deepEqual(next.slice(2), [other, last, tied, first, prior]);
});

test("project covers and version strips use actual generation times while preserving source identities", () => {
  const inputs = Object.freeze([{id: "b"}, {id: "a"}]);
  const old = Object.freeze({index: 2, generatedAt: 20, url: "/old"});
  const latest = Object.freeze({index: 0, generatedAt: 40, url: "/new", deleteUrl: "/new"});
  const tied = Object.freeze({index: 5, generatedAt: 20, url: "/tie"});
  const outputs = Object.freeze([latest, old, tied]);
  const version = Object.freeze({created: 1, inputs, outputs});
  const older = {created: 2, outputs: [{index: 0, generatedAt: 30}]};
  const versions = galleryVersions(Object.freeze([older, version]));
  assert.equal(versions[0].inputs, inputs);
  assert.deepEqual(versions[0].outputs, [latest, tied, old]);
  assert.equal(versions[0].outputs[0], latest);
  assert.deepEqual(newestOutputs([{index: 1}, {index: 4}]), [{index: 4}, {index: 1}]);
  assert.deepEqual(newestOutputs([{url: "first"}, {url: "last"}]), [{url: "last"}, {url: "first"}]);
});

test("recycle groups ignore deletion and submission order and preserve submitted input order", () => {
  const a = {kind: "input", project: "p", assetId: "a", created: 50, url: "a"};
  const b = {...a, assetId: "b", url: "b"};
  const shared = {inputIds: ["b", "a"], archived: true};
  const old = photo("x", 10, {...shared, submitted: 9, url: "old"});
  const mid = photo("y", 20, {inputIds: ["a"], submitted: 8, url: "mid"});
  const latest = photo("z", 30, {...shared, submitted: 1, url: "latest"});
  const photos = Object.freeze([mid, a, old, b, latest]);
  assert.deepEqual(orderArchivePhotos(photos), [latest, a, mid, b, old]);
  const groups = groupArchivePhotos(photos);
  assert.deepEqual(groups.map(item => item.url), ["b", "a", "latest", "old", "a", "mid"]);
  assert.deepEqual(groups.filter(item => item.groupStart).map(item => item.url), ["b", "a"]);
  assert.equal(albumItemKey(groups[2]), latest.url);
});

test("group refresh follows slot changes, and shared input occurrences survive pagination", () => {
  const first = {kind: "input", project: "p", assetId: "a", groupKey: "p:ab", groupStart: true, inputIds: ["a", "b"]};
  const second = {...first, groupKey: "p:ac", inputIds: ["a", "c"]};
  assert.deepEqual(joinAlbumPages([first], [first, second], true, null), [first, second]);
  const pending = photo("r", 2, {running: true, pending: true});
  const key = groupRefreshKey([pending], ["r"], "p");
  assert.equal(groupRefreshKey([{...pending}], ["r"], "p"), key);
  assert.notEqual(groupRefreshKey([{...pending, pending: false}], ["r"], "p"), key);
});
