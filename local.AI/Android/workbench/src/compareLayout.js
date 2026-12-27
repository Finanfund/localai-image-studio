const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const unit = (n, fallback) => Number.isFinite(n) ? clamp(n, 0, 1) : fallback;

export function compareLayout(saved) {
  return {mode: saved?.mode === "floating" ? "floating" : "toolbar",
    x: unit(saved?.x, .92), y: unit(saved?.y, .78)};
}

// Match NativePreviewDialog.positionCompare. The saved coordinates are
// fractions of the available travel, excluding the toolbar and filmstrip.
export function compareOffset(layout, width, height, arrows) {
  const top = 6 + layout.y * (height - 60);
  let left = 6 + layout.x * (width - 60);
  if (arrows && Math.abs(top + 24 - height / 2) < 48) {
    left = width < 152 ? (width - 48) / 2 : clamp(left, 52, width - 100);
  }
  return {left: clamp(left, 0, Math.max(0, width - 48)), top: clamp(top, 0, Math.max(0, height - 48))};
}

export function compareAt(cx, cy, width, height) {
  return compareLayout({mode: "floating", x: width > 60 ? (cx - 30) / (width - 60) : .5,
    y: height > 60 ? (cy - 30) / (height - 60) : .5});
}
