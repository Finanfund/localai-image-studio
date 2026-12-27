import test from "node:test";
import assert from "node:assert/strict";
import {boundModules, createPromptBindings, readPromptLock, referenceAsset, savePromptLock} from "../workbench/src/promptBinding.js";
import {forGeneration, nextPrimary, singleExclusions} from "../workbench/src/referenceSelection.js";

const prompts = Object.freeze([
  Object.freeze({id: "b", title: "renamed", text: "revised", enabled: false}),
  Object.freeze({id: "a", title: "original", text: "edited", enabled: true}),
  Object.freeze({id: "new", title: "later", text: "", enabled: true}),
]);
const draft = {prompts, primary: "first", settings: {includeComments: true}, groups: [
  {items: [{id: "first", assetId: "A"}]},
  {items: [{id: "second", assetId: "B"}, {id: "copy", assetId: "B", maskId: "mask"}]},
]};
const onB = {modules: ["a", "b", "deleted"], enabled: ["deleted", "b"], jobId: "earlier"};
const onNone = {...onB, enabled: []};
const flags = modules => modules.map(module => module.enabled);
const submitted = forGeneration(draft, singleExclusions(draft, "second"), true);
const job = {id: "new-job", inputIds: ["B"], state: "queued", created: 22};

test("the phone preference is opt-in, scoped to a project and storage failure is safe", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  try {
    Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
      setItem: (key, value) => values.set(key, value), getItem: key => values.get(key), removeItem: key => values.delete(key),
    }});
    assert.equal(readPromptLock("one"), false);
    assert.ok(savePromptLock("one", true));
    assert.equal(readPromptLock("one"), true);
    assert.equal(readPromptLock("two"), false);
    assert.ok(savePromptLock("one", false));
    assert.equal(readPromptLock("one"), false);
    delete globalThis.localStorage;
    assert.equal(savePromptLock("one", true), false);
    assert.equal(readPromptLock("one"), false);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});

test("use the participating image's asset ID across references and masks", () => {
  const id = nextPrimary(draft, singleExclusions(draft, "copy"));
  assert.equal(referenceAsset(draft), "A");
  assert.equal(referenceAsset(draft, id), "B");
  assert.equal(referenceAsset(submitted), "B");
  assert.equal(referenceAsset(draft, "missing"), null);
  assert.equal(submitted.settings.includeComments, false);
});

test("restore only shared flags in current order, keeping new, renamed and edited modules", () => {
  const next = boundModules(prompts, onB);
  assert.deepEqual(next, [{...prompts[0], enabled: true}, {...prompts[1], enabled: false}, prompts[2]]);
  assert.equal(next[2], prompts[2]);
  assert.equal(boundModules(next, onB), next);
  assert.deepEqual(flags(boundModules(prompts, onNone)), [false, false, true]);
  for (const absent of [undefined, {}, {modules: ["missing"], enabled: ["b"]}]) {
    assert.equal(boundModules(prompts, absent), prompts);
  }
});

test("loading history never applies by itself; rapid switches only restore the final image once", async () => {
  const read = Promise.withResolvers();
  let calls = 0;
  const cache = createPromptBindings(() => { calls++; return read.promise; }, assert.fail);
  const writes = [];
  const write = result => writes.push(flags(result));
  const done = cache.reload();
  assert.equal(cache.pending(), null);
  cache.select("A", prompts, write);
  cache.select("B", prompts, write);
  assert.equal(cache.pending(), done);
  read.resolve({bindings: {A: onNone, B: onB}});
  await done;
  assert.deepEqual(writes, [[true, false, true]]);
  cache.select("unused", prompts, write);
  cache.select("A", prompts, write);
  assert.deepEqual(writes, [[true, false, true], [false, false, true]]);
  assert.equal(calls, 1);
  await cache.reload();
  assert.equal(writes.length, 2);
});

test("a stale read cannot overwrite a newer accepted single-image submission", async () => {
  const read = Promise.withResolvers();
  const cache = createPromptBindings(() => read.promise, assert.fail);
  const done = cache.reload();
  cache.accept(job, submitted, true);
  cache.select("B", boundModules(prompts, onB), restored => assert.deepEqual(restored, prompts));
  read.resolve({bindings: {B: onB}});
  await done;
  for (const [candidate, single] of [[job, false], [{...job, state: "error"}, true],
    [{...job, state: "cancelled"}, true], [{...job, inputIds: []}, true], [{...job, inputIds: ["A", "B"]}, true]]) {
    cache.accept(candidate, {...submitted, prompts: boundModules(prompts, onB)}, single);
  }
  cache.select("B", prompts, assert.fail);
  assert.equal(cache.invalidate("earlier"), false);
  assert.equal(cache.invalidate(job.id), true);
  await cache.reload();
  let result;
  cache.select("B", prompts, next => result = next);
  assert.deepEqual(flags(result), [true, false, true]);
});

test("mode changes, unlocking and replacement loads cancel stale responses", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const requests = [first, second];
  const signals = [];
  const cache = createPromptBindings(signal => {
    signals.push(signal);
    return requests.shift().promise;
  }, assert.fail);
  const initial = cache.reload();
  cache.select("B", prompts, assert.fail);
  const replacement = cache.reload();
  assert.ok(signals[0].aborted);
  cache.cancel();
  assert.ok(signals[1].aborted);
  first.resolve({bindings: {B: onB}});
  second.resolve({bindings: {B: onNone}});
  await Promise.all([initial, replacement]);
  assert.equal(cache.pending(), null);
  cache.select("B", prompts, assert.fail);
});

test("an old service has no history, while submissions in the open draft still work", async () => {
  const cache = createPromptBindings(async () => { throw Object.assign(new Error(), {status: 404}); }, assert.fail);
  await cache.reload();
  cache.select("B", prompts, assert.fail);
  cache.accept(job, submitted, true);
  let restored;
  cache.select("B", boundModules(prompts, onB), modules => restored = modules);
  assert.deepEqual(restored, prompts);
});
