import assert from "node:assert/strict";
import {test} from "node:test";
import {applyBranchDefaults, readExpandSince, readSeenGroups} from "../workbench/src/branchDefaults.js";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {openAllPanels, tidyLayout} from "../workbench/src/branchLayoutState.js";

const row = (id,created,groupKey=id) => ({id,created,groupKey,outputs:[{index:4},{index:7}]});
function visit(rows, since, {panels={},seen}={}, pins={}) {
  return applyBranchDefaults(buildBranchTree(rows),rows,panels,pins,seen,since);
}

test("global setting is off by default and uses submission seconds, not publication time", () => {
  assert.equal(readExpandSince({getItem:() => null}),0);
  assert.equal(readExpandSince({getItem:() => "oops"}),0);
  const since = readExpandSince({getItem:() => "100.5"});
  const rows = [row("old",90),row("reroll",102,"old"),row("new",101)];
  assert.deepEqual(visit(rows,0).panels,{});
  assert.deepEqual(visit(rows,since).panels,{new:{dx:0,dy:0}});
  const moved = {old:{dx:12,dy:9}};
  assert.equal(visit(rows,since,{panels:moved}).panels.old,moved.old);
  assert.deepEqual(visit(rows,since,{}, {new:{x:2,y:1}}).panels,{});
});

test("only unseen groups inherit, including a Home submission while the map is closed", () => {
  const a = row("a",101), b = row("b",102);
  const initial = visit([a],0);
  const seen = readSeenGroups({getItem:() => JSON.stringify([...initial.seen])},"project");
  const opened = visit([a,b],100,{seen});
  assert.deepEqual(Object.keys(opened.panels),["b"]);
  assert.equal(visit([a,b],0,opened).panels,opened.panels);
  const closed = visit([a,b],100,{seen:opened.seen});
  assert.deepEqual(closed.panels,{});
  const tree = buildBranchTree([a,b]);
  const all = openAllPanels(tree.nodes,closed.panels);
  const tidy = tidyLayout([a,b],tree,all,{});
  assert.deepEqual(visit([a,b],0,{...closed,panels:tidy.panels}).panels,tidy.panels);
  assert.deepEqual(visit([a,b],100,{...closed,panels:{}}).panels,{});
});

test("a pending decision follows sparse publication, but a reroll keeps the target's own state", () => {
  const pending = {...row("job",101,"running-job"),state:"queued",outputs:[],requested:3};
  const published = {...row("job",101,"group"),outputs:[{index:5}]};
  const opened = visit([pending],100);
  assert.ok(opened.panels["running-job"]);
  assert.deepEqual(visit([published],0,opened).panels,{group:{dx:0,dy:0}});
  assert.deepEqual(visit([published],100,{seen:opened.seen}).panels,{});
  const source = row("original",90,"group");
  assert.deepEqual(visit([source,published],100,opened).panels,{});
  const before = visit([source,pending],100);
  assert.deepEqual(visit([source,published],100,before).panels,{});
  const offset = {dx:66,dy:55,movedAt:1};
  const dragged = {...before,panels:{group:offset,"running-job":{dx:0,dy:0,movedAt:2}}};
  assert.deepEqual(visit([source,published],100,dragged).panels,{group:offset});
});
