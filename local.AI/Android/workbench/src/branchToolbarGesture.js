import {beginToolbarReorder} from "./branchToolbarReorder.js";

const holdMs = 380;
const slop = 6;
const defaultDistance = 160;

// Preserve the buttons' own click handlers for taps, keyboard and accessibility.
// A held zoom button still needs a direction to distinguish zoom from reorder.
export function branchToolbarGesture(strip, {zoom, stop, onReorder, getZoomDistance = () => defaultDistance}) {
  const life = new AbortController();
  const options = {signal:life.signal, capture:true};
  let active = null, blocked = false, timer;

  function reorder() {
    const {button,x,y} = active;
    active.drag = beginToolbarReorder(button, x, y, onReorder);
    active.mode = "reorder";
  }
  function down(event) {
    if (active) {
      cancel();
      return;
    }
    blocked = false;
    const button = event.target.closest("[data-shortcut]");
    if (event.button !== 0 || event.isPrimary === false || !button || button.disabled) return;
    stop?.();
    const key = button.getAttribute("aria-disabled") === "true" ? null : button.dataset.shortcut;
    const sign = key === "in" ? 1 : key === "out" ? -1 : 0;
    button.setPointerCapture(event.pointerId);
    active = {id:event.pointerId, button, sign, x:event.clientX, y:event.clientY,
      scroll:strip.scrollTop, distance:0, mode:"tap"};
    timer = setTimeout(() => {
      active.mode = "held";
      if (!sign) reorder();
    }, holdMs);
  }
  function move(event) {
    if (!active || active.id !== event.pointerId) return;
    const dx = event.clientX - active.x, up = active.y - event.clientY;
    if (active.mode === "tap" || active.mode === "held") {
      if (Math.hypot(dx, up) < slop) return;
      clearTimeout(timer);
      if (active.sign && up > 0 && up >= Math.abs(dx)) {
        active.mode = "zoom";
        const value = getZoomDistance();
        active.doubleDistance = Number.isFinite(value) ? Math.max(60, Math.min(360, value)) : defaultDistance;
      } else if (active.mode === "held") reorder();
      else active.mode = "scroll";
    }
    if (active.mode === "zoom") {
      // Incremental ratios keep the zoom reached on release and let the
      // finger retrace its path without applying the tap step a second time.
      const distance = Math.max(0, up);
      const delta = distance - active.distance;
      active.distance = distance;
      if (delta) zoom(2 ** (active.sign * delta / active.doubleDistance));
    } else if (active.mode === "reorder") active.drag.move(event.clientX,event.clientY);
    else strip.scrollTop = active.scroll + up;
  }
  function finish(cancelled) {
    if (!active) return;
    clearTimeout(timer);
    const {button,id,mode,drag} = active;
    active = null;
    blocked = cancelled || mode !== "tap";
    if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    drag?.end(cancelled);
  }
  function cancel() { finish(true); }
  function up(event) {
    if (active?.id !== event.pointerId) return;
    move(event);
    finish(false);
  }
  function lost(event) {
    if (event.pointerId === active?.id) cancel();
  }
  strip.addEventListener("pointerdown",down,options);
  strip.addEventListener("pointermove",move,options);
  strip.addEventListener("pointerup",up,options);
  strip.addEventListener("pointercancel",lost,options);
  strip.addEventListener("lostpointercapture",lost,options);
  strip.addEventListener("contextmenu",event => {
    if (active) event.preventDefault();
  },options);
  strip.addEventListener("click",event => {
    if (!event.detail || !blocked) return;
    blocked = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  },options);
  window.addEventListener("pointerdown", event => {
    if (active && active.id !== event.pointerId) cancel();
  },options);
  window.addEventListener("blur",cancel,options);
  document.addEventListener("visibilitychange",cancel,options);
  return () => { life.abort(); cancel(); };
}
