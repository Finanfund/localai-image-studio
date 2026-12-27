import test from "node:test";
import assert from "node:assert/strict";
import {compareAt, compareLayout, compareOffset} from "../workbench/src/compareLayout.js";

test("old or invalid preferences retain toolbar and safe placement", () => {
  const original = {mode:"toolbar", x:.92, y:.78};
  assert.deepEqual(compareLayout(), original);
  assert.deepEqual(compareLayout({mode:"bad", x: "left", y: NaN}), original);
  assert.deepEqual(compareLayout({mode:"floating", x:-1, y:3}), {mode:"floating", x:0, y:1});
});

test("placement is invertible and the entire button stays reachable", () => {
  for (const [width,height] of [[400,676],[320,490],[801,246],[380,60],[55,54]]) {
    for (const [x,y] of [[-200,-500],[width+100,height+200],[width*.7,height*.35],[width/2,height/2]]) {
      const pos = compareAt(x, y, width, height);
      const {left, top} = compareOffset(pos, width, height, false);
      assert.ok(left>=0 && left+48<=width && top>=0 && top+48<=height);
      if (width>60 && height>60) {
        assert.ok(Math.abs(left+24 - Math.max(30,Math.min(width-30,x)))<.001);
        assert.ok(Math.abs(top+24 - Math.max(30,Math.min(height-30,y)))<.001);
      }
    }
  }
});

test("arrow exclusion is local and does not move the saved coordinates", () => {
  const right = Object.freeze({mode:"floating", x:1, y:.5});
  assert.equal(compareOffset(right,400,676,true).left,300);
  assert.equal(compareOffset(right,400,676,false).left,346);
  assert.equal(compareOffset({...right,x:0},400,676,true).left,52);
  assert.equal(compareOffset({...right,x:0,y:1},400,676,true).left,6);
  assert.equal(compareOffset(right,140,220,true).left,46);
});
