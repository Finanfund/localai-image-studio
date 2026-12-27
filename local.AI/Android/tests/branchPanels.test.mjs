import assert from "node:assert/strict";
import {test} from "node:test";
import {floatPanels, readPanels, resolvePanels, writePanels} from "../workbench/src/branchPanels.js";
import {buildBranchTree, connector} from "../workbench/src/branchTree.js";

function version(id, count, groupKey = id) {
  return {id, groupKey, promptKey:id, created:1, outputs:Array.from({length:count}, (_, index) => ({index}))};
}
const natural = buildBranchTree([version("a", 3), version("b", 2), version("c", 1)]);
const base = {...natural, bounds:{x:-10, y:-20, width:natural.width+10, height:natural.height+20}};
const panels = {b:{dx:800, dy:-600}, a:{dx:-550, dy:900}};
const find = (tree, id) => tree.nodes.find(node => node.id === id);

test("optional titles and management controls never cover photos or change the source of a link", () => {
  const rows = [version("a", 3), {...version("child", 1), parent:{version:"a",index:1}}];
  for (const titles of [true,false]) for (const actions of [true,false]) {
    const folded = buildBranchTree(rows, undefined, {titles,actions});
    for (const layout of ["compact","vertical","horizontal"]) {
      const open = floatPanels(folded,{a:{dx:0,dy:-320}},layout);
      for (const tree of [folded,open]) {
        const a = find(tree,"a");
        const top = titles ? (a.expanded ? 48 : 28) : 0;
        assert.equal(Math.min(...a.cards.map(c => c.y)),top+6);
        assert.equal(a.h-Math.max(...a.cards.map(c => c.y+c.h)),actions ? 50 : 6);
        const link = tree.edges.find(e=>e.to==="child");
        assert.equal(link.cardKey,"a:1");
        if (a.expanded) {
          const card = a.cards[1];
          assert.deepEqual(link.sourceDot,{x:a.x+card.x+card.w/2,y:a.y+card.y+card.h});
        }
      }
    }
  }
});

test("multiple open stacks retain their center offsets, fit bounds, connectors and stacking order", () => {
  for (const direction of ["compact", "horizontal", "vertical"]) {
    const tree = floatPanels(base, panels, direction);
    assert.deepEqual(tree.nodes.map(node => node.id), ["root", "c", "b", "a"]);
    assert.deepEqual(tree.edges.map(({from,to,cardKey})=>[from,to,cardKey]),
      base.edges.map(({from,to,cardKey})=>[from,to,cardKey]));
    assert.equal(tree.edges.find(e=>e.to==="c"),base.edges.find(e=>e.to==="c"));
    assert.equal(tree.bounds, base.bounds);
    assert.equal(tree.width, base.width);
    assert.equal(tree.height, base.height);
    for (const id of ["root", "c"]) assert.equal(find(tree, id), find(base, id));
    for (const [id, offset] of Object.entries(panels)) {
      const folded = find(base, id), open = find(tree, id);
      assert.equal(open.expanded, true);
      assert.equal(folded.expanded, false);
      assert.equal(open.x + open.w / 2, folded.x + folded.w / 2 + offset.dx);
      assert.equal(open.y + open.h / 2, folded.y + folded.h / 2 + offset.dy);
      const pan = tree.panBounds;
      assert.ok(pan.x < open.x && pan.y < open.y);
      assert.ok(pan.x + pan.width > open.x + open.w && pan.y + pan.height > open.y + open.h);
    }
    const moved = floatPanels(base, {...panels, a:{dx:2, dy:31}}, direction);
    assert.deepEqual(find(moved, "b"), find(tree, "b"));
    assert.deepEqual(find(floatPanels(base, {b:panels.b}, direction), "b"), find(tree, "b"));
  }
});

test("published group names replace temporary IDs in place, respecting an existing stack", () => {
  const history = buildBranchTree([version("early", 2, "published"), version("other", 2)]);
  const pending = {"running-early":panels.a, other:panels.b};
  assert.equal(resolvePanels(base, pending), pending);
  const resolved = resolvePanels(history, pending);
  assert.deepEqual(Object.keys(resolved), ["published", "other"]);
  assert.equal(resolved.published, panels.a);
  assert.equal(resolvePanels(history, resolved), resolved);
  assert.equal(find(floatPanels(history, pending, "compact"), "published").expanded, true);
  const collision = resolvePanels(history, {...pending, published:panels.b});
  assert.deepEqual(Object.keys(collision), ["other", "published"]);
  assert.equal(collision.published, panels.b);
});

test("unavailable groups and malformed offsets leave the folded tree intact", () => {
  for (const saved of [undefined, [], {}, {a:{dx:0}}, {root:panels.a, c:panels.a, absent:panels.b}])
    assert.equal(floatPanels(base, saved, "compact"), base);
});

test("opening a source shows its exact photo, and dragging a panel also reconnects its incoming edge", () => {
  const folded = buildBranchTree([
    version("a", 4), {...version("b", 2), parent:{version:"a", index:1}}, version("c", 1),
  ]);
  const originalPaths = folded.edges.map(edge => edge.path);
  const link = (tree, id) => tree.edges.find(edge => edge.to === id);
  const clipped = floatPanels(folded, panels, "compact");
  for (const [moveParent, moveChild] of [[false,false], [true,false], [false,true], [true,true]]) {
    const moved = floatPanels(folded, {
      b:{...panels.b, moved:moveChild}, a:{...panels.a, moved:moveParent},
    }, "compact");
    const parent = find(moved, "a");
    const child = find(moved, "b");
    const source = parent.cards.find(card => card.key === "a:1");
    const wanted = connector({...source, id:"a", x:parent.x+source.x, y:parent.y+source.y}, child);
    assert.equal(link(moved, "b").path, wanted.path);
    assert.equal(link(moved, "b").cardKey, "a:1");
    assert.equal(find(moved, "b").incomingSide ?? "top", wanted.incomingSide);
    assert.equal(link(moved, "a").path, connector(find(folded, "root"), parent).path);
    assert.equal(link(moved, "c"), link(folded, "c"));
    assert.equal(find(moved, "c"), find(folded, "c"));
    assert.deepEqual(moved.panBounds, clipped.panBounds);
  }
  const childOnly = floatPanels(folded, {b:{...panels.b, moved:true}}, "compact");
  const parent = find(folded, "a"), source = parent.cards.find(card => card.key === "a:1");
  assert.equal(link(childOnly, "b").path, connector(parent, find(childOnly, "b"), source).path);
  assert.equal(link(childOnly, "b").sourceDot, undefined);
  assert.deepEqual(folded.edges.map(edge => edge.path), originalPaths);
});

test("an upper-row photo keeps one bottom-center dot when the target changes sides", () => {
  const folded = buildBranchTree([version("a",4), {...version("b",2), parent:{version:"a",index:0}}]);
  const centered = {dx:0, dy:0};
  const sourceGroup = find(floatPanels(folded, {a:centered}, "compact"), "a");
  const source = sourceGroup.cards[0];
  const x = sourceGroup.x + source.x, y = sourceGroup.y + source.y;
  const panel = find(floatPanels(folded, {b:centered}, "compact"), "b");
  const dotX = x + source.w/2, dotY = y + source.h;
  for (const [offsetX, offsetY, side] of [
    [0, 1000, "top"], [0, -1000, "bottom"],
    [1000, 0, "left"], [-1000, 0, "right"],
  ]) {
    const tree = floatPanels(folded, {a:centered, b:{dx:x-panel.x+offsetX, dy:y-panel.y+offsetY}}, "compact");
    const edge = tree.edges.find(e => e.to === "b");
    assert.equal(edge.incomingSide, side);
    assert.deepEqual(edge.sourceDot, {x:dotX,y:dotY});
    assert.ok(edge.path.startsWith("M"+dotX+" "+dotY+" C"));
  }
});

test("storage restores offsets and order by project, skips corrupt entries, and reports write failures", () => {
  const values = new Map();
  const storage = {
    getItem:key => values.get(key) ?? null,
    setItem:(key, value) => values.set(key, value),
    removeItem:key => values.delete(key),
  };
  writePanels(storage, "first", panels);
  assert.deepEqual(readPanels(storage, "first"), panels);
  assert.deepEqual(Object.keys(readPanels(storage, "first")), ["b", "a"]);
  assert.deepEqual(readPanels(storage, "second"), {});
  storage.setItem("second", JSON.stringify({a:panels.a, b:{dx:"0", dy:5}}));
  assert.deepEqual(readPanels(storage, "second"), {a:panels.a});
  for (const raw of ["broken", "[]", "42", "null"]) {
    storage.setItem("second", raw);
    assert.deepEqual(readPanels(storage, "second"), {});
  }
  writePanels(storage, "first", {});
  assert.equal(values.has("first"), false);
  const fail = () => { throw Error("storage denied"); };
  assert.deepEqual(readPanels({getItem:fail}, "first"), {});
  assert.throws(() => writePanels({setItem:fail}, "first", panels), /storage denied/);
  assert.throws(() => writePanels({removeItem:fail}, "first", {}), /storage denied/);
});
