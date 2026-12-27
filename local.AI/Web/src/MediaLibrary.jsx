import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Image as ImageIcon, Minus, Plus, X} from "lucide-react";
import {api, withRequestTimeout} from "./api.js";
import "./MediaLibrary.css";

const clock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const filters = [["all", "全部"], ["input", "输入"], ["output", "输出"]];
const compactGrid = "(max-width: 599px), (hover: none) and (pointer: coarse)";
const minColumns = 2;
const maxColumns = 4;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const newTimeline = (kind) => ({kind, items: [], next: null, error: "", request: {kind, before: null}});

function nearbyTileRects(grid, columns, scroller) {
  const tiles = grid.children;
  if (!tiles.length) return [];
  const viewport = scroller?.getBoundingClientRect() ?? {top: 0, bottom: window.innerHeight};
  const {top} = grid.getBoundingClientRect();
  const buffer = tiles[0].offsetHeight * 2;
  const start = viewport.top - top - buffer;
  const end = viewport.bottom - top + buffer;
  let low = 0;
  let high = Math.ceil(tiles.length / columns);
  while (low < high) {
    const row = (low + high) >>> 1;
    const tile = tiles[row * columns];
    if (tile.offsetTop + tile.offsetHeight < start) low = row + 1;
    else high = row;
  }
  const rects = [];
  for (let index = low * columns; index < tiles.length; index += 1) {
    const tile = tiles[index];
    if (tile.offsetTop > end) break;
    rects.push([tile, tile.getBoundingClientRect()]);
  }
  return rects;
}

function useGalleryDensity(grid, scrollRoot, picker) {
  const [columns, setColumns] = useState(minColumns);
  const current = useRef(minColumns);
  const pending = useRef(null);
  const animations = useRef([]);

  const changeColumns = useCallback((count, anchor) => {
    const next = clamp(count, minColumns, maxColumns);
    const previous = current.current;
    if (previous === next) return;
    const animate = !window.matchMedia("(prefers-reduced-motion: reduce)").matches && Boolean(grid.current.animate);
    pending.current = {
      anchor,
      before: animate ? nearbyTileRects(grid.current, previous, picker ? scrollRoot.current : null) : [],
    };
    current.current = next;
    setColumns(next);
  }, [grid, scrollRoot, picker]);

  useLayoutEffect(() => {
    const change = pending.current;
    if (!change) return;
    pending.current = null;
    animations.current.forEach((animation) => animation.cancel());
    const {anchor, before} = change;
    if (anchor && grid.current.contains(anchor.tile)) {
      const rect = anchor.tile.getBoundingClientRect();
      const scroller = picker ? scrollRoot.current : window;
      scroller.scrollBy({top: rect.top + rect.height * anchor.fraction - anchor.y, behavior: "instant"});
    }
    // Measure layout first, then animate tiles from their previous screen positions.
    const after = before.map(([tile, from]) => [tile, from, tile.getBoundingClientRect()]);
    animations.current = after.map(([tile, from, to]) => tile.animate([
      {transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`},
      {transform: "none"},
    ], {duration: 220, easing: "cubic-bezier(.2,.7,.2,1)"}));
  }, [columns, grid, scrollRoot, picker]);

  useEffect(() => {
    const element = grid.current;
    const media = window.matchMedia(compactGrid);
    let pinch = null;
    let suppressClickUntil = 0;
    const distance = (first, second) => Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);

    function start(event) {
      if (event.touches.length === 1) suppressClickUntil = 0;
      if (!media.matches || event.touches.length !== 2 || !element.children.length) return;
      const first = event.touches[0], second = event.touches[1];
      if (!element.contains(first.target) || !element.contains(second.target)) return;
      if (event.cancelable) event.preventDefault();
      const x = (first.clientX + second.clientX) / 2;
      const y = (first.clientY + second.clientY) / 2;
      const tile = document.elementFromPoint(x, y)?.closest(".media-library-tile")
        ?? first.target.closest(".media-library-tile");
      const rect = tile?.getBoundingClientRect();
      pinch = {
        distance: Math.max(1, distance(first, second)),
        columns: current.current,
        anchor: rect ? {tile, fraction: clamp((y - rect.top) / rect.height, 0, 1)} : null,
      };
      suppressClickUntil = Infinity;
    }

    function move(event) {
      if (!pinch || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      const first = event.touches[0], second = event.touches[1];
      const scale = Math.max(1, distance(first, second)) / pinch.distance;
      const desired = pinch.columns - Math.log(scale) / Math.log(1.3);
      // A small gap between forward and reverse thresholds avoids jitter while pinching.
      if (Math.abs(desired - current.current) < 0.63) return;
      const y = (first.clientY + second.clientY) / 2;
      changeColumns(Math.round(desired), pinch.anchor && {...pinch.anchor, y});
    }

    function end(event) {
      if (event.touches.length < 2) pinch = null;
      if (!event.touches.length && suppressClickUntil) suppressClickUntil = performance.now() + 350;
    }

    function click(event) {
      if (event.detail && performance.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }

    element.addEventListener("touchstart", start, {passive: false});
    element.addEventListener("touchmove", move, {passive: false});
    element.addEventListener("touchend", end, {passive: true});
    element.addEventListener("touchcancel", end, {passive: true});
    element.addEventListener("click", click, true);
    return () => {
      animations.current.forEach((animation) => animation.cancel());
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", end);
      element.removeEventListener("touchcancel", end);
      element.removeEventListener("click", click, true);
    };
  }, [changeColumns, grid]);

  return {columns, changeColumns};
}

function Timestamp({created}) {
  if (!Number.isFinite(created)) return null;
  const date = new Date(created * 1000);
  return <time dateTime={date.toISOString()}>{clock.format(date)}</time>;
}

function MediaTile({item, projectName, onPreview, onSelect, selecting}) {
  const adding = selecting === item.url;
  const kind = item.kind === "input" ? "输入" : "输出";
  return <li className="media-library-tile">
    <button type="button" className="media-library-picture" aria-label={`预览${kind}图片 ${item.name}`} title={item.name}
      onClick={onPreview}>
      <img src={item.thumb || item.url} alt="" loading="lazy" decoding="async" draggable={false}/>
      <span className="media-library-kind" data-kind={item.kind}>{kind}</span>
    </button>
    <div className="media-library-caption">
      <strong title={projectName}>{projectName}</strong>
      <Timestamp created={item.created}/>
    </div>
    {onSelect && <button type="button" className="button media-library-add" disabled={selecting !== null}
      aria-label={adding ? `正在添加参考图 ${item.name}` : `添加参考图 ${item.name}`} onClick={() => onSelect(item)}>
      {!adding && <Plus size={14} aria-hidden="true"/>}{adding ? "添加中…" : "添加参考图"}
    </button>}
  </li>;
}

export default function MediaLibrary({picker = false, continuous = true, projectNames, onPreview, onSelect, onClose}) {
  const dialog = useRef(null);
  const scrollRoot = useRef(null);
  const grid = useRef(null);
  const sentinel = useRef(null);
  const [{kind, items, next, error, request}, setTimeline] = useState(() => newTimeline("all"));
  const {columns, changeColumns} = useGalleryDensity(grid, scrollRoot, picker);
  const [selecting, setSelecting] = useState(null);
  const [selectionError, setSelectionError] = useState("");

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    return () => modal.close();
  }, [picker]);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const query = new URLSearchParams({kind: request.kind});
    if (request.before) query.set("before", request.before);
    withRequestTimeout((signal) => api(`/api/library?${query}`, {signal}), 15000, "等待图库响应超时。", controller.signal)
      .then(({items, next}) => {
        if (controller.signal.aborted) return;
        setTimeline((current) => current.request !== request ? current : {
          ...current, items: request.before ? [...current.items, ...items] : items, next, request: null,
        });
      }).catch((failure) => {
        if (controller.signal.aborted) return;
        setTimeline((current) => current.request !== request ? current : {
          ...current, error: failure.message || "请稍后重试。", request: null,
        });
      });
    return () => controller.abort();
  }, [request]);

  const loadNext = useCallback(() => {
    setTimeline((current) => current.request || !(current.next || current.error) ? current : {
      ...current, error: "", request: {kind: current.kind, before: current.next},
    });
  }, []);

  useEffect(() => {
    if (!next || request || error) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadNext();
    }, {root: picker ? scrollRoot.current : null, rootMargin: "0px 0px 500px"});
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [error, loadNext, next, picker, request]);

  async function select(item) {
    if (selecting !== null) return;
    setSelectionError("");
    setSelecting(item.url);
    try {
      await onSelect(item);
    } catch (failure) {
      setSelectionError(failure.message || "请稍后重试。");
      setSelecting(null);
      return;
    }
    onClose();
  }

  const listing = <section ref={scrollRoot} className="media-library" aria-label="总览图库">
    <div className="media-library-tools">
      <div className="media-library-filters" role="group" aria-label="图片类型">
        {filters.map(([value, label]) => <button key={value} type="button" className="button"
          aria-pressed={value === kind} onClick={() => {
            if (value !== kind) setTimeline(newTimeline(value));
          }}>{label}</button>)}
      </div>
      <div className="media-library-density" role="group" aria-label="缩略图大小">
        <button type="button" className="icon-button" aria-label="缩小缩略图" disabled={columns === maxColumns}
          onClick={() => changeColumns(columns + 1)}><Minus size={15} aria-hidden="true"/></button>
        <span aria-live="polite">{columns} 列</span>
        <button type="button" className="icon-button" aria-label="放大缩略图" disabled={columns === minColumns}
          onClick={() => changeColumns(columns - 1)}><Plus size={15} aria-hidden="true"/></button>
      </div>
    </div>
    <ul ref={grid} className="media-library-grid" data-columns={columns} aria-busy={Boolean(request)}>
      {items.map((item, index) => <MediaTile key={item.url} item={item}
        projectName={projectNames?.[item.project] ?? item.projectName}
        onPreview={() => onPreview(continuous ? {items, index} : {items: [item], index: 0})}
        onSelect={picker ? select : null} selecting={selecting}/>)}
    </ul>
    <div ref={sentinel} className="media-library-sentinel" aria-hidden="true"/>
    {error ? <div className="media-library-status">
      <p className="error-text" role="alert">无法加载图库。{error}</p>
      <button type="button" className="button" onClick={loadNext}>重试</button>
    </div> : request ? <p className="media-library-status" role="status">正在加载图片…</p>
      : !items.length && <div className="media-library-status">
        <ImageIcon size={24} aria-hidden="true"/><p>{kind === "all" ? "暂无图片" : kind === "input" ? "暂无输入图片" : "暂无输出图片"}</p>
      </div>}
  </section>;

  if (!picker) return listing;
  return <dialog ref={dialog} className="media-library-dialog" aria-label="从图库添加参考图"
    onCancel={(event) => {
      event.preventDefault();
      if (selecting === null) onClose();
    }}>
    <header className="media-library-heading">
      <h2>从图库添加参考图</h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={selecting !== null} onClick={onClose}>
        <X size={17} aria-hidden="true"/>
      </button>
    </header>
    {selectionError && <p className="media-library-selection-error error-text" role="alert">添加失败。{selectionError}</p>}
    {listing}
  </dialog>;
}
