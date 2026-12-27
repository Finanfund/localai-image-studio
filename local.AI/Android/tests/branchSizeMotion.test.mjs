import {test} from "node:test";
import assert from "node:assert/strict";
import {buildBranchTree,floatBranch} from "../workbench/src/branchTree.js";
import {rememberTree,tweenTree} from "../workbench/src/branchMotion.js";

const rows = ["a","b"].map((id,i) => ({id,groupKey:id,created:i,state:"running",requested:3,
  outputs:[{index:0},{index:1}],parent:i ? {version:"a",index:1} : null}));
const tree = (imageSize, open = false, direction) => buildBranchTree(rows,
  new Set(open ? ["a","b"] : []), {imageSize,direction,titles:true,actions:true});

test("image size keeps padding, controls and gaps fixed in every stack", () => {
  for (const [percent,w,h] of [[undefined,154,128],[50,115.5,96],[125,192.5,160],[220,308,256]]) {
    const folded = tree(percent);
    assert.equal(folded.nodes[0].w,w+12);
    assert.equal(folded.nodes[0].h,h+12);
    assert.equal(folded.nodes[1].h,h+12+28+44);
    for (const direction of ["vertical","horizontal","compact","grid"]) {
      const panel = floatBranch(folded,"a",direction).nodes[1];
      const expanded = tree(percent,true,direction).nodes[1];
      assert.deepEqual(panel.cards,expanded.cards);
      assert.equal(panel.w,6+panel.columns*(w+6));
      assert.equal(panel.h,48+6+panel.rows*(h+6)+44);
      assert.ok(panel.cards.some(c => c.pending));
      for (const card of [...panel.cards,...folded.nodes[1].cards]) {
        assert.equal(card.w,w);
        assert.equal(card.h,h);
      }
    }
  }
});

function scene(tree) {
  function photo(key) {
    const image = {style:{}};
    return {dataset:{cardKey:key},style:{},querySelector:() => image,
      cloneNode:() => photo(key),setAttribute(){},remove(){this.removed=true;}};
  }
  const nodes = tree.nodes.map(n => {
    const cards = (n.root ? [] : n.expanded ? n.cards : [n.cover]).map(c => photo(c.key));
    return {dataset:{nodeId:n.id},style:{},cards,querySelectorAll:() => cards,append:c => cards.push(c)};
  });
  const edges = tree.edges.map(e => ({dataset:{child:e.to},setAttribute(_,d){this.d=d;}}));
  return {nodes,edges,querySelectorAll:q => q.startsWith("path") ? edges : nodes};
}

test("bulk toggles keep group covers, interrupted resizes restore cards and links", t => {
  let frame, reduced = false;
  for (const [key,value] of Object.entries({
    window:{matchMedia:() => ({matches:reduced})},
    requestAnimationFrame:fn => {frame=fn; return 1;},
    cancelAnimationFrame:() => {frame=null;},
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  const camera = {read:() => ({x:0,y:0,z:1})};
  const folded = tree(100), open = tree(100,true,"horizontal"), large = tree(200,true,"vertical");
  const before = scene(folded), during = scene(open), after = scene(large);
  before.nodes[1].cards[0].dataset.cardKey = "a:0";
  before.nodes[2].cards[0].dataset.cardKey = "b:0";
  const cancel = tweenTree(during,camera,rememberTree(before,folded,camera),open);
  for (const node of during.nodes.slice(1)) {
    assert.equal(node.cards[0].style.zIndex,"2");
    assert.equal(node.cards[1].style.opacity,0);
  }
  cancel();
  tweenTree(after,camera,rememberTree(during,open,camera),large,100);
  assert.equal(after.nodes[0].style.width,"166px");
  const card = after.nodes[1].cards[1];
  assert.equal(card.style.width,"154px");
  assert.match(card.style.transform,/160px,-262px/);
  frame(0);
  frame(50);
  assert.equal(card.style.width,"288.75px");
  assert.match(card.style.transform,/20px,-32.75px/);
  assert.notEqual(after.edges[0].d,large.edges[0].path);
  assert.notEqual(after.edges[0].d,open.edges[0].path);
  frame(100);
  assert.equal(after.edges[0].d,large.edges[0].path);
  assert.equal(card.style.transform,"");
  assert.equal(card.style.width,"308px");
  const close = tweenTree(before,camera,rememberTree(after,large,camera),folded);
  for (const node of before.nodes.slice(1)) {
    assert.equal(new Set(node.cards.map(c => c.dataset.cardKey)).size,3);
    assert.equal(node.cards.length,3);
  }
  close();
  close();
  assert.equal(frame,null);
  assert.ok(before.nodes.slice(1).every(n => n.cards.slice(1).every(c => c.removed)));
  reduced = true;
  assert.equal(rememberTree(before,folded,camera),null);
});
