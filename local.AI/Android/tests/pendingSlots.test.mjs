import {test} from "node:test";
import assert from "node:assert/strict";
import {byUpcomingBatch, slotStatus, missingSlots, slotKey} from "../workbench/src/pendingSlots.js";

const job = {id:"a", project:"p", state:"running", outputs:[{index:0}],
  progress:{completed:1, total:3, step:4, steps:8}};
test("pending count follows slots and terminal jobs leave none", () => {
  assert.deepEqual(missingSlots(job), [2,1]);
  assert.deepEqual(missingSlots({...job, outputs:[{index:1}]}), [2,0]);
  assert.deepEqual(missingSlots({...job, state:"queued", outputs:[]}), [2,1,0]);
  for (const state of ["stopping","complete","error","cancelled"]) assert.deepEqual(missingSlots({...job,state}), []);
});
test("project gallery orders upcoming tasks before running even after queue reordering", () => {
  const running = {...job, created: 12, outputs:[{generatedAt:24, index:0}]};
  const queued = {state:"queued", created:10, queuePosition:0};
  const newer = {state:"queued", created:20, queuePosition:1};
  assert.deepEqual([running, queued, newer].sort(byUpcomingBatch), [newer, queued, running]);
});
test("only current image receives sampling progress", () => {
  assert.equal(slotStatus(0,null,"queued").text, "排队中");
  assert.equal(slotStatus(0,{state:"queued",progress:{paused:true}}).text, "已暂停");
  assert.equal(slotStatus(1,job).percent, 50);
  assert.equal(slotStatus(2,job).text, "待生成");
  assert.equal(slotStatus(1,{...job,progress:{message:"正在解码"}}).text, "解码中");
  assert.equal(slotStatus(1,{...job,state:"queued"}).percent, undefined);
});
test("step progress does not invalidate pages and queue edits do", () => {
  const key = (change, cards=false) => slotKey([{...job, progress:{...job.progress,...change}}],"p",cards);
  assert.equal(key({step:7}), key({}));
  assert.notEqual(key({total:4}), key({}));
  assert.notEqual(key({completed:2}), key({}));
  assert.equal(key({completed:2},true), key({},true));
  assert.equal(slotKey([job],"other"), "");
});
