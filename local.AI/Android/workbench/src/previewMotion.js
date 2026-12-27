import "./previewMotion.css";

const motion = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;
const layer = '.lai-preview-frame[data-state="active"]';
const controls = '.preview-curtain,.lai-media-header,.lai-preview-footer,.input-filmstrip,.preview-generation,.lai-preview-arrow';
const easing = "cubic-bezier(.18,.78,.22,1)";

function fade(modal, from, to, duration) {
  for (const node of modal.querySelectorAll(controls)) {
    if (node.className !== "preview-curtain" && modal.dataset.immersive === "true") continue;
    node.animate([{opacity: from}, {opacity: to}], {duration, easing, fill: to === 0 ? "forwards" : "none"});
  }
}

const flights = new WeakMap();

export function cancelPreviewMotion(modal) {
  flights.get(modal)?.();
}

// A cancelled Web Animation rejects finished. Some WebKit versions may also
// leave it pending if the animated subtree stops being rendered.
function play(nodes, duration, done) {
  const animations = [];
  let settled = false, timer;
  function finish() {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done();
  }
  try {
    for (const [node, frames] of nodes) {
      if (node) animations.push(node.animate(frames, {duration, easing, fill: "both"}));
    }
    timer = setTimeout(finish, duration + 90);
    const promises = animations.map(animation => animation.finished);
    if (promises.every(promise => promise?.then)) void Promise.allSettled(promises).then(finish);
    else for (const promise of promises) promise?.catch(() => {});
  } catch {
    queueMicrotask(finish);
  }
  return () => {
    settled = true;
    clearTimeout(timer);
    for (const animation of animations) animation.cancel();
  };
}

function desktopFlight(modal, source, entering, item) {
  cancelPreviewMotion(modal);
  if (!motion() || !modal.open) return;
  const stage = modal.querySelector(".lai-preview-bed");
  if (!stage) return;
  // Animate the persistent stage: the thumbnail can be promoted during the
  // very first frame, long before the full-size image has finished decoding.
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const media = stage.querySelector(".scrub-photo") || stage.querySelector(layer + " > img");
  const width = media?.naturalWidth || item?.width || rect.width;
  const height = media?.naturalHeight || item?.height || rect.height;
  const fit = Math.min(rect.width / width, rect.height / height);
  const dx = source ? source.left + source.width / 2 - rect.left - rect.width / 2 : 0;
  const dy = source ? source.top + source.height / 2 - rect.top - rect.height / 2 : 24;
  const scale = source ? Math.max(source.width / (width * fit), source.height / (height * fit)) : .91;
  const x = source ? Math.max(0, (rect.width - source.width / scale) / 2) : 0;
  const y = source ? Math.max(0, (rect.height - source.height / scale) / 2) : 0;
  const small = {transform: `translate3d(${dx}px,${dy}px,0) scale(${scale})`,
    clipPath: `inset(${y}px ${x}px round 8px)`};
  const large = {transform: "translate3d(0,0,0) scale(1)", clipPath: "inset(0px 0px round 0px)"};
  const shell = modal.querySelector(".lai-media-shell");
  const fade = [{opacity: 0}, {opacity: 1}];
  const frames = [[shell, entering ? fade : fade.reverse()], [stage, entering ? [small, large] : [large, small]]];
  return new Promise(resolve => {
    const stop = play(frames, entering ? 285 : 215, () => {
      if (entering) cancelPreviewMotion(modal);
      resolve();
    });
    flights.set(modal, () => {
      flights.delete(modal);
      stop();
      resolve();
    });
  });
}

export function changePreviewFrame(node, direction, done) {
  if (!motion()) {
    done();
    return;
  }
  const outgoing = node.parentElement.querySelector('.lai-preview-frame[data-state="outgoing"]');
  const offset = Math.min(130, node.clientWidth * .12) * (direction === "next" ? 1 : -1);
  const rest = {transform: "translate3d(0,0,0)", opacity: 1};
  return play([
    [node, [{transform: `translate3d(${offset}px,0,0)`, opacity: 0}, rest]],
    [outgoing, [rest, {transform: `translate3d(${-offset}px,0,0)`, opacity: 0}]],
  ], 225, done);
}

export async function movePreview(modal, source, entering, item) {
  if (import.meta.env && import.meta.env.VITE_LOCALAI_DESKTOP === "1") return desktopFlight(modal, source, entering, item);
  if (!motion()) return;
  const image = modal.querySelector(layer + ' > img');
  const shade = parseFloat(modal.style.getPropertyValue("--reveal") || "1");
  const duration = entering ? 245 : 210;
  fade(modal, entering ? 0 : shade, entering ? shade : 0, duration);
  if (!image) return;
  const frame = image.getBoundingClientRect();
  if (!frame.width || !frame.height) return;
  // The parent carries the drag transform. Convert screen distance into
  // its scaled local coordinates so a pulled image lands on the same tile.
  const parent = image.parentElement;
  const viewport = parent.getBoundingClientRect();
  const zoom = viewport.width / parseFloat(getComputedStyle(parent).width) || 1;
  const dx = source ? (source.left + source.width / 2 - frame.left - frame.width / 2) / zoom : 0;
  const dy = source ? (source.top + source.height / 2 - frame.top - frame.height / 2) / zoom : 32;
  const factor = source ? Math.max(source.width / frame.width, source.height / frame.height) : .88;
  const cropX = source?.cover ? Math.max(0, 50 * (1 - source.width / (frame.width * factor))) : 0;
  const cropY = source?.cover ? Math.max(0, 50 * (1 - source.height / (frame.height * factor))) : 0;
  // CSS scale also scales the existing pan; compensate so the photo lands on its tile.
  const panX = (frame.left + frame.width / 2 - viewport.left - viewport.width / 2) / zoom;
  const panY = (frame.top + frame.height / 2 - viewport.top - viewport.height / 2) / zoom;
  const small = {translate: (dx + panX * (1 - factor)) + "px " + (dy + panY * (1 - factor)) + "px", scale: String(factor),
    clipPath: "inset(" + cropY + "% " + cropX + "% round 6px)", opacity: source ? 1 : 0};
  const edges = [(viewport.top - frame.top) / frame.height, (frame.right - viewport.right) / frame.width,
    (frame.bottom - viewport.bottom) / frame.height, (viewport.left - frame.left) / frame.width];
  const inset = edges.map(value => Math.max(0, value * 100) + "%").join(" ");
  const full = {translate: "0px 0px", scale: "1", clipPath: "inset(" + inset + " round 0px)", opacity: 1};
  modal.dataset.flying = "";
  const animation = image.animate(entering ? [small, full] : [full, small],
    {duration, easing, fill: entering ? "none" : "forwards"});
  await animation.finished.catch(() => {});
  if (entering && !modal.classList.contains("is-closing")) delete modal.dataset.flying;
}

export function pullPreview(stage, dx, dy) {
  const modal = stage.closest("dialog");
  const fraction = Math.min(1, dy / Math.max(180, stage.clientHeight * .62));
  modal.dataset.pulling = "";
  modal.style.setProperty("--reveal", String(1 - fraction * .94));
  const frame = stage.querySelector(layer);
  if (frame) frame.style.transform = "translate3d(" + dx * .62 + "px," + dy + "px,0) scale(" + (1 - fraction * .27) + ")";
}

export function resetPull(stage, animate) {
  const modal = stage.closest("dialog");
  const frame = stage.querySelector(layer);
  const from = parseFloat(modal.style.getPropertyValue("--reveal") || "1");
  const moved = frame?.style.transform;
  if (frame) frame.style.removeProperty("transform");
  modal.style.removeProperty("--reveal");
  if (animate && motion() && moved) {
    fade(modal, from, 1, 185);
    const settle = frame.animate([{transform: moved}, {transform: "none"}], {duration: 185, easing});
    settle.finished.catch(() => {}).then(() => {
      if (!modal.style.getPropertyValue("--reveal")) delete modal.dataset.pulling;
    });
  } else delete modal.dataset.pulling;
}
