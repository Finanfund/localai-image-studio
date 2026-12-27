import {useEffect} from "react";

const reserved = [
  "input", "textarea", "select", "[contenteditable]", "video", "canvas",
  ".pm-chip", ".queue-grip", ".album-scroll-thumb", "[data-workspace-swipe-ignore]",
].join(",");

// Only move the scrolling content. Its siblings (the tabs, dock, sticky
// filters, project selector and dialog controls) keep their own coordinates.
function surfaceFor(target) {
  if (!(target instanceof Element) || target.closest(reserved)) return;
  const dialog = target.closest("dialog");
  const grid = target.closest(".album-grid");
  if (dialog) {
    if (!grid || !dialog.matches(".media-library-dialog, .ref-album")) return;
    const root = grid.closest(".album-library, .ref-album-scroll");
    if (root) return {node: grid, root};
    return;
  }
  const node = grid || target.closest(".studio-layout, .lg-overview, .lg-detail-main");
  if (node) return {node, root: document.scrollingElement};
}

export default function useContentEdge(enabled) {
  useEffect(() => {
    if (!enabled) return;
    const html = document.documentElement;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const blocked = () => reduced.matches || html.classList.contains("ime-open") || html.hasAttribute("data-paging");
    let touch, frame, rebound;

    function reset() {
      cancelAnimationFrame(frame);
      frame = null;
      if (touch?.offset) touch.node.style.removeProperty("translate");
      touch = null;
      rebound?.cancel();
      rebound = null;
    }

    function start(event) {
      reset();
      if (event.touches.length !== 1 || blocked()) return;
      const point = event.touches[0];
      const surface = surfaceFor(point.target);
      if (surface) touch = {...surface, id: point.identifier, x: point.clientX, y: point.clientY};
    }

    function draw() {
      frame = null;
      const {node, root, pull, zoom} = touch;
      // Recheck the real edge when content grows (e.g. the next gallery page).
      if (!node.isConnected || blocked() || !pull || (pull > 0 ? root.scrollTop > 1 :
        root.scrollTop + root.clientHeight < root.scrollHeight - 1)) {
        if (touch.offset) node.style.removeProperty("translate");
        touch.offset = 0;
        return;
      }
      const offset = Math.sign(pull) * 24 * (1 - Math.exp(-Math.abs(pull) / 95)) / zoom;
      node.style.translate = "0 " + offset + "px";
      touch.offset = offset;
    }

    function move(event) {
      if (!touch) return;
      const point = event.touches[0];
      if (event.touches.length !== 1 || point.identifier !== touch.id || event.defaultPrevented) {
        reset();
        return;
      }
      const dy = point.clientY - touch.y;
      if (!touch.zoom) {
        const dx = point.clientX - touch.x;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (Math.abs(dy) < Math.abs(dx) * 1.2 || blocked() ||
            touch.node.matches(".ref-sorting") || touch.node.querySelector(".pm-sorting,.pm-info,.ref-sorting,.queue-reordering")) {
          reset();
          return;
        }
        const {root} = touch;
        const range = root.scrollHeight - root.clientHeight;
        if (range <= 1) { reset(); return; }
        touch.zoom = parseFloat(getComputedStyle(html).zoom) || 1;
        const scale = root === document.scrollingElement ? 1 : touch.zoom;
        touch.above = root.scrollTop * scale + 8;
        touch.below = (range - root.scrollTop) * scale + 8;
      }
      // Inside the normal scroll range no frames, layout reads or React state.
      touch.pull = Math.max(0, dy - touch.above) + Math.min(0, dy + touch.below);
      if ((touch.pull || touch.offset) && frame == null) frame = requestAnimationFrame(draw);
    }

    function end() {
      if (!touch) return;
      const {node, offset} = touch;
      reset();
      if (offset && node.isConnected && !blocked()) {
        rebound = node.animate([{translate: "0 " + offset + "px"}, {translate: "0 0"}],
          {duration: 210, easing: "cubic-bezier(.2,.75,.25,1)"});
      }
    }

    const listeners = [["touchstart", start], ["touchmove", move], ["touchend", end],
      ["touchcancel", reset], ["visibilitychange", reset]];
    for (const [name, handler] of listeners) document.addEventListener(name, handler, {capture: true, passive: true});
    window.addEventListener("resize", reset);
    return () => {
      reset();
      for (const [name, handler] of listeners) document.removeEventListener(name, handler, true);
      window.removeEventListener("resize", reset);
    };
  }, [enabled]);
}
