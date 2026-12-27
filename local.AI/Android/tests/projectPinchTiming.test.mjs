import {test} from "node:test";
import assert from "node:assert/strict";
import {mobileProjectStops, projectGesture, projectPinchFrame} from "../workbench/src/projectPinch.js";

function gesture(base, duration = 200) {
  const densityAt = projectGesture(base, 240, mobileProjectStops);
  const state = {value:base, shown:base, duration, last:0};
  return {
    move(travel) { state.value = densityAt(240 / 1.55 ** travel); },
    release(ms) { state.released = ms; },
    frame(now) {
      state.shown = projectPinchFrame(state, now);
      state.last = now;
      return state.shown;
    },
  };
}

for (const hz of [60,120]) {
  test(`quick release before first paint takes a full adjacent interval at ${hz} Hz`, () => {
    for (const duration of [200,400]) for (const travel of [-6,-.6,.6,6]) {
      const pinch = gesture(1,duration);
      pinch.move(travel);
      pinch.release(3);
      let previous = 1;
      for (let frame = 1; frame <= hz * duration / 1000 + 1; frame++) {
        const now = frame * 1000 / hz;
        const value = pinch.frame(now);
        const step = (value-previous)*Math.sign(travel);
        assert.ok(step >= 0 && step <= 1000 / hz / duration + 1e-10);
        if (now < duration) assert.ok(Math.abs(value-1) < 1);
        previous = value;
      }
      assert.equal(mobileProjectStops[previous],travel > 0 ? 3 : 0);
    }
  });

  test(`slow movement follows fingers and quick reversal drops the previous goal at ${hz} Hz`, () => {
    const pinch = gesture(1);
    for (let frame = 1; frame <= hz/2; frame++) {
      const now = frame * 1000 / hz;
      pinch.move(now/1000);
      assert.ok(Math.abs(pinch.frame(now)-(1+now/1000)) < 1e-9);
    }
    pinch.move(4);
    const peak = pinch.frame(500+1000/hz);
    pinch.move(-4);
    pinch.release(503+1000/hz);
    const next = pinch.frame(500+2000/hz);
    assert.ok(next < peak && peak-next <= 1000/hz/200+1e-9);
    assert.equal(pinch.frame(750),1);
  });
}

test("zero duration keeps original tracking and snap, reduced motion uses only whole stops", () => {
  const p = gesture(1,0);
  p.move(.75);
  assert.ok(Math.abs(p.frame(5)-1.75) < 1e-9);
  p.release(10);
  assert.equal(p.frame(77.5),1.96875);
  assert.equal(p.frame(145),2);
  const state = {value:.55,shown:0,last:0,duration:400,reduced:true};
  assert.equal(projectPinchFrame(state,1),1);
  assert.equal(projectPinchFrame({...state,value:.45},2),0);
});
