import assert from "node:assert/strict";
import test from "node:test";
import {imageLabel, previewMetadata} from "../workbench/src/previewMetadata.js";

test("equivalent side length is the rounded square root of image area", () => {
  assert.equal(imageLabel(1200, 1200), "1200 px · 1:1");
  assert.equal(imageLabel(1920, 1080), "1440 px · 16:9");
  assert.equal(imageLabel(1080, 1920), "1440 px · 9:16");
  assert.equal(imageLabel(4032, 3024), "3492 px · 4:3");
  assert.equal(imageLabel(32, 32), "32 px · 1:1");
});
test("aligned dimensions prefer camera ratios, arbitrary crops retain orientation", () => {
  for (const [width, height, aspect] of [
    [1184, 896, "4:3"], [896, 1184, "3:4"], [1376, 768, "16:9"], [384, 672, "9:16"],
    [960, 608, "16:10"], [1792, 768, "21:9"], [1000, 1371, "1:1.37"], [1371, 1000, "1.37:1"],
  ]) {
    assert.equal(imageLabel(width, height).split(" · ")[1], aspect);
  }
});
test("missing dimensions are omitted, valid model labels survive", () => {
  assert.equal(previewMetadata({width: 1024, height: 1024, model: "h3"}), "1024 px · 1:1 · MiniMax H3");
  assert.equal(previewMetadata({model: "qwen-turbo", width: 0, height: 8}), "Qwen 2.1 Turbo");
  assert.equal(previewMetadata(null), "");
  assert.equal(imageLabel(500, -20), "");
});
