import Marquee from "./Marquee";
import {previewThumb} from "./projectPreview.js";
import {memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState} from "react";
import {flushSync} from "react-dom";
import {albumPinch} from "./albumPinch";
import {albumColumns, albumLayout, firstTile, headingHeight, resizedAlbumTop} from "./albumLayout";
import {useAlbumPosition} from "./albumMemory";
import {albumItemKey} from "./albumGroups";
import {retainAlbumThumbnail, watchPhoneTile} from "./albumThumbnail";
import PendingTile from "./PendingTile";
import "./AlbumGrid.css";
import {AlbumZoom, desktopAlbum, useAlbumWheel} from "./desktopAlbum";

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Stable groups keep the same <li> children through a density change. During a
// fling React can skip whole groups between the two edges of the moving window.
const groupSize = 8;
// Collect just the thumbnails created in this render. Pack requests are a
// hint only. The ordinary img path works with older servers and on its own.
const cold = new Map();
function prime(src, priority) {
  if (desktopAlbum) return;
  const bridge = window.localaiNativePreview;
  if (!bridge?.postMessage || !src?.startsWith("/api/projects/") || !src.endsWith("/thumb")) return;
  if (!cold.size) queueMicrotask(() => {
    const visible = [], nearby = [];
    for (const [path, high] of cold) (high ? visible : nearby).push(path);
    cold.clear();
    if (document.hidden) return;
    const urls = visible.concat(nearby);
    try {
      for (let i = 0; i + 3 < urls.length; i += 32) {
        bridge.postMessage(JSON.stringify({action: "thumbnailWindow", paths: urls.slice(i, i + 32)}));
      }
    } catch { /* Native preview bridge isn't available during navigation. */ }
  });
  cold.set(src, priority === "high" || cold.get(src));
}
// An authenticated thumbnail is no-store. Recreating its <img> on every
// reversal restarts WebView's loader even when native bytes are already hot.
// Keep recently detached images only for this grid, never originals or errors.
function Picture({pool, src, thumb, priority, thumbnails, ...props}) {
  const host = useRef(null);
  useLayoutEffect(() => {
    const node = host.current;
    if (!src) return;
    const phone = src.startsWith("/_android/phone/");
    let image = pool.get(src) ?? thumbnails?.claim?.(src, pool);
    if (image) pool.delete(src);
    else {
      image = new Image();
      image.alt = "";
      image.draggable = false;
      image.decoding = "async";
      image.fetchPriority = priority === "high" ? "high" : "low";
      if (!thumbnails) {
        prime(thumb, priority);
        image.src = src;
      }
    }
    const stop = phone && watchPhoneTile(image, src);
    node.appendChild(image);
    if (thumbnails && !image.hasAttribute("src")) thumbnails.enqueue(image, src, priority, undefined, pool);
    return () => {
      if (stop) stop();
      image.remove();
      retainAlbumThumbnail(pool, thumb, image);
    };
  }, [pool, src, thumb, thumbnails]);
  // Buffered rows can enter the viewport without remounting their images.
  useLayoutEffect(() => {
    thumbnails?.prioritize?.(host.current.firstElementChild, priority);
  }, [thumbnails, priority]);
  return <button type="button" ref={host} className="album-picture" {...props}/>;
}

const AlbumTiles = memo(function AlbumTiles({items, tiles, start, end, priority, columns, onPreview, pool,
  renderOverlay, labelFor, selectedRanks, excluded, thumbnails}) {
  const children = [];
  for (let index = start; index < end; index++) {
    const item = items[index];
    if (item.pending) {
      children.push(<li key={albumItemKey(item)} className="album-tile album-pending" data-index={index}
        style={tiles[index]}><PendingTile version={item.version} index={item.index} fallback={item.jobState}/></li>);
      continue;
    }
    const thumb = previewThumb(item);
    children.push(<li key={albumItemKey(item)} className="album-tile" data-index={index} data-reference-id={item.referenceId}
      data-input-group={item.kind === "input" ? item.groupKey : undefined}
      data-group-start={item.kind === "input" && (item.groupKey || item.groupStart) ? "" : undefined}
      data-enabled={excluded ? !excluded.has(item.referenceId) : undefined} style={tiles[index]}>
      <Picture pool={pool} src={thumb} thumb={thumb} priority={priority} thumbnails={thumbnails}
        aria-pressed={selectedRanks?.has(item.url)} aria-label={labelFor?.(item) || "预览 " + (item.name || index + 1)}
        onClick={event => desktopAlbum ? onPreview(item, index, event) : onPreview(item, index)}/>
      {renderOverlay?.(item, index, columns)}
    </li>);
  }
  return children;
});

export default function AlbumGrid({items, scrollRef, tools, onPreview, renderOverlay, labelFor, selectedRanks, excluded,
  positionKey, maintainScroll, committed = true, desktopPane = false, densityKey = "library", thumbnails,
  sectionsForColumns, onColumnsChange, resourcePool, holdingCovers}) {
  const grid = useRef(null);
  const [localPool] = useState(() => new Map());
  const pool = resourcePool || localPool;
  useEffect(() => {
    if (!pool.size) return;
    if (holdingCovers) {
      while (pool.size > 48) pool.delete(pool.keys().next().value);
      return;
    }
    const retained = new Set(items.map(previewThumb));
    for (const key of pool.keys()) if (!retained.has(key)) pool.delete(key);
  }, [items, pool, holdingCovers]);
  useEffect(() => {
    const drop = () => { if (document.hidden) pool.clear(); };
    document.addEventListener("visibilitychange", drop);
    return () => {document.removeEventListener("visibilitychange", drop);pool.clear();};
  }, [pool]);
  const bar = useRef(null);
  const pending = useRef(null);
  const surface = useRef(null);
  const storage = "local.AI.album-columns.v1:" + (desktopAlbum ? "desktop:" : "") + densityKey;
  const [manualColumns, setColumns] = useState(() => {
    try {
      const n = Number(localStorage.getItem(storage));
      if (Number.isInteger(n) && n >= 2 && n <= 8) return n;
    } catch { /* Storage may be unavailable. */ }
    return null;
  });
  const [view, setView] = useState({width: 0, top: 0, height: 0, scale: 1});
  const columns = albumColumns(view.width, manualColumns ?? (desktopAlbum ?
    clamp(Math.round(view.width / (densityKey === "cloud" ? 150 : 178)), 2, 8) : densityKey === "cloud" ?
    (view.width < 600 ? 4 : Math.min(8, Math.max(5, Math.round(view.width / 145)))) : null));
  // A pinch normally asks for the destination three times (preview, anchor,
  // commit). Keep only the most recent geometry, never a catalogue per density.
  const layoutForColumns = useMemo(() => {
    let last, result;
    return n => {
      if (last !== n) {
        result = albumLayout(items, n, view.width, sectionsForColumns?.(n));
        last = n;
      }
      return result;
    };
  }, [items, view.width, sectionsForColumns]);
  const layout = useMemo(() => layoutForColumns(columns), [layoutForColumns, columns]);
  const inset = layout.headings.length ? headingHeight : 0;
  const measured = view.width > 0;
  const sectioned = !!sectionsForColumns;
  useLayoutEffect(() => {
    if (measured) onColumnsChange?.(columns);
  }, [measured, columns, onColumnsChange]);
  // Retain rows on both sides for immediate reversals. Dense square rows have
  // a pitch of (width + 2) / columns. Cap each side at 12 rows or 800 CSS px.
  const buffer = columns <= 4 ? 200 : Math.min(view.height * .8, 800, 12 * (view.width + 2) / columns);
  const lastOffset = useRef(0);
  const resizeAnchor = useRef(0);

  // DOMRects and window.scrollY are viewport pixels. Element scrollTop and
  // tile geometry are local CSS pixels, even with the app's 80–120% zoom.
  function measure() {
    const element = grid.current;
    if (!element?.parentElement || !bar.current) return;
    const rect = element.parentElement.getBoundingClientRect();
    if (!rect.width) return;
    // A parent ref is attached after the child's first layout effect.
    const scroller = scrollRef?.current ?? (desktopPane ? element.closest(".desktop-library-pane") : null);
    const root = scroller ? scroller.getBoundingClientRect() : undefined;
    // offsetWidth rounds to whole CSS pixels. Deriving zoom from that value
    // accumulates tens of pixels of drift deep inside a scaled picker.
    const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const width = rect.width / scale;
    return {width, top: ((root?.top ?? 0) - rect.top) / scale,
      height: (root?.height ?? innerHeight) / scale, rect, scale};
  }

  const refresh = useEffectEvent((scrolling = false) => {
    if (!grid.current || (scrolling && grid.current.closest("[data-workspace-page][hidden]"))) return;
    const root = scrollRef?.current;
    const offset = root ? root.scrollTop : window.scrollY;
    // Keep the exact offset even when this scroll is too small to re-render.
    // The grid starts directly below the sticky tools in either scroll root.
    if (scrolling) resizeAnchor.current = root ? offset : offset / view.scale;
    // Ignore small motions before reading layout. Window scrolling uses
    // viewport pixels while the dialog's scrollTop is already in grid units.
    if (scrolling && Math.abs(offset - lastOffset.current) < buffer / 3 * (root ? 1 : view.scale)) return;
    const next = measure();
    if (!next) return;
    lastOffset.current = offset;
    const {width, top, height, scale} = next;
    if (!view.width || view.width === width) resizeAnchor.current = root ? offset : offset / scale;
    if (view.width !== width || view.height !== height || view.top !== top || view.scale !== scale) {
      setView({width, top, height, scale});
    }
  });

  // Showing a hidden workspace can precede the resize observer by one paint.
  // Measure before that paint so the first visible frame has the correct rows.
  useLayoutEffect(() => {
    if (desktopPane && committed) refresh();
  }, [committed, desktopPane]);

  // Pin the first visible photo to its screen position when the index gains
  // new rows at the top. At the top itself, let the new photos appear.
  const previous = useRef(null);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = {items, layout, columns, width: view.width, scope: maintainScroll};
    if (resourcePool && old && old.scope !== maintainScroll && items.length && !old.items.length) {
      window.scrollTo({top: 0, behavior: "instant"});
      refresh();
      return;
    }
    if (old?.width && old.width !== view.width && old.items === items && !pending.current &&
        old.layout.tiles.length && layout.tiles.length && surface.current.hidden &&
        !grid.current.closest("[data-workspace-page][hidden],dialog:not([open])")) {
      const target = resizedAlbumTop(old.layout.tiles, layout.tiles, resizeAnchor.current, inset);
      const root = scrollRef?.current;
      (root || window).scrollTo({top: root ? target : target * view.scale, behavior: "instant"});
      refresh();
      return;
    }
    if (!maintainScroll || old?.scope !== maintainScroll || old.items === items ||
        old.columns !== columns || old.width !== view.width || !old.layout.tiles.length ||
        !layout.tiles.length || pending.current || !surface.current.hidden ||
        grid.current.closest("[data-workspace-page][hidden]")) return;
    const root = scrollRef?.current;
    const info = measure();
    if (!info || (root ? root.scrollTop : window.scrollY) < 18) return;
    const top = (bar.current.getBoundingClientRect().bottom - info.rect.top) / info.scale;
    const first = firstTile(old.layout.tiles, Math.max(0, top + inset));
    // Try the next visible neighbour if the first item itself was deleted.
    const candidates = new Map();
    for (let i = first; i < old.items.length && i < first + 2 * columns; ++i) {
      candidates.set(albumItemKey(old.items[i]), old.layout.tiles[i].top);
    }
    for (const [key, before] of candidates) {
      const i = items.findIndex(item => albumItemKey(item) === key);
      if (i < 0) continue;
      const dy = layout.tiles[i].top - before;
      if (Math.abs(dy) > .5) {
        (root || window).scrollBy({top: root ? dy : dy * info.scale, behavior: "instant"});
        refresh();
      }
      break;
    }
  }, [items, layout, columns, view.width, view.scale, maintainScroll, scrollRef, inset]);
  useAlbumPosition(positionKey, scrollRef, items, layout, refresh);

  // The target may be thousands of rows outside the mounted window. Resolve
  // by identity: preview excludes placeholders and can start mid-catalogue.
  const indices = useRef(null);
  useLayoutEffect(() => { indices.current = null; }, [items]);
  const reveal = useEffectEvent(({detail}) => {
    if (indices.current?.items !== items) {
      const byKey = new Map();
      items.forEach((item, index) => byKey.set(albumItemKey(item), index));
      indices.current = {items, byKey};
    }
    const tile = layout.tiles[indices.current.byKey.get(albumItemKey(detail.item))];
    if (!tile) return;
    const info = measure();
    if (!info) return;
    detail.handled = true;
    const root = scrollRef?.current;
    const top = Math.max(0, bar.current.getBoundingClientRect().bottom + inset * info.scale);
    const bottom = Math.min(innerHeight, root?.getBoundingClientRect().bottom ?? innerHeight);
    const y = info.rect.top + tile.top * info.scale;
    const height = tile.height * info.scale;
    const clipped = desktopPane &&
      height <= bottom - top && (y < top - 1 || y + height > bottom + 1);
    if (bottom > top && (clipped || y >= bottom || y + height <= top)) {
      const delta = y + height / 2 - (top + bottom) / 2;
      (root || window).scrollBy({top: root ? delta / info.scale : delta, behavior: "instant"});
      detail.moved = true;
    }
    // Mount the new virtual window before the caller reads its rectangles.
    if (detail.moved) refresh();
  });

  const describe = useEffectEvent(event => {
    const info = measure();
    if (!info) return;
    const y = Math.max(0, (bar.current.getBoundingClientRect().bottom - info.rect.top) / info.scale);
    const labels = layout.headings;
    if (labels.length) event.detail.label = labels[Math.min(firstTile(labels, y), labels.length - 1)]?.title;
  });

  // A parent wrapper's ref is attached after a child's layout effects.
  useEffect(() => {
    const element = grid.current, toolbar = bar.current;
    const container = toolbar?.parentElement;
    if (!element || !container) return;
    const root = scrollRef?.current;
    const header = !root && document.querySelector(".app-header");
    function resize() {
      // A filter change or split can detach this grid before passive cleanup.
      if (element !== grid.current || toolbar !== bar.current || !element.isConnected) return;
      const toolsTop = header ? header.offsetHeight : 0;
      toolbar.style.top = toolsTop + "px";
      if (sectioned) {
        element.style.setProperty("--album-heading-top", toolsTop + toolbar.offsetHeight + "px");
      }
      if (!root) {
        // Fill the visible page even if all the photos fit into one row.
        // Keep the grid's measured height independent for virtual scrolling.
        const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
        const available = innerHeight - (header?.getBoundingClientRect().height || 0);
        container.style.minHeight = Math.floor(available / scale) + "px";
      }
      refresh();
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    if (sectioned || desktopAlbum) observer.observe(toolbar);
    if (header) observer.observe(header);
    if (root) observer.observe(root);
    const target = root || window;
    element.addEventListener("localai:reveal-photo", reveal);
    if (sectioned) element.addEventListener("localai:scroll-label", describe);
    function scroll() { refresh(true); }
    target.addEventListener("scroll", scroll, {passive: true});
    window.addEventListener("resize", resize);
    return () => {
      observer.disconnect();
      element.removeEventListener("localai:reveal-photo", reveal);
      element.removeEventListener("localai:scroll-label", describe);
      target.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", resize);
    };
  }, [scrollRef, sectioned]);

  function anchorAt(x, y) {
    const tiles = grid.current.children;
    let nearest, best = Infinity;
    for (const tile of tiles) {
      if (!tile.hasAttribute("data-index")) continue;
      const rect = tile.getBoundingClientRect();
      const dx = clamp(x, rect.left, rect.right) - x, dy = clamp(y, rect.top, rect.bottom) - y;
      if (dx * dx + dy * dy < best) {
        best = dx * dx + dy * dy;
        nearest = {index: Number(tile.dataset.index), fraction: clamp((y - rect.top) / rect.height, 0, 1),
          y: clamp(y, rect.top, rect.bottom)};
        if (!best) break;
      }
    }
    return nearest;
  }

  function zoom(next, anchor) {
    const root = scrollRef?.current;
    const info = measure();
    if (!info || next === columns || !items.length) return;
    const {rect, scale} = info;
    pending.current = {anchor, scale, origin: rect.top + (root ? root.scrollTop * scale : window.scrollY)};
    // Render the destination rows in the same commit as the new density,
    // so even a large change deep in the album keeps its anchor mounted.
    const target = layoutForColumns(next).tiles[anchor.index];
    if (target) setView({...view, top: info.top + target.top + target.height * anchor.fraction -
      (anchor.y - rect.top) / scale});
    setColumns(next);
    try { localStorage.setItem(storage, String(next)); } catch { /* Keep this session's zoom. */ }
  }

  function desktopZoom(next, x, y) {
    const info = measure();
    if (!info || !surface.current.hidden) return;
    const bottom = scrollRef?.current?.getBoundingClientRect().bottom ?? innerHeight;
    const anchor = anchorAt(x ?? info.rect.left + info.rect.width / 2,
      y ?? (bar.current.getBoundingClientRect().bottom + bottom) / 2);
    if (anchor && next !== columns) flushSync(() => zoom(clamp(next, 2, 8), anchor));
  }
  useAlbumWheel(grid, (step, x, y) => desktopZoom(columns + step, x, y));

  useLayoutEffect(() => {
    const change = pending.current;
    if (!change) return;
    pending.current = null;
    const {anchor, scale, origin} = change;
    const tile = layout.tiles[anchor.index];
    if (!tile) return;
    const root = scrollRef?.current;
    const scroll = origin + scale * (tile.top + tile.height * anchor.fraction) - anchor.y;
    (root || window).scrollTo({top: root ? scroll / scale : scroll, behavior: "instant"});
    // Sync the virtual window before paint, including near either scroll limit.
    refresh();
  }, [layout, scrollRef]);

  const begin = useEffectEvent((a, b) => {
    const view = measure();
    const midpoint = (a.clientY + b.clientY) / 2;
    const anchor = anchorAt((a.clientX + b.clientX) / 2, midpoint);
    if (!anchor || !view) return;
    const top = Math.max(bar.current.getBoundingClientRect().bottom, view.rect.top);
    const bottom = scrollRef?.current?.getBoundingClientRect().bottom ?? innerHeight;
    if (bottom <= top) return;
    // In whitespace use the closest tile, but keep the actual finger center
    // as the pivot, including the first frame when spreading two fingers.
    anchor.y = clamp(midpoint, top, bottom);
    anchor.item = items[anchor.index];
    if (!anchor.item) return;
    return albumPinch({surface: surface.current, grid: grid.current, items, columns, anchor, view, excluded, pool, thumbnails,
      layoutForColumns, top, bottom, touches: [a, b], reduced: reduced(), finish: commit});
  });
  const commit = useEffectEvent((next, anchor) => {
    // A running generation may have inserted newer outputs during the pinch.
    if (items[anchor.index] !== anchor.item) {
      const id = albumItemKey(anchor.item);
      anchor.index = items.findIndex(item => albumItemKey(item) === id);
      if (anchor.index < 0) return;
    }
    if (next !== columns) {
      flushSync(() => zoom(next, anchor));
    } else {
      const tile = layout.tiles[anchor.index];
      const info = measure();
      if (!tile || !info) return;
      const dy = info.rect.top + (tile.top + tile.height * anchor.fraction) * info.scale - anchor.y;
      const root = scrollRef?.current;
      (root || window).scrollBy({top: root ? dy / info.scale : dy, behavior: "instant"});
    }
  });

  useEffect(() => {
    // One local listener for photos, gaps, side padding and the blank area
    // below a short grid. Other dialogs and pages are outside this element.
    const element = bar.current.parentElement;
    const inAlbum = target => element.contains(target) && !bar.current.contains(target) &&
      !target.closest(".media-library-status,.ref-album-empty");
    let pinch, blockUntil = 0;
    function cancel() {
      pinch?.clear();
      pinch = null;
      blockUntil = 0;
    }
    function start(event) {
      // A rapid second pinch starts from the last release, never the original grid.
      if (pinch && blockUntil !== Infinity) pinch.complete();
      if (event.touches.length === 1) cancel();
      if (event.touches.length !== 2 || !grid.current.childElementCount) return;
      const [a, b] = event.touches;
      if (!inAlbum(a.target) || !inAlbum(b.target)) return;
      if (event.cancelable) event.preventDefault();
      cancel();
      pinch = begin(a, b);
      if (pinch) blockUntil = Infinity;
    }
    function move(event) {
      if (!pinch || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      pinch.move(event.touches[0], event.touches[1]);
    }
    function end(event) {
      if (!pinch || event.touches.length >= 2 || blockUntil !== Infinity) return;
      if (event.type === "touchcancel") cancel();
      else pinch.end();
      blockUntil = performance.now() + 400;
    }
    function click(event) {
      if (event.detail && performance.now() < blockUntil && inAlbum(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    element.addEventListener("touchstart", start, {passive: false});
    element.addEventListener("touchmove", move, {passive: false});
    element.addEventListener("touchend", end);
    element.addEventListener("touchcancel", end);
    element.addEventListener("click", click, true);
    window.addEventListener("resize", cancel);
    return () => {
      cancel();
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", end);
      element.removeEventListener("touchcancel", end);
      element.removeEventListener("click", click, true);
      window.removeEventListener("resize", cancel);
    };
  }, []);

  // Arrow navigation crosses virtual windows and short, grouped rows.
  function navigate(event) {
    if (event.altKey || event.metaKey || event.ctrlKey || !event.target.matches(".album-picture")) return;
    const horizontal = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    const vertical = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
    if (!horizontal && !vertical) return;
    event.preventDefault();
    const index = Number(event.target.closest("[data-index]").dataset.index);
    const current = tiles[index];
    if (!current) return;
    let next = index + horizontal;
    if (vertical) {
      // Preserve the horizontal position across unequal aspect ratios.
      const center = current.left + current.width / 2;
      let best = Infinity;
      let row;
      for (let i = index + vertical; tiles[i]; i += vertical) {
        const tile = tiles[i];
        if (tile.top === current.top || items[i].pending) continue;
        if (row !== undefined && tile.top !== row) break;
        row = tile.top;
        const distance = Math.abs(tile.left + tile.width / 2 - center);
        if (distance < best) {
          next = i;
          best = distance;
        }
      }
    } else {
      while (items[next]?.pending) next += horizontal;
    }
    if (!items[next] || next === index) return;
    const info = measure();
    if (!info) return;
    const root = scrollRef?.current;
    const top = bar.current.getBoundingClientRect().bottom + inset * info.scale;
    const bottom = Math.min(innerHeight, root?.getBoundingClientRect().bottom ?? innerHeight);
    const y = info.rect.top + tiles[next].top * info.scale;
    const end = y + tiles[next].height * info.scale;
    const delta = y < top || end - y > bottom - top ? y - top : Math.max(0, end - bottom);
    if (delta) {
      (root || window).scrollBy({top: root ? delta / info.scale : delta, behavior: "instant"});
      flushSync(() => refresh());
    }
    grid.current.querySelector('[data-index="' + next + '"] .album-picture')?.focus({preventScroll: true});
  }

  const {tiles, headings} = layout;
  const first = firstTile(tiles, view.top - buffer);
  const bottom = view.top + view.height;
  const limit = firstTile(tiles, bottom + buffer);
  const stop = tiles[limit]?.top <= bottom + buffer ? Math.min(tiles.length, limit + columns) : limit;
  const visible = [];
  for (let start = first; start < stop;) {
    const group = Math.floor(start / groupSize);
    const end = Math.min(stop, (group + 1) * groupSize);
    const last = tiles[end - 1];
    const priority = tiles[start].top <= bottom && last.top + last.height >= view.top ? "high" : "auto";
    visible.push(<AlbumTiles key={group} {...{items, tiles, start, end, priority, columns, pool,
      onPreview, renderOverlay, labelFor, selectedRanks, excluded, thumbnails}}/>);
    start = end;
  }

  // Each sticky label travels only within its own section. The browser can
  // push it away on every scroll frame, even between virtual window updates.
  for (let i = firstTile(headings, view.top - buffer); i < headings.length; i++) {
    const {top, height, title, count, start} = headings[i];
    if (top > bottom + buffer) break;
    visible.push(<li key={"heading:" + start} className="album-section" style={{top, height}}>
      <div className="album-heading" style={{height: headingHeight}}>
        <Marquee as="strong">{title}</Marquee><span>{count.toLocaleString()} 张</span>
      </div>
    </li>);
  }
  return <>
    <div ref={bar} className="album-tools">{tools}
      {desktopAlbum && (items.length > 0 || desktopPane) && <AlbumZoom level={columns}
        min={items.length ? 2 : columns} max={items.length ? 8 : columns} onChange={next => desktopZoom(next)}/>}
    </div>
    <div className="album-clip" data-phone={items[0]?.kind === "phone" || undefined}>
      <ul className="album-grid" data-columns={columns} ref={grid} onKeyDown={desktopAlbum ? navigate : undefined}
        style={{height: layout.height}}>
        {visible}
      </ul>
      <div className="album-pinch" ref={surface} hidden inert aria-hidden="true"/>
    </div>
  </>;
}
