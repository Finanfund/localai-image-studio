import {test} from "node:test";
import assert from "node:assert/strict";
import {matchingParent, sameModules} from "../workbench/src/branchInheritance.js";
import {branchDocument} from "../workbench/src/branchDraft.js";

const prompts = [{id:"a",title:"背景",text:"暖色， ",enabled:true},
  {id:"b",title:"光线",text:"\n灯光",enabled:false}];
const parent = {document:{prompts,settings:{seed:"8",includeComments:true}}};
const latest = {document:{prompts:prompts.map(m => ({...m,id:m.id+"2"})),settings:{seed:"9"}}};
const live = new AbortController().signal;

test("module equality ignores regenerated IDs but preserves exact ordered editor content", () => {
  assert.ok(sameModules(prompts,latest.document.prompts));
  for (const change of [{enabled:true},{title:"光"},{text:"灯光"},{text:"\n灯光。"}]) {
    assert.equal(sameModules(prompts,[prompts[0],{...prompts[1],...change}]),false);
  }
  for (const other of [null, [], prompts.slice().reverse(), [prompts[0],null]]) {
    assert.equal(sameModules(prompts,other),false);
  }
});

test("identical version reads one review and a queued latest with matching modules retains the chosen image", async () => {
  const reads = [];
  const review = async id => {
    reads.push(id);
    return id === "queued" ? latest : parent;
  };
  assert.equal(await matchingParent("old",async () => "old",review,live),parent);
  assert.deepEqual(reads,["old"]);
  const match = await matchingParent("old",async () => "queued",review,live);
  assert.deepEqual(reads,["old","old","queued"]);
  assert.equal(match,parent);
  const next = branchDocument({branch:{enabled:true},settings:{seed:"42"}},match.document,
    {id:"selected"},{version:"old",index:3},() => "new","parent");
  assert.deepEqual(next.branch.parent,{version:"old",index:3,assetId:"selected"});
  assert.equal(next.groups[0].items[0].assetId,"selected");
  assert.equal(next.settings.seed,"42");
});

test("missing, different, failed or aborted snapshots never trigger implicit inheritance", async () => {
  for (const other of [null, {}, {document:{prompts:[]}}, new Error("offline")]) {
    const result = await matchingParent("old",async () => "new", async id => {
      if (id === "old") return parent;
      if (other instanceof Error) throw other;
      return other;
    },live);
    assert.equal(result,null);
  }
  const controller = new AbortController();
  assert.equal(await matchingParent("old",async () => "old",async () => {
    controller.abort();
    return parent;
  },controller.signal),null);
});
