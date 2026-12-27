import {test} from "node:test";
import assert from "node:assert/strict";
import {readPinchDuration, savePinchDuration} from "../workbench/src/pinchSettings.js";

test("pinch pacing restores explicit direct tracking and valid durations", () => {
  const values = new Map();
  const storage = {getItem:key => values.get(key), setItem:(key, raw) => values.set(key, raw)};
  assert.equal(readPinchDuration(storage), 200);
  for (const value of [0, 10, 150, 200, 400]) {
    assert.equal(savePinchDuration(value, storage), value);
    assert.equal(readPinchDuration(storage), value);
  }
  assert.equal(values.size, 1);
});

test("missing, damaged and blocked preferences use the default duration", () => {
  for (const raw of [null, "", " ", "null", "0.1", "NaN", "Infinity", "-1", "401"]) {
    assert.equal(readPinchDuration({getItem:() => raw}), 200);
  }
  const blocked = {
    getItem() { throw new Error("unavailable"); },
    setItem() { throw new Error("unavailable"); },
  };
  assert.equal(readPinchDuration(blocked), 200);
  assert.equal(savePinchDuration(0, blocked), 0);
});
