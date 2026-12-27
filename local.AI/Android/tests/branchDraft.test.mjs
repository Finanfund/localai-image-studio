import {test} from "node:test";
import assert from "node:assert/strict";
import {branchDocument, homePinch, promptSource, replayDocument, setBranchMode, validBranchParent}
  from "../workbench/src/branchDraft.js";

const doc = {
  primary:"old", groups:[{items:[{id:"old", assetId:"original"}, {id:"second", assetId:"tent"}]}],
  prompts:[{id:"a", title:"背景", text:"旧提示词", enabled:true}],
  settings:{seed:"5", maskNoise:{kept:25}, condition:false, includeComments:false, referencePosition:1},
};
const latest = {prompts:[{id:"a", title:"背景", text:"保留， ", enabled:false},
  {id:"b", title:"光照", text:"暖光", enabled:true}], settings:{includeComments:true,referencePosition:0}};
const card = {version:"old-job", index:2};
function next(from, source=latest, mode="latest") {
  let i = 0;
  return branchDocument(from, source, {id:"photo"}, card, () => String(++i), mode);
}

test("two forks from the same project and photo can independently choose prompts", () => {
  const first = setBranchMode(doc,"branch");
  assert.equal(first.branch.enabled,true);
  assert.equal(promptSource("parent","old-job","new-job"),"old-job");
  assert.equal(promptSource("latest","old-job","new-job"),"new-job");
  assert.throws(()=>promptSource("latest","old-job",null), /提示词记录/);
  assert.throws(()=>promptSource(undefined,"old-job","new-job"), /提示词记录/);
  const parent = next(first,doc,"parent"), global = next(first,latest,"latest");
  assert.equal(parent.branch.inherit,"parent");
  assert.equal(global.branch.inherit,"latest");
  assert.equal(first.branch.parent,null);
  assert.deepEqual(parent.groups,global.groups);
  assert.deepEqual(parent.prompts,doc.prompts);
  assert.deepEqual(global.prompts,latest.prompts);
  assert.equal(global.settings.referencePosition,0);
  assert.equal(global.settings.includeComments,true);
  assert.equal(global.settings.seed,"5");
  assert.equal(global.settings.maskNoise,null);
  assert.equal(global.settings.condition,true);
  assert.equal(global.groups[0].items.length,1);
  assert.deepEqual(validBranchParent(global),{...card,assetId:"photo"});
  assert.equal(validBranchParent({...global,primary:"another"}),null);
  assert.equal(validBranchParent(setBranchMode(global,"off")),null);
  assert.equal(doc.groups[0].items.length,2);
  global.prompts[0].text = "changed";
  assert.equal(latest.prompts[0].text,"保留， ");
});

test("a legacy latest setting never prevents using the parent for the next fork", () => {
  const old = next(setBranchMode(doc,"branch"));
  const reopened = setBranchMode(setBranchMode(old,"off"),"branch");
  assert.deepEqual(reopened.branch,old.branch);
  const newer = next(reopened,doc,"parent");
  assert.deepEqual(newer.prompts,doc.prompts);
  assert.equal(newer.branch.inherit,"parent");
  assert.equal(old.branch.inherit,"latest");
});

test("editing a snapshot restores its exact inputs and original parent without a new fork", () => {
  const child = next(setBranchMode(doc,"branch"));
  const replay = replayDocument(setBranchMode(doc,"branch"),child);
  assert.deepEqual(replay.prompts,child.prompts);
  assert.deepEqual(replay.groups,child.groups);
  assert.equal(replay.branch.inherit,"parent");
  assert.deepEqual(replay.branch.parent,child.branch.parent);
  assert.equal(replayDocument(child,doc).branch.parent,null);
});

test("pinching home opens once on release, not on reversal, cancellation, or an open modal", t => {
  const page = new EventTarget();
  const dialogs = {open:false};
  Object.assign(page,{style:{setProperty(){}, removeProperty(){}},dataset:{},removeAttribute(){},closest(){return null;}});
  const previous = [globalThis.window,globalThis.document];
  globalThis.window = new EventTarget();
  globalThis.document = {querySelector:()=>dialogs.open,documentElement:{hasAttribute:()=>false}};
  t.after(()=>{[globalThis.window,globalThis.document]=previous;});
  let opens=0;
  const dispose = homePinch(page,()=>opens++);
  const emit=(type,...xs)=>page.dispatchEvent(Object.assign(new Event("touch"+type,{cancelable:true}),
    {touches:xs.map(clientX=>({clientX,clientY:50}))}));
  const start=()=>{emit("start",0,150);emit("move",30,110);};
  start();emit("end",30);assert.equal(opens,0);emit("end");assert.equal(opens,1);
  start();emit("move",0,150);emit("end");
  start();emit("cancel");emit("end");
  start();emit("start",0,90,145);emit("end");
  dialogs.open=true;start();emit("end");dialogs.open=false;
  dispose();start();emit("end");
  assert.equal(opens,1);
});
