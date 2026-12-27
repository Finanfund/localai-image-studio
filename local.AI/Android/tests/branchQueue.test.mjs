import {test} from "node:test";
import assert from "node:assert/strict";
import {loadPendingBranches, pendingBranchKey, pendingBranchSlots, publishedPins, withPendingBranches} from "../workbench/src/branchRunning.js";
import {missingSlots, slotStatus} from "../workbench/src/pendingSlots.js";

const root = {id:"source", created:1, outputs:[{index:3}]};
const history = {versions:[root], latest:"queued"};
function review(id, created = 2) {
  return {id, created, state:"queued", outputs:[], progress:{paused:true}, document:{
    groups:[{items:[{id:"main", assetId:"asset"}]}], primary:"main", settings:{count:3},
    branch:{enabled:true, parent:{version:root.id, index:3, assetId:"asset"}},
  }};
}

test("paused and running jobs retain their submitted ancestry, slot numbers and submission order", () => {
  const queued = review("queued", 4);
  const running = {...review("active"), state:"running", outputs:[{index:1}]};
  const merged = withPendingBranches(history, [running, queued, queued]);
  assert.deepEqual(merged.versions.map(v => v.id), ["queued","active","source"]);
  const [q,r] = merged.versions;
  assert.deepEqual(q.parent, {version:"source",index:3});
  assert.equal(slotStatus(0,q).text,"已暂停");
  assert.deepEqual(missingSlots(q),[2,1,0]);
  assert.deepEqual(missingSlots(r),[2,0]);
  assert.deepEqual(history.versions,[root]);
});

test("published partial and final rows win over stale reviews", () => {
  const job = review("queued");
  for (const state of ["running","complete"]) {
    const published = {...history, versions:[{id:job.id, state, groupKey:"published", outputs:[{index:2}]},root]};
    assert.equal(withPendingBranches(published,[job]),published);
  }
  const detached = review("detached");
  detached.document.primary = "different";
  assert.equal(withPendingBranches(history,[detached]).versions[0].parent,null);
  assert.equal(withPendingBranches(history,[{...job,state:"cancelled"}]),history);
});

test("bounded concurrent reads preserve successes, ignore missing jobs and identify other failures", async () => {
  const pending = new Map(), calls = [];
  const signal = new AbortController().signal;
  const result = loadPendingBranches(history,["a","b","a","source","gone","fail","c"],(id,received) => {
    assert.equal(received,signal);
    calls.push(id);
    return new Promise((resolve,reject) => pending.set(id,{resolve,reject}));
  },signal);
  assert.deepEqual(calls,["a","b"]);
  pending.get("b").resolve(review("b"));
  await Promise.resolve();
  pending.get("gone").reject(Object.assign(new Error("gone"),{status:404}));
  await Promise.resolve();
  const failure = new Error("offline");
  pending.get("fail").reject(failure);
  await Promise.resolve();
  pending.get("c").resolve(review("c"));
  pending.get("a").resolve(review("a"));
  const merged = await result;
  assert.deepEqual(calls,["a","b","gone","fail","c"]);
  assert.deepEqual(merged.versions.map(row => row.id),["a","b","c","source"]);
  assert.deepEqual(merged.pendingErrors,[{id:"fail",error:failure}]);
});

test("abort drops stale results and prevents further requests", async () => {
  const controller = new AbortController();
  const calls = [];
  const result = loadPendingBranches(history, ["a","b","c"], async id => {
    calls.push(id);
    await Promise.resolve();
    controller.abort();
    return review(id);
  }, controller.signal);
  await assert.rejects(result,{name:"AbortError"});
  assert.deepEqual(calls,["a","b"]);
});

test("board slots carry global queue positions and pause; only structural changes refresh reviews", () => {
  const board = {active:{...review("running"),state:"running"},queued:[{...review("queued"),queuePosition:7,editToken:"edit1"}]};
  const slots = pendingBranchSlots(board,true);
  assert.equal(slots.get("queued").queuePosition,7);
  assert.equal(slotStatus(0,slots.get("queued")).text,"已暂停");
  assert.equal(slots.get("running"),board.active);
  const key = pendingBranchKey(slots);
  board.active.progress = {step:9,steps:10};
  assert.equal(pendingBranchKey(pendingBranchSlots(board,false)),key);
  board.queued[0].editToken = "edit2";
  assert.notEqual(pendingBranchKey(pendingBranchSlots(board,false)),key);
  const edited = pendingBranchKey(pendingBranchSlots(board,false));
  board.active.outputs.push({index:0});
  assert.notEqual(pendingBranchKey(pendingBranchSlots(board,false)),edited);
});

test("merging a reroll preserves the most recently moved pin", () => {
  const tree = {nodes:[{id:"published",cards:[{version:"queued"}]}]};
  const old = {x:0,y:0,movedAt:9}, recent = {x:1,y:1,movedAt:10};
  for (const pins of [{published:old,"running-queued":recent},{published:recent,"running-queued":old}])
    assert.deepEqual(publishedPins(tree,pins),{published:recent});
});
