// Prompt inheritance is independent of the photo used as the next primary.
export function setBranchMode(doc, mode) {
  const old = doc.branch;
  // Existing servers require this field. It records the draft's last choice,
  // never a default for the next fork.
  return {...doc, branch: {enabled: mode === "branch", inherit: old?.inherit ?? "parent",
    parent: old?.parent ?? null}};
}

export function validBranchParent(doc) {
  const parent = doc.branch?.parent;
  if (!parent || !doc.branch.enabled) return null;
  return doc.groups.some(g => g.items.some(item => item.id === doc.primary && item.assetId === parent.assetId))
    ? parent : null;
}

export function promptSource(mode, parentVersion, latest) {
  if (mode === "parent" && parentVersion) return parentVersion;
  if (mode === "latest" && latest) return latest;
  throw new Error("找不到所选的提示词记录，请刷新分支图。");
}

export function branchDocument(doc, source, asset, card, newId, inherit) {
  const item = {id: newId(), assetId: asset.id, maskId: null, resolution: null, comment: "", maskMode: "edit"};
  const settings = {...doc.settings, condition: true, maskNoise: null,
    includeComments: source.settings.includeComments};
  if (source.settings.referencePosition == null) delete settings.referencePosition;
  else settings.referencePosition = source.settings.referencePosition;
  return {...doc, prompts: source.prompts.map(m => ({...m})), settings,
    groups: [{id: newId(), title: "参考组 1", items: [item]}], primary: item.id,
    branch: {...doc.branch, inherit, parent: card ? {version: card.version, index: card.index, assetId: asset.id} : null}};
}

export function replayDocument(doc, source) {
  return {...source, branch: {...doc.branch, parent: validBranchParent(source)}};
}

// Commit only after both fingers leave. A reversal, third finger, or cancelled
// gesture must not open a dialog over another workspace.
export function homePinch(element, open) {
  let gesture;
  const span = touches => Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);
  const cancel = () => {
    gesture = null;
    element.removeAttribute("data-branch-pinch");
    element.style.removeProperty("--branch-progress");
  };
  const blocked = () => element.hidden || document.querySelector("dialog[open]") || document.documentElement.hasAttribute("data-paging");
  function start(e) {
    if (e.touches.length !== 2 || gesture || blocked() || e.target.closest("input, textarea, select, [contenteditable], dialog")) {
      cancel();
      return;
    }
    const startDistance = span(e.touches);
    if (startDistance >= 30) gesture = {startDistance, ready: false};
  }
  function move(e) {
    if (!gesture || e.touches.length !== 2) return;
    const scale = span(e.touches) / gesture.startDistance;
    if (e.cancelable) e.preventDefault();
    gesture.ready = scale < .76;
    element.dataset.branchPinch = gesture.ready ? "ready" : "tracking";
    element.style.setProperty("--branch-progress", Math.min(1, Math.max(0, (1-scale) / .24)));
  }
  function end(e) {
    if (!gesture || e.touches.length) return;
    const enter = gesture.ready && !blocked();
    cancel();
    if (enter) {
      if (e.cancelable) e.preventDefault();
      open();
    }
  }
  element.addEventListener("touchstart", start, {passive:true});
  element.addEventListener("touchmove", move, {passive:false});
  element.addEventListener("touchend", end, {passive:false});
  element.addEventListener("touchcancel", cancel);
  window.addEventListener("blur", cancel);
  return () => {
    cancel();
    element.removeEventListener("touchstart", start);
    element.removeEventListener("touchmove", move);
    element.removeEventListener("touchend", end);
    element.removeEventListener("touchcancel", cancel);
    window.removeEventListener("blur", cancel);
  };
}
