import {pacePinch} from "./pinchPacing.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Gesture distances are measured in stops. Only the DOM and the saved
// preference use physical densities (2 remains a desktop-only layout).
export const mobileProjectStops = [0, 1, 3];
export const desktopProjectStops = [0, 1, 2, 3];
const mobileKey = "localai.mobile.projectDensity";

export function readProjectDensity() {
  try {
    const saved = localStorage.getItem(mobileKey);
    if (mobileProjectStops.some(level => String(level) === saved)) return Number(saved);
  } catch { /* Storage may be unavailable. */ }
  return 0;
}

export function saveProjectDensity(level) {
  if (!mobileProjectStops.includes(level)) return;
  try { localStorage.setItem(mobileKey, String(level)); } catch { /* Session only. */ }
}

// Always measure from touch-down, including after overshooting an endpoint.
export function projectGesture(base, startSpan, stops = desktopProjectStops) {
  let direction = 0;
  return span => {
    const travel = Math.log(startSpan / span) / Math.log(1.55);
    const value = clamp(base + clamp(travel, direction > 0 ? 0 : -1, direction < 0 ? 0 : 1), 0, stops.length - 1);
    if (Math.abs(value - base) >= .5) direction = Math.sign(value - base);
    return value;
  };
}

// Release chooses the stop from the actual span, even before the first paint.
// The usual 135 ms ease supplies the target, never the visible starting point.
export function projectPinchFrame({value, shown, last, duration, released, reduced}, now) {
  if (reduced) return Math.round(value);
  const t = released == null ? 0 : clamp((now - released) / 135, 0, 1);
  const goal = value + (Math.round(value) - value) * (1 - (1 - t) ** 3);
  return pacePinch(shown, goal, now - last, duration);
}

// Group rows in pairs before cropping, so an odd-indexed anchor stays on
// the right. Extra rows allow a moving midpoint.
export function projectRange(count, index, level, before, after) {
  const columns = level === 3 ? 2 : 1;
  const row = Math.floor(index / columns);
  return [Math.max(0, row - before) * columns, Math.min(count, (row + after + 1) * columns)];
}

// In compact layouts the photos share one (possibly RTL) scroller. In
// stacked layouts inputs and outputs scroll separately. Match the same
// physical tile even when CSS changes its visual order.
export function alignProjectTile(card, anchor, scale) {
  const tile = anchor.tile == null ? null : card.querySelectorAll(".lg-tile")[anchor.tile];
  if (!tile) {
    const box = card.getBoundingClientRect();
    return box.top + box.height * anchor.fy;
  }
  const strip = tile.closest(".lg-media-strip");
  const rail = strip.clientWidth ? strip : tile.closest(".lg-photos");
  const box = tile.getBoundingClientRect();
  // Joining an untouched input lane should start at its leading edge.
  // Both LTR and RTL have scrollLeft === 0 at that edge.
  if (anchor.keepInput && rail !== strip) rail.scrollLeft = 0;
  else if (rail.scrollWidth > rail.clientWidth) rail.scrollLeft += (box.left + anchor.tx * box.width - anchor.x) / scale;
  return box.top + anchor.ty * box.height;
}

// Copy the DOM into an inert document first. Cloning a live img can start
// another authenticated request even if its src is removed immediately.
function snapshot(inert, source, pictures) {
  const copy = inert.importNode(source, true);
  const originals = source.querySelectorAll("img");
  copy.querySelectorAll("img").forEach((image, index) => {
    const canvas = document.createElement("canvas");
    pictures.push([canvas, originals[index]]);
    image.replaceWith(canvas);
  });
  return copy;
}

const mix = (a, b, t) => a + (b - a) * t;
const translate = (x, y) => `translate3d(${x}px,${y}px,0)`;

// Keep the same physical point of a photograph under the midpoint. In
// particular, joining strips doesn't apply any artificial zoom.
export function projectBox(a, b, x, y = x) {
  return {x: mix(a.x, b.x, x), y: mix(a.y, b.y, y),
    w: mix(a.w, b.w, x), h: mix(a.h, b.h, y)};
}

// The frame may morph from a panorama into a square. Counter the frame's
// nonuniform scale on the canvas so the pixels stay in their original ratio.
export function projectPhotoScale(box, ratio, cover) {
  const height = (cover ? Math.max : Math.min)(box.h, box.w / ratio);
  return {x: height * ratio / box.w, y: height / box.h};
}

// Make room horizontally before closing the vertical gap, for both the
// two strips and the two task columns. The single-row zoom is continuous.
export function projectProgress(base, level, t) {
  if (Math.min(base, level) === 1 && Math.max(base, level) === 2) return {x: t, y: t};
  const join = base < level ? t : 1 - t;
  const smooth = v => v * v * (3 - 2 * v);
  const x = smooth(Math.min(1, join * 2));
  const y = smooth(Math.max(0, join * 2 - 1));
  return base < level ? {x, y} : {x: 1 - x, y: 1 - y};
}

function drawPicture(canvas, image, width, height, crop = false) {
  if (!image.complete || !image.naturalWidth) return;
  const fit = crop ? Math.max : Math.min;
  const ratio = Math.min(1, fit(width / image.naturalWidth, height / image.naturalHeight) *
    Math.min(devicePixelRatio, 2));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
}

export function projectPreview(root, anchor, scale, top, stops = desktopProjectStops) {
  const stage = root.querySelector(".lg-overview, .lg-history");
  const timeline = stage.classList.contains("lg-history");
  const rect = stage.getBoundingClientRect();
  const height = (innerHeight - top) / scale;
  const width = rect.width / scale;
  const origin = (rect.top + window.scrollY - top) / scale;
  const footer = Math.max(0, (document.documentElement.getBoundingClientRect().bottom - rect.bottom) / scale);
  const y = (anchor.y - top) / scale;
  const inert = document.implementation.createHTMLDocument();
  const surface = document.createElement("div");
  surface.className = "lg-pinch";
  surface.inert = true;
  surface.setAttribute("aria-hidden", "true");
  Object.assign(surface.style, {left: rect.left / scale + "px", top: top / scale + "px",
    width: width + "px", height: height + "px"});
  root.after(surface);
  const base = Number(root.dataset.density);
  const baseStop = stops.indexOf(base);
  const mobile = root.hasAttribute("data-project-layouts");
  const focus = timeline ? stage : anchor.node.closest(".lg-project");
  const margin = height * .32;

  // Read the current cards directly. Only the adjacent layout needs a
  // temporary measurement tree. It never contains a live image URL.
  function measure(level) {
    const live = level === base;
    const node = root.cloneNode(false);
    node.dataset.density = level;
    node.classList.add("lg-pinch-layer");
    if (timeline) node.classList.add("lg-timeline");
    const content = stage.cloneNode(false);
    node.append(content);
    const pictures = [], offsets = [], copies = new Map();
    function include(source, target) {
      const copy = live ? source : snapshot(inert, source, pictures);
      copies.set(source, copy);
      if (!live) target.append(copy);
      return copy;
    }
    // Use the shorter configured strip to bound how many rows fit. Cloning
    // a fixed number would leave gaps at small sizes or waste work at 320px.
    const setting = name => root.style.getPropertyValue(`--lg-${level}-${name}`);
    const head = mobile && parseFloat(setting("head"));
    const cover = mobile && setting("fit") === "cover";
    const rowHeight = mobile ? head + Math.min(parseFloat(setting("in")), parseFloat(setting("out"))) : 100;
    let before = Math.ceil((y + margin) / rowHeight), after = Math.ceil((height - y + margin) / rowHeight);
    function group(project, side) {
      const rail = timeline ? stage : project.querySelector(".lg-project-expansion[data-expanded=true] .lg-version-rail");
      let target = content;
      if (!timeline) {
        const section = project.cloneNode(false);
        include(project.firstElementChild, section);
        if (side < 0) content.prepend(section);
        else content.append(section);
        if (!rail) {
          const empty = project.querySelector(".lg-project-expansion[data-expanded=true] .lg-project-versions");
          if (empty) include(empty, section);
          if (side < 0) before -= .5;
          else after -= .5;
          return;
        }
        const versions = rail.parentElement.cloneNode(false);
        target = rail.cloneNode(false);
        versions.append(target);
        section.append(versions);
      }
      const cards = rail.children;
      const horizontal = !timeline && level === 0;
      const stride = Math.min(width * .94, 620) + 14;
      const center = !side ? Array.prototype.indexOf.call(cards, anchor.node) :
        horizontal ? Math.floor(rail.scrollLeft / stride) : side < 0 ? cards.length - 1 : 0;
      const [first, end] = horizontal
        ? projectRange(cards.length, center, 0, 1, Math.ceil(width / stride))
        : projectRange(cards.length, center, level, Math.max(0, Math.ceil(before)), Math.max(0, Math.ceil(after)));
      const columns = level === 3 ? 2 : 1;
      if (side <= 0) before -= horizontal ? 1 : Math.floor((center - first) / columns) + 1;
      if (side >= 0) after -= horizontal ? 1 : Math.ceil((end - first) / columns) - Math.floor((center - first) / columns);
      for (let i = first; i < end; i++) {
        const card = cards[i];
        const copy = include(card, target);
        if (!live && base && level) {
          const offset = card.querySelector(".lg-photos")?.scrollLeft;
          if (offset) offsets.push([copy.querySelector(".lg-photos"), offset]);
        }
      }
    }
    group(focus, 0);
    if (!timeline) {
      for (let p = focus.previousElementSibling; p && before > 0; p = p.previousElementSibling) group(p, -1);
      for (let p = focus.nextElementSibling; p && after > 0; p = p.nextElementSibling) group(p, 1);
    }

    let shift = 0;
    let min = (innerHeight - document.documentElement.scrollHeight + window.scrollY) / scale;
    let max = window.scrollY / scale;
    if (!live) {
      surface.append(node);
      for (const [rail, offset] of offsets) rail.scrollLeft = offset;
      const card = copies.get(anchor.node);
      const rail = card.closest(".lg-version-rail");
      if (rail && !level) {
        const box = card.getBoundingClientRect();
        rail.scrollLeft += (box.left + box.width * anchor.fx - anchor.x) / scale;
      }
      const center = (alignProjectTile(card, anchor, scale) - top) / scale;
      max = origin;
      min = Math.min(max, height - footer - node.getBoundingClientRect().height / scale);
      shift = clamp(y - center, min, max);
      min -= shift;
      max -= shift;
    }
    const cards = new Map();
    for (const [source, copy] of copies) {
      const r = copy.getBoundingClientRect();
      const x = (r.left - rect.left) / scale, cy = (r.top - top) / scale + shift;
      const visible = r.right >= rect.left && r.left <= rect.right && cy + r.height / scale >= -margin && cy <= height + margin;
      if (!visible && !level && !timeline) continue;
      const tiles = Array.from(copy.querySelectorAll(".lg-tile"), tile => {
        const b = tile.getBoundingClientRect();
        return {x: (b.left - r.left) / scale, y: (b.top - r.top) / scale, w: b.width / scale, h: b.height / scale};
      });
      cards.set(source, {x, y: cy, w: r.width / scale, h: r.height / scale, tiles, copy, visible});
    }
    node.remove();
    return {cards, min, max, pictures: new Map(pictures), cover, head};
  }

  const start = measure(base);
  function transition(level) {
    const end = measure(level);
    const scene = root.cloneNode(false);
    const columns = base === 3 || level === 3;
    const crop = start.cover || end.cover;
    if (columns && !mobile) scene.dataset.density = "2";
    scene.classList.add("lg-pinch-layer", "lg-pinch-scene");
    const movers = [];
    for (const source of new Set([...start.cards.keys(), ...end.cards.keys()])) {
      const from = start.cards.get(source), to = end.cards.get(source);
      if (!from?.visible && !to?.visible) continue;
      const a = from ?? to, b = to ?? from;
      const pictures = [];
      const copy = to?.copy ?? snapshot(inert, source, pictures);
      const images = to ? end.pictures : new Map(pictures);
      const w = Math.max(a.w, b.w), h = Math.max(a.h, b.h);
      const frame = document.createElement("div");
      frame.className = "lg-pinch-card" + (source.matches(".lg-version") ? "" : " lg-project");
      Object.assign(frame.style, {width: w + "px", height: h + "px"});
      if (source === anchor.node) frame.style.zIndex = "2";
      else if (from && to) frame.style.zIndex = "1";
      frame.append(copy);
      scene.append(frame);
      const tiles = [];
      // Only one strip reverses order. Keep its touched tile, or the
      // nearest visible one, and reveal neighbors on their new sides.
      const reverse = root.dataset.align === "right" ? "in" : "out";
      let pivot, nearest = Infinity;
      copy.querySelectorAll(".lg-tile").forEach((tile, i) => {
        const first = a.tiles[i] ?? b.tiles[i], last = b.tiles[i] ?? a.tiles[i];
        if (!first || !first.w || !first.h ||
            ((first.x >= a.w || first.x + first.w <= 0) && (last.x >= b.w || last.x + last.w <= 0))) {
          tile.remove();
          return;
        }
        const canvas = tile.querySelector("canvas");
        if (canvas) drawPicture(canvas, images.get(canvas), Math.max(first.w, last.w), Math.max(first.h, last.h), crop);
        Object.assign(tile.style, {width: first.w + "px", height: first.h + "px"});
        const flips = (!base || !level) && tile.closest(".lg-version-media").dataset.kind === reverse;
        const image = mobile && canvas && images.get(canvas);
        const ratio = image?.naturalHeight ? image.naturalWidth / image.naturalHeight : 0;
        const item = {tile, first, last, flips, canvas, ratio};
        if (flips) {
          const distance = source === anchor.node && i === anchor.tile ? -1 :
            Math.abs(a.x + first.x + first.w / 2 - (anchor.x - rect.left) / scale);
          if (distance < nearest) {
            nearest = distance;
            pivot = item;
          }
        }
        tiles.push(item);
      });
      const cover = copy.querySelector(".lg-cover canvas");
      if (cover) drawPicture(cover, images.get(cover), 36, 36);
      const header = mobile && copy.querySelector(".lg-version-header");
      const info = !mobile && copy.querySelector(".lg-version-info");
      const review = copy.querySelector(".lg-review-label");
      const more = copy.querySelector(".lg-version-header .lg-more");
      movers.push((x, y) => {
        const box = projectBox(a, b, x, y);
        frame.style.transform = translate(box.x, box.y);
        frame.style.clipPath = `inset(0 ${w - box.w}px ${h - box.h}px 0)`;
        if (!from || !to) frame.style.opacity = String(from ? Math.max(0, 1 - 2 * y) : Math.max(0, 2 * y - 1));
        if (header) {
          header.style.width = box.w + "px";
          header.style.setProperty("--lg-head", mix(start.head, end.head, y) + "px");
        }
        if (info && (columns || a.w !== b.w)) {
          const dense = columns ? (base === 3 ? 1 - x : x) : 0;
          const shrink = 1 - .2 * dense;
          // Keep one title, clipping its far edge before the action icons.
          const room = box.w - (more ? 40 : 0) - 31;
          const clip = Math.max(0, w - (more ? 40 : 0) - 31 - room / shrink);
          info.style.clipPath = `inset(0 ${clip}px 0 0)`;
          info.style.transform = translate(0, -2 * dense) + ` scale(${shrink})`;
          if (review) review.style.transform = translate(box.w - w + 6 * dense, 6 * dense) + ` scale(${shrink})`;
          if (more) more.style.transform = translate(box.w - w + 3 * dense, -2 * dense);
        }
        for (const item of tiles) {
          const {tile, first, last, flips, canvas, ratio} = item;
          const photo = projectBox(first, last, x, columns && !mobile ? x : y);
          if (ratio) {
            const fit = projectPhotoScale(photo, ratio, crop);
            canvas.style.transform = `scale(${fit.x},${fit.y})`;
          }
          if (flips && item !== pivot) {
            const side = x < .5 ? "first" : "last";
            photo.x = mix(pivot.first.x, pivot.last.x, x) + item[side].x - pivot[side].x;
            tile.style.clipPath = `inset(0 ${50 - Math.abs(x - .5) * 100}%)`;
          }
          tile.style.transform = translate(photo.x, photo.y) + ` scale(${photo.w / first.w},${photo.h / first.h})`;
        }
      });
    }
    surface.replaceChildren(scene);
    return {level, paint(t, delta) {
      const {x, y} = projectProgress(base, level, t);
      scene.style.transform = translate(0, mix(clamp(delta, start.min, start.max), clamp(delta, end.min, end.max), y));
      for (const move of movers) move(x, y);
    }};
  }

  let active;
  return {
    paint(value, finger) {
      const level = stops[baseStop + Math.sign(value - baseStop)];
      if (level !== base && active?.level !== level) active = transition(level);
      active?.paint(Math.abs(value - baseStop), (finger - anchor.y) / scale);
    },
    // Header fields can change on commit. Crossfade to the live controls
    // without mounting a second set of interactive components in the clone.
    fade(done) {
      surface.animate([{opacity: 1}, {opacity: 0}], {duration: 80, fill: "forwards"}).onfinish = done;
    },
    clear() { surface.remove(); },
  };
}
