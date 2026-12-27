import {flushSync} from "react-dom";
import {matchingThumbnails, viewingScope} from "./previewSource";

function alignX(rail, target, scale, snap = false) {
  if (!rail || rail.scrollWidth <= rail.clientWidth) return false;
  const bounds = rail.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  if (rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1) return false;
  const dx = snap ? rect.left - bounds.left : (rect.left + rect.right - bounds.left - bounds.right) / 2;
  rail.scrollBy({left: dx / scale, behavior: "instant"});
  return true;
}

// Follow only the viewer's parent surface. Never scroll a hidden tab or a
// gallery behind a nested trace, picker, or reference dialog.
export function revealPreview(item, modal) {
  if (!item || item.previewAnchor) return false;
  if (item.revealBranch) {
    // Both the Web closing animation and the native follow reply measure
    // immediately. Commit the new stack face and camera position first.
    flushSync(item.revealBranch);
    return true;
  }
  const scope = viewingScope();
  const grid = scope.querySelector(".album-grid");
  const project = item.previewVersionId != null && scope.querySelector(".lai-gallery");
  if (grid || project) {
    const detail = {item, handled: false, moved: false};
    flushSync(() => (project || grid).dispatchEvent(new CustomEvent("localai:reveal-photo", {detail})));
    if (grid && detail.handled) return detail.moved;
  }

  // Rails can be nested: a project can scroll across tasks, then across
  // inputs in one task. The compact layouts put all photos on a single rail.
  const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  for (const image of matchingThumbnails(item, modal)) {
    if (!image.getClientRects().length) continue;
    const card = image.closest(".lg-version");
    let moved = card ? alignX(card.closest(".lg-version-rail"), card, scale, true) : false;
    const rail = image.closest(".lg-photos, .reference-strip, .ref-output-strip, .task-photos, .archive-photos, .result-grid, .desk-strip");
    moved = alignX(rail, image, scale) || moved;
    const strip = image.closest(".lg-media-strip");
    if (strip?.clientWidth) moved = alignX(strip, image, scale) || moved;
    const list = image.closest(".archive-projects");
    if (scope.tagName === "DIALOG" && !list) return moved;
    const bounds = image.getBoundingClientRect();
    const nav = project && project.querySelector(".lg-timeline .lg-project-list");
    const header = list || nav || document.querySelector(".app-header");
    const viewport = list?.getBoundingClientRect();
    const top = viewport?.top ?? header?.getBoundingClientRect().bottom ?? 0;
    const bottom = viewport?.bottom ?? document.querySelector(".mobile-dock:not([hidden])")?.getBoundingClientRect().top ?? innerHeight;
    if (bottom > top && (bounds.bottom <= top || bounds.top >= bottom)) {
      const dy = (bounds.top + bounds.bottom - top - bottom) / 2;
      (list || window).scrollBy({top: list ? dy / scale : dy, behavior: "instant"});
      moved = true;
    }
    return moved;
  }
  return false;
}
