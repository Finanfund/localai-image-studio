import {useLayoutEffect, useRef} from "react";

export const desktopPreview = import.meta.env.VITE_LOCALAI_DESKTOP === "1";

export function wheelPixels(event, height) {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
  return {x: event.deltaX * unit, y: event.deltaY * unit};
}

// Keep the wheel latch across decodes, including the first frame of the next
// image. macOS keeps delivering the tail of the swipe to that same element.
export function useDesktopPreview(stage, {transform, apply, zoomAt, localPoint, navigate, busy, video}) {
  const handlers = useRef(null);
  useLayoutEffect(() => {
    handlers.current = {apply, zoomAt, localPoint, navigate, busy, video};
  });
  useLayoutEffect(() => {
    if (!desktopPreview) return;
    const node = stage.current;
    const dialog = node.closest("dialog");
    let last = -Infinity, distance = 0, consumed = false, axis = null;
    let pinchScale = null;

    function wheel(event) {
      if (event.target.closest("video")) return;
      event.preventDefault();
      const {apply, zoomAt, localPoint, navigate, busy, video} = handlers.current;
      const delta = wheelPixels(event, node.clientHeight);
      const x = event.shiftKey && !delta.x ? delta.y : delta.x;
      const y = event.shiftKey && !delta.x ? 0 : delta.y;
      const previous = transform.current;
      const pinch = event.ctrlKey || event.metaKey;
      if (event.timeStamp - last > 165) {
        distance = 0;
        consumed = false;
        axis = null;
      }
      last = event.timeStamp;
      if (pinchScale !== null || consumed) return;
      if (!axis && Math.max(Math.abs(x), Math.abs(y)) >= 1) {
        axis = Math.abs(x) > Math.abs(y) * 1.25 ? "horizontal" : "vertical";
      }
      if (!pinch && axis === "horizontal") {
        if (previous.scale > 1 && !video) {
          if (!busy) apply({...previous, x: previous.x - x, y: previous.y - y});
          return;
        }
        distance += x;
        if (Math.abs(distance) >= 48) {
          consumed = true;
          navigate(Math.sign(distance));
        }
      } else if (!video && !busy && y) {
        zoomAt(previous, previous.scale * Math.exp(-y * (pinch ? .01 : .002)), localPoint(event));
      }
    }

    // Safari exposes trackpad magnification through GestureEvent.
    function magnify(event) {
      if (handlers.current.video) return;
      event.preventDefault();
      if (event.type === "gestureend") {
        pinchScale = null;
        return;
      }
      if (handlers.current.busy) return;
      const previous = transform.current;
      if (event.type === "gesturestart") pinchScale = previous.scale;
      if (pinchScale === null || !Number.isFinite(event.scale)) return;
      const point = Number.isFinite(event.clientX) ? handlers.current.localPoint(event) : undefined;
      handlers.current.zoomAt(previous, pinchScale * event.scale, point);
    }

    function keyboard(event) {
      if (event.target.closest("dialog") !== dialog || event.defaultPrevented ||
          event.altKey || event.metaKey || event.ctrlKey || event.isComposing ||
          event.target.closest("input, textarea, select, video, [contenteditable=true]")) return;
      const {zoomAt, video, busy} = handlers.current;
      if (busy || video || !["+", "=", "-", "0"].includes(event.key)) return;
      event.preventDefault();
      const previous = transform.current;
      const scale = event.key === "0" ? 1 : previous.scale * (event.key === "-" ? .8 : 1.25);
      zoomAt(previous, scale);
    }
    node.addEventListener("wheel", wheel, {passive: false});
    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    for (const name of gestures) node.addEventListener(name, magnify, {passive: false});
    dialog.addEventListener("keydown", keyboard);
    return () => {
      node.removeEventListener("wheel", wheel);
      for (const name of gestures) node.removeEventListener(name, magnify);
      dialog.removeEventListener("keydown", keyboard);
    };
  }, [stage, transform]);
}
