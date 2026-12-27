import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree,floatBranch} from "../workbench/src/branchTree.js";
import {publishedGroup,publishedPins,withRunningBranch} from "../workbench/src/branchRunning.js";
import {readScale,scaleFactor,scaleOptions} from "../workbench/src/displayScale.js";

const job = (id,count,parent=null) => ({id,groupKey:id,promptKey:id,parent,created:1,
  outputs:Array.from({length:count},(_,index)=>({index}))});
const history = {versions:[job("a",3),job("b",2,{version:"a",index:1})]};
const view = {width:420,height:700,x:12,y:7,z:.9};
const first = t => t.nodes.find(n=>n.id==="a");

test("three images float two above one, with the final photo centered", () => {
  const base = buildBranchTree(history.versions);
  const next = floatBranch(base,"a","compact",view);
  const [left,right,last] = first(next).cards;
  assert.equal(left.y,right.y);
  assert.ok(last.y > left.y);
  assert.equal(last.x,(left.x+right.x)/2);
  assert.deepEqual(first(next).cards.map(c=>c.index),[0,1,2]);
  assert.equal(first(base).expanded,false);
  assert.equal(first(next).cover.key,first(base).cover.key);
});

test("all temporary directions preserve the other nodes, connectors and fit bounds", () => {
  const base = buildBranchTree(history.versions);
  for (const direction of ["vertical","horizontal","compact"]) {
    const next = floatBranch(base,"a",direction,view);
    const floating = first(next);
    assert.equal(next.edges,base.edges);
    assert.equal(next.width,base.width);
    assert.equal(next.height,base.height);
    for (const n of base.nodes) if (n.id !== "a") assert.equal(next.nodes.find(x=>x.id===n.id),n);
    if (direction==="horizontal") assert.equal(floating.rows,1);
    if (direction==="vertical") assert.equal(floating.columns,1);
    assert.ok(floating.x >= next.panBounds.x);
    assert.ok(floating.x+floating.w <= next.panBounds.x+next.panBounds.width);
  }
});

test("an active job appears at its submitted parent before output, hands off by job and slot", () => {
  const running = {id:"r",created:2,state:"running",outputs:[],progress:{total:3,completed:0},document:{
    groups:[{items:[{id:"source",assetId:"asset"}]}], primary:"source", settings:{count:3},
    branch:{enabled:true,parent:{version:"a",index:1,assetId:"asset"}}}};
  const early = withRunningBranch(history,running);
  const initial = buildBranchTree(early.versions);
  assert.equal(initial.versionCount,2);
  const active = initial.nodes.find(n=>n.running);
  assert.equal(active.cover.key,"r:0");
  assert.equal(active.cards.filter(c=>c.pending).length,3);
  assert.equal(initial.edges.find(e=>e.to===active.id).cardKey,"a:1");
  const real = {...job("r",1,{version:"a",index:1}),state:"running",progress:{total:3,completed:1}};
  const partial = {versions:[real,...history.versions]};
  assert.equal(withRunningBranch(partial,running),partial);
  const tree = buildBranchTree(partial.versions);
  const group = tree.nodes.find(n=>n.id==="r");
  const openId = publishedGroup(tree,active.id);
  assert.equal(openId,group.id);
  assert.equal(floatBranch(tree,openId,"compact",view).nodes.find(n=>n.id===openId).expanded,true);
  const pins = {[active.id]:{x:1,y:-120}};
  assert.deepEqual(publishedPins(tree,pins),{r:{x:1,y:-120}});
  assert.deepEqual(publishedPins(tree,{...pins,r:{x:20,y:18}}),{r:{x:20,y:18}});
  assert.equal(group.cover.key,active.cover.key);
  assert.equal(group.cover.pending,undefined);
  assert.equal(group.running.key,"r:1");
  assert.equal(group.cards.length,3);
  assert.equal(withRunningBranch(history,{...running,state:"cancelled"}),history);
  const finished=buildBranchTree([{...real,state:"complete"},...history.versions]);
  assert.ok(finished.nodes.every(n=>!n.running));
});

test("the mobile 100% baseline is the former 90% and only migrates once", () => {
  for (const saved of [null,{scale:90},{scale:100}]) {
    assert.equal(readScale(saved,false),100);
    assert.equal(scaleFactor(readScale(saved,false),false),.9);
  }
  for (const scale of [80,110,120]) {
    const converted = readScale({scale},false);
    assert.equal(scaleFactor(converted,false),scale/100);
    assert.ok(scaleOptions(converted,false).includes(converted));
    assert.equal(readScale({scale:converted,scaleBase:90},false),converted);
  }
  assert.equal(readScale({scale:90,scaleBase:90},false),90);
  assert.equal(scaleFactor(90,false),.81);
  assert.equal(readScale({scale:90},true),90);
  assert.equal(scaleFactor(100,true),1);
});
