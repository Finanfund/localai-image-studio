import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {placeBranches} from "../workbench/src/branchPlacement.js";
import {floatPanels} from "../workbench/src/branchPanels.js";
import {publishedPins} from "../workbench/src/branchRunning.js";
import {appendBranches, tidyLayout} from "../workbench/src/branchLayoutState.js";

const parent = {id:"base",groupKey:"base",created:1,outputs:[{index:0},{index:1},{index:2}]};
const source = {version:"base",index:2};
const job = {id:"a",groupKey:"running-a",created:2,parent:source,state:"running",outputs:[],requested:4};
const queued = {...job,id:"b",groupKey:"running-b",created:3,state:"queued"};
const folded = {base:{x:700,y:850,movedAt:81}};
const opened = {base:{dx:0,dy:0,moved:true,cx:1300,cy:920,movedAt:84}};
const find = (tree,id) => tree.nodes.find(node => node.id === id);

function layout(rows, pins, panels, avoid, prior, seen = new Set(["base"])) {
  const tree = buildBranchTree(rows);
  const next = appendBranches(tree,publishedPins(tree,pins),panels,"compact",avoid,rows,prior,seen);
  return {pins:next,tree:floatPanels(placeBranches(tree,next,null,false),panels,"compact",avoid)};
}

for (const avoid of [false,true]) {
  test("append expanded siblings below the actual source in creation order, avoid=" + avoid, () => {
    const panels = {...opened,"running-a":{dx:0,dy:0},"running-b":{dx:0,dy:0}};
    const {tree,pins} = layout([queued,job,parent],folded,panels,avoid);
    const base = find(tree,"base"), card = base.cards.find(c => c.index === 2);
    const a = find(tree,job.groupKey), b = find(tree,queued.groupKey);
    assert.equal(base.x+base.w/2,1300);
    assert.equal(a.x+a.w/2,base.x+card.x+card.w/2);
    assert.equal(a.y,base.y+base.h+66);
    assert.equal(a.y,b.y);
    assert.ok(b.x >= a.x+a.w+24);
    assert.equal(a.expanded,true);
    assert.equal(pins.base,folded.base);
    const done = {...job,state:"complete",groupKey:"final",outputs:[0,1,2,3].map(index => ({index}))};
    const result = layout([parent,done,queued],JSON.parse(JSON.stringify(pins)),panels,avoid);
    assert.deepEqual(result.pins.final,pins[job.groupKey]);
    const final = find(result.tree,"final");
    assert.deepEqual([final.x,final.y],[a.x,a.y]);
  });
}

test("late review repairs a board-only placement without moving obstacles or overwriting a drag", () => {
  const early = layout([parent,{...job,parent:null}],folded,{},false);
  const blocker = {id:"other",groupKey:"other",created:0,outputs:[{index:0}]};
  const obstacle = {x:700,y:1080,movedAt:80};
  const next = layout([parent,job,blocker],{...early.pins,other:obstacle},{},false,early.tree,new Set(["base","other",job.groupKey]));
  const node = find(next.tree,job.groupKey), fixed = find(next.tree,"other");
  assert.equal(node.x,700);
  assert.ok(node.y >= fixed.y+fixed.h+54);
  assert.equal(fixed.y,obstacle.y);
  assert.equal(next.pins.other,obstacle);
  const manual = {x:50,y:10,movedAt:90};
  assert.equal(layout([parent,job],{...folded,[job.groupKey]:manual},{},false).pins[job.groupKey],manual);
});

test("a finished addition on reopening keeps tidy positions and does not arrange again", () => {
  const old = [parent,{...job,id:"old",groupKey:"old",state:"complete",outputs:[{index:0}]}];
  const saved = tidyLayout(old,buildBranchTree(old),{base:{dx:0,dy:0}},{direction:"compact"});
  const rows = [...old,{...queued,state:"complete",groupKey:"new",outputs:[{index:0}]}];
  const seen = new Set(["base","old"]);
  const {pins,tree} = layout(rows,saved.pins,saved.panels,false,undefined,seen);
  const child = find(tree,"new"), earlier = find(tree,"old"), base = find(tree,"base");
  assert.ok(child.y >= base.y+base.h+54);
  assert.ok(child.x >= earlier.x+earlier.w+24);
  assert.equal(pins.old,saved.pins.old);
  seen.add("new");
  assert.equal(layout(rows,pins,saved.panels,false,tree,seen).pins,pins);
});

test("the first historical index following a board-only frame is not a batch of new submissions", () => {
  const before = layout([{...job,parent:null}],{}, {},false,undefined,new Set());
  const old = {id:"old",groupKey:"old",created:0,outputs:[{index:0}]};
  const rows = [old,parent,job];
  const natural = buildBranchTree(rows);
  const pins = appendBranches(natural,before.pins,{},"compact",false,rows,before.tree);
  assert.deepEqual(Object.keys(pins),[job.groupKey]);
  const child = pins[job.groupKey], base = find(natural,"base");
  assert.equal(child.x,base.x);
  assert.equal(child.y,base.y+base.h+66);
});

test("publishing into a previously unpinned reroll stack drops only the temporary anchor", () => {
  const before = layout([parent,job],{}, {},false);
  const merged = {...job,groupKey:"base",state:"complete",outputs:[{index:0}]};
  const result = layout([parent,merged],before.pins,{},false,before.tree);
  assert.deepEqual(result.pins,{});
  assert.equal(result.tree.nodes.length,2);
});
