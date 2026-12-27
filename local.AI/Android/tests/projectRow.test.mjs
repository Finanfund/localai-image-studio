import assert from "node:assert/strict";
import test from "node:test";
import {compactTime, outputAspect, previewSequence, mergeProjectCards} from "../workbench/src/projectRow.js";

const seconds = (...parts) => new Date(...parts).getTime() / 1000;

test("card patches retain older records and drop finished empty jobs", () => {
  const old = {id: "old", created: 8, outputs: []};
  const next = {id: "new", created: 9, outputs: []};
  const projects = [{id: "a", versions: [old]}, {id: "b", versions: []}];
  const patch = {projects: [{id: "a", versions: [next]}], changed: ["new"]};
  const added = mergeProjectCards(projects, patch, entries => entries);
  assert.equal(added[1], projects[1]);
  assert.equal(added[0].versions[1], old);
  assert.equal(added[0].versions[0], next);
  assert.deepEqual(mergeProjectCards(added, {...patch, projects: []}, x => x), projects);
});

test("compact times use local calendar dates and preserve the supplied clock", () => {
  const now = new Date(2026, 0, 25, 0, 1);
  assert.equal(compactTime(seconds(2026, 0, 25, 6, 24), now), "今天 06:24");
  assert.equal(compactTime(seconds(2026, 0, 24, 19, 8), now), "昨天 19:08");
  assert.equal(compactTime(seconds(2026, 0, 23, 18, 40), now), "01-23 18:40");
  assert.equal(compactTime(seconds(2025, 11, 31), now), "2025-12-31 00:00");
  assert.equal(now.getTime(), seconds(2026, 0, 25, 0, 1) * 1000);
  assert.equal(compactTime(null, now), "");
});

test("yesterday takes precedence across New Year and leap day", () => {
  assert.equal(compactTime(seconds(2025, 11, 31, 23, 59), new Date(2026, 0, 1)), "昨天 23:59");
  assert.equal(compactTime(seconds(2024, 1, 29), new Date(2024, 2, 1)), "昨天 00:00");
});

test("mirrored rows preserve media identity and source order", () => {
  const [primary, other, newest, oldest] = [{}, {}, {}, {}];
  const inputs = Object.freeze([primary, other]);
  const outputs = Object.freeze([newest, oldest]);
  const version = Object.freeze({inputs, outputs});
  for (const [alignment, expected] of [
    ["stacked", [primary, other, newest, oldest]],
    ["left", [primary, other, oldest, newest]],
    ["right", [newest, oldest, other, primary]],
  ]) {
    const row = previewSequence(version, alignment);
    assert.equal(row.length, expected.length);
    expected.forEach((item, index) => assert.equal(row[index], item));
    assert.deepEqual(previewSequence({}, alignment), []);
    assert.notEqual(previewSequence({inputs}, alignment), inputs);
  }
});

test("aspect prefers actual output, requested ratio, primary input, then square", () => {
  const inputs = [{width: 300, height: 400}, {width: 20, height: 10}];
  const outputs = [{width: 800, height: 600}, {width: 20, height: 10}];
  assert.equal(outputAspect({inputs, outputs, outputRatio: "16:9"}), 4 / 3);
  assert.equal(outputAspect({inputs, outputs: [{height: 0}], outputRatio: "16:9"}), 16 / 9);
  for (const outputRatio of ["follow", "0:1", "1:0", "bad", undefined]) {
    assert.equal(outputAspect({inputs, outputRatio}), 3 / 4);
  }
  assert.equal(outputAspect({inputs: [{width: -1, height: 2}]}), 1);
  assert.equal(outputAspect({}), 1);
});
