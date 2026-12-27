import {previewThumb} from "./projectPreview.js";
import {useLayoutEffect, useRef, useState} from "react";
import {filmstripTick} from "./filmstripHaptics";
import {filmstripLayout, filmstripTiles} from "./filmstripLayout";
import {desktopPreview, wheelPixels} from "./useDesktopPreview";
import "./filmstripLayout.css";

export default function PreviewFilmstrip({items, references, index, onIndex, onScrub, haptics, layout, demo = false}) {
  const rail = useRef(null);
  const drag = useRef(null);
  const tail = useRef(null);
  const rolling = useRef(null);
  const ignoreClick = useRef(false);
  const [position, setPosition] = useState(index);
  const [width, setWidth] = useState(400);
  const options = filmstripLayout(layout);
  const step = options.size + options.gap;
  const height = Math.ceil(options.size * options.zoom / 100) + 12;
  const visible = filmstripTiles(options, position, width, items.length);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => setWidth(rail.current.clientWidth));
    observer.observe(rail.current);
    return () => observer.disconnect();
  }, []);
  function stopTail() {
    if (tail.current != null) cancelAnimationFrame(tail.current);
    tail.current = null;
    clearTimeout(rolling.current?.timer);
    rolling.current = null;
  }
  useLayoutEffect(() => {
    drag.current = null;
    setPosition(index);
    onScrub?.(null);
    return stopTail;
  }, [index, step, items.length]);

  function down(event) {
    if (!event.isPrimary || event.button !== 0) return;
    const interrupted = tail.current != null || rolling.current != null;
    stopTail();
    ignoreClick.current = false;
    drag.current = {id: event.pointerId, x: event.clientX, left: position * step,
      scale: rail.current.clientWidth / rail.current.getBoundingClientRect().width, cursor: Math.round(position),
      last: event.timeStamp, dx: 0, speed: 0, interrupted};
  }
  function scrub(press, offset) {
    setPosition(offset);
    const next = Math.round(offset);
    if (next !== press.cursor) {
      press.cursor = next;
      if (!demo) filmstripTick(haptics);
      onScrub?.(next);
    }
  }
  function move(event) {
    const press = drag.current;
    if (!press || press.id !== event.pointerId) return;
    const dx = (press.x - event.clientX) * press.scale;
    if (!press.dragging && Math.abs(dx) < 5) return;
    if (!press.dragging) {
      press.dragging = ignoreClick.current = true;
      rail.current.setPointerCapture(event.pointerId);
    }
    const offset = Math.max(0, Math.min(items.length - 1, (press.left + dx) / step));
    const dt = event.timeStamp - press.last;
    if (dt > 0) {
      const v = (dx - press.dx) / dt;
      press.speed = dt > 90 ? 0 : Math.max(-4.2, Math.min(4.2, .65 * v + .35 * press.speed));
      press.last = event.timeStamp;
      press.dx = dx;
    }
    scrub(press, offset);
  }
  function settle(next) {
    setPosition(next);
    onScrub?.(null);
    if (next !== index) onIndex(next);
  }
  useLayoutEffect(() => {
    if (!desktopPreview || demo) return;
    const node = rail.current;
    function wheel(event) {
      event.preventDefault();
      if (drag.current || event.ctrlKey || event.metaKey) return;
      const {x, y} = wheelPixels(event, node.clientHeight);
      const delta = Math.abs(x) > Math.abs(y) ? x : y;
      if (!delta) return;
      if (!rolling.current) {
        stopTail();
        rolling.current = {offset: position, cursor: Math.round(position)};
      }
      const press = rolling.current;
      clearTimeout(press.timer);
      press.offset = Math.max(0, Math.min(items.length - 1, press.offset + delta / step));
      scrub(press, press.offset);
      press.timer = setTimeout(() => {
        rolling.current = null;
        if (node.closest("dialog")?.open) settle(press.cursor);
      }, 115);
    }
    node.addEventListener("wheel", wheel, {passive: false});
    return () => node.removeEventListener("wheel", wheel);
  });
  function end(event) {
    const press = drag.current;
    if (!press || press.id !== event.pointerId) return;
    drag.current = null;
    if (!press.dragging) {
      if (press.interrupted) {
        ignoreClick.current = true;
        settle(press.cursor);
      }
      return;
    }
    if (event.type !== "pointerup") return settle(index);
    if (event.timeStamp - press.last > 75 || Math.abs(press.speed) < .18) return settle(press.cursor);
    const start = performance.now();
    const initial = (press.left + press.dx) / step;
    function glide(now) {
      const decay = Math.exp(-Math.max(0, now - start) / 150);
      const next = initial + press.speed * 150 * (1 - decay) / step;
      scrub(press, Math.max(0, Math.min(items.length - 1, next)));
      if (next <= 0 || next >= items.length - 1 || decay * Math.abs(press.speed) < .04) {
        tail.current = null;
        settle(press.cursor);
      } else tail.current = requestAnimationFrame(glide);
    }
    tail.current = requestAnimationFrame(glide);
  }
  function gapTap(event) {
    if (ignoreClick.current || event.target.closest("button") || !visible.length) return;
    const rect = rail.current.getBoundingClientRect();
    const x = (event.clientX - rect.left - rect.width / 2) * width / rect.width;
    const nearest = visible.reduce((a, b) => Math.abs(a.x - x) <= Math.abs(b.x - x) ? a : b);
    if (Math.abs(nearest.x - x) <= Math.max(nearest.diameter, step) / 2) settle(nearest.at);
  }
  return <div ref={rail} className="input-filmstrip adjustable-filmstrip" role="group" aria-label="预览胶片"
    style={{"--strip-height": height + "px", "--strip-bottom": (options.bottom ?? height / 2) + "px"}}
    data-demo={demo} onClick={gapTap}
    onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    onLostPointerCapture={event => {if (event.target === event.currentTarget) end(event);}}>
    <div>
      {visible.map(({at, x, diameter, z}) => {
        const item = items[at];
        return <button key={at} type="button" aria-label={`预览第 ${at + 1} 张`}
          aria-current={at === Math.round(position) ? "true" : undefined}
          style={{width: diameter, height: diameter, zIndex: z, transform: `translate(calc(-50% + ${x}px), -50%)`}}
          onClick={event => {
            if (event.detail && ignoreClick.current) return;
            onIndex(at);
          }}>
          {demo && item.demo ? item.demo : item.thumb ?
            <img src={previewThumb(item)} alt="" draggable="false" data-enabled={references?.[at]?.enabled}/> : at + 1}
        </button>;
      })}
    </div>
  </div>;
}
