import assert from "node:assert/strict";
import test from "node:test";
import {branchSelection} from "../workbench/src/branchSelection.js";

const card = {version:"round", index:3, output:{url:"image"}};
const entry = {card,node:{cards:[card,{version:"reroll",index:0}]}};
const version = {id:"round"};
const root = {key:"root",output:{url:"input"}};
const canManage = row => row === version;

test("missing, busy or expired selections leave no handlers to call", () => {
  for (const state of [{}, {entry}, {entry,version:{id:"other"}}, {root,busy:true},
    {entry,version,busy:true}, {entry:{card:{version:"round"}},version}]) {
    assert.deepEqual(branchSelection(state), {});
  }
});

test("the root can preview and continue, including Home fallback without the original", () => {
  const calls = [];
  const props = {root, onRoot:() => calls.push("root"), display:(...args) => calls.push(args)};
  const initial = branchSelection(props);
  initial.preview();
  initial.continueBranch();
  assert.equal(initial.snapshot,undefined);
  assert.equal(initial.deleteRound,undefined);
  const missing = branchSelection({...props,root:{key:"root"}});
  assert.equal(missing.preview,undefined);
  missing.continueBranch();
  assert.deepEqual(calls, [[root,[root]], "root", "root"]);
});

test("queued and sampling slots can only inspect their own snapshot", () => {
  for (const state of ["queued","running"]) {
    const slot = {...card, pending:{state}, output:{pending:true}};
    const actions = branchSelection({entry:{...entry,card:slot},version,canManage,inspect:photo => photo});
    assert.deepEqual(Object.keys(actions),["snapshot"]);
    assert.equal(actions.snapshot(),slot);
  }
});

test("completed outputs target their exact round and retain the full preview stack", () => {
  const props = {entry,version,canManage,display:(...args) => args,inspect:photo => photo,
    onManage:(...args) => args,onContinue:photo => photo};
  const actions = branchSelection(props);
  assert.deepEqual(actions.preview(),[card,entry.node.cards]);
  assert.equal(actions.snapshot(),card);
  assert.deepEqual(actions.deleteRound(),["delete",card]);
  assert.equal(actions.continueBranch(),card);
  const partial = branchSelection({...props,canManage:() => false});
  assert.equal(partial.deleteRound,undefined);
  assert.equal(partial.continueBranch(),card);
});
