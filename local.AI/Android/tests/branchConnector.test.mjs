import assert from "node:assert/strict";
import {test} from "node:test";
import {dragLayer} from "../workbench/src/branchMotion.js";
import {connector, sourceAnchor} from "../workbench/src/branchConnector.js";

const parent = {id:"p",x:0,y:0,w:100,h:100};

function route(child, side, source) {
  const edge = connector(parent, {id:"c", ...child}, source);
  assert.equal(edge.incomingSide, side);
  assert.match(edge.path, /^M\S+ \S+ C\S+( \S+){5}$/);
  const coords = edge.path.replace(/[MC]/g, "").split(" ").map(Number);
  assert.ok(coords.every(Number.isFinite));
  // Monotone control polygons cannot reverse or loop, even under overlap.
  for (const axis of [0,1]) {
    const direction = Math.sign(coords[axis+6] - coords[axis]);
    for (let i = axis; i < 6; i += 2) {
      const step = coords[i+2] - coords[i];
      assert.ok(step === 0 || Math.sign(step) === direction);
    }
  }
  return coords;
}

test("a one-pixel vertical gap does not force an almost horizontal arrow onto the top edge", () => {
  for (const [x,y,side,tip] of [[8000,101,"left",8000],[-8100,-101,"right",-8000]]) {
    const [sx,sy,,,u,v,tx,ty] = route({x,y,w:100,h:100},side);
    assert.deepEqual([sx,sy,tx,ty],[50,100,tip,y+50]);
    assert.equal(v,ty);
    assert.ok((tx-u)*x > 0);
  }
});

test("diagonal links enter the near end of wide and tall panels and keep the photo centerline", () => {
  const source = {key:"photo",x:10,y:60,w:20,h:20};
  const wide = route({x:120,y:170,w:5000,h:90},"top",source);
  assert.deepEqual(wide.slice(0,2),[20,80]);
  assert.deepEqual(wide.slice(-2),[136,170]);
  assert.ok(wide[4] === 136 && wide[5] < 170);
  const tall = route({x:-170,y:110,w:100,h:5000},"right",source);
  assert.deepEqual(tall.slice(0,2),[20,80]);
  assert.deepEqual(tall.slice(-2),[-70,126]);
  assert.ok(tall[4] > -70 && tall[5] === 126);
});

test("subpixel gaps, touching edges and overlapping rectangles stay finite and monotone", () => {
  for (const y of [-100.01,-100,-98,0]) {
    route({x:3,y,w:100,h:100}, y === 0 ? "left" : "bottom");
  }
  route({...parent},"top");
  route({x:100.01,y:12,w:10,h:10},"left");
});


test("children in all directions share one point on the exact source photo", () => {
  const source = {key:"photo",x:10,y:60,w:20,h:20};
  for (const [x,y,side] of [[0,200,"top"], [0,-200,"bottom"], [200,0,"left"], [-200,0,"right"]]) {
    const points = route({x,y,w:100,h:100},side,source);
    assert.deepEqual(points.slice(0,2),[20,80]);
  }
});

test("dragging an expanded panel keeps every outgoing curve and saved dot on its photo", t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{configurable:true,value:{matchMedia:() => ({matches:true})}});
  t.after(() => previous ? Object.defineProperty(globalThis,"window",previous) : delete globalThis.window);
  const card = {key:"a:1",x:160,y:130,w:154,h:128};
  const panel = {...parent,expanded:true,cards:[card],w:326,h:270};
  const children = [{...parent,id:"left",x:-600}, {...parent,id:"top",y:-600}, {...parent,id:"lower",y:600}];
  const edges = children.map(child => ({...connector(panel,child,card),sourceDot:sourceAnchor(panel,card)}));
  const tree = {nodes:[panel,...children],edges};
  const paths = edges.map(edge => ({dataset:{child:edge.to},setAttribute(_,d){this.d=d;}}));
  const layer = dragLayer({querySelectorAll:q => q.startsWith("path") ? paths : []},tree,"p");
  layer.draw(tree,{x:3.5,y:-4.25});
  for (const [i,edge] of layer.read().edges.entries()) {
    assert.deepEqual(edge.sourceDot,{x:240.5,y:253.75});
    assert.ok(paths[i].d.startsWith("M240.5 253.75 C"));
    assert.equal(paths[i].d,edge.path);
  }
  layer.clear();
});
