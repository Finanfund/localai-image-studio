import {useEffect, useEffectEvent, useRef} from "react";
import {Minus, Plus} from "lucide-react";
import {appendPhotos} from "./albumGroups";

export const desktopAlbum = import.meta.env.VITE_LOCALAI_DESKTOP === "1";

export function AlbumZoom({level, min = 2, max = 8, label, onChange}) {
  return <div role="group" aria-label="缩略图大小" className="desktop-album-zoom"
    title="Ctrl / ⌘ + 滚轮缩放缩略图">
    <button type="button" aria-label="缩小缩略图" disabled={level >= max} onClick={() => onChange(level + 1)}>
      <Minus size={15}/>
    </button>
    <span aria-live="polite">{label ?? (level + " 列")}</span>
    <button type="button" aria-label="放大缩略图" disabled={level <= min} onClick={() => onChange(level - 1)}>
      <Plus size={15}/>
    </button>
  </div>;
}

export function useAlbumWheel(ref, resize, enabled = true) {
  const change = useEffectEvent(resize);
  useEffect(() => {
    if (!desktopAlbum || !enabled) return;
    const root = ref.current;
    if (!root) return;
    let total = 0, last = 0, magnification = null;
    // Safari on macOS reports a pinch as GestureEvents rather than ctrl+wheel.
    function gesture(event) {
      if (!matchMedia("(pointer:fine)").matches || event.target.closest("dialog") !== root.closest("dialog")) return;
      event.preventDefault();
      if (event.type === "gestureend") {magnification = null;return;}
      if (event.type === "gesturestart") {magnification = 1;return;}
      if (!magnification || !(event.scale > 0)) return;
      const ratio = event.scale / magnification;
      if (ratio > 1.16 || ratio < 1 / 1.16) {
        magnification = event.scale;
        change(ratio > 1 ? -1 : 1, event.clientX, event.clientY);
      }
    }
    function wheel(event) {
      if (event.defaultPrevented || !event.deltaY || event.target.closest("dialog") !== root.closest("dialog") ||
          event.target.closest('[role="dialog"],[role="menu"],input,textarea,select')) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        if (magnification !== null) return;
        if (event.timeStamp - last > 180 || total * event.deltaY < 0) total = 0;
        last = event.timeStamp;
        total += event.deltaMode ? event.deltaY * 32 : event.deltaY;
        if (Math.abs(total) >= 32) {
          change(Math.sign(total), event.clientX, event.clientY);
          total = 0;
        }
        return;
      }
      if (event.deltaX || event.shiftKey || event.altKey) return;
      const rail = event.target.closest(".lg-media-strip,.lg-photos,.lg-version-rail,.lg-project-links");
      for (let node = rail; node && node !== root; node = node.parentElement) {
        if (node.scrollWidth <= node.clientWidth || getComputedStyle(node).overflowX !== "auto") continue;
        const before = node.scrollLeft;
        node.scrollLeft += event.deltaY * (event.deltaMode ? 32 : 1) * (getComputedStyle(node).direction === "rtl" ? -1 : 1);
        if (before !== node.scrollLeft) {
          event.preventDefault();
          break;
        }
      }
    }
    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    for (const type of gestures) root.addEventListener(type, gesture, {passive:false});
    root.addEventListener("wheel", wheel, {passive: false});
    return () => {
      for (const type of gestures) root.removeEventListener(type, gesture);
      root.removeEventListener("wheel", wheel);
    };
  }, [ref, enabled]);
}

// Keep a photo identity rather than a stale index when live outputs arrive.
export function useAlbumSelection(items, multiple, toggle, preview, setPicked, start, importing) {
  const anchor = useRef(null);
  if (!desktopAlbum) return multiple ? toggle : preview;
  return (item, index, event) => {
    if (!event || importing.current) {
      return multiple ? toggle(item) : preview(item, index);
    }
    if (!multiple && !(start && (event.ctrlKey || event.metaKey || event.shiftKey))) {
      anchor.current = null;
      return preview(item, index);
    }
    if (!multiple) {
      anchor.current = null;
      start();
    }
    const from = event.shiftKey && anchor.current ? items.indexOf(anchor.current) : -1;
    if (from >= 0) {
      const range = items.slice(Math.min(from, index), Math.max(from, index) + 1).filter(entry => !entry.pending);
      if (from > index) range.reverse();
      setPicked(previous => appendPhotos(previous, range));
    } else {
      anchor.current = item;
      toggle(item);
    }
  };
}
