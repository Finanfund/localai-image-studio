import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree, versionColor} from "../workbench/src/branchTree.js";

function job(id, created, parent = null, overrides = {}) {
  return {id, created, groupKey:id, promptKey:id, title:id, parent,
    primaryAsset:null, referenceCount:0, outputs:[{index:0}], ...overrides};
}
const photo = (version, index = 0) => ({version, index});
const node = (tree, id) => tree.nodes.find(item => item.id === id);

test("the original has a full photo frame and the legend lists each prompt set once", () => {
  const tree = buildBranchTree([job("a",1), job("b",2,photo("a")),
    job("c",3,photo("b"),{promptKey:"a"})]);
  const root = node(tree,"root"), a = node(tree,"a");
  assert.equal(root.w,a.w);
  assert.equal(root.h,a.h);
  assert.equal(tree.versionCount,2);
  assert.equal(node(tree,"c").color,versionColor(0));
  assert.equal(node(tree,"b").color,versionColor(1));
  assert.notEqual(versionColor(0),versionColor(10));
});

test("same-condition rerolls form one stack and preserve every outgoing photo link", () => {
  const history = [
    job("d", 5, photo("again", 2)),
    job("again", 3, null, {groupKey:"a", promptKey:"a", outputs:[{index:2}, {index:6}]}),
    job("b", 2, photo("a", 1)),
    job("a", 1, null, {outputs:[{index:1}, {index:4}]}),
    job("c", 4, photo("a", 1)),
  ];
  const tree = buildBranchTree(history);
  assert.deepEqual(tree, buildBranchTree(history.slice().reverse()));
  const stack = node(tree, "a");
  assert.deepEqual(stack.cards.map(c => [c.key, c.used]), [
    ["a:1", true], ["a:4", false], ["again:2", true], ["again:6", false],
  ]);
  assert.equal(stack.cover.key, "again:2");
  assert.equal(stack.expanded, false);
  assert.deepEqual(tree.edges.map(e => [e.from, e.to, e.cardKey]), [
    ["root", "a", null], ["a", "b", "a:1"], ["a", "c", "a:1"], ["a", "d", "again:2"],
  ]);
  assert.equal(node(buildBranchTree([history[1], history[3]]), "a").cover.key, "again:6");
});

test("expanded cards wrap oldest first by generation time and edges follow the source column", () => {
  const outputs = [6, 9, 2, 8, 4, 5].map((index, i) => ({index, generatedAt:20 - i}));
  const history = [job("a", 1, null, {outputs}), job("b", 30, photo("a", 2)), job("c", 31, photo("a", 5))];
  const tree = buildBranchTree(history, new Set(["a"]));
  const stack = node(tree, "a");
  assert.deepEqual(stack.cards.map(c => c.index), [5, 4, 8, 2, 9, 6]);
  assert.equal(stack.cover.index, 2);
  assert.equal(stack.columns, 4);
  assert.equal(stack.rows, 2);
  assert.equal(stack.cards[0].x, stack.cards[4].x);
  assert.ok(stack.cards[4].y > stack.cards[0].y + stack.cards[0].h);
  assert.ok(stack.cards[0].x + stack.cards[0].w < stack.cards[1].x);
  assert.ok(node(tree, "c").x < node(tree, "b").x);
  for (const card of stack.cards) {
    assert.ok(card.x >= 0 && card.y >= 0 && card.x + card.w <= stack.w && card.y + card.h <= stack.h);
    if (!card.used) continue;
    const edge = tree.edges.find(e => e.cardKey === card.key);
    assert.ok(edge.path.startsWith(`M${stack.x + card.x + card.w / 2} ${stack.y + card.y + card.h} `));
  }
  assert.deepEqual(outputs.map(output => output.index), [6, 9, 2, 8, 4, 5]);
  assert.ok(buildBranchTree(history).height < tree.height);
});

test("missing jobs and deleted slots fall back to the root, never a neighboring photo", () => {
  const tree = buildBranchTree([
    job("a", 1, null, {outputs:[null, {index:3}]}), job("empty", 2, null, {outputs:[]}),
    job("b", 3, photo("a", 1)), job("c", 4, photo("empty")), job("d", 5, photo("missing")),
    job("e", 6, photo("d")), job("f", 7, photo("a", 3)), job("g", 8, null, {missingParent:true}),
  ]);
  assert.equal(node(tree, "empty"), undefined);
  for (const id of ["b", "c", "d", "g"]) {
    assert.ok(node(tree, id).missingParent);
    const edge = tree.edges.find(item => item.to === id);
    assert.equal(edge.from, "root");
    assert.equal(edge.cardKey, null);
  }
  assert.equal(tree.edges.find(item => item.to === "e").cardKey, "d:0");
  assert.equal(tree.edges.find(item => item.to === "f").cardKey, "a:3");
  assert.equal(buildBranchTree([]).nodes[0].root, true);
});

test("same-second legacy outputs use stable version and numeric slot tie breakers", () => {
  const a = job("a", 5, null, {outputs:[{index:12}, {index:2}]});
  const b = job("b", 5, null, {groupKey:"a", promptKey:"a", outputs:[{}, null, {}]});
  const tree = buildBranchTree([b, a]);
  assert.deepEqual(tree, buildBranchTree([a, b]));
  assert.deepEqual(node(tree, "a").cards.map(card => card.key), ["a:2", "a:12", "b:0", "b:2"]);
});

test("prompt numbers and accents survive new jobs, rerolls and changes in expansion", () => {
  const jobs = Array.from({length:32}, (_, i) => job(String(i), i));
  const first = buildBranchTree(jobs);
  const next = buildBranchTree([
    job("next", 50), job("repeat", 48, photo("0"), {promptKey:"2"}),
    job("reroll", 40, null, {groupKey:"0", promptKey:"0"}), ...jobs.reverse(),
  ], new Set(["0"]));
  assert.equal(new Set(first.nodes.slice(1).map(n => n.color)).size, jobs.length);
  for (const group of first.nodes.slice(1)) {
    const current = node(next, group.id);
    assert.equal(current.color, group.color);
    assert.equal(current.labelNumber, Number(group.id) + 1);
  }
  assert.equal(node(next, "repeat").labelNumber, node(next, "2").labelNumber);
  assert.equal(node(next, "repeat").color, node(next, "2").color);
});

test("mixed grids and uneven branches fit within the canvas without overlaps", () => {
  const history = Array.from({length:180}, (_, i) => job(String(i), i,
    i < 3 ? null : photo(String(Math.floor(i / 3) - 1)),
    {outputs:Array.from({length:1 + i % 11}, (_, index) => ({index}))}));
  const {nodes, edges, width, height} = buildBranchTree(history, new Set(history.map(job => job.id)));
  assert.equal(edges.length, history.length);
  assert.equal(nodes.length, history.length + 1);
  for (const [i, a] of nodes.entries()) {
    assert.ok(a.x >= 0 && a.x + a.w <= width && a.y >= 0 && a.y + a.h <= height);
    for (const b of nodes.slice(i + 1)) {
      assert.ok(a.y + a.h < b.y || b.y + b.h < a.y || a.x + a.w < b.x || b.x + b.w < a.x);
    }
  }
  for (const edge of edges) {
    const parent = node({nodes}, edge.from), child = node({nodes}, edge.to);
    assert.ok(parent.y + parent.h < child.y);
    const [, , , , u, v, x, y] = edge.path.replace(/[MC]/g, "").split(" ").map(Number);
    assert.ok(x >= child.x && x <= child.x + child.w && y >= child.y && y <= child.y + child.h);
    if (edge.incomingSide === "top") {
      assert.ok(y === child.y && u === x && v < y);
    } else if (edge.incomingSide === "left") {
      assert.ok(x === child.x && v === y && u < x);
    } else {
      assert.equal(edge.incomingSide, "right");
      assert.ok(x === child.x + child.w && v === y && u > x);
    }
  }
});

test("deep histories stay one column wide and a cyclic record cannot hide the tree", () => {
  const jobs = Array.from({length:5000}, (_, i) => job(String(i), i, i ? photo(String(i - 1)) : null));
  const tree = buildBranchTree(jobs);
  assert.equal(tree.width, buildBranchTree(jobs.slice(0, 1)).width);
  assert.equal(tree.edges.length, jobs.length);
  const cyclic = buildBranchTree([job("a", 1, photo("b")), job("b", 2, photo("a"))]);
  assert.equal(cyclic.nodes.length, 3);
  assert.equal(cyclic.edges[0].from, "root");
});
