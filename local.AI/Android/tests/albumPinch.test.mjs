import {test} from "node:test";
import assert from "node:assert/strict";
import {albumLayout} from "../workbench/src/albumLayout.js";
import {albumPinch} from "../workbench/src/albumPinch.js";

class Element {
  style = {};
  dataset = {};
  isConnected = true;
  children = [];
  append(...nodes) {
    for (const node of nodes) node.parentElement = this;
    this.children.push(...nodes);
  }
  remove() { this.parentElement.children = this.parentElement.children.filter(node => node !== this); }
  replaceChildren() { this.children = []; }
  getContext() { return {drawImage() {}}; }
}

function gesture(t, columns, duration=200, reduced=false, cold=false) {
  let now = 0, serial = 0;
  const frames = new Map(), calls = [], renders = [];
  class Photo extends EventTarget {
    complete = !cold;
    naturalWidth = cold ? 0 : 80;
    naturalHeight = 80;
    hasAttribute() { return true; }
  }
  const globals = {
    localStorage:{getItem:() => String(duration)}, devicePixelRatio:1,
    document:{createElement:() => new Element()}, Image:Photo,
    requestAnimationFrame:callback => {frames.set(++serial,callback); return serial;},
    cancelAnimationFrame:id => frames.delete(id),
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,name,previous) : delete globalThis[name]);
  }
  t.mock.method(performance,"now",() => now);
  const items = Array.from({length:200},(_,id) => ({id,thumb:"thumb/"+id}));
  const surface = new Element();
  surface.hidden = true;
  const grid = {querySelectorAll:() => [],querySelector:() => null,
    parentElement:{getBoundingClientRect:() => ({top:0})}};
  const fingers = (n,y=160) => [{clientX:120-90/n,clientY:y},{clientX:120+90/n,clientY:y}];
  const pinch = albumPinch({surface,grid,items,columns,anchor:{index:76,y:160,fraction:.4},
    view:{scale:1,rect:{top:0,left:0}},pool:new Map(),top:0,bottom:320,touches:fingers(columns),
    layoutForColumns:n => { renders.push(n); return albumLayout(items,n,320); },
    reduced,finish:(n,anchor) => calls.push({n,anchor,now})});
  function step(ms=10) {
    now += ms;
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(now);
    assert.ok(surface.children.length <= 3);
  }
  function drain() {
    for (let i=0;i<100 && frames.size;i++) step();
    assert.equal(frames.size,0);
    assert.equal(surface.hidden,true);
    assert.equal(surface.children.length,0);
  }
  return {pinch,move:(n,y) => pinch.move(...fingers(n,y)),step,drain,renders,calls,surface};
}

for (const [start,end] of [[8,3],[3,8]]) {
  test("fast " + start + " to " + end + " paints one neighbour then only the final grid", t => {
    const {move,pinch,step,drain,renders,calls,surface} = gesture(t,start);
    const neighbour = start + Math.sign(end-start);
    for (let i=1;i<=20;i++) {
      move(start + (end-start)*i/20,177);
      step();
      if (i===10) {
        assert.deepEqual(new Set(renders),new Set([start,neighbour]));
        const top = surface.children.find(layer => layer.style.zIndex==="1");
        assert.ok(Number(top.style.opacity) > .45 && Number(top.style.opacity) < .55);
      }
    }
    pinch.end();
    step();
    assert.deepEqual(new Set(renders),new Set([start,neighbour,end]));
    for (let i=0;i<10;i++) step();
    const final = surface.children.find(layer => layer.dataset.columns===String(end));
    assert.equal(Number(final.style.opacity),.5);
    drain();
    assert.deepEqual(calls,[{n:end,anchor:{index:76,y:177,fraction:.4},now:410}]);
  });
}

test("a fast reversal and immediate second pinch commit once and cancel stale frames", t => {
  const {move,pinch,step,drain,renders,calls} = gesture(t,8);
  move(3);
  for (let i=0;i<6;i++) step();
  move(8);
  step();
  pinch.end();
  pinch.complete();
  pinch.clear();
  pinch.complete();
  drain();
  assert.deepEqual(calls.map(call => call.n),[8]);
  assert.ok(renders.every(n => n===7 || n===8));
});

test("cancel while settling discards the gesture without committing or displaying a cold layer", t => {
  const {move,pinch,step,drain,calls,surface} = gesture(t,8,200,false,true);
  move(3);
  step();
  pinch.end();
  step();
  assert.equal(surface.hidden,true);
  pinch.clear();
  drain();
  assert.deepEqual(calls,[]);
});

test("zero preserves the original continuous path", t => {
  const {move,pinch,drain,renders,calls} = gesture(t,8,0);
  move(3);
  pinch.end();
  drain();
  assert.ok([7,6,5,4,3].every(n => renders.includes(n)));
  assert.equal(calls[0].n,3);
});

test("reduced motion immediately commits the final stop", t => {
  const {move,pinch,step,drain,renders,calls} = gesture(t,8,400,true);
  move(3);
  pinch.end();
  step();
  assert.deepEqual(renders,[]);
  assert.equal(calls[0].n,3);
  drain();
});

test("a slow gesture follows the touch and holding between densities never rounds", t => {
  const {move,pinch,step,drain,renders,calls,surface} = gesture(t,8,400);
  for (let i=1;i<=60;i++) {
    move(8-i/40);
    step();
  }
  const opacity = () => Number(surface.children.find(node => node.dataset.columns==="6").style.opacity);
  assert.ok(Math.abs(opacity()-.5)<1e-6);
  step(550);
  assert.ok(Math.abs(opacity()-.5)<1e-6);
  assert.deepEqual(calls,[]);
  move(7);
  for (let i=0;i<22;i++) step();
  pinch.end();
  drain();
  assert.deepEqual(new Set(renders),new Set([8,7,6]));
  assert.deepEqual(calls.map(call => call.n),[7]);
});

test("interrupting a far release commits its destination before a new gesture", t => {
  const {move,pinch,step,drain,calls} = gesture(t,8);
  move(3);
  step();
  pinch.end();
  step();
  step(50);
  pinch.complete();
  pinch.clear();
  drain();
  assert.deepEqual(calls.map(call => call.n),[3]);
});
