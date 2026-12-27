// Keep the same toolbar slots mounted. Never leave a handler on a disabled
// button, even if a refresh removes the selected version while it has focus.
export function branchSelection({busy, root, entry, version, canManage, display, inspect, onManage, onContinue, onRoot}) {
  if (busy) return {};
  if (root) {
    // onRoot restores Home when the original asset is no longer available.
    return {preview:root.output ? () => display(root,[root]) : undefined, continueBranch:() => onRoot()};
  }
  const card = entry?.card;
  if (!card?.version || card.version !== version?.id) return {};
  const snapshot = () => inspect(card);
  if (card.pending || card.output?.pending) return {snapshot};
  if (!card.output) return {};
  return {
    preview:() => display(card,entry.node.cards),
    snapshot,
    deleteRound:canManage(version) ? () => onManage("delete",card) : undefined,
    continueBranch:() => onContinue(card),
  };
}
