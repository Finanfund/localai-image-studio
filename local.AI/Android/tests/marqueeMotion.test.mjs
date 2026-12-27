import {test} from "node:test";
import assert from "node:assert/strict";
import {createMarqueeMotion} from "../workbench/src/marqueeMotion.js";

function fixture() {
  const observers = [], frames = [], animations = [];
  const document = Object.assign(new EventTarget(), {documentElement:{dataset:{}}, hidden:false});
  const reduced = Object.assign(new EventTarget(), {matches:false});
  class Observer {
    targets = new Set();
    constructor(fn) {this.notify = fn; observers.push(this);}
    observe(node) {this.targets.add(node);}
    unobserve(node) {this.targets.delete(node);}
  }
  const controller = createMarqueeMotion({document, matchMedia:() => reduced, ResizeObserver:Observer,
    IntersectionObserver:Observer, requestAnimationFrame:fn => frames.push(fn),
    DOMMatrixReadOnly:class {m41 = -31;}, getComputedStyle:() => ({transform:"matrix(1,0,0,1,-31,0)"})});
  const [resize,viewport] = observers;
  let reads = 0;
  function label(width, lines = 1, manual = false) {
    const text = {
      clientWidth:100, clientHeight:lines*20, scrollHeight:20, width,
      get scrollWidth() {reads++; return this.width;},
      animate(keys,timing) {
        const animation = {keys,timing,cancel() {this.stopped = true;}};
        animations.push(animation);
        return animation;
      },
    };
    const node = Object.assign(new EventTarget(), {firstElementChild:text, clientWidth:100,
      textContent:"title", isConnected:true, dataset:{lines:String(lines)}, hasAttribute:() => manual});
    node.cleanup = controller.watch(node);
    controller.changed(node);
    return node;
  }
  function enter(...labels) {
    viewport.notify(labels.map(target => ({target,isIntersecting:true})));
    resize.notify(labels.filter(n => resize.targets.has(n)).map(target => ({target,contentRect:{width:target.clientWidth}})));
  }
  function flush() {
    assert.ok(frames.length <= 1);
    frames.shift()?.();
  }
  return {controller, label, document, reduced, observers, viewport, resize, animations, enter, flush, reads:() => reads};
}

test("500 labels share observers and one measurement batch, moving only visible overflow", () => {
  const f = fixture();
  const labels = Array.from({length:500}, (_,i) => f.label(i % 2 ? 100 : 200));
  assert.equal(f.observers.length,2);
  assert.equal(f.viewport.targets.size,500);
  assert.equal(f.reads(),0);
  f.enter(...labels.slice(0,10));
  f.flush();
  assert.equal(f.resize.targets.size,10);
  assert.equal(f.animations.length,5);
  assert.equal(f.reads(),15);
  const {keys,timing} = f.animations[0];
  assert.equal(keys[1].transform,"none");
  assert.equal(keys[2].transform,"translateX(-100px)");
  assert.equal(keys[3].transform,keys[2].transform);
  assert.ok(keys[1].offset > 0 && keys[1].offset < keys[2].offset && keys[2].offset < 1);
  assert.equal(timing.iterations,Infinity);
  assert.equal(timing.easing,"linear");
  labels.forEach(node => node.cleanup());
  assert.equal(f.resize.targets.size + f.viewport.targets.size,0);
  assert.ok(f.animations.every(animation => animation.stopped));
});

test("text and width changes recheck fit, and two visible lines stay still", () => {
  const f = fixture();
  const node = f.label(100,2);
  f.enter(node);
  f.flush();
  assert.equal(f.animations.length,0);
  node.textContent = "a three line title";
  node.firstElementChild.scrollHeight = 60;
  Object.defineProperty(node.firstElementChild,"scrollWidth",{get:() => "moving" in node.dataset ? 230 : 100});
  f.controller.changed(node);
  f.flush();
  assert.equal(f.animations.length,1);
  f.controller.changed(node);
  f.flush();
  assert.equal(f.animations.length,1);
  node.firstElementChild.scrollHeight = 40;
  f.resize.notify([{target:node,contentRect:{width:150}}]);
  f.flush();
  assert.ok(f.animations[0].stopped);
  assert.equal(node.dataset.moving,undefined);
});

test("preference, background, system motion and scrolling out stop work and suppress queued measurements", () => {
  const f = fixture(), node = f.label(150);
  f.enter(node);
  f.flush();
  f.document.documentElement.dataset.scrollLongText = "false";
  f.controller.refresh();
  assert.ok(f.animations[0].stopped);
  assert.equal(node.dataset.moving,undefined);
  assert.equal(f.resize.targets.size,0);
  f.document.documentElement.dataset.scrollLongText = "true";
  f.controller.refresh();
  f.flush();
  assert.equal(f.animations.length,2);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event("visibilitychange"));
  assert.ok(f.animations[1].stopped);
  f.reduced.matches = true;
  f.document.hidden = false;
  f.document.dispatchEvent(new Event("visibilitychange"));
  f.flush();
  assert.equal(f.animations.length,2);
  f.reduced.matches = false;
  f.reduced.dispatchEvent(new Event("change"));
  f.viewport.notify([{target:node,isIntersecting:false}]);
  f.flush();
  assert.equal(f.animations.length,2);
  f.enter(node);
  node.cleanup();
  f.flush();
  assert.equal(f.animations.length,2);
});

test("manual gallery title transfers the current offset without blocking pointer input", () => {
  const f = fixture(), node = f.label(150,1,true);
  f.enter(node);
  f.flush();
  assert.equal(node.dispatchEvent(new Event("pointerdown",{cancelable:true})), true);
  assert.ok(f.animations[0].stopped);
  assert.equal(node.scrollLeft,31);
  assert.equal(node.dataset.scrubbing,"true");
  node.cleanup();
  assert.equal(node.scrollLeft,0);
});
