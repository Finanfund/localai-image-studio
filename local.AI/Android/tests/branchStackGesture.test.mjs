import test from "node:test";
import assert from "node:assert/strict";
import {stackGesture} from "../workbench/src/branchStackGesture.js";

const photo = {key:"job:0"}, other = {key:"job:1"}, pending = {key:"queue:0", pending:true};
const stack = {id:"group", cards:[photo,other,pending], expanded:false};

function fixture() {
  const gesture = stackGesture();
  function tap(card, time, node = stack, mode = true, selected = null, open) {
    gesture.begin();
    return gesture.activate(node,card,selected,mode,time,open);
  }
  return {gesture,tap};
}

test("same image toggles once per pair, reversal requires a new pair", () => {
  const {tap} = fixture();
  const open = {...stack,expanded:true};
  assert.equal(tap(photo,10),"select");
  assert.equal(tap(photo,130),"toggle");
  assert.equal(tap(photo,180,open),"select");
  assert.equal(tap(photo,280,open),"toggle");
  assert.equal(tap(photo,300),"select");
  assert.equal(tap(photo,710),"select");
});

test("rapid taps across photos, groups or expansion changes never form a pair", () => {
  const {tap} = fixture();
  const open = {...stack,expanded:true};
  assert.equal(tap(photo,0,open),"select");
  assert.equal(tap(other,80,open),"select");
  assert.equal(tap(other,130,{...open,id:"different"}),"select");
  assert.equal(tap(photo,180,open),"select");
  assert.equal(tap(photo,220),"select");
});

test("cancel, pinch and held or dragged pointers interrupt the pair", () => {
  const {tap, gesture} = fixture();
  assert.equal(tap(photo,10),"select");
  gesture.begin(); // Surface camera swallowed the click.
  assert.equal(tap(photo,130),"select");
  gesture.reset();
  assert.equal(tap(photo,160),"select");
  gesture.begin();
  gesture.reset();
  assert.equal(tap(photo,215),"select");
});

test("button mode and single images retain select, preview and snapshot behavior", () => {
  const {tap} = fixture();
  assert.equal(tap(photo,0,stack,false,null),"select");
  assert.equal(tap(photo,130,stack,false,photo),"preview");
  assert.equal(tap(pending,200,stack,false),"snapshot");
  assert.equal(tap(photo,230,{...stack,cards:[photo]},true,photo),"preview");
  assert.equal(tap(pending,260,{...stack,cards:[pending]}),"snapshot");
  assert.equal(tap(pending,300),"select");
  assert.equal(tap(pending,420),"toggle");
});

test("selected outputs and pending slots open after the double tap window, including across live updates", t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {tap,gesture} = fixture(), calls = [];
  assert.equal(tap(photo,0),"select");
  t.mock.timers.tick(600);
  assert.deepEqual(calls,[]);
  assert.equal(tap(photo,600,stack,true,photo,() => calls.push("preview")),"wait");
  gesture.reconcile({...stack},{...photo});
  t.mock.timers.tick(339);
  assert.deepEqual(calls,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(calls,["preview"]);
  assert.equal(tap(pending,1200,stack,true,pending,() => calls.push("snapshot")),"wait");
  t.mock.timers.tick(350);
  assert.deepEqual(calls,["preview","snapshot"]);
});

test("second contact cancels before release, including pans, pinches and double taps", t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {tap,gesture} = fixture();
  const unexpected = () => assert.fail("cancelled action");
  assert.equal(tap(photo,0,stack,true,photo,unexpected),"wait");
  t.mock.timers.tick(180);
  gesture.begin();
  t.mock.timers.tick(600);
  assert.equal(gesture.activate(stack,photo,photo,true,220,unexpected),"toggle");
  assert.equal(tap(pending,900,stack,true,pending,unexpected),"wait");
  gesture.begin();
  t.mock.timers.tick(400);
  assert.equal(tap(photo,1400,stack,true,photo,unexpected),"wait");
  gesture.reset(); // Toolbar, project change, navigation or unmount.
  t.mock.timers.tick(500);
});

test("changing photo, publishing a pending slot and explicit activation never open a stale image", t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {tap,gesture} = fixture();
  const unexpected = () => assert.fail("stale preview");
  const open = {...stack,expanded:true};
  assert.equal(tap(photo,0,open,true,photo,unexpected),"wait");
  assert.equal(tap(other,80,open,true,photo,unexpected),"select");
  t.mock.timers.tick(500);
  assert.equal(tap(other,600,open,true,other,unexpected),"wait");
  assert.equal(tap(other,640,open,false,other,unexpected),"preview");
  t.mock.timers.tick(500);
  assert.equal(tap(pending,1300,open,true,pending,unexpected),"wait");
  gesture.reconcile(open,{key:pending.key,output:{url:"published"}});
  t.mock.timers.tick(500);
});
