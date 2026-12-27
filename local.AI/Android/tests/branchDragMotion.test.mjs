import {test} from "node:test";
import assert from "node:assert/strict";
import {dragLayer} from "../workbench/src/branchMotion.js";
import {connector} from "../workbench/src/branchTree.js";

function fixture(t,reduced) {
  let now = 0, serial = 0;
  const frames = new Map();
  const controls = {
    window:{matchMedia:() => ({matches:reduced})},
    requestAnimationFrame:fn => {frames.set(++serial,fn); return serial;},
    cancelAnimationFrame:id => frames.delete(id),
  };
  for (const [key,value] of Object.entries(controls)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  t.mock.method(performance,"now",() => now);
  function tree(x,y) {
    const nodes = [{id:"a",x,y:0,w:100,h:100},{id:"b",x:0,y,w:100,h:100}];
    return {nodes,edges:[connector(...nodes)]};
  }
  const initial = tree(0,180);
  const nodes = initial.nodes.map(n => ({style:{},dataset:{nodeId:n.id}}));
  const path = {dataset:{child:"b"},setAttribute(_,d) {this.d = d;}};
  const layer = dragLayer({querySelectorAll:q => q.startsWith("path") ? [path] : nodes},initial,"a");
  return {layer,tree,path,initial,frames,step(time) {
    now = time;
    const next = [...frames.values()];
    frames.clear();
    next.forEach(fn => fn(now));
  }};
}

test("dragged node tracks the pointer while a neighbor and its link ease and retarget together", t => {
  const {layer,tree,frames,step,path,initial} = fixture(t,false);
  layer.draw(tree(100,300),{x:120,y:0});
  assert.equal(layer.read().nodes[0].x,120);
  assert.equal(layer.read().nodes[1].y,180);
  step(32);
  const midway = layer.read();
  assert.ok(midway.nodes[1].y > 180 && midway.nodes[1].y < 300);
  assert.equal(midway.edges[0].path,connector(...midway.nodes).path);
  layer.draw(tree(130,220));
  assert.equal(layer.read().nodes[1].y,midway.nodes[1].y);
  step(180);
  assert.equal(layer.read().nodes[1].y,220);
  assert.equal(frames.size,0);
  layer.draw(tree(20,340));
  layer.clear();
  assert.equal(frames.size,0);
  assert.equal(path.d,initial.edges[0].path);
});

test("reduced motion sets destinations synchronously without scheduling a frame", t => {
  const {layer,tree,frames} = fixture(t,true);
  const next = tree(200,40);
  layer.draw(next);
  assert.equal(layer.read().nodes[1].y,40);
  assert.equal(layer.read().edges[0].path,next.edges[0].path);
  assert.equal(frames.size,0);
  layer.clear();
});
