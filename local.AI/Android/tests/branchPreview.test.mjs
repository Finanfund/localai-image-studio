import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import test from "node:test";
import {branchPreviewItems, pruneBranchHistory} from "../workbench/src/branchPreview.js";
import {buildBranchTree} from "../workbench/src/branchTree.js";
import {previewSource, previewThumbnails} from "../workbench/src/previewSource.js";

const hook = registerHooks({resolve(name, context, next) {
  if (context.parentURL.endsWith("/previewFollow.js")) {
    if (name === "./previewSource") return next("./previewSource.js", context);
    if (name === "react-dom") return {url:"data:text/javascript,export const flushSync=fn=>fn()", shortCircuit:true};
  }
  return next(name, context);
}});
const {revealPreview} = await import("../workbench/src/previewFollow.js");
hook.deregister();

test("Web and native return to the current stack face, never an identical gallery thumbnail", t => {
  const cards = ["first:3", "later:1"].map(key => ({key, version:key.split(":")[0], output:{thumb:"/thumb/" + key}}));
  let face = cards[0], top = 150;
  const items = branchPreviewItems(cards, card => { face = card; });
  const surface = {getBoundingClientRect:() => ({left:0, top:80, right:400, bottom:600})};
  const image = (card, branch) => ({
    getAttribute:() => card.output.thumb,
    // The same source may also be mounted in the gallery.
    closest:selector => selector === "[data-version-id]" ? {dataset:{versionId:card.version}} :
      branch && selector.includes(".bm-photo") ? {} :
      branch && selector.includes(".bm-surface") ? surface : null,
    getBoundingClientRect:() => ({left:branch ? 108 : 10, top, right:240, bottom:top + 110, width:132, height:110}),
  });
  const globals = {
    innerWidth:400, innerHeight:800, CSS:{escape:value => value},
    getComputedStyle:() => ({visibility:"visible", objectFit:"cover"}),
    document:{querySelector:() => null, querySelectorAll:selector =>
      [...cards.map(c => image(c, false)), image(face, true)].filter(img =>
        !selector.includes("src=") || selector.includes(img.getAttribute("src")))},
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    globalThis[key] = value;
  }
  assert.equal(previewSource(items[1]), null);
  for (const i of [1, 0, 1]) {
    assert.equal(revealPreview(items[i]), true);
    assert.equal(face, cards[i]);
    const target = {left:108, top, width:132, height:110, cover:true};
    assert.deepEqual(previewSource(items[i]), target);
    assert.deepEqual(previewSource(items[i], null, previewThumbnails()), target);
    assert.equal(previewSource(items[1 - i]), null);
    assert.equal(cards[i].output.revealBranch, undefined);
  }
  top = 625;
  assert.equal(previewSource(items[1]), null);
});

function output(version, index) {
  const url = `/api/projects/p/versions/${version}/outputs/${index}`;
  return {url, deleteUrl:url, index};
}

test("sparse rerolls retain slot, parent links and exact survivors across repeated deletes", () => {
  const first = {id:"a", created:1, groupKey:"stack", outputs:[output("a", 2), output("a", 7)]};
  const later = {id:"b", created:2, groupKey:"stack", outputs:[output("b", 2)]};
  const child = {id:"c", created:3, groupKey:"child", parent:{version:"a", index:2}, outputs:[output("c", 0)]};
  const history = {versions:[child, later, first], latest:"c"};
  const cards = buildBranchTree(history.versions).nodes[1].cards;
  let selected;
  const items = branchPreviewItems(cards, card => { selected = card; });
  items.forEach((item, i) => assert.equal(item.branchCard, cards[i]));
  assert.deepEqual(items.map(i => [i.previewVersionId, i.index, i.deleteUrl]), [
    ["a", 2, first.outputs[0].url], ["a", 7, first.outputs[1].url], ["b", 2, later.outputs[0].url],
  ]);
  assert.equal(pruneBranchHistory(history, {...items[0], previewVersionId:"b"}), history);
  const next = pruneBranchHistory(history, items[0]);
  assert.equal(pruneBranchHistory(next, items[0]), next);
  assert.equal(next.versions[0], child);
  assert.equal(next.versions[1], later);
  assert.equal(next.versions[2].outputs[0], first.outputs[1]);
  assert.equal(buildBranchTree(next.versions).nodes.find(n => n.id === "child").missingParent, true);
  items[1].revealBranch();
  assert.equal(selected, cards[1]);
  const last = pruneBranchHistory(next, items[1]);
  assert.deepEqual(last.versions, [child, later]);
  assert.deepEqual(pruneBranchHistory(last, items[2]), {versions:[child], latest:"c"});
  assert.equal(first.outputs.length, 2);
});

test("opening a branch from a generated image is independent of deletion support", () => {
  const card = {version:"a", index:3, output:{url:output("a", 3).url}};
  const [item] = branchPreviewItems([card], () => {});
  assert.equal(item.branchCard, card);
  assert.equal(item.deleteUrl, undefined);
  assert.equal(card.output.branchCard, undefined);
});

test("root, inputs, pending and mismatched output slots cannot fork or delete even with deleteUrl", () => {
  const photo = output("a", 3);
  const cards = [{key:"root", output:{...photo, previewVersionId:"a", branchCard:{}}},
    {version:"a", pending:true, output:photo},
    {version:"a", output:{...photo, kind:"input"}}, {version:"a", output:{...photo, index:4}},
    {version:"a", output:{url:"/api/projects/p/assets/x/image", deleteUrl:"/api/projects/p/assets/x/image", index:3}}];
  const history = {versions:[{id:"a", outputs:[photo]}]};
  for (const item of branchPreviewItems(cards, () => {})) {
    assert.equal(item.branchCard, undefined);
    assert.equal(item.deleteUrl, undefined);
    assert.equal(pruneBranchHistory(history, item), history);
  }
});
