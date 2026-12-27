import test from "node:test";
import assert from "node:assert/strict";
import {handoff} from "../workbench/src/branchHandoff.js";

function harness(t, choice = null) {
  const before = globalThis.window;
  globalThis.window = {matchMedia: () => ({matches:false})};
  t.after(() => {globalThis.window = before;});
  const calls = [];
  const frame = {
    style:{},
    animate(frames) {
      const {promise,resolve} = Promise.withResolvers();
      const a = {frames,finished:promise,finish:resolve,reverse(){this.reversed = true;},
        cancel(){this.afterCancel = frame.style.opacity;}};
      calls.push(a);
      return a;
    },
  };
  const modal = {open:true,querySelector(selector) {
    if (selector === ".branch-frame") return frame;
    assert.equal(selector,".branch-choice[open]");
    return choice;
  }};
  return {frame,calls,go:(opening,enabled=true) => handoff(modal,opening,enabled)};
}

test("the last frame stays on Home even when React removes the dialog later",async t => {
  const {calls,go,frame} = harness(t);
  const enter = go(true);
  assert.deepEqual(calls[0].frames,[{opacity:0},{opacity:1}]);
  calls[0].finish();
  await enter;
  assert.equal(calls[0].afterCancel,"1");
  const exit = go(false);
  assert.deepEqual(calls[1].frames,[{opacity:1},{opacity:0}]);
  calls[1].finish();
  await exit;
  assert.equal(calls[1].afterCancel,"0");
  assert.equal(frame.style.opacity,"0");
});

test("an immediate Back reverses the incoming frame without starting another fade",async t => {
  const {calls,go,frame} = harness(t);
  const enter = go(true);
  const exit = go(false);
  assert.equal(calls.length,1);
  assert.equal(calls[0].reversed,true);
  calls[0].finish();
  await Promise.all([enter,exit]);
  assert.equal(frame.style.opacity,"0");
});

test("disabling transitions still leaves the correct screen visible",async t => {
  const {calls,go,frame} = harness(t);
  await go(true,false);
  assert.equal(frame.style.opacity,"1");
  await go(false,false);
  assert.equal(frame.style.opacity,"0");
  assert.equal(calls.length,0);
});


test("reduced motion reveals the destination immediately", async t => {
  const {calls,go,frame} = harness(t);
  window.matchMedia = () => ({matches:true});
  await go(true);
  assert.equal(frame.style.opacity,"1");
  await go(false);
  assert.equal(frame.style.opacity,"0");
  assert.equal(calls.length,0);
});

test("applying a branch fades the choice and map together with opacity alone", async t => {
  const choice = {style:{}};
  const {frame,calls,go} = harness(t,choice);
  choice.animate = frame.animate;
  const exit = go(false);
  assert.equal(calls.length,2);
  for (const animation of calls) {
    assert.deepEqual(animation.frames,[{opacity:1},{opacity:0}]);
    animation.finish();
  }
  await exit;
  assert.equal(choice.style.opacity,"0");
  assert.equal(frame.style.opacity,"0");
});
