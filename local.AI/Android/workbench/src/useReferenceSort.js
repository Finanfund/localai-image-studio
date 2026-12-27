import {useEffectEvent, useLayoutEffect, useRef} from "react";
import {albumLayout, firstTile} from "./albumLayout";
import "./referenceSort.css";

const hold = 440, slop = 8;
const bounds = node => node.getBoundingClientRect();
const thumbnails = root => [...root.querySelectorAll("[data-reference-id]")];

// Android shows one sequence. On the desktop these groups have names:
// only the dragged record should change membership when crossing a boundary.
export function moveReference(doc, source, destination) {
  const groups = doc.groups.slice();
  const locate = id => groups.findIndex(group => group.items.some(item => item.id === id));
  const from = locate(source), to = locate(destination);
  if (from < 0 || to < 0 || source === destination) return doc;
  const items = groups[from].items.slice();
  const target = from === to ? items : groups[to].items.slice();
  const slot = target.findIndex(item => item.id === destination);
  const [photo] = items.splice(items.findIndex(item => item.id === source), 1);
  target.splice(slot + (from < to ? 1 : 0), 0, photo);
  groups[from] = {...groups[from], items};
  groups[to] = {...groups[to], items: target};
  return {...doc, groups};
}

// Keep hit testing in the original slots even while their photos slide.
// The album is virtualized, so measure its full layout, not just live nodes.
function lift(g, album) {
  const {root, source} = g;
  const scale = g.scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  const grid = g.grid = album ? root.querySelector(".album-grid") : root;
  const box = bounds(grid);
  const rect = bounds(source);
  if (album) {
    g.ids = album.map(item => item.referenceId);
    g.columns = Number(grid.dataset.columns);
    g.gridWidth = box.width / scale;
    g.album = album;
    g.slots = albumLayout(album, g.columns, g.gridWidth).tiles;
  } else {
    const tiles = thumbnails(root);
    g.ids = tiles.map(tile => tile.dataset.referenceId);
    g.slots = tiles.map(tile => {
      const r = bounds(tile);
      return {left: (r.left - box.left) / scale + root.scrollLeft, width: r.width / scale};
    });
    g.pitch = rect.width / scale + (parseFloat(getComputedStyle(root).columnGap) || 0);
  }
  g.from = g.to = g.ids.indexOf(source.dataset.referenceId);
  g.dx = rect.left - g.x;
  g.dy = rect.top - g.y;
  g.maxLeft = Math.max(0, innerWidth - rect.width - 3);
  g.bar = root.querySelector(".album-tools");
  const photo = source.querySelector("img");
  const ghost = g.ghost = document.createElement("canvas");
  ghost.className = "ref-drag-preview";
  ghost.setAttribute("aria-hidden", "true");
  ghost.style.width = rect.width / scale + "px";
  ghost.style.height = rect.height / scale + "px";
  // Reuse the decoded thumbnail. Cloning a no-store image can reload it.
  if (photo?.naturalWidth) {
    const ratio = Math.min(1, 768 / Math.max(photo.naturalWidth, photo.naturalHeight));
    ghost.width = Math.max(1, Math.round(photo.naturalWidth * ratio));
    ghost.height = Math.max(1, Math.round(photo.naturalHeight * ratio));
    ghost.style.objectFit = getComputedStyle(photo).objectFit;
    ghost.style.filter = getComputedStyle(photo).filter;
    ghost.getContext("2d")?.drawImage(photo, 0, 0, ghost.width, ghost.height);
  }
  root.classList.add("ref-sorting");
  (root.closest("dialog") || document.body).append(ghost);
  if (album) {
    g.observer = new MutationObserver(() => shift(g));
    g.observer.observe(grid, {childList: true});
  }
  shift(g);
  paint(g);
}

function shift(g) {
  const {grid, from, to, slots, pitch} = g;
  // The two-column layout has no fixed slots. Reflow the affected pairs
  // once per insertion point, never stretch a portrait into a landscape.
  if (g.columns === 2 && g.arranged !== to) {
    const reordered = g.album.slice();
    reordered.splice(to, 0, reordered.splice(from, 1)[0]);
    g.projected = to === from ? slots : albumLayout(reordered, 2, g.gridWidth).tiles;
    g.arranged = to;
  }
  thumbnails(grid).forEach((tile, index) => {
    const i = pitch ? index : Number(tile.dataset.index);
    tile.classList.toggle("ref-vacant", i === from);
    const offset = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0;
    if (i === from || (!offset && !g.projected)) { tile.style.removeProperty("transform"); return; }
    if (pitch) tile.style.transform = `translateX(${offset * pitch}px)`;
    else {
      const a = slots[i], b = (g.projected || slots)[i + offset];
      const size = Math.min(b.width / a.width, b.height / a.height);
      const dx = b.left - a.left + (b.width - a.width * size) / 2;
      const dy = b.top - a.top + (b.height - a.height * size) / 2;
      tile.style.transform = `translate(${dx}px,${dy}px) scale(${size})`;
    }
  });
}

function targetAt(slots, x, y) {
  let i = y == null ? 0 : firstTile(slots, y);
  if (i === slots.length) return i - 1;
  while (i + 1 < slots.length && slots[i + 1].top === slots[i].top &&
      x > (slots[i].left + slots[i].width + slots[i + 1].left) / 2) i++;
  return i;
}

function paint(g, time) {
  const {root, grid, ghost, x, y, scale, pitch} = g;
  const {left, right, top, bottom} = bounds(root);
  const start = pitch ? left : bounds(g.bar).bottom;
  const end = pitch ? right : bottom;
  g.inside = x >= left - 32 && x <= right + 32 && y >= (pitch ? top : start) - 36 && y <= bottom + 36;
  ghost.classList.toggle("ref-cancelling", !g.inside);
  const ghostLeft = Math.min(g.maxLeft, Math.max(3, x + g.dx));
  ghost.style.transform = `translate3d(${ghostLeft / scale}px,${(y + g.dy) / scale}px,0)`;
  if (!g.moved && Math.hypot(x - g.startX, y - g.startY) < slop) return;
  g.moved = true;
  if (g.inside && time != null) {
    const edge = Math.min(62, (end - start) / 5);
    const position = pitch ? x : y;
    const speed = Math.max(-1, Math.min(1,
      (Math.max(0, position - end + edge) - Math.max(0, start + edge - position)) / edge));
    const axis = pitch ? "scrollLeft" : "scrollTop";
    const previous = root[axis];
    if (speed) root[axis] += Math.sign(speed) * Math.max(1, Math.abs(speed) * Math.min(32, time - (g.time ?? time - 16)) * .72 / scale);
    g.time = time;
    if (previous !== root[axis]) g.frame = requestAnimationFrame(g.tick);
  }
  const box = bounds(grid);
  const next = !g.inside ? g.from : pitch ? targetAt(g.slots, (x - left) / scale + root.scrollLeft)
    : targetAt(g.slots, (x - box.left) / scale, (y - box.top) / scale);
  if (next !== g.to) { g.to = next; shift(g); }
}

export function useReferenceSort(ref, groups, patch, album) {
  const enabled = Boolean(patch);
  const suppressClick = useRef(false);
  const commit = useEffectEvent((from, to) => patch(doc => moveReference(doc, from, to)));
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !enabled || (album?.length ?? groups.reduce((n, group) => n + group.items.length, 0)) < 2) return;
    let drag;
    function finish(event) {
      const g = drag;
      if (!g || (event && event.pointerId !== g.id)) return;
      drag = null;
      clearTimeout(g.timer);
      cancelAnimationFrame(g.frame);
      if (!g.ghost) return;
      if (event) {
        g.x = event.clientX;
        g.y = event.clientY;
        paint(g);
      }
      g.observer?.disconnect();
      g.ghost.remove();
      root.classList.remove("ref-sorting");
      for (const tile of thumbnails(g.grid)) {
        tile.classList.remove("ref-vacant");
        tile.style.removeProperty("transform");
      }
      if (root.hasPointerCapture(g.id)) root.releasePointerCapture(g.id);
      if (event && g.inside && g.to !== g.from) commit(g.ids[g.from], g.ids[g.to]);
    }
    const cancel = () => finish();
    const cancelPending = () => { if (drag && !drag.ghost) cancel(); };
    function down(event) {
      if (!event.isPrimary || event.button !== 0 || drag) return;
      suppressClick.current = false;
      const image = event.target.closest(".reference-image,.album-picture");
      if (!image || image.disabled) return;
      const {clientX: x, clientY: y, pointerId: id} = event;
      const g = drag = {root, source: image.parentElement, id, x, y, startX: x, startY: y};
      g.tick = time => { g.frame = 0; paint(g, time); };
      g.begin = () => {
        if (!g.source.isConnected || !g.source.offsetWidth) return cancel();
        // Capture on the stable scroller. The pressed tile may leave the window.
        try { root.setPointerCapture(id); } catch { cancel(); return; }
        suppressClick.current = true;
        lift(g, album);
      };
      // Mouse drags start on movement. Keep a normal click available for preview.
      g.mouse = import.meta.env.VITE_LOCALAI_DESKTOP === "1" && event.pointerType === "mouse";
      if (!g.mouse) g.timer = setTimeout(g.begin, hold);
    }
    function move(event) {
      const g = drag;
      if (!g || event.pointerId !== g.id) return;
      g.x = event.clientX;
      g.y = event.clientY;
      if (g.ghost) {
        if (!g.frame) g.frame = requestAnimationFrame(g.tick);
      } else if (Math.hypot(g.x - g.startX, g.y - g.startY) >= slop) {
        if (g.mouse) {
          g.x = g.startX;
          g.y = g.startY;
          g.begin();
          if (g.ghost) {
            g.x = event.clientX;
            g.y = event.clientY;
            g.frame = requestAnimationFrame(g.tick);
          }
          return;
        }
        suppressClick.current = true;
        cancel();
      }
    }
    function click(event) {
      if (!suppressClick.current || !event.detail) return;
      event.preventDefault();
      event.stopPropagation();
    }
    const blockMenu = event => { if (drag) event.preventDefault(); };
    const preventScroll = event => { if (drag?.ghost && event.cancelable) event.preventDefault(); };
    const multitouch = event => { if (event.touches.length > 1) cancel(); };
    const lost = event => { if (event.target === root && event.pointerId === drag?.id) cancel(); };
    const listeners = [
      [root, "pointerdown", down], [root, "contextmenu", blockMenu], [root, "click", click],
      [root, "touchmove", preventScroll], [root, "lostpointercapture", lost],
      [window, "pointermove", move], [window, "pointerup", finish], [window, "pointercancel", cancel],
      [window, "touchstart", multitouch], [window, "scroll", cancelPending],
      [window, "blur", cancel], [window, "resize", cancel], [document, "visibilitychange", cancel],
    ];
    for (const [node, type, fn] of listeners) node.addEventListener(type, fn,
      {capture: true, passive: type === "touchstart" || type === "scroll"});
    return () => {
      cancel();
      for (const [node, type, fn] of listeners) node.removeEventListener(type, fn, true);
    };
  }, [ref, enabled, groups, album]);
}
