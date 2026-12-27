import assert from "node:assert/strict";
import {test} from "node:test";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {placeBranches} from "../workbench/src/branchPlacement.js";
import {floatPanels} from "../workbench/src/branchPanels.js";
import {imagePercent, openAllPanels, readLayoutSettings, tidyLayout} from "../workbench/src/branchLayoutState.js";

test("layout defaults allow floating and image percentages stay integral and bounded", () => {
  assert.deepEqual(readLayoutSettings(new Map()), {avoid:false,imageSize:100});
  assert.deepEqual(readLayoutSettings({getItem:key => key.endsWith("avoid") ? "1" : "175"}),
    {avoid:true,imageSize:175});
  assert.deepEqual(["bad",null,60,120.7,500].map(imagePercent), [100,100,75,121,200]);
});

function row(id, count, parent) {
  return {id, groupKey:id, promptKey:id, created:1, parent,
    outputs:Array.from({length:count}, (_, index) => ({index}))};
}
const rows = [row("a",6),row("b",2),row("c",1,{version:"a",index:1}),row("d",3,{version:"b",index:0}),
  row("e",5,{version:"a",index:0})];

test("opening every stack preserves moved panels and skips singles", () => {
  const saved = {a:{dx:200,dy:-50,movedAt:8,cx:20,cy:30}};
  const all = openAllPanels(buildBranchTree(rows).nodes,saved);
  assert.deepEqual(all,{a:saved.a,b:{dx:0,dy:0},d:{dx:0,dy:0},e:{dx:0,dy:0}});
  assert.deepEqual(Object.keys(saved),["a"]);
});

for (const direction of ["horizontal","compact","vertical"]) {
  test("tidy keeps expanded geometry and folded descendants after reload in " + direction, () => {
    const display = {titles:true,actions:true,imageSize:175,direction};
    const natural = buildBranchTree(rows,undefined,display);
    const saved = tidyLayout(rows,natural,{a:{dx:9,dy:9,movedAt:15},b:{dx:0,dy:0}},display);
    const {pins,panels} = JSON.parse(JSON.stringify(saved));
    const arranged = buildBranchTree(rows,new Set(["a","b"]),display);
    if (direction === "horizontal") assert.notDeepEqual(arranged.nodes.map(n => n.id),natural.nodes.map(n => n.id));
    const shift = natural.nodes[0].x-arranged.nodes[0].x;
    for (const avoid of [false,true]) {
      const base = placeBranches(natural,pins,null,false);
      const tree = floatPanels(base,panels,direction,avoid);
      for (const node of tree.nodes) {
        const expected = arranged.nodes.find(n => n.id === node.id);
        assert.deepEqual([node.x,node.y,node.w,node.h],[expected.x+shift,expected.y,expected.w,expected.h]);
      }
    }
    assert.deepEqual(tidyLayout(rows,natural,{},display),{pins:{},panels:{}});
  });
}
