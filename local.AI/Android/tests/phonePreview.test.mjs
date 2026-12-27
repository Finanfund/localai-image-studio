import assert from "node:assert/strict";
import test from "node:test";
import {nativeUrls, phonePreview, previewImage, previewThumb} from "../workbench/src/projectPreview.js";
import {previewMetadata} from "../workbench/src/previewMetadata.js";
import {matchingThumbnails} from "../workbench/src/previewSource.js";

const id = "abcdef0123456789".repeat(2), base = "/_android/phone/" + id;
const photo = {kind: "phone", id, thumb: base + "/thumb", url: base + "/image",
  previewUrl: base + "/preview", date: "12-26", camera: "Camera", width: 4032, height: 3024};

test("phone photos use local preview frames and keep the original key for selection", () => {
  assert.equal(previewImage(photo), photo.previewUrl);
  assert.equal(previewThumb(photo), photo.thumb);
  assert.equal(previewMetadata(photo), "12-26 · Camera · 3492 px · 4:3");
  assert.deepEqual(nativeUrls(photo, "original"), []);
  assert.deepEqual(nativeUrls({...photo, heicUrl: "/other"}, "heic"), []);
  const image = {closest: () => null};
  const tiles = new Map([[photo.thumb, [image]]]);
  assert.deepEqual([...matchingThumbnails(photo, null, tiles)], [image]);
  assert.equal(photo.url, base + "/image");
});

test("invalid phone entries cannot fall back to a remote URL or original", () => {
  for (const override of [{id: id.toUpperCase()}, {id: id.slice(1)}, {id: "0".repeat(32)},
    {previewUrl: photo.url}, {previewUrl: undefined}, {previewUrl: "//example.invalid" + photo.previewUrl},
    {url: "/api/cloud/" + id + "/image"}, {thumb: base + "/preview"}, {thumb: photo.thumb + "?x"}]) {
    const item = {...photo, ...override};
    assert.equal(phonePreview(item), null);
    assert.equal(previewImage(item), null);
    assert.equal(previewThumb(item), null);
    assert.deepEqual(nativeUrls(item, "heic"), []);
  }
});
