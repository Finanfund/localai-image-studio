import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {placeBranches} from "../workbench/src/branchPlacement.js";
import {floatPanels, readPanels, resolvePanels, writePanels} from "../workbench/src/branchPanels.js";
import {openAllPanels, tidyLayout, togglePanel} from "../workbench/src/branchLayoutState.js";

const rows = ["a","b","c"].map((id,created) => ({id,groupKey:id,created,
  outputs:Array.from({length:4},(_,index) => ({index}))}));
const natural = buildBranchTree(rows);
const view = {x:481,y:-545,width:390,height:655,z:1};
const pins = {a:{x:38,y:510,movedAt:1},b:{x:40,y:524,movedAt:2},c:{x:63,y:542,movedAt:3}};
const base = placeBranches(natural,pins,null,false);
const manual = {dx:127,dy:-83,cx:-134,cy:675,moved:true,movedAt:51};
const stack = (tree,id) => tree.nodes.find(n => n.id === id);
const pose = tree => tree.nodes.map(({id,x,y,w,h,expanded}) => [id,x,y,w,h,expanded]);

for (const avoid of [true,false]) {
  test("edge-clamped expansion and folded pins are reversible with avoidance " + avoid, () => {
    const initial = {a:{dx:0,dy:0},c:manual};
    const render = panels => floatPanels(base,panels,"compact",avoid);
    const folded = render(initial);
    const first = togglePanel(base,stack(folded,"b"),initial,{},"compact",view);
    const opened = render(first);
    const closed = togglePanel(base,stack(opened,"b"),first,{},"compact",view);
    assert.deepEqual(pose(render(closed)),pose(folded));
    const restored = togglePanel(base,stack(folded,"b"),closed,first,"compact",{...view,x:0,y:0});
    assert.deepEqual(pose(render(restored)),pose(opened));
    assert.deepEqual(render(restored).edges,opened.edges);
  });

  test("tidy and manual centers survive individual and bulk toggles with avoidance " + avoid, () => {
    const tidy = tidyLayout(rows,natural,{b:{dx:0,dy:0},a:manual},{direction:"vertical"});
    const arranged = placeBranches(natural,tidy.pins,null,false);
    const render = panels => floatPanels(arranged,panels,"vertical",avoid);
    const start = {...tidy.panels,c:manual};
    const closed = togglePanel(arranged,stack(render(start),"a"),start,{},"vertical",view);
    const reopened = togglePanel(arranged,stack(render(closed),"a"),closed,start,"vertical",view);
    assert.deepEqual(pose(render(reopened)),pose(render(start)));
    assert.deepEqual(Object.keys(reopened),Object.keys(start));
    assert.deepEqual(pose(render(openAllPanels(arranged.nodes,{},start))),pose(render(start)));
    assert.deepEqual(pose(render(openAllPanels(arranged.nodes,closed,start))),pose(render(start)));
  });
}

test("a remembered pending center migrates without changing visibility or replacing a known group", () => {
  const memory = new Map();
  const storage = {getItem:key => memory.get(key), setItem:(k,v) => memory.set(k,v),removeItem:key => memory.delete(key)};
  writePanels(storage,"positions",{"running-b":manual});
  writePanels(storage,"open",{});
  const saved = resolvePanels(natural,readPanels(storage,"positions"),new Set(["running-b"]));
  assert.deepEqual(saved,{b:manual});
  assert.deepEqual(readPanels(storage,"open"),{});
  assert.deepEqual(resolvePanels(natural,{"running-b":manual},new Set(["b","running-b"])),{});
  assert.deepEqual(togglePanel(base,stack(base,"b"),{},saved,"compact",view),{b:manual});
});
