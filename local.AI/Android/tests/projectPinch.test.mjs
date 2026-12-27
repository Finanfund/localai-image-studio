import assert from "node:assert/strict";
import test from "node:test";
import {alignProjectTile, mobileProjectStops, projectBox, projectGesture, projectPhotoScale, projectProgress, projectRange,
  readProjectDensity, saveProjectDensity} from "../workbench/src/projectPinch.js";

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " != " + b);

test("mobile pinch skips compact in both directions and clamps each gesture to one stop", () => {
  const stops = mobileProjectStops;
  assert.deepEqual(stops, [0, 1, 3]);
  for (const [base, direction, target] of [[0, -1, 0], [0, 1, 1], [1, 1, 3], [1, -1, 0], [3, -1, 1], [3, 1, 3]]) {
    const at = projectGesture(stops.indexOf(base), 200, stops);
    const settled = distance => stops[Math.round(at(200 / 1.55 ** (direction * distance)))];
    assert.equal(settled(.48), base);
    assert.equal(settled(.55), target);
    assert.equal(settled(10), target);
    assert.equal(settled(.48), base);
    if (target !== base) assert.equal(settled(-10), base);
  }
});

test("mobile history restores released physical density independently of album columns and desktop history", t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const desktop = "localai.desktop.projectDensity", library = "local.AI.album-columns.v1:library";
  const values = new Map([[desktop, "2"], [library, "6"]]);
  const storage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value)};
  Object.defineProperty(globalThis, "localStorage", {configurable: true, value: storage});
  assert.equal(readProjectDensity(), 0);
  for (const level of [1, 3, 1, 0, 3]) {
    saveProjectDensity(level);
    assert.equal(readProjectDensity(), level);
  }
  saveProjectDensity(2);
  assert.equal(readProjectDensity(), 3);
  assert.equal(values.get(desktop), "2");
  assert.equal(values.get(library), "6");
  for (const invalid of ["2", "1.5", "-1", "7", "junk"]) {
    values.set("localai.mobile.projectDensity", invalid);
    assert.equal(readProjectDensity(), 0);
  }
  Object.defineProperty(globalThis, "localStorage", {get() {throw new Error("storage unavailable");}});
  assert.doesNotThrow(() => saveProjectDensity(3));
  assert.equal(readProjectDensity(), 0);
});

test("each gesture advances one stop at most, even after overshoot and reversal", () => {
  for (const base of [0, 1, 2, 3]) {
    for (const step of [-1, 1]) {
      const density = projectGesture(base, 240);
      const stop = Math.max(0, Math.min(3, base + step));
      for (const progress of [.02, .25, .52, .85, 1, 3, 6, 1, .85, .42, 0]) {
        near(density(240 / 1.55 ** (step * progress)), base + (stop - base) * Math.min(progress, 1));
      }
      if (base !== stop) near(density(240 * 1.55 ** (step * 4)), base);
    }
  }
});

test("small finger jitter does not lock direction, and a new pinch opens the next stop", () => {
  const first = projectGesture(1, 300);
  near(first(310), 1 + Math.log(300 / 310) / Math.log(1.55));
  near(first(80), 2);
  near(first(45), 2);
  near(projectGesture(2, 300)(45), 3);
  near(projectGesture(3, 45)(300), 2);
});

test("measured transitions preserve original sizes, stay anchored and retrace exactly", () => {
  const first = {x: 12, y: 46, w: 170, h: 105};
  const joined = {...first, x: 80, y: 13};
  const compact = {x: 135, y: 30, w: 60, h: 71};
  for (const t of [0, .05, .3, .5, .6, .94, 1]) {
    const merged = projectBox(first, joined, t);
    near(merged.w, first.w);
    near(merged.h, first.h);
    const forward = projectBox(joined, compact, t);
    const backward = projectBox(compact, joined, 1 - t);
    for (const key of Object.keys(forward)) near(forward[key], backward[key]);
    near(forward.x + forward.w / 2, 165);
    near(forward.y + forward.h / 2, 65.5);
  }
});

test("animated square crops preserve landscape and portrait pixel ratios at every stop", () => {
  for (const ratio of [.4, 1, 2.5]) {
    const natural = {x: 15, y: 35, w: 120 * ratio, h: 120};
    const square = {x: 45, y: 68, w: 85, h: 85};
    for (const t of [0, .2, .48, .7, 1]) {
      const {x, y} = projectProgress(1, 3, t);
      const box = projectBox(natural, square, x, y);
      for (const cover of [true, false]) {
        const fit = projectPhotoScale(box, ratio, cover);
        near(box.w * fit.x / (box.h * fit.y), ratio);
        near((cover ? Math.min : Math.max)(fit.x, fit.y), 1);
      }
    }
  }
});

test("cropping a deep window preserves two-column parity and bounds", () => {
  assert.deepEqual(projectRange(10000, 9183, 3, 3, 5), [9176, 9194]);
  for (const level of [1, 2]) assert.deepEqual(projectRange(10000, 9183, level, 3, 5), [9180, 9189]);
  assert.deepEqual(projectRange(9, 8, 3, 1, 10), [6, 9]);
  assert.deepEqual(projectRange(1, 0, 0, 1, 10), [0, 1]);
});

test("joining unequal strips keeps them disjoint and is exactly reversible", () => {
  for (const rtl of [false, true]) {
    const input = {x: 0, y: 0, w: 140, h: 165};
    const output = {x: 0, y: 171, w: 173, h: 110};
    const first = {...input, x: rtl ? 177 : 0};
    const last = {...output, x: rtl ? 0 : 144, y: 27.5};
    for (let i = 0; i <= 100; i++) {
      const t = i / 100;
      const {x, y} = projectProgress(0, 1, t);
      const reverse = projectProgress(1, 0, 1 - t);
      near(x, 1 - reverse.x);
      near(y, 1 - reverse.y);
      const a = projectBox(input, first, x, y);
      const b = projectBox(output, last, x, y);
      assert.ok(a.y + a.h <= b.y || a.x + a.w <= b.x || b.x + b.w <= a.x);
      assert.deepEqual(projectProgress(1, 2, t), {x: t, y: t});
      assert.deepEqual(projectProgress(2, 1, t), {x: t, y: t});
    }
  }
});

test("two columns have room before tasks move vertically in either direction", () => {
  const rows = [{x: 0, y: 10, w: 374, h: 155}, {x: 0, y: 165, w: 374, h: 143}];
  const columns = [{x: 0, y: 20, w: 182, h: 122}, {x: 192, y: 20, w: 182, h: 122}];
  for (let i = 0; i <= 100; i++) {
    const t = i / 100;
    const {x, y} = projectProgress(2, 3, t);
    const reverse = projectProgress(3, 2, 1 - t);
    assert.deepEqual(projectProgress(1, 3, t), {x, y});
    assert.deepEqual(projectProgress(3, 1, 1 - t), reverse);
    near(x, 1 - reverse.x);
    near(y, 1 - reverse.y);
    const [a, b] = rows.map((row, j) => projectBox(row, columns[j], x, y));
    assert.ok(a.y + a.h <= b.y || a.x + a.w <= b.x);
  }
});

test("untouched inputs stay at the leading edge even when pinching an output", () => {
  for (const direction of [-1, 1]) {
    const strip = {clientWidth: 0};
    const row = {scrollLeft: 14 * direction, scrollWidth: 1200, clientWidth: 360};
    const tile = {
      closest: selector => selector === ".lg-media-strip" ? strip : row,
      getBoundingClientRect: () => ({left: 450 * direction, width: 130, top: 130, height: 72}),
    };
    const card = {querySelectorAll: () => [null, tile]};
    const anchor = {tile: 1, tx: .5, ty: .5, x: 120};
    near(alignProjectTile(card, {...anchor, keepInput: true}, 1), 166);
    near(row.scrollLeft, 0);
    near(alignProjectTile(card, anchor, 1), 166);
    near(row.scrollLeft, 450 * direction + 65 - 120);
  }
});

test("tile alignment follows physical scroll deltas in stacked and compact RTL strips at app zoom", () => {
  const strip = {scrollLeft: 5, scrollWidth: 750, clientWidth: 300};
  const row = {scrollLeft: -35, scrollWidth: 700, clientWidth: 200};
  const tile = {
    closest: selector => selector === ".lg-media-strip" ? strip : row,
    getBoundingClientRect: () => ({left: 120, width: 80, top: 62, height: 132}),
  };
  const card = {querySelectorAll: () => [null, tile]};
  near(alignProjectTile(card, {tile: 1, tx: .5, ty: .25, x: 100}, 1.2), 95);
  near(strip.scrollLeft, 55);
  strip.clientWidth = 0;
  near(alignProjectTile(card, {tile: 1, tx: .5, ty: .75, x: 200}, .8), 161);
  near(row.scrollLeft, -85);
  near(strip.scrollLeft, 55);
});
