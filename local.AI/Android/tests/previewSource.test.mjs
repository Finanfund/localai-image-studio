import assert from "node:assert/strict";
import test from "node:test";
import {previewSource, previewThumbnails} from "../workbench/src/previewSource.js";

function image(src, left, top, referenceId) {
  return {
    getAttribute: () => src,
    closest: selector => selector === "[data-reference-id]" && referenceId ? {dataset: {referenceId}} : null,
    getBoundingClientRect: () => ({left, top, right: left + 44, bottom: top + 44, width: 44, height: 44}),
  };
}

test("visible return targets span the viewport, not just filmstrip neighbours", t => {
  const images = Array.from({length: 32}, (_, i) => image("/thumb/" + i, (i % 8) * 48, 110 + (i >> 3) * 48));
  images.push(image("/edge", 4, 790), image("/outside", 4, 800));
  images.push(image("/same", 60, 320, "first"), image("/same", 116, 320, "second"));
  const base = "/api/projects/" + "a".repeat(32) + "/assets/" + "b".repeat(32);
  const imported = base + "/cloud/" + "c".repeat(32);
  images.push(image(imported + "/thumb", 160, 320, "import"));
  for (const versionId of ["old", "latest"]) {
    const shared = image("/reused", versionId === "old" ? 10 : 100, 350);
    shared.closest = selector => selector === "[data-version-id]" ? {dataset: {versionId}} : null;
    images.push(shared);
  }
  const pending = image("/loading", 100, 390);
  images.push(pending);
  const globals = {
    innerWidth: 400, innerHeight: 800,
    getComputedStyle: () => ({visibility: "visible", objectFit: "cover"}),
    document: {activeElement: {}, querySelector: () => null, querySelectorAll: () => images},
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
    globalThis[key] = value;
  }
  const targets = previewThumbnails();
  const find = (thumb, referenceId) => previewSource({thumb, referenceId}, null, targets);
  assert.deepEqual(find("/thumb/12"), {left: 192, top: 158, width: 44, height: 44, cover: true});
  assert.equal(find("/thumb/31").top, 254);
  assert.equal(find("/edge").top, 790);
  assert.equal(find("/outside"), null);
  assert.equal(find("/unmounted"), null);
  assert.equal(find("/same", "second").left, 116);
  assert.equal(find("/same", "removed"), null);
  const reference = {kind: "image", url: base + "/image", thumb: base + "/thumb",
    previewUrl: imported + "/preview", referenceId: "import"};
  assert.equal(previewSource(reference, null, targets).left, 160);
  assert.equal(previewSource({...reference, previewUrl: null}, null, targets), null);
  const version = previewVersionId => previewSource({thumb: "/reused", previewVersionId}, null, targets);
  assert.equal(version("latest").left, 100);
  assert.equal(version("old").left, 10);
  assert.equal(version("deleted"), null);
  globalThis.getComputedStyle = () => ({visibility: "visible", objectFit: "contain"});
  const cold = previewSource({thumb: "/loading", width: 800, height: 400}, null, targets);
  assert.deepEqual(cold, {left: 100, top: 401, width: 44, height: 22, cover: false});
  images.splice(12, 1);
  assert.equal(previewThumbnails().has("/thumb/12"), false);
});
