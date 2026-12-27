import {test} from "node:test";
import assert from "node:assert/strict";
import {retainAlbumThumbnail, watchPhoneTile} from "../workbench/src/albumThumbnail.js";

class Tile extends EventTarget {
  dataset = {};
  complete = false;
  naturalWidth = 0;
  getAttribute(name) { return name === "src" ? this.src ?? null : null; }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  finish(path) {
    this.src = path;
    this.complete = true;
    this.naturalWidth = 320;
    this.dispatchEvent(new Event("load"));
  }
}

test("phone rows stay hidden through failure and retry, then reuse ready pixels", async () => {
  const image = new Tile(), pool = new Map();
  let resolve;
  image.decode = () => new Promise(done => { resolve = done; });
  const detach = watchPhoneTile(image,"a");
  assert.equal(image.dataset.tileReady,undefined);
  image.dispatchEvent(new Event("error"));
  assert.equal(image.dataset.tileReady,undefined);
  image.finish("a");
  assert.equal(image.dataset.tileReady,undefined);
  resolve();
  await Promise.resolve();
  assert.equal(image.dataset.tileReady,"true");
  detach();
  retainAlbumThumbnail(pool,"a",image);
  const hot = pool.get("a");
  assert.equal(hot,image);
  hot.decode = () => assert.fail("hot reversal should not start another decode");
  const stop = watchPhoneTile(hot,"a");
  assert.equal(hot.dataset.tileReady,"true");
  image.dispatchEvent(new Event("error"));
  assert.equal(image.dataset.tileReady,undefined);
  stop();
});

test("detached and replaced sources cannot reveal late pixels", async () => {
  const image = new Tile();
  image.decode = () => Promise.resolve();
  const stop = watchPhoneTile(image,"a");
  image.finish("a");
  stop();
  await Promise.resolve();
  assert.equal(image.dataset.tileReady,undefined);
  const cleanup = watchPhoneTile(image,"a");
  image.src = "b";
  await Promise.resolve();
  assert.equal(image.dataset.tileReady,undefined);
  cleanup();
});

test("fast empty windows and failed tiles cannot evict the bounded hot pool", () => {
  const pool = new Map();
  for (let i=0;i<240;i++) {
    const image = new Tile();
    image.finish(String(i));
    retainAlbumThumbnail(pool,String(i),image);
  }
  for (let i=0;i<600;i++) retainAlbumThumbnail(pool,"cold"+i,new Tile());
  retainAlbumThumbnail(pool,"broken",Object.assign(new Tile(),{src:"broken",complete:true}));
  assert.equal(pool.size,240);
  assert.ok(pool.has("0"));
  const incoming = Object.assign(new Tile(),{src:"loading"});
  retainAlbumThumbnail(pool,"loading",incoming);
  assert.equal(pool.size,240);
  assert.equal(pool.has("0"),false);
  assert.equal(pool.get("loading"),incoming);
});
