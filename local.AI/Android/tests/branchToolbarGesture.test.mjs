import test from "node:test";
import assert from "node:assert/strict";
import {branchToolbarGesture} from "../workbench/src/branchToolbarGesture.js";

function fixture(t, id = "in", disabled = false, getZoomDistance) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const previous = globalThis.window, doc = globalThis.document;
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  const strip = Object.assign(new EventTarget(), {
    scrollTop:0, getBoundingClientRect:() => ({left:0,top:0,right:200,bottom:160}),
  });
  const captures = new Set(), zooms = [], drops = [];
  const button = Object.assign(strip, {
    dataset:{shortcut:id}, classList:{add(){},remove(){}},
    getAttribute:() => String(disabled),
    closest:selector => selector === "[data-shortcut-list]" ? strip : button,
    setPointerCapture:key => captures.add(key),
    releasePointerCapture:key => captures.delete(key),
    hasPointerCapture:key => captures.has(key),
  });
  const target = {dataset:{shortcut:"fit"},classList:button.classList,
    getBoundingClientRect:() => ({left:130,top:80,right:170,bottom:120,width:40,height:40})};
  strip.querySelectorAll = () => [target];
  strip.contains = node => node === button;
  const dispose = branchToolbarGesture(strip, {zoom:r => zooms.push(r),onReorder:(a,b) => drops.push([a,b]),getZoomDistance});
  t.after(() => {
    dispose();
    if (previous) globalThis.window = previous; else delete globalThis.window;
    if (doc) globalThis.document = doc; else delete globalThis.document;
  });
  const pointer = (name,y=100,x=50) => strip.dispatchEvent(Object.assign(new Event("pointer"+name),
    {pointerId:1,button:0,clientX:x,clientY:y}));
  const click = (detail=1) => strip.dispatchEvent(Object.assign(new Event("click",{cancelable:true}),{detail}));
  return {pointer,click,zooms,drops,strip,captures,dispose,hold:() => t.mock.timers.tick(400)};
}

for (const [id,ratio] of [["in",2],["out",.5]]) test(id + " keeps taps and distinguishes upward scrubbing from held reorder", t => {
  const {pointer,click,zooms,drops,hold,captures} = fixture(t,id);
  pointer("down");
  pointer("up",97);
  assert.ok(click());
  assert.deepEqual(zooms,[]);
  for (const held of [false,true]) {
    pointer("down");
    if (held) hold();
    pointer("move",20);
    assert.equal(zooms.at(-1),Math.sqrt(ratio));
    pointer("move",-60);
    pointer("up",-60);
    assert.equal(click(),false);
    assert.equal(captures.size,0);
  }
  assert.equal(zooms.length,4);
  assert.deepEqual(drops,[]);
  pointer("down");
  hold();
  pointer("move",100,150);
  pointer("up",100,150);
  assert.deepEqual(drops,[[id,"fit"]]);
  assert.equal(click(),false);
  assert.ok(click(0));
});

test("inactive pins allow scroll before hold and reorder after hold, cancellation never commits", t => {
  const {pointer,strip,click,drops,zooms,hold,dispose,captures} = fixture(t,"expand",true);
  pointer("down");
  pointer("move",70);
  hold();
  pointer("up",70);
  assert.equal(strip.scrollTop,30);
  assert.equal(click(),false);
  for (const end of ["cancel","up","dispose"]) {
    pointer("down");
    hold();
    pointer("move",100,150);
    if (end === "dispose") dispose();
    else pointer(end,100,150);
    assert.equal(captures.size,0);
  }
  assert.deepEqual(drops,[["expand","fit"]]);
  assert.deepEqual(zooms,[]);
});

test("zoom distance is bounded and sampled once for each swipe", t => {
  let distance = 100;
  const {pointer,zooms} = fixture(t,"out",false,() => distance);
  pointer("down");
  pointer("move",50);
  distance = 200;
  pointer("up",0);
  assert.deepEqual(zooms,[2 ** -.5,2 ** -.5]);
  for (const [value,expected] of [[200,200],[0,60],[900,360],[NaN,160],[Infinity,160]]) {
    distance = value;
    pointer("down");
    pointer("up",0);
    assert.equal(zooms.at(-1),2 ** (-100 / expected));
  }
});
