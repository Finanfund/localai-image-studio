import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {placeBranches} from "../workbench/src/branchPlacement.js";

const job = (id, created, count = 1, parent = null) => ({
  id, groupKey:id, promptKey:id, created, parent, outputs:Array.from({length:count}, (_, index) => ({index})),
});
const point = ({x, y}) => ({x, y});
const get = (tree, id) => tree.nodes.find(node => node.id === id);
const link = ({from, to, cardKey}) => ({from, to, cardKey});

function checkGeometry({nodes, edges, bounds}) {
  for (const [i, a] of nodes.entries()) {
    assert.ok(a.x >= bounds.x + 40 && a.y >= bounds.y + 40);
    assert.ok(a.x + a.w + 40 <= bounds.x + bounds.width && a.y + a.h + 40 <= bounds.y + bounds.height);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      assert.ok(a.x + a.w + 24 <= b.x || b.x + b.w + 24 <= a.x ||
        a.y + a.h + 54 <= b.y || b.y + b.h + 54 <= a.y);
    }
  }
  assert.equal(edges.length, nodes.length - 1);
  for (const edge of edges) assert.doesNotMatch(edge.path, /NaN|undefined|Infinity/);
}

test("clearing saved positions restores the untouched tidy tree, stale entries do nothing", () => {
  const tidy = buildBranchTree([job("a", 1), job("b", 2)]);
  const saved = structuredClone(tidy);
  placeBranches(tidy, {a:point(get(tidy, "b"))}, "a");
  assert.deepEqual(tidy, saved);
  for (const positions of [{}, null, {root:{x:0, y:0}, a:{x:NaN, y:1}, missing:{x:0, y:1}}]) {
    const layout = placeBranches(tidy, positions);
    assert.deepEqual(layout, {...tidy, bounds:{x:0, y:0, width:tidy.width, height:tidy.height}});
  }
});

test("dragging takes priority over saved positions without displacing unaffected siblings", () => {
  const tidy = buildBranchTree([job("a", 1), job("b", 2), job("c", 3), job("d", 4)]);
  const target = point(get(tidy, "b"));
  const positions = {a:{x:-540.25, y:120}, b:target, d:target};
  const placed = placeBranches(tidy, positions, "d");
  assert.deepEqual(point(get(placed, "d")), target);
  assert.notDeepEqual(point(get(placed, "b")), target);
  assert.deepEqual(point(get(placed, "c")), point(get(tidy, "c")));
  assert.deepEqual(point(get(placed, "a")), positions.a);
  assert.equal(placed.bounds.x, positions.a.x - 40);
  assert.deepEqual(placed, placeBranches(tidy, positions, "d"));
  const persisted = Object.fromEntries(placed.nodes.map(node => [node.id, point(node)]));
  assert.deepEqual(placed, placeBranches(tidy, persisted));
  checkGeometry(placed);
});

test("root stays anchored and a dragged group slides only as far as needed to clear it", () => {
  const tidy = buildBranchTree([job("a", 1)]);
  const root = tidy.nodes[0];
  const placed = placeBranches(tidy, {a:{x:root.x + 0.5, y:root.y + root.h + 10}}, "a");
  assert.deepEqual(placed.nodes[0], root);
  assert.deepEqual(point(get(placed, "a")), {x:root.x + 0.5, y:root.y + root.h + 54});
  checkGeometry(placed);
});

test("a displaced group takes the nearest diagonal gap instead of jumping over a row", () => {
  const tidy = buildBranchTree([job("a", 1), job("b", 2), job("c", 3)]);
  const positions = {a:{x:-1000, y:-1000}, b:{x:-840, y:-1000}, c:{x:-790, y:-822}};
  const placed = placeBranches(tidy, positions, "c");
  assert.deepEqual(point(get(placed, "b")), {x:-810, y:-1016});
  assert.deepEqual(point(get(placed, "a")), positions.a);
  assert.deepEqual(point(get(placed, "c")), positions.c);
  checkGeometry(placed);
});

test("all four target sides share the same bottom center of the exact photo in a wrapped grid", () => {
  const tidy = buildBranchTree([job("a", 1, 9), job("b", 2, 1, {version:"a", index:5})], new Set(["a"]));
  const a = get(tidy, "a"), b = get(tidy, "b"), source = a.cards[5];
  const startX = a.x + source.x + source.w / 2;
  const startY = a.y + source.y + source.h;
  for (const [side, x, top] of [
    ["left", a.x + a.w + 90, a.y],
    ["right", a.x - b.w - 90, a.y],
    ["bottom", a.x, a.y - b.h - 500],
    ["top", a.x, a.y + a.h + 500],
  ]) {
    const placed = placeBranches(tidy, {b:{x, y:top}}, "b");
    assert.equal(get(placed, "b").incomingSide, side);
    assert.equal(get(placed, "a").cards, a.cards);
    assert.equal(get(placed, "a").cover, source);
    assert.deepEqual(placed.edges.map(link), tidy.edges.map(link));
    const edge = placed.edges.find(link => link.to === "b");
    assert.equal(edge.cardKey, source.key);
    assert.ok(edge.path.startsWith(`M${startX} ${startY} C`), side);
    checkGeometry(placed);
  }
});

test("large expanded grids can displace multiple rows and siblings while preserving all links", () => {
  const jobs = Array.from({length:48}, (_, i) => job(String(i), i, 1 + i % 15,
    i < 3 ? null : {version:String(Math.floor(i / 3) - 1), index:0}));
  const tidy = buildBranchTree(jobs, new Set(jobs.map(job => job.id)));
  const positions = Object.fromEntries(jobs.map(({id}, i) => [id, {x:(i % 5) * 122.5, y:i * 44.25}]));
  const placed = placeBranches(tidy, positions, "14");
  assert.deepEqual(point(get(placed, "14")), positions[14]);
  assert.deepEqual(placed.edges.map(link), tidy.edges.map(link));
  checkGeometry(placed);
});

test("a thousand colliding saved positions resolve without recursion or lost nodes", () => {
  const jobs = Array.from({length:1000}, (_, i) => job(String(i), i));
  const tidy = buildBranchTree(jobs);
  const positions = Object.fromEntries(jobs.map(({id}) => [id, {x:-20, y:-100}]));
  const placed = placeBranches(tidy, positions, "999");
  assert.equal(placed.nodes.length, jobs.length + 1);
  assert.deepEqual(point(get(placed, "999")), positions[999]);
  checkGeometry(placed);
});
