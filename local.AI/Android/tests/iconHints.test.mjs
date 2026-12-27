import assert from "node:assert/strict";
import test from "node:test";
import {iconHints} from "../workbench/src/iconHints.js";

function fixture(t) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const held = [], previous = globalThis.window, doc = globalThis.document;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement:{clientWidth:320,clientHeight:640},
    createElement:() => ({style:{},offsetWidth:110,offsetHeight:30,setAttribute(){},remove(){held.pop();}}),
  });
  const root = new EventTarget(), layer = {append:hint => held.push(hint)};
  const button = Object.assign(root, {
    closest:selector => selector === "dialog" ? layer : button,
    contains:target => button === target,
    dataset:{iconHint:"用当前图片新建分支"}, isConnected:true,
    getBoundingClientRect:() => ({left:280,right:320,top:16,bottom:60}),
  });
  const cleanup = iconHints(root);
  t.after(() => {
    cleanup();
    if (previous) globalThis.window = previous; else delete globalThis.window;
    if (doc) globalThis.document = doc; else delete globalThis.document;
  });
  const down = () => root.dispatchEvent(Object.assign(new Event("pointerdown"),
    {button:0,isPrimary:true,pointerId:1,clientX:290,clientY:25}));
  const release = () => window.dispatchEvent(Object.assign(new Event("pointerup"), {pointerId:1}));
  const click = (detail=1) => root.dispatchEvent(Object.assign(new Event("click",{cancelable:true}),{detail}));
  return {held,down,release,click,cleanup,button,wait:() => t.mock.timers.tick(500)};
}

test("a held toolbar icon hints inside the modal, blocks release and preserves subsequent taps", t => {
  const {held,down,release,click,wait} = fixture(t);
  down();
  wait();
  assert.equal(held[0].textContent,"用当前图片新建分支");
  assert.equal(held[0].style.left,"202px");
  assert.equal(held[0].style.top,"68px");
  release();
  assert.equal(held.length,0);
  assert.ok(click(0));
  assert.equal(click(),false);
  down();
  release();
  wait();
  assert.ok(click());
  assert.equal(held.length,0);
});

test("bottom row hints open above the icon under workspace zoom and release cannot fork", t => {
  const {button,down,held,release,click,wait} = fixture(t);
  button.getBoundingClientRect = () => ({left:160,right:215,top:575,bottom:630});
  const make = document.createElement;
  document.createElement = () => ({...make(), currentCSSZoom:1.25});
  down();
  wait();
  assert.equal(held[0].style.top,"422px");
  assert.equal(held[0].style.left,"95px");
  release();
  assert.equal(click(),false);
  assert.equal(held.length,0);
});

test("canvas holds, movement and unmount leave no tooltip timers", t => {
  const {button,down,held,wait,cleanup} = fixture(t);
  down();
  window.dispatchEvent(Object.assign(new Event("pointermove"),{pointerId:1,clientX:260,clientY:25}));
  wait();
  assert.equal(held.length,0);
  const closest = button.closest;
  button.closest = () => null;
  down();
  wait();
  assert.equal(held.length,0);
  button.closest = closest;
  down();
  cleanup();
  wait();
  assert.equal(held.length,0);
});
