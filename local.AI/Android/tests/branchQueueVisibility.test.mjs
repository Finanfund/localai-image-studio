import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {loadPendingBranches, pendingBranchKey, pendingBranchSlots, withPendingBranches} from "../workbench/src/branchRunning.js";

const project = "current";
const empty = {versions:[], latest:null};
const active = {id:"a", project, created:1, state:"running", progress:{total:2,completed:0}, outputs:[]};
const queued = {id:"q", project, created:2, state:"queued", outputs:[]};
const board = {active,queued:[queued,{...queued,id:"other",project:"elsewhere"}]};
const slots = pendingBranchSlots(board,true,project);
const cards = history => buildBranchTree(history.versions).nodes.flatMap(node => node.cards ?? []);

test("board alone shows both jobs before output or review, including on a paused queue", async () => {
  const initial = withPendingBranches(empty,[],slots,project);
  assert.deepEqual(cards(initial).map(card => card.key),["a:0","a:1","q:0"]);
  assert.equal(initial.versions[0].progress.paused,true);
  assert.equal(initial.versions[0].parent,null);
  const calls = [];
  const loaded = await loadPendingBranches(empty,slots.keys(),async id => {
    calls.push(id);
    throw new Error("media unavailable");
  },undefined,slots,project);
  assert.deepEqual(calls,["a","q"]);
  assert.deepEqual(loaded.versions,initial.versions);
  assert.equal(loaded.pendingErrors.length,2);
  const advanced = {...active,progress:{...active.progress,step:7}};
  assert.equal(pendingBranchKey(pendingBranchSlots({...board,active:advanced},false,project)),pendingBranchKey(slots));
});

test("review adds the submitted parent, and a cancelled snapshot supersedes an older queued row", () => {
  const document = {primary:"p",groups:[{items:[{id:"p",assetId:"asset"}]}],settings:{count:3},
    branch:{enabled:true,parent:{version:"source",index:2,assetId:"asset"}}};
  const merged = withPendingBranches(empty,[{...queued,document},{...active,state:"cancelled"}],slots,project);
  assert.deepEqual(merged.versions.map(job => job.id),["q"]);
  assert.deepEqual(merged.versions[0].parent,{version:"source",index:2});
  assert.equal(cards(merged).length,3);
});

test("published partial reroll uses the original stack and does not load a separate review", async () => {
  const published = {versions:[
    {...active,groupKey:"reroll",outputs:[{index:0}]},
    {id:"prior",groupKey:"reroll",created:0,state:"complete",outputs:[{index:0}]},
  ]};
  const loaded = await loadPendingBranches(published,slots.keys(),async id => {
    assert.equal(id,"q");
    return queued;
  },undefined,slots,project);
  const reroll = buildBranchTree(loaded.versions).nodes.find(node => node.id === "reroll");
  assert.equal(reroll.running.key,"a:1");
  assert.equal(reroll.cards.length,3);
  assert.equal(loaded.versions.filter(v => v.id === "a").length,1);
});
