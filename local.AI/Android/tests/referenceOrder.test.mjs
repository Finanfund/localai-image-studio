import assert from "node:assert/strict";
import test from "node:test";
import {liveReferenceTimes, nextReferenceOrder, orderedReferences} from "../workbench/src/referenceOrder.js";
import {generationBoard, updateBoard} from "../workbench/src/generation.js";

const manual = {field: "manual", descending: false};
const items = Object.freeze([
  {id: "b", referenceId: "first", created: "2026-12-04T00:00:00.109321+00:00"},
  {id: "c", referenceId: "unused", created: "2026-12-01T22:51:00+08:00"},
  {id: "a", referenceId: "old", created: "2026-12-01T20:00:00+00:00"},
  {id: "b", referenceId: "mask", created: "2026-12-04T00:00:00.109321+00:00"},
  {id: "d", referenceId: "unknown"},
].map(item => Object.freeze(item)));
const ids = (order, used) => orderedReferences(items, order, used).map(item => item.referenceId);

const occurrences = items.map(item => Object.freeze({id: item.referenceId, assetId: item.id}));
const assets = new Map(items.map(item => [item.id, item]));
const recent = {field: "used", descending: true};
const history = Object.freeze({a: 50, b: 60, c: 40});
const task = (id, created, inputIds, state = "queued") => ({id, created, inputIds, state, outputs: []});
const display = (board, order = recent) => orderedReferences(occurrences, order, history, assets,
  liveReferenceTimes(board)).map(item => item.id);

test("rail and album order by asset without overwriting manual reference ids or the primary", () => {
  for (const field of ["manual", "added", "used"]) {
    for (const descending of [true, false]) {
      const order = {field, descending};
      assert.deepEqual(display(generationBoard([]), order), ids(order, history));
    }
  }
  assert.deepEqual(occurrences.map(item => item.id), ids(manual));
});

test("a queued reservation rolls back to the next use of each input, including duplicate assets", () => {
  const running = task("run", 70, ["a"], "running");
  const older = task("one", 80, ["c"]);
  const newer = task("two", 90, ["b", "c"]);
  const original = generationBoard([running]);
  const once = updateBoard(original, older);
  const twice = updateBoard(once, newer);
  assert.deepEqual(display(original), ["old", "first", "mask", "unused", "unknown"]);
  assert.deepEqual(display(once), ["unused", "old", "first", "mask", "unknown"]);
  assert.deepEqual(display(twice), ["first", "unused", "mask", "old", "unknown"]);
  const cancel = job => ({id: job.id, created: job.created, state: "cancelled", outputs: []});
  const back = updateBoard(twice, cancel(newer));
  assert.deepEqual(display(back), display(once));
  assert.deepEqual(display(updateBoard(back, cancel(older))), display(original));
  assert.deepEqual(display(updateBoard(twice, cancel(older))), display(twice));
  assert.deepEqual(display(twice, manual), ids(manual));
});

test("actual outputs count even when stopped, empty stops and changes in sampling step do not", () => {
  const running = task("run", 70, ["a"], "running");
  const queued = task("next", 90, ["b"]);
  const active = generationBoard([running, queued]);
  const partial = {...running, state: "stopping", outputs: [{generatedAt: 101}, {generatedAt: 97}]};
  assert.deepEqual(display(generationBoard([partial, queued])), ["old", "first", "mask", "unused", "unknown"]);
  const stopped = {id: "run", created: 70, state: "cancelled", outputs: partial.outputs};
  const next = generationBoard([stopped, queued], active);
  assert.equal(liveReferenceTimes(next).a, 101);
  assert.equal(liveReferenceTimes(generationBoard([{...stopped, outputs: []}, queued], active)).a, undefined);
  assert.deepEqual(liveReferenceTimes(active), liveReferenceTimes(generationBoard([{...running, progress: {step: 7}}, queued])));
  assert.deepEqual(display(generationBoard([{...stopped, outputs: []}], next)), ids(recent, history));
});

test("each time field starts oldest first and toggles in place", () => {
  let order = manual;
  for (const field of ["added", "used", "added"]) {
    order = nextReferenceOrder(order, field);
    assert.deepEqual(order, {field, descending: false});
    order = nextReferenceOrder(order, field);
    assert.deepEqual(order, {field, descending: true});
  }
  assert.deepEqual(nextReferenceOrder(order, "manual"), manual);
});

test("addition uses the asset ISO date, leaving the draft and tied occurrences intact", () => {
  const order = nextReferenceOrder(manual, "added");
  assert.deepEqual(ids(order), ["unused", "old", "first", "mask", "unknown"]);
  assert.deepEqual(ids(nextReferenceOrder(order, "added")), ["first", "mask", "old", "unused", "unknown"]);
  assert.equal(orderedReferences(items, manual), items);
});

test("usage is keyed by asset, preserving manual order for ties and unused photos at either direction", () => {
  const used = Object.freeze({a: 101.9, b: 101.1});
  const order = nextReferenceOrder(manual, "used");
  assert.deepEqual(ids(order, used), ["first", "mask", "old", "unused", "unknown"]);
  assert.deepEqual(ids(nextReferenceOrder(order, "used"), used), ["old", "first", "mask", "unused", "unknown"]);
  assert.deepEqual(ids(order, {}), ids(manual));
});
