import {test} from "node:test";
import assert from "node:assert/strict";
import {themes, themeFor} from "../workbench/src/themes.js";
import {homeLayout} from "../workbench/src/homeLayout.js";

test("retired and invalid themes fall back to the current results layout", () => {
  assert.equal(themeFor("iris").id, "tide");
  assert.equal(themeFor("unknown").id, "tide");
  assert.ok(!themes.some(theme => theme.id === "iris"));
  assert.equal(new Set(themes.map(theme => theme.id)).size, themes.length);
  for (const theme of themes) {
    assert.equal(themeFor(theme.id).layout, "results");
    assert.equal(homeLayout(theme.id).first, "result");
  }
});

test("changing palettes uses the existing home layout without touching archived settings", () => {
  const tide = {first:"reference", resultHeight:190, referenceHeight:205, resultSquare:false, referenceSquare:true};
  const saved = {tide, iris:{first:"result", resultHeight:290}};
  const original = JSON.stringify(saved);
  for (const theme of themes) assert.deepEqual(homeLayout(theme.id, saved), tide);
  assert.equal(JSON.stringify(saved), original);
});
