import test from "node:test";
import assert from "node:assert/strict";
import {createPhoneThumbnails} from "../workbench/src/phoneThumbnails.js";

const path = i => "/_android/phone/" + i.toString(16).padStart(32, "0") + "/thumb";
const tick = () => new Promise(resolve => queueMicrotask(resolve));

function grid(t) {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const queue = createPhoneThumbnails();
  t.after(queue.clear);
  const reads = [], active = new Set();
  class Image extends EventTarget {
    dataset = {};
    isConnected = true;
    naturalWidth = 0;
    hasAttribute(name) { return name === "src" && !!this.path; }
    removeAttribute(name) {
      assert.equal(name, "src");
      active.delete(this);
      this.path = null;
    }
    set src(value) {
      assert.ok(!active.has(this));
      this.path = value;
      active.add(this);
      reads.push(value);
      assert.ok(active.size <= 3);
    }
    finish(type = "load") {
      assert.ok(active.delete(this));
      this.complete = true;
      if (type === "load") this.naturalWidth = 240;
      this.dispatchEvent(new Event(type));
    }
  }
  const add = (i, priority = "high") => {
    const image = new Image();
    queue.enqueue(image, path(i), priority);
    return image;
  };
  return {queue, reads, active, Image, add};
}

test("eight-column jumps discard stale rows and promote newly visible buffered rows", async t => {
  const {queue, reads, active, add} = grid(t);
  const old = Array.from({length: 320}, (_, i) => add(i, i < 96 ? "auto" : "high"));
  assert.deepEqual(reads, []);
  await tick();
  assert.deepEqual(reads, [96, 97, 98].map(path));
  for (const image of old) image.isConnected = false;
  const next = Array.from({length: 192}, (_, i) => add(i + 1000, i < 96 ? "auto" : "high"));
  queue.prioritize(next[95], "high");
  queue.prioritize(next[96], "auto");
  await tick();
  for (const image of active) image.finish();
  await tick();
  assert.deepEqual(reads.slice(3), [1095, 1097, 1098].map(path));
  while (active.size) {
    for (const image of active) image.finish();
    await tick();
  }
  assert.equal(reads.length, 195);
  assert.equal(new Set(reads).size, reads.length);
  assert.ok(next.every(image => image.naturalWidth));
});

test("pinch cancellation skips detached images but preserves adopted tiles and hot URLs", async t => {
  const {queue, reads, Image} = grid(t);
  const gesture = new AbortController();
  const images = [new Image(), new Image(), new Image()];
  for (const [i, image] of images.entries()) {
    image.isConnected = false;
    queue.enqueue(image, path(i), "high", gesture.signal);
  }
  images[1].isConnected = true;
  queue.enqueue(images[1], path(1), "high");
  gesture.abort();
  const live = new AbortController();
  queue.enqueue(images[2], path(2), "high", live.signal);
  await tick();
  assert.deepEqual(reads, [path(1), path(2)]);
  assert.equal(images[1].dataset.phoneThumb, path(1));
  images[1].finish();
  images[2].finish("error");
  live.abort();
  queue.enqueue(images[1], path(1), "high");
  t.mock.timers.tick(10000);
  await tick();
  assert.deepEqual(reads, [path(1), path(2)]);
});

test("one bad photo releases its slot and retries with bounded backoff until manual refresh", async t => {
  const {queue, reads, add} = grid(t);
  const images = [1, 2, 3, 4].map(i => add(i));
  const root = {querySelectorAll: () => images};
  await tick();
  images[0].finish("error");
  await tick();
  assert.equal(reads[3], path(4));
  for (const image of images.slice(1)) image.finish();
  for (const delay of [400, 1500, 4000]) {
    const before = reads.length;
    t.mock.timers.tick(delay - 1);
    await tick();
    assert.equal(reads.length, before);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(reads[before], path(1));
    images[0].finish("error");
  }
  t.mock.timers.tick(30000);
  await tick();
  assert.equal(reads.length, 7);
  queue.retry(root);
  await tick();
  assert.deepEqual(reads.slice(7), [path(1)]);
  images[0].finish();
  queue.retry(root);
  await tick();
  assert.equal(reads.length, 8);
});

test("a provider outage slows new work, skips detached retries and recovers without a reload", async t => {
  const {reads, add} = grid(t);
  const images = [1, 2, 3, 4, 5].map(i => add(i));
  await tick();
  for (const image of images.slice(0, 3)) image.finish("error");
  images[1].isConnected = false;
  t.mock.timers.tick(399);
  await tick();
  assert.equal(reads.length, 3);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(reads.slice(3), [path(1), path(3), path(4)]);
  images[0].finish();
  await tick();
  assert.equal(reads.at(-1), path(5));
});

test("clear cancels timers and active listeners, retry resumes only missing phone thumbs", async t => {
  const {queue, reads, active, Image, add} = grid(t);
  for (const invalid of ["/api/cloud/photo/thumb", path(1) + "?x", path(1).replace("thumb", "image")]) {
    queue.enqueue(new Image(), invalid, "high");
  }
  const images = [1, 2, 3, 4, 5, 6].map(i => add(i));
  await tick();
  images[0].finish();
  images[1].finish("error");
  queue.clear();
  assert.equal(active.size, 0);
  images[2].dispatchEvent(new Event("error"));
  t.mock.timers.tick(5000);
  await tick();
  assert.deepEqual(reads, [1, 2, 3].map(path));
  queue.retry({querySelectorAll: () => images});
  await tick();
  assert.deepEqual(reads.slice(3), [2, 3, 4].map(path));
});

test("reversing a fling reclaims only detached in-flight tiles from this catalog", async t => {
  const {queue, reads, Image} = grid(t);
  const pool = new Map();
  const rows = Array.from({length: 6}, () => new Image());
  rows.forEach((image, i) => queue.enqueue(image, path(i), "high", undefined, pool));
  await tick();
  assert.equal(queue.claim(path(1), pool), undefined);
  for (const image of rows) image.isConnected = false;
  await tick();
  assert.equal(queue.claim(path(1), new Map()), undefined);
  const returning = queue.claim(path(1), pool);
  assert.equal(returning, rows[1]);
  returning.isConnected = true;
  queue.prioritize(returning, "high");
  for (const image of rows.slice(0, 3)) image.finish();
  await tick();
  assert.deepEqual(reads, [0,1,2].map(path));
  for (const image of rows) {
    image.isConnected = true;
    queue.prioritize(image, "high");
  }
  await tick();
  assert.deepEqual(reads, [0,1,2,3,4,5].map(path));
  for (const image of rows.slice(3)) image.finish();
  for (const image of rows) {
    image.isConnected = false;
    image.isConnected = true;
    queue.prioritize(image, "high");
  }
  await tick();
  assert.equal(reads.length, 6);
});

test("an adopted pinch request stops following the old gesture after it leaves the grid", async t => {
  const {queue, reads, Image} = grid(t);
  const image = new Image();
  image.isConnected = false;
  const gesture = new AbortController();
  queue.enqueue(image, path(9), "high", gesture.signal);
  await tick();
  image.isConnected = true;
  queue.prioritize(image, "high");
  image.isConnected = false;
  image.finish("error");
  t.mock.timers.tick(400);
  await tick();
  assert.deepEqual(reads, [path(9)]);
  image.isConnected = true;
  queue.prioritize(image, "high");
  await tick();
  assert.equal(reads.length, 2);
  image.finish();
});

test("a broken retained src recovers once and never resets healthy images or pending backoff", async t => {
  const {queue, reads, add} = grid(t);
  const image = add(1);
  await tick();
  image.finish();
  image.naturalWidth = 0;
  queue.prioritize(image, "high");
  queue.prioritize(image, "high");
  await tick();
  assert.equal(reads.length, 2);
  image.finish("error");
  queue.prioritize(image, "high");
  await tick();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(400);
  await tick();
  image.finish();
  queue.retry({querySelectorAll: () => [image]});
  await tick();
  assert.deepEqual(reads, [1,1,1].map(path));
});

test("a backgrounded document never starts queued work, even before React cleanup", async t => {
  const {queue, reads, add} = grid(t);
  globalThis.document = {hidden: true};
  t.after(() => { delete globalThis.document; });
  const images = [1, 2, 3, 4].map(i => add(i));
  await tick();
  assert.deepEqual(reads, []);
  document.hidden = false;
  queue.retry({querySelectorAll: () => images});
  await tick();
  assert.deepEqual(reads, [1, 2, 3].map(path));
});
