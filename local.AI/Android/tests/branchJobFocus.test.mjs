import {test} from "node:test";
import assert from "node:assert/strict";
import {jobEntry, mapJobs, nextMapJob} from "../workbench/src/branchJobFocus.js";
import {buildBranchTree} from "../workbench/src/branchTree.js";

const job = (id, state, project = "p") => ({id, state, project, created:1, groupKey:"same",
  progress:{total:3, completed:0}, outputs:[]});

test("project counts jobs once regardless of slots, excluding other projects and finished rows", () => {
  const rows = [job("live","running"), job("other","queued","b"), job("done","complete"),
    job("qa","queued"), job("qb","queued")];
  const slots = new Map(rows.map(row => [row.id, row]));
  const {running, queue} = mapJobs(slots, "p");
  assert.deepEqual(running, [rows[0]]);
  assert.deepEqual(queue, rows.slice(3));
  assert.equal(nextMapJob(queue, null).id, "qa");
  assert.equal(nextMapJob(queue, "qa").id, "qb");
  assert.equal(nextMapJob(queue, "qb").id, "qa");
  assert.deepEqual(mapJobs(null, "p"), {running:[], queue:[]});
});

test("a folded reroll locates the sampling slot and distinct queued siblings, not the cover", () => {
  const active = job("active","running");
  active.progress.completed = 1;
  active.outputs = [{index:0}];
  const versions = [active,job("qa","queued"),job("qb","queued")];
  for (const expanded of [new Set(), new Set(["same"])]) {
    const tree = buildBranchTree(versions, expanded);
    const node = tree.nodes.find(n => n.id === "same");
    const entries = new Map(node.cards.map(card => [card.key,{card,node}]));
    assert.equal(jobEntry(entries,active).card.key,"active:1");
    assert.equal(jobEntry(entries,versions[1]).card.key,"qa:0");
    assert.equal(jobEntry(entries,versions[2]).card.key,"qb:0");
    assert.equal(jobEntry(entries,job("unknown","queued")),undefined);
  }
});
