import {test} from "node:test";
import assert from "node:assert/strict";
import {readShortcuts, toggleShortcut, reorderShortcut, readToolbarStyle, saveToolbarStyle,
  readSelectionPosition, saveSelectionPosition, readPhotoActions, savePhotoActions,
  readZoomPreference, saveZoomPreference} from "../workbench/src/branchShortcuts.js";

test("branch shortcuts retain pin order and an explicitly empty strip", () => {
  const available = ["tidy", "expand", "collapse", "size"];
  let saved = null;
  globalThis.localStorage = {
    getItem: () => saved,
    setItem: (_, value) => { saved = value; },
  };
  try {
    let pins = readShortcuts(available);
    assert.deepEqual(pins, available.slice(0, 3));
    for (const id of available.slice(0, 3)) pins = toggleShortcut(pins, id);
    assert.deepEqual(readShortcuts(available), []);
    saved = '["size","unknown","size","expand"]';
    assert.deepEqual(readShortcuts(available), ["size", "expand"]);
    saved = "{";
    assert.deepEqual(readShortcuts(available), available.slice(0, 3));
  } finally {
    delete globalThis.localStorage;
  }
  assert.deepEqual(toggleShortcut(readShortcuts(available), "size"), available);
});

test("toolbar style and drag order persist independently", () => {
  const storage = new Map();
  globalThis.localStorage = {getItem:key => storage.get(key), setItem:(key, value) => storage.set(key, value)};
  try {
    const all = ["tidy", "expand", "collapse", "size"];
    assert.equal(readToolbarStyle(), "bar");
    const original = toggleShortcut(readShortcuts(all), "size");
    saveToolbarStyle("bubble");
    assert.deepEqual(reorderShortcut(original, "tidy", "collapse"), ["expand", "collapse", "tidy", "size"]);
    assert.deepEqual(reorderShortcut(readShortcuts(all), "size", "expand"), ["size", "expand", "collapse", "tidy"]);
    assert.deepEqual(readShortcuts(all), ["size", "expand", "collapse", "tidy"]);
    assert.deepEqual(original, all);
    assert.equal(readToolbarStyle(), "bubble");
    assert.equal(reorderShortcut(original, "missing", "size"), original);
    assert.equal(reorderShortcut(original, "collapse", "collapse"), original);
    saveToolbarStyle("bar");
    assert.equal(readToolbarStyle(), "bar");
  } finally {
    delete globalThis.localStorage;
  }
});

test("tap increment and scrub distance persist independently and reject invalid stored steps", () => {
  const storage = new Map();
  globalThis.localStorage = {getItem:key => storage.get(key), setItem:(key, value) => storage.set(key, value)};
  try {
    for (const [key, fallback, min, max, step] of [["zoomStep",25,5,100,5], ["zoomDistance",160,60,360,10]]) {
      assert.equal(readZoomPreference(key), fallback);
      for (const value of [min, min + step, max]) {
        assert.equal(saveZoomPreference(key, value), value);
        assert.equal(readZoomPreference(key), value);
      }
      for (const value of [min - step, min + 1, max + step, NaN]) {
        assert.equal(saveZoomPreference(key, value), fallback);
      }
      saveZoomPreference(key, min);
    }
    assert.equal(readZoomPreference("zoomStep"), 5);
    assert.equal(readZoomPreference("zoomDistance"), 60);
    for (const key of storage.keys()) storage.set(key, "137");
    assert.equal(readZoomPreference("zoomStep"), 25);
    assert.equal(readZoomPreference("zoomDistance"), 160);
  } finally {
    delete globalThis.localStorage;
  }
});

test("selection position is independent of toolbar style and empty pin preferences", () => {
  const saved = new Map();
  globalThis.localStorage = {getItem:key => saved.get(key), setItem:(key, value) => saved.set(key, value)};
  try {
    assert.equal(readSelectionPosition(), "inline");
    const ids = ["tidy", "expand", "collapse", "selectionPosition"];
    let pins = readShortcuts(ids);
    for (const id of pins) pins = toggleShortcut(pins, id);
    saveToolbarStyle("bubble");
    assert.equal(saveSelectionPosition("above"), "above");
    assert.equal(readSelectionPosition(), "above");
    assert.deepEqual(readShortcuts(ids), []);
    toggleShortcut(pins, "selectionPosition");
    saveSelectionPosition("inline");
    assert.deepEqual(readShortcuts(ids), ["selectionPosition"]);
    assert.equal(readToolbarStyle(), "bubble");
    assert.equal(readSelectionPosition(), "inline");
  } finally {
    delete globalThis.localStorage;
  }
  assert.equal(readSelectionPosition(), "inline");
  assert.equal(saveSelectionPosition("above"), "above");
});

test("preview and snapshot shortcuts are off by default and independent of placement", () => {
  const saved = new Map();
  globalThis.localStorage = {getItem:key => saved.get(key), setItem:(key, value) => saved.set(key, value)};
  try {
    assert.deepEqual(readPhotoActions(), {preview:false, snapshot:false});
    saveSelectionPosition("above");
    for (const preview of [true,false]) {
      for (const snapshot of [false,true]) {
        savePhotoActions({preview, snapshot});
        assert.deepEqual(readPhotoActions(), {preview, snapshot});
        assert.equal(readSelectionPosition(), "above");
      }
    }
    savePhotoActions({preview:"false", snapshot:1});
    assert.deepEqual(readPhotoActions(), {preview:false, snapshot:false});
  } finally {
    delete globalThis.localStorage;
  }
  assert.deepEqual(readPhotoActions(), {preview:false, snapshot:false});
});
