// Keep the exact card, including its original slot, even across batch boundaries
// and gaps left by deleted outputs. Gallery items must not inherit this callback.
export function branchPreviewItems(cards, select) {
  return cards.map(card => {
    const item = {...card.output, revealBranch: () => select(card)};
    if (card.version != null && card.key !== "root" && !card.pending && !item.pending && item.kind !== "input") {
      item.previewVersionId = card.version;
      item.index = item.index ?? card.index;
    } else {
      delete item.previewVersionId;
    }
    if (isBranchOutput(item)) item.branchCard = card;
    else delete item.branchCard;
    if (!item.branchCard || item.deleteUrl !== item.url) delete item.deleteUrl;
    return item;
  });
}

function isBranchOutput(item) {
  return item?.previewVersionId != null && Number.isInteger(item.index) && item.index >= 0 &&
    item.url?.endsWith(`/versions/${item.previewVersionId}/outputs/${item.index}`);
}

// Mirror the branch index after a confirmed deletion. Keep submitted parent
// coordinates so the tree can detect a missing source without renumbering slots.
export function pruneBranchHistory(history, item) {
  if (!history || !isBranchOutput(item) || item.deleteUrl !== item.url) return history;
  const round = history.versions.find(version => version.id === item.previewVersionId);
  if (!round?.outputs?.some(output => output.url === item.url)) return history;
  const outputs = round.outputs.filter(output => output.url !== item.url);
  const keep = outputs.length || ["queued", "running", "stopping"].includes(round.state);
  const versions = keep ? history.versions.map(version => version === round ? {...round, outputs} : version)
    : history.versions.filter(version => version !== round);
  return {...history, versions};
}
