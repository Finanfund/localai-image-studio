import {previewThumb} from "./projectPreview.js";
import {firstTile, headingHeight} from "./albumLayout.js";
import {readPinchDuration} from "./pinchSettings.js";
import {pacePinch} from "./pinchPacing.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const distance = (a, b) => Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));

// Keep the real grid and the two original touch targets mounted throughout
// the gesture. Scrub two adjacent layers while touching. On a fast release
// a single destination can cover that mix without building skipped densities.
export function albumPinch({surface, grid, items, columns, anchor, view, excluded, pool, thumbnails,
  layoutForColumns, top, bottom, touches, reduced, finish}) {
  const [a, b] = touches;
  const {scale, rect} = view;
  const x = ((a.clientX + b.clientX) / 2 - rect.left) / scale;
  const height = (bottom - top) / scale;
  const y = (anchor.y - top) / scale;
  let previous = distance(a, b);
  const layers = new Map();
  const slots = new Map(Array.from(grid.querySelectorAll(":scope > [data-index]"), slot => [Number(slot.dataset.index), slot]));
  const lifetime = new AbortController();
  const duration = reduced ? 0 : readPinchDuration();
  const template = grid.querySelector(".reference-switch");
  let density = columns, wanted = columns, finger = y, last = performance.now();
  let frame, released = false, committed = false, jump;
  surface.style.top = (top - rect.top) / scale + "px";
  surface.style.height = height + "px";

  // Use pixels already decoded by the real grid. Offscreen neighbours go
  // into its normal pool so the final layout can adopt them without a reload.
  function picture(index, box, n, pixels) {
    const item = items[index], slot = slots.get(index);
    const tile = document.createElement("div");
    tile.className = "album-tile";
    if (item.pending) {
      pixels.ready = true;
      if (slot) return slot.cloneNode(true);
      tile.classList.add("album-pending");
      tile.textContent = item.jobState === "queued" ? "排队中" : "生成中";
      return tile;
    }
    if (excluded) tile.dataset.enabled = String(!excluded.has(item.referenceId));
    if (slot?.hasAttribute("data-group-start")) tile.dataset.groupStart = "";
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    tile.append(canvas);
    const source = slot?.querySelector(".album-picture img");
    const thumb = previewThumb(item);
    const phone = thumb?.startsWith("/_android/phone/");
    let image = source || pool.get(thumb) || (phone && thumbnails?.claim?.(thumb,pool));
    if (!image && thumb) {
      image = new Image();
      image.alt = "";
      image.draggable = false;
      image.decoding = "async";
      if (!thumbnails) image.src = thumb;
      // Do not displace a screen of decoded phone images with speculative
      // slots. A successful draw can still hand off the exact element.
      if (!phone || pool.size < 240) {
        pool.set(thumb, image);
        if (pool.size > 240) pool.delete(pool.keys().next().value);
      }
    }
    function draw() {
      if (!image.naturalWidth || lifetime.signal.aborted) return;
      if (!source && phone && !pool.has(thumb) && !image.isConnected && !document.hidden) {
        pool.set(thumb,image);
        if (pool.size > 240) pool.delete(pool.keys().next().value);
      }
      const scale = Math.min(1, Math.max(box.width / image.naturalWidth, box.height / image.naturalHeight) *
        Math.min(devicePixelRatio, 2));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      pixels.ready = true;
    }
    if (image && thumbnails && !image.hasAttribute("src")) thumbnails.enqueue(image, thumb, "high", lifetime.signal, pool);
    if (image?.complete && image.naturalWidth) draw();
    else image?.addEventListener("load", () => { if (canvas.isConnected) draw(); },
      {once: true, signal: lifetime.signal});
    // Copy controls only, never clone a live <img> or duplicate its request.
    if (slot) {
      for (const badge of slot.children) {
        if (badge.matches(".album-picture") || (n > 3 && badge.matches(".media-library-kind"))) continue;
        tile.append(badge.cloneNode(true));
      }
      if (slot.querySelector(".album-picture[aria-pressed=true]")) canvas.className = "selected";
    } else if (template && item.referenceId) {
      const control = template.cloneNode(true);
      control.setAttribute("aria-checked", tile.dataset.enabled);
      tile.append(control);
    }
    return tile;
  }

  function layer(n) {
    const layout = layoutForColumns(n);
    const tile = layout.tiles[anchor.index];
    const center = tile.top + anchor.fraction * tile.height;
    const offset = clamp(center - y, 0, Math.max(0, layout.height - height));
    const node = document.createElement("div");
    const pixels = {ready:false};
    node.className = "album-pinch-layer";
    node.dataset.columns = String(n);
    node.style.transformOrigin = x + "px 0";
    const buffer = height * .42;
    const first = firstTile(layout.tiles, offset - buffer);
    for (let index = first; index < items.length; index++) {
      const box = layout.tiles[index];
      if (box.top > offset + height + buffer) break;
      const visible = box.top + box.height > offset && box.top < offset + height;
      const img = picture(index, box, n, visible ? pixels : {});
      img.style.cssText = "left:" + box.left + "px;top:" + (box.top - offset) +
        "px;width:" + box.width + "px;height:" + box.height + "px";
      node.append(img);
    }
    const labels = [];
    for (let i = firstTile(layout.headings, offset - buffer); i < layout.headings.length; i++) {
      const section = layout.headings[i];
      if (section.top > offset + height + buffer) break;
      const label = document.createElement("div");
      label.className = "album-heading";
      label.style.top = section.top - offset + "px";
      label.style.height = headingHeight + "px";
      const title = document.createElement("strong"), count = document.createElement("span");
      title.textContent = section.title;
      count.textContent = section.count.toLocaleString() + " 张";
      label.append(title, count);
      node.append(label);
      labels.push({label, section});
    }
    surface.append(node);
    return {node, labels, offset, center, height: layout.height, pixels};
  }

  function position(entry, zoom) {
    const shift = clamp(finger - entry.center * zoom, Math.min(0, height - entry.height * zoom), 0);
    // Mirror sticky labels without reading a DOMRect on each touch frame.
    for (const {label, section} of entry.labels) {
      const dy = clamp(-shift / zoom - section.top, 0, section.height - headingHeight);
      label.style.transform = "translateY(" + dy + "px)";
    }
    entry.node.style.transform = "translate3d(0," + (shift + entry.offset * zoom) + "px,0) scale(" + zoom + ")";
  }

  function paint(value) {
    const lo = Math.min(7, Math.floor(value));
    const t = duration ? clamp((value - lo - .03) / .94,0,1) : clamp((value - lo - .23) / .54, 0, 1);
    for (const [n, entry] of layers) {
      if (n === lo || n === lo + 1) continue;
      entry.node.remove();
      layers.delete(n);
    }
    for (const n of [lo + 1, lo]) {
      if (!layers.has(n) && (n === lo ? t === 1 : t === 0)) continue;
      if (!layers.has(n)) layers.set(n, layer(n));
      const entry = layers.get(n);
      const style = entry.node.style;
      const zoom = 1 + (n / value - 1) * (n === lo ? .36 : .8);
      position(entry,zoom);
      style.zIndex = n === lo ? "1" : "0";
      style.opacity = n === lo ? String(1 - t * t * (3 - 2 * t)) : "1";
    }
    const low = layers.get(lo), high = layers.get(lo+1);
    if (low && !low.pixels.ready) low.node.style.opacity = "0";
    if (low?.pixels.ready && !high?.pixels.ready) low.node.style.opacity = "1";
    surface.hidden = !low?.pixels.ready && !high?.pixels.ready;
  }

  // Do not call paint() with the intervening values: each such call would
  // construct a new virtual window and compete with the destination's reads.
  function settle(now,target) {
    if (!jump) {
      if (!layers.size) paint(columns);
      const destination = layer(target);
      destination.node.style.zIndex = "2";
      layers.set(target,destination);
      jump = {start:now, destination};
    }
    const t = clamp((now - jump.start) / duration,0,1);
    const progress = t*t*(3-2*t);
    const end = jump.destination;
    position(end,1 + (target / density - 1) * .28 * (1-progress));
    end.node.style.opacity = end.pixels.ready ? String(progress) : "0";
    if (end.pixels.ready) surface.hidden = false;
    if (t === 1) complete();
    else frame = requestAnimationFrame(draw);
  }

  function clear() {
    lifetime.abort();
    slots.clear();
    cancelAnimationFrame(frame);
    surface.hidden = true;
    surface.replaceChildren();
    layers.clear();
  }

  function draw(now) {
    frame = null;
    if (committed || lifetime.signal.aborted) return;
    const target = released || reduced ? Math.round(wanted) : wanted;
    const delta = target - density;
    if (duration && released && Math.abs(delta) > 1) return settle(now,target);
    // Time-based following handles both 60 Hz and high-refresh screens.
    const elapsed = clamp(now - last,0,48);
    const amount = 1 - Math.exp(-Math.max(8,elapsed) / 34);
    last = now;
    if (duration) density = pacePinch(density,target,elapsed,duration);
    else density = reduced || Math.abs(delta) < .014 ? target : density + clamp(delta * amount, -.34, .34);
    if (released && density === target && surface.hidden) return complete();
    paint(density);
    if (density !== target) frame = requestAnimationFrame(draw);
    else if (released) complete();
  }
  function request() {
    if (frame == null) frame = requestAnimationFrame(draw);
  }
  function complete() {
    if (committed || lifetime.signal.aborted) return;
    committed = true;
    cancelAnimationFrame(frame);
    finish(Math.round(wanted), {...anchor, y: top + finger * scale});
    if (surface.hidden || !surface.isConnected) return clear();
    // The scroll offset can change during the commit. Keep the last painted
    // frame in screen coordinates while WebView rasterizes the real grid.
    surface.style.top = (top - grid.parentElement.getBoundingClientRect().top) / scale + "px";
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(clear); });
  }
  return {
    move(a, b) {
      if (released || committed || lifetime.signal.aborted) return;
      // Reset the baseline at both limits so reversal starts immediately,
      // even if the fingers had continued past the largest/smallest grid.
      const current = distance(a, b);
      if (duration && frame == null) last = performance.now();
      wanted = clamp(wanted * previous / current, 2, 8);
      previous = current;
      finger = clamp(((a.clientY + b.clientY) / 2 - top) / scale, y - height * .3, y + height * .3);
      request();
    },
    end() {
      if (released || committed || lifetime.signal.aborted) return;
      released = true;
      request();
    },
    clear, complete,
  };
}
