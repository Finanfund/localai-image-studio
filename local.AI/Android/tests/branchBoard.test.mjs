import {test} from "node:test";
import assert from "node:assert/strict";
import {generationBoard, updateBoard} from "../workbench/src/generation.js";
import {pendingBranchKey, pendingBranchSlots} from "../workbench/src/branchRunning.js";

const queued = {id:"local", created:4, state:"queued", queuePosition:2, outputs:[]};
const running = {...queued, state:"running", progress:{completed:0, total:3}};
const slots = board => pendingBranchSlots(board, false, "project");

test("Home submission and cold project board converge before the first output", () => {
  const submitted = updateBoard(generationBoard([]), queued);
  const cold = generationBoard([queued]);
  assert.deepEqual(slots(submitted), slots(cold));
  assert.equal(slots(cold).get("local").queuePosition, 2);
  const started = generationBoard([running], submitted);
  assert.equal(slots(started).get("local").state, "running");
  assert.notEqual(pendingBranchKey(slots(started)), pendingBranchKey(slots(submitted)));
});

test("an idle map picks up remote submissions, progress and completion in project board order", () => {
  const idle = generationBoard([]);
  const remote = {...queued, id:"remote", created:5};
  const live = generationBoard([remote,running], idle);
  assert.deepEqual([...slots(live).keys()], ["local","remote"]);
  const progress = generationBoard([remote,{...running,progress:{step:1}}], live);
  assert.equal(pendingBranchKey(slots(live)), pendingBranchKey(slots(progress)));
  assert.equal(slots(progress).get("local").progress.step, 1);
  const published = {...running, outputs:[{index:0}]};
  const partial = generationBoard([remote,published], progress);
  assert.notEqual(pendingBranchKey(slots(progress)), pendingBranchKey(slots(partial)));
  const done = generationBoard([{...remote,state:"running"},{...published,state:"complete"}], partial);
  assert.deepEqual([...slots(done).keys()], ["remote"]);
  assert.equal(done.latest.id, "local");
});
