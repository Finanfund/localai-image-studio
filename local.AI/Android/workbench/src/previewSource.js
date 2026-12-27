import {previewImage, previewThumb} from "./projectPreview.js";
const desktop = import.meta.env && import.meta.env.VITE_LOCALAI_DESKTOP === "1";

export function viewingScope() {
  const scope = document.querySelector('dialog.trace-gallery[open]') || document.querySelector('dialog.recycle-bin[open]') ||
    document.querySelector('dialog[open]:not(.lai-preview):not(.preview-input-dialog)') ||
    document.querySelector('[data-workspace-page]:not([hidden])') || document;
  if (desktop && scope.querySelector(".media-library[data-inactive-album]")) {
    return scope.querySelector(".media-library:not([data-inactive-album])") ?? scope;
  }
  return scope;
}

// Index the mounted thumbnails once, not once per photo or filmstrip tick.
export function previewThumbnails() {
  const bySource = new Map();
  for (const image of viewingScope().querySelectorAll("button img[src], button img[data-cloud-thumb], button img[data-phone-thumb]")) {
    const src = image.dataset?.cloudThumb || image.dataset?.phoneThumb || image.getAttribute("src");
    const version = image.closest("[data-version-id]")?.dataset.versionId;
    const key = version == null ? src : version + ":" + src;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(image);
  }
  return bySource;
}

export function* matchingThumbnails(item, modal, thumbnails) {
  const src = previewThumb(item) || item?.url;
  if (!src) return;
  // Masks have a canvas in place of a matching thumbnail.
  const mask = modal?.closest(".reference-comparison")?.querySelector(".mask-preview-image canvas");
  const anchor = mask || item.previewAnchor;
  const key = item.previewVersionId == null ? src : item.previewVersionId + ":" + src;
  const matches = anchor ? [anchor] : thumbnails ? thumbnails.get(key) ?? [] :
    viewingScope().querySelectorAll(item.kind === "phone"
      ? `button img[data-phone-thumb="${CSS.escape(src)}"], button img[src="${CSS.escape(src)}"]` : item.kind === "cloud"
      ? `button img[data-cloud-thumb="${CSS.escape(src)}"]` : `button img[src="${CSS.escape(src)}"]`);
  for (const image of matches) {
    if (item.revealBranch && !image.closest("dialog.branch-workspace[open] .branch-map :is(.bm-photo,.bm-root)")) continue;
    if (item.previewVersionId != null &&
        image.closest("[data-version-id]")?.dataset.versionId !== String(item.previewVersionId)) continue;
    if (item.kind === "input" && item.groupKey &&
        image.closest("[data-input-group]")?.dataset.inputGroup !== item.groupKey) continue;
    if (item.referenceId && image.closest("[data-reference-id]")?.dataset.referenceId !== item.referenceId) continue;
    if (image.closest(".lai-preview, .preview-input-dialog, .lg-cover")) continue;
    yield image;
  }
}

export function previewSource(item, modal, thumbnails) {
  if (desktop && !item?.previewAnchor && !item?.revealBranch && item?.url && !thumbnails) {
    // A single result has no filmstrip. Use the fitted canvas image itself,
    // excluding the comparison overlay and unrelated references in the dock.
    const photo = viewingScope().querySelector(".desk-photo[data-comparing]");
    const actual = photo?.querySelector("img:not(.desk-placeholder,.desk-primary)");
    if (actual?.getAttribute("src") === previewImage(item) && actual.getClientRects().length) {
      const comparison = photo.dataset.comparing === "true" && photo.querySelector(".desk-primary");
      return sourceRect(comparison || actual, item);
    }
  }
  let best = null;
  for (const image of matchingThumbnails(item, modal, thumbnails)) {
    const source = sourceRect(image, item);
    if (!source) continue;
    if (image.closest("button") === document.activeElement) return source;
    best ??= source;
  }
  return best;
}

function sourceRect(image, item) {
  const rect = image.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2 || rect.bottom <= 0 || rect.top >= innerHeight ||
      rect.right <= 0 || rect.left >= innerWidth) return null;
  const rail = image.closest(".lg-photos, .reference-strip, .ref-output-strip, .ref-album-scroll, .archive-photos, .task-photos, .desk-strip, .bm-surface");
  if (rail) {
    const bounds = rail.getBoundingClientRect();
    if (rect.right <= bounds.left || rect.left >= bounds.right || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return null;
  }
  const style = getComputedStyle(image);
  if (style.visibility !== "visible") return null;
  const cover = style.objectFit === "cover";
  let {left, top, width, height} = rect;
  const w = image.naturalWidth || (image.tagName === "CANVAS" ? image.width : item.width);
  const h = image.naturalHeight || (image.tagName === "CANVAS" ? image.height : item.height);
  if (!cover && w && h) {
    const scale = Math.min(width / w, height / h);
    left += (width - w * scale) / 2;
    top += (height - h * scale) / 2;
    width = w * scale;
    height = h * scale;
  }
  return {left, top, width, height, cover};
}
