import {useEffect, useRef} from "react";
import "./FastScroll.css";

// Mount outside the scrollable area, in the same dialog for top-layer content.
// Without a ref this follows the document. Only the thumb captures touches.
export default function FastScroll({scrollRef, topRef}) {
  const handle = useRef(null);
  useEffect(() => {
    const thumb = handle.current;
    const root = scrollRef?.current;
    const target = root || window;
    const content = root || document.scrollingElement;
    const setCustom = active => {
      if (!root) window.localaiNativePreview?.postMessage(JSON.stringify({action: "albumScroll", active}));
    };
    setCustom(true);
    let timer, frame, drag, track, toolbar, dock;
    let previous = content.scrollTop;

    function fade() {
      clearTimeout(timer);
      if (!drag) timer = setTimeout(() => { delete thumb.dataset.visible; }, 1100);
    }

    function draw() {
      frame = null;
      const max = content.scrollHeight - content.clientHeight;
      const scroll = content.scrollTop;
      if (max <= 1) { delete thumb.dataset.visible; return; }
      if (!thumb.dataset.visible || !toolbar?.isConnected) {
        toolbar = topRef?.current || (root ? root.querySelector(".album-tools") :
          document.querySelector("[data-workspace-page]:not([hidden]) :is(.album-tools,.lg-project-list)"))
          || (!root && document.querySelector(".app-header"));
        dock = !root && document.querySelector(".mobile-dock:not([hidden])");
      }
      const bounds = root?.getBoundingClientRect();
      const top = Math.max(bounds?.top || 0, toolbar ? toolbar.getBoundingClientRect().bottom : 0) + 6;
      const bottom = Math.min(bounds?.bottom ?? innerHeight, dock?.offsetHeight ? dock.getBoundingClientRect().top : innerHeight) - 6;
      const zoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      const travel = bottom - top - thumb.offsetHeight * zoom;
      if (travel <= 0) { delete thumb.dataset.visible; return; }
      track = {travel, top};
      const y = top + travel * Math.max(0, Math.min(1, scroll / max));
      thumb.style.right = (innerWidth - (bounds?.right ?? innerWidth)) / zoom + "px";
      thumb.style.transform = "translate3d(0," + y / zoom + "px,0)";
      if (drag && toolbar?.closest(".cloud-library")) {
        const detail = {};
        toolbar.parentElement.querySelector(".album-grid")?.dispatchEvent(new CustomEvent("localai:scroll-label", {detail}));
        if (detail.label) thumb.dataset.caption = detail.label;
        else delete thumb.dataset.caption;
      }
      thumb.dataset.visible = "true";
      fade();
    }
    function update() {
      if (frame == null) frame = requestAnimationFrame(draw);
    }
    function scroll() {
      if (previous === content.scrollTop) return;
      previous = content.scrollTop;
      update();
    }
    function down(event) {
      if (!track || drag || event.button !== 0) return;
      event.preventDefault();
      clearTimeout(timer);
      thumb.setPointerCapture(event.pointerId);
      thumb.dataset.dragging = "";
      drag = {id: event.pointerId, offset: event.clientY - thumb.getBoundingClientRect().top};
      update();
    }
    function move(event) {
      if (event.pointerId !== drag?.id) return;
      const fraction = (event.clientY - drag.offset - track.top) / track.travel;
      content.scrollTop = Math.max(0, Math.min(1, fraction)) * (content.scrollHeight - content.clientHeight);
    }
    function end(event) {
      if (event.pointerId !== drag?.id) return;
      drag = null;
      delete thumb.dataset.dragging;
      delete thumb.dataset.caption;
      fade();
    }
    const observer = new ResizeObserver(() => {
      if (thumb.dataset.visible) update();
    });
    observer.observe(root || document.body);
    const clip = root?.querySelector(".album-clip");
    if (clip) observer.observe(clip);
    target.addEventListener("scroll", scroll, {passive: true});
    thumb.addEventListener("pointerdown", down);
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("lostpointercapture", end);
    return () => {
      setCustom(false);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      observer.disconnect();
      target.removeEventListener("scroll", scroll);
      thumb.removeEventListener("pointerdown", down);
      thumb.removeEventListener("pointermove", move);
      thumb.removeEventListener("lostpointercapture", end);
    };
  }, [scrollRef, topRef]);

  return <div className="album-scroll-thumb" aria-hidden="true" data-workspace-swipe-ignore="" ref={handle}>
    <span/>
  </div>;
}
