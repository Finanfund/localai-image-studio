import assert from "node:assert/strict";
import test from "node:test";
import {submissionDocument} from "../workbench/src/generation.js";

test("new jobs can randomize the full 64-bit seed without changing the draft", t => {
  const settings = Object.freeze({seed: "42", count: 4});
  const draft = Object.freeze({settings, primary: "sample"});
  const seeds = [18446744073709551615n, 0n];
  const random = t.mock.method(crypto, "getRandomValues", values => {
    assert.ok(values instanceof BigUint64Array);
    values[0] = seeds.shift();
    return values;
  });
  assert.equal(submissionDocument(draft).settings.seed, "42");
  assert.equal(submissionDocument(draft, false).settings.seed, "42");
  assert.equal(random.mock.callCount(), 0);
  const first = submissionDocument(draft, true);
  const second = submissionDocument(draft, true);
  assert.deepEqual(first, {settings: {seed: "18446744073709551615", count: 4}, primary: "sample"});
  assert.equal(second.settings.seed, "0");
  assert.equal(random.mock.callCount(), 2);
  assert.equal(draft.settings.seed, "42");
});
