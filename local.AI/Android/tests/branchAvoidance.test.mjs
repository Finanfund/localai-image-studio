import assert from "node:assert/strict";
import {test} from "node:test";
import {buildBranchTree, connector} from "../workbench/src/branchTree.js";
import {placeBranches} from "../workbench/src/branchPlacement.js";
import {floatPanels} from "../workbench/src/branchPanels.js";

const jobs = [7, 5, 1, 3, 1].map((count, i) => ({
  id:String(i), groupKey:String(i), promptKey:String(i), created:i,
  parent:i === 1 ? {version:"0", index:5} : null,
  outputs:Array.from({length:count}, (_, index) => ({index})),
}));
const tidy = buildBranchTree(jobs, new Set(), {titles:true, actions:true});
const find = (tree, id) => tree.nodes.find(node => node.id === id);
const point = ({x,y}) => ({x,y});
const center = ({x,y,w,h}) => ({cx:x+w/2, cy:y+h/2});
const target = {x:-1024.25, y:-1780.5};
const base = placeBranches(tidy, {"2":target, "4":{...target,movedAt:20}}, null, false);

function check(tree) {
  assert.deepEqual(tree.nodes[0], tidy.nodes[0]);
  assert.deepEqual(tree.bounds, tree.panBounds);
  const {x,y,width,height} = tree.bounds;
  for (const [i,a] of tree.nodes.entries()) {
    assert.ok(a.x >= x+40 && a.y >= y+40 && a.x+a.w+40 <= x+width && a.y+a.h+40 <= y+height);
    for (const b of tree.nodes.slice(i+1)) {
      assert.ok(a.x+a.w+24 <= b.x || b.x+b.w+24 <= a.x ||
        a.y+a.h+54 <= b.y || b.y+b.h+54 <= a.y);
    }
  }
  for (const edge of tree.edges) {
    const parent = find(tree, edge.from), child = find(tree, edge.to);
    const source = parent.cards?.find(card => card.key === edge.cardKey);
    const photo = parent.expanded && {...source,x:parent.x+source.x,y:parent.y+source.y};
    if (photo) assert.ok(edge.path.startsWith(`M${edge.sourceDot.x} ${edge.sourceDot.y} C`));
    const expected = photo ? connector(photo, child) : connector(parent, child, source);
    assert.equal(edge.path, expected.path);
    assert.equal(child.incomingSide ?? "top", expected.incomingSide);
  }
}

test("free pins may coincide, folded avoidance honors recent and active pins", () => {
  for (const id of ["2","4"]) assert.deepEqual(point(find(base,id)), target);
  for (const moving of [null, "2"]) {
    const tree = floatPanels(base, {}, "compact", true, moving);
    assert.deepEqual(point(find(tree,moving ?? "4")), target);
    check(tree);
  }
});

test("expand all resolves final panel sizes and source photos without changing saved centers", () => {
  const panels = Object.fromEntries(["0","1","3"].map((id,i) =>
    [id,{dx:0,dy:0,cx:-1000,cy:-1700,moved:true,movedAt:30+i}]));
  const saved = structuredClone({base,panels});
  for (const direction of ["compact","vertical","horizontal"]) {
    const free = floatPanels(base, panels, direction, false);
    for (const id of Object.keys(panels)) assert.deepEqual(center(find(free,id)), {cx:-1000,cy:-1700});
    for (const moving of [null,"0","2"]) {
      const tree = floatPanels(base, panels, direction, true, moving);
      const winner = moving ?? "3";
      assert.deepEqual(point(find(tree,winner)), point(find(free,winner)));
      check(tree);
    }
  }
  assert.deepEqual({base,panels}, saved);
});

test("root repels even the actively dragged panel and folded links follow displaced nodes", () => {
  const panels = {"0":{dx:0,dy:0,...center(base.nodes[0])}};
  check(floatPanels(base, panels, "vertical", true, "0"));
});
