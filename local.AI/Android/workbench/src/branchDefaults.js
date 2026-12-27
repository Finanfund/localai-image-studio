import {resolvePanels} from "./branchPanels.js";

export const expandSinceKey = "local.AI.branch-expand-since";

export function readExpandSince(storage) {
  try {
    const since = Number(storage.getItem(expandSinceKey));
    if (Number.isFinite(since) && since > 0) return since;
  } catch { /* Storage can be disabled. */ }
  return 0;
}

export function readSeenGroups(storage, key) {
  try {
    const ids = JSON.parse(storage.getItem(key));
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === "string"));
  } catch { /* Older layouts only saved pins and open panels. */ }
  return undefined;
}

// A closed panel has no offset. Remember its group separately so a subsequent
// visit can distinguish a manual collapse from a submission made on Home.
export function applyBranchDefaults(tree, rows, saved, pins, seen, since) {
  const created = new Map(rows.map(row => [row.id, row.created]));
  let panels = saved, known = seen;
  for (const node of tree.nodes) {
    if (node.root) continue;
    const id = node.id;
    const existing = seen?.has(id) || Object.hasOwn(pins,id) || Object.hasOwn(saved,id);
    if (!known?.has(id)) {
      if (known === seen) known = new Set(seen);
      known.add(id);
    }
    // A pending reroll can join a group whose user already chose a state.
    // Discard its temporary panel before resolving aliases into that group.
    let submitted = false, first = Infinity;
    for (const card of node.cards) {
      first = Math.min(first, created.get(card.version) ?? 0);
    }
    for (const card of node.cards) {
      const temporary = "running-" + card.version;
      if (temporary === id) continue;
      if (seen?.has(temporary)) submitted = true;
      // The board can arrive before a legacy project's very first index.
      const olderStack = first < since && first < created.get(card.version);
      if ((existing || olderStack) && Object.hasOwn(panels,temporary)) {
        if (panels === saved) panels = {...saved};
        delete panels[temporary];
      }
    }
    // Pending cards display an infinite sort time. Use the oldest real
    // submission in a stack, including sparse or not-yet-published slots.
    if (!existing && !submitted && since && first >= since && first < Infinity) {
      if (panels === saved) panels = {...saved};
      panels[id] = {dx:0,dy:0};
    }
  }
  return {panels:resolvePanels(tree,panels), seen:known};
}
