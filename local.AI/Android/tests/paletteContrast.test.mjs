import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {palettes} from "../workbench/src/palettes.js";

const css = readFileSync(new URL("../workbench/src/palettes.css", import.meta.url), "utf8");
const tokens = new Map();
for (const [selector, body] of css.split("}").map(rule => rule.split("{"))) {
  const id = selector.match(/\.theme-preview\[data-palette=(\w+)\]/)?.[1];
  if (id) tokens.set(id, Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[\da-f]{6})\s*;/gi)]
    .map(([,key,value]) => [key,value])));
}

function luminance(hex) {
  assert.match(hex, /^#[a-f0-9]{6}$/i);
  const [r,g,b] = hex.slice(1).match(/../g).map(pair => {
    const n = Number.parseInt(pair,16) / 255;
    return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
  });
  return .2126*r + .7152*g + .0722*b;
}

test("every bundled palette has an isolated preview and the same native dark surface and action colours", () => {
  assert.equal(palettes[0].id, "tide");
  assert.deepEqual([...tokens.keys()], palettes.map(p => p.id));
  const native = readFileSync(new URL("../app/src/main/java/app/localai/android/NativePreviewDialog.java", import.meta.url), "utf8");
  for (const {id, swatches, dark} of palettes) {
    const values = tokens.get(id);
    assert.equal(dark, true);
    assert.deepEqual(swatches, ["studio-background", "surface", "accent", "highlight"].map(key => values[key]));
    if (id === "tide") continue;
    assert.ok(css.includes(`html[data-theme=tide][data-palette=${id}]:root`), id);
    const line = native.split("\n").find(row => row.includes(`case "${id}"`));
    for (const swatch of swatches.slice(0,3)) assert.ok(line?.toLowerCase().includes("0xff" + swatch.slice(1)), id + swatch);
  }
});

test("workbench text, secondary labels, states and primary controls maintain contrast", () => {
  for (const [id, values] of tokens) {
    function check(fg,bg,minimum = 4.5) {
      const a = luminance(values[fg]), b = luminance(values[bg]);
      const ratio = (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
      assert.ok(ratio >= minimum, `${id}: ${fg}/${bg} = ${ratio.toFixed(2)}`);
    }
    for (const bg of ["studio-background","studio-bar","studio-inset","surface","surface-raised","field","studio-active"]) {
      for (const fg of ["text","muted","accent","studio-emphasis"]) check(fg,bg);
      // The original Tide preview uses its border swatch only as decoration.
      check("highlight",bg,id === "tide" ? 3 : 4.5);
    }
    check("studio-ink","accent");
    check("studio-ink","highlight");
    if (id === "tide") continue;
    check("studio-ink","accent-fill");
    check("studio-ink","hover");
    check("studio-active-line","studio-active",3);
    for (const status of ["success","warning","danger"]) check(status,"surface-raised");
    check("text","danger-surface");
    check("danger","danger-surface");
  }
});
