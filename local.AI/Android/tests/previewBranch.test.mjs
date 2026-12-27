import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import test from "node:test";
import {branchPreviewItems} from "../workbench/src/branchPreview.js";

const hook = registerHooks({resolve(name, context, next) {
  if (name === "./api" && context.parentURL.endsWith("/primaryImage.js")) {
    return {url:"data:text/javascript,export const api=null, withRequestTimeout=null", shortCircuit:true};
  }
  return next(name, context);
}});
const {branchEnabled, branchReply} = await import("../workbench/src/previewBranch.js");
hook.deregister();

const project = "/api/projects/" + "a".repeat(32);
const cards = ["b", "c"].map((letter, i) => {
  const version = letter.repeat(32), index = i + 4;
  return {key:version + ":" + index, version, index, output:{url:project + "/versions/" + version + "/outputs/" + index}};
});
const album = branchPreviewItems(cards, () => {});

test("only live branch results offer the action, including results without delete permission", () => {
  assert.ok(branchEnabled(album[0]));
  for (const item of [cards[0].output, {...album[0], archived:true}, {...album[0], kind:"input"},
    {...album[0], referenceId:"ref"}, {...album[0], url:project + "/assets/" + "d".repeat(32) + "/image"}]) {
    assert.equal(branchEnabled(item), false);
  }
});

test("native taps follow the displayed filmstrip slot, including deletion and remapping", () => {
  assert.equal(branchReply(1, 1, album, null), album[1]);
  assert.equal(branchReply(1, 1, album, null).branchCard, cards[1]);
  assert.equal(branchReply(0, 1, album, null), undefined);
  assert.equal(branchReply(1, 1, album, 0), undefined);
  assert.equal(branchReply(0, null, [album[1]], null), undefined);
  assert.equal(branchReply(0, 0, [album[1]], null), album[1]);
  assert.equal(branchReply("1", "1", album, null), undefined);
  assert.equal(branchReply(2, 2, album, null), undefined);
});
