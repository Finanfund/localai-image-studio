import test from "node:test";
import assert from "node:assert/strict";
import {cloudPhotos, cloudPreview, sortCloudPhotos} from "../workbench/src/cloudPhotos.js";
import {createCloudThumbnails, unpackCloudThumbnails} from "../workbench/src/cloudThumbnails.js";
import {previewSource, previewThumbnails} from "../workbench/src/previewSource.js";

const id = n => n.toString(16).padStart(32, "0");
const photo = n => ({id: id(n), name: "DSC" + n + ".JPG", created: 1000 - n,
  width: 1600, height: 2400, size: n * 100, url: "/private/file"});
const path = n => "/api/cloud/" + id(n) + "/thumb";

test("the client uses only opaque IDs, never a filename or server-provided path", () => {
  const first = cloudPhotos({revision: "v1", items: [photo(3)]});
  assert.equal(first.items[0].thumb, path(3));
  assert.equal(first.items[0].url, "/api/cloud/" + id(3) + "/image");
  assert.equal(first.items[0].deleteUrl, undefined);
  assert.equal(cloudPhotos({revision: "v1", unchanged: true}, first), first);
  assert.throws(() => cloudPhotos({revision: "v2", unchanged: true}, first));
  assert.throws(() => cloudPhotos({revision: "1", items: [{...photo(1), id: "../file"}]}));
});

test("numeric camera filenames, file sizes and dates sort independently of selection order", () => {
  const records = [photo(2), photo(7), photo(10)];
  records[0].size = 850;
  records[2].name = records[1].name;
  const items = Object.freeze(cloudPhotos({revision: "v", items: records}).items);
  const order = sort => sortCloudPhotos(items, sort).map(item => parseInt(item.id, 16));
  assert.deepEqual(order("oldest"), [10, 7, 2]);
  assert.deepEqual(order("name"), [2, 7, 10]);
  assert.deepEqual(order("nameDesc"), [7, 10, 2]);
  assert.deepEqual(order("smallest"), [7, 2, 10]);
  assert.deepEqual(order("largest"), [10, 2, 7]);
  assert.equal(sortCloudPhotos(items, "newest"), items);
  assert.deepEqual(sortCloudPhotos([photo(10), photo(2)], "name").map(p => p.id), [id(2), id(10)]);
});

test("compact native album retains all 3327 items, and larger windows retain the tapped photo", () => {
  for (const length of [1, 3327, 4096, 4097, 20000]) {
    const items = Array.from({length}, (_, i) => i);
    for (const selected of [0, Math.floor(length / 2), length - 1]) {
      const album = cloudPreview(items, selected, true, true);
      assert.equal(album.items.length, Math.min(4096, length));
      assert.equal(album.items[album.index], selected);
      assert.equal(cloudPreview(items, selected, true, false).items, items);
      assert.deepEqual(cloudPreview(items, selected, false, true).items, [selected]);
    }
  }
});

test("ordered WebP frames reject truncation and invalid lengths", () => {
  const bytes = new Uint8Array([0,0,0,12,82,73,70,70,4,0,0,0,87,69,66,80,0,0,0,0]);
  const [entry, missing] = unpackCloudThumbnails(bytes.buffer, 2);
  assert.deepEqual(entry, bytes.slice(4, 16));
  assert.equal(missing, null);
  assert.throws(() => unpackCloudThumbnails(bytes.buffer, 1));
  assert.throws(() => unpackCloudThumbnails(bytes.buffer, 3));
  assert.throws(() => unpackCloudThumbnails(bytes.slice(0, 15).buffer, 1));
  bytes[3] = 11;
  assert.throws(() => unpackCloudThumbnails(bytes.buffer, 2));
  bytes[3] = 12;
  bytes[12] = 90;
  assert.throws(() => unpackCloudThumbnails(bytes.buffer, 2));
  bytes.set([255,216,255], 4);
  bytes.set([255,217], 14);
  assert.deepEqual(unpackCloudThumbnails(bytes.buffer, 2)[0], bytes.slice(4, 16));
  bytes[15] = 218;
  assert.throws(() => unpackCloudThumbnails(bytes.buffer, 2));
});

test("dense jump prioritizes visible work, joins duplicates, drops stale rows and respects teardown", async () => {
  const reads = [], shown = [], release = [];
  const queue = createCloudThumbnails(ids => {
    reads.push(ids);
    return new Promise(resolve => release.push(() => resolve(ids)));
  }, (image, bytes) => shown.push([image.i, bytes]));
  const tick = () => new Promise(done => setImmediate(done));
  const images = Array.from({length: 201}, (_, i) => ({i, dataset: {}, isConnected: true}));
  images.forEach((image, i) => queue.enqueue(image, path(i), i >= 160 ? "high" : "auto"));
  queue.enqueue(images[200], path(200), "high");
  await tick();
  assert.equal(reads.length, 3);
  assert.equal(reads[0][0], id(160));
  for (const image of images.slice(100, 160)) image.isConnected = false;
  release.splice(0).forEach(done => done());
  await tick();
  assert.equal(shown.length, 96);
  assert.equal(new Set(reads.flat()).size, 141);
  assert.ok(reads.every(batch => batch.length <= 32));
  queue.clear();
  release.splice(0).forEach(done => done());
  await tick();
  assert.equal(shown.length, 96);
});

test("blob thumbnails still return to the camera photo with the matching ID", t => {
  const img = {dataset: {cloudThumb: path(5)}, getAttribute: () => "blob:test", closest: () => null,
    getBoundingClientRect: () => ({left: 72, right: 132, top: 110, bottom: 150, width: 60, height: 40})};
  const env = {innerWidth: 400, innerHeight: 800, getComputedStyle: () => ({visibility: "visible", objectFit: "cover"}),
    document: {querySelector: () => null, querySelectorAll: () => [img]}};
  for (const [key, value] of Object.entries(env)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  }
  const byThumb = previewThumbnails();
  assert.equal(previewSource({kind: "cloud", thumb: path(5)}, null, byThumb).left, 72);
  assert.equal(previewSource({kind: "cloud", thumb: path(6)}, null, byThumb), null);
});

test("offline rows wait for a route and retry only still-missing images", async () => {
  let ready = false;
  const shown = [], calls = [];
  const queue = createCloudThumbnails(async ids => {
    calls.push(ids);
    if (!ready) throw Object.assign(new Error(), {unsent: true});
    return ids;
  }, (_, frame) => shown.push(frame));
  const images = [0, 1].map(() => ({dataset: {}, isConnected: true, complete: true, naturalWidth: 0}));
  images.forEach((image, i) => queue.enqueue(image, path(i), "high"));
  await new Promise(done => setImmediate(done));
  assert.deepEqual(shown, []);
  images[0].naturalWidth = 240;
  ready = true;
  queue.retry({querySelectorAll: () => images});
  await new Promise(done => setImmediate(done));
  assert.deepEqual(calls, [[id(0), id(1)], [id(1)]]);
  assert.deepEqual(shown, [id(1)]);
});

test("a transient 503 retries the single pack, without flooding the server with individual GETs", async () => {
  let attempts = 0;
  const published = [];
  const queue = createCloudThumbnails(async ids => {
    if (!attempts++) throw Object.assign(new Error(), {status: 503});
    return ids;
  }, (_, frame) => published.push(frame));
  for (let i = 0; i < 32; i++) queue.enqueue({dataset: {}, isConnected: true}, path(i), "high");
  await new Promise(done => setTimeout(done, 1400));
  assert.equal(attempts, 2);
  assert.deepEqual(published, Array.from({length: 32}, (_, i) => id(i)));
});
