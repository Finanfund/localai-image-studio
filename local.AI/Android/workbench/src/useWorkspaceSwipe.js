import {useEffect, useRef} from "react";
import {flushSync} from "react-dom";

// Taps belong to controls. A horizontal drag can start over ordinary controls,
// including a blurred editor. Keep text selection and precise manipulation local.
const reserved = [
  "input[type=range]", "input:focus", "textarea:focus", "video", "canvas", "dialog",
  "[contenteditable]", ".pm-drag-handle:enabled", ".queue-grip", "[data-workspace-swipe-ignore]",
].join(",");
export const workspaceModes = ["project", "gallery", "projectGallery", "cloud"];
const lastPage = workspaceModes.length - 1;
const page = value => Math.min(lastPage, Math.max(0, value));
const pendingUpdates = new Set();
let resumeFrame = 0;

// Avoid bursting status, list and clock updates into the paint which
// commits the new page. A second swipe can start before the next frame.
function resumeUpdates() {
  resumeFrame = 0;
  if (document.documentElement.hasAttribute("data-paging")) return;
  for (const resume of pendingUpdates) resume();
}
function afterPaint() {
  if (resumeFrame) cancelAnimationFrame(resumeFrame);
  resumeFrame = requestAnimationFrame(() => { resumeFrame = requestAnimationFrame(resumeUpdates); });
}

// Let reads finish during a gesture, but keep pages at the dimensions
// measured on touch-down until the swipe commits or rolls back.
export function afterWorkspaceSwipe(signal) {
  if ((!resumeFrame && !document.documentElement.hasAttribute("data-paging")) || signal?.aborted) return;
  return new Promise(resolve => {
    function resume() {
      pendingUpdates.delete(resume);
      signal?.removeEventListener("abort", resume);
      resolve();
    }
    pendingUpdates.add(resume);
    signal?.addEventListener("abort", resume, {once: true});
  });
}

function railCanScroll(target, dx) {
  for (let node = target; node && node !== document.body; node = node.parentElement) {
    if (node.matches("input, textarea")) continue;
    const range = node.scrollWidth - node.clientWidth;
    if (range <= 1) continue;
    const {overflowX, direction} = getComputedStyle(node);
    if (overflowX !== "auto" && overflowX !== "scroll") continue;
    const left = direction === "rtl" ? -range : 0;
    const right = direction === "rtl" ? 0 : range;
    if (dx > 0 ? node.scrollLeft > left + 1 : node.scrollLeft < right - 1) return true;
  }
  return false;
}

const translate = x => "translate3d(" + x + "px,0,0)";

// Measure once, while the grid still anchors the marker to the selected tab.
// Both the underline and the pill use the same inset on every button.
function markerTransform(marker, buttons, origin, zoom) {
  const width = marker.getBoundingClientRect().width;
  const active = buttons[origin];
  const stops = buttons.map(button => ({
    x: (button.left - active.left) / zoom,
    scale: 1 + (button.width - active.width) / width,
  }));
  return fraction => {
    const low = Math.floor(fraction), t = fraction - low;
    const a = stops[low], b = stops[Math.ceil(fraction)];
    return translate(a.x + (b.x - a.x) * t) + " scaleX(" + (a.scale + (b.scale - a.scale) * t) + ")";
  };
}

export default function useWorkspaceSwipe(mode, navigate, blocked, positions, modes = workspaceModes) {
  const current = useRef(null);
  current.current = {mode, navigate, blocked, modes};
  const select = useRef(null);

  useEffect(() => {
    let touch, stage, frame, settling, suppressClick = false;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const index = () => current.current.modes.indexOf(current.current.mode);
    const busy = () => current.current.blocked ||
      document.querySelector("dialog[open],.pm-sorting,.ref-sorting,.queue-reordering,.mode-switch[data-reordering]");
    function includePages(start, goal) {
      // Include intermediate pages on a reversal, interrupted settle or long jump.
      const first = Math.floor(Math.min(start, goal)), last = Math.ceil(Math.max(start, goal));
      for (const part of stage.pages) {
        if (part.visible || part.slot < first || part.slot > last) continue;
        const {node, top, clip} = part;
        if (node.hidden) {
          node.style.top = top;
          node.dataset.incoming = "";
        }
        // Bound the painted strip even for a very tall virtual album.
        node.style.clipPath = clip;
        part.visible = true;
        stage.parts.push(part);
      }
    }

    function place(fraction) {
      includePages(stage.fraction, fraction);
      stage.fraction = fraction;
      for (const {node, transform} of stage.parts) node.style.transform = transform(fraction);
    }

    function prepare() {
      if (stage) return true;
      if (reduced.matches) return false;
      const {mode: from, modes} = current.current;
      const marker = document.querySelector(".mode-switch .mode-indicator");
      if (!marker) return false;
      // All mobile shells have layout, including unvisited tabs. Finish all
      // geometry reads before changing any CSS or promoting compositor layers.
      const nodes = [...document.querySelectorAll("[data-workspace-page]")];
      if (nodes.length !== modes.length) return false;
      const header = marker.closest(".app-header").getBoundingClientRect();
      const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      const buttons = [...marker.parentElement.querySelectorAll("button[data-mode]")].map(node => node.getBoundingClientRect());
      const parts = [...document.querySelectorAll("[data-tab-part]")].map(node => {
        const width = node.parentElement.classList.contains("header-context") ? node.parentElement.clientWidth : header.width / scale;
        const slot = modes.indexOf(node.dataset.tabPart);
        return {node, transform: fraction => translate((slot - fraction) * width)};
      });
      parts.push({node: marker, transform: markerTransform(marker, buttons, index(), scale)});
      const pages = nodes.map(node => {
        const id = node.dataset.workspacePage, slot = modes.indexOf(id);
        const rect = node.getBoundingClientRect();
        const maxScroll = Math.max(0, header.bottom + rect.height - innerHeight);
        const top = node.hidden ? header.bottom - Math.min(positions.current[id], maxScroll) : rect.top;
        const above = Math.max(0, -top - 2) / scale;
        const below = Math.max(0, top + rect.height - innerHeight - 2) / scale;
        return {node, slot, top: top / scale + "px", clip: "inset(" + above + "px 0 " + below + "px)",
          transform: fraction => translate((slot - fraction) * header.width / scale)};
      });
      stage = {from, modes, parts, pages, fraction: index()};
      document.documentElement.dataset.paging = "";
      return true;
    }

    function position() {
      if (!settling) return stage?.fraction ?? index();
      const {animations, start, goal} = settling;
      const progress = animations[0].effect.getComputedTiming().progress ?? 0;
      return start + (goal - start) * progress;
    }

    function stopMotion() {
      cancelAnimationFrame(frame);
      if (settling) {
        for (const animation of settling.animations) animation.cancel();
      }
      frame = settling = undefined;
    }

    function clear(commit) {
      stopMotion();
      touch = undefined;
      if (!stage) return;
      const {parts, pages} = stage;
      stage = undefined;
      for (const {node} of parts) node.style.removeProperty("transform");
      for (const {node, visible} of pages) {
        if (!visible) continue;
        node.style.removeProperty("clip-path");
        delete node.dataset.incoming;
      }
      // Drop the swipe-only CSS before restoring scroll. Otherwise scrollTo
      // forces a layout with the wrong page visible, then another on cleanup.
      delete document.documentElement.dataset.paging;
      try { commit?.(); }
      finally {
        if (document.hidden) resumeUpdates();
        else afterPaint();
      }
    }

    function finish(goal) {
      // The next finger may already be down when the preceding settle ends.
      const nextTouch = touch?.claimed ? undefined : touch;
      const {modes, pages} = stage;
      const originScroll = window.scrollY;
      // Keep the virtual album parked at the same vertical window when it
      // leaves the screen. Only fixed (inactive) pages use this top offset.
      if (goal !== index()) {
        const outgoing = pages.find(part => part.slot === index());
        outgoing.node.style.top = outgoing.top;
      }
      clear(() => {
        if (goal !== index()) flushSync(() => current.current.navigate(modes[goal], "settled", originScroll));
      });
      touch = nextTouch;
    }

    function settle(goal, speed = 0) {
      const start = position();
      stopMotion();
      const distance = Math.abs(goal - start);
      if (distance < .003 || reduced.matches) { finish(goal); return; }
      const duration = Math.min(245, 135 + distance * 112) / (1 + Math.min(.42, Math.abs(speed) * .28));
      includePages(start, goal);
      // Use the same progress as the pages at every variable-width tab boundary,
      // including when a second tap interrupts the animation between stops.
      const direction = Math.sign(goal - start);
      const stops = [];
      for (let slot = goal - direction; (slot - start) * direction > 0; slot -= direction) {
        stops.unshift({slot, offset: (slot - start) / (goal - start)});
      }
      const animations = stage.parts.map(({node, transform}) => {
        const frames = [{transform: transform(start)}];
        for (const {slot, offset} of stops) frames.push({transform: transform(slot), offset});
        frames.push({transform: transform(goal)});
        return node.animate(frames, {duration, easing: "cubic-bezier(.333333,1,.666667,1)", fill: "both"});
      });
      settling = {animations, start, goal};
      animations[0].onfinish = () => {
        if (settling?.animations !== animations) return;
        if (busy() || stage.from !== current.current.mode ||
            stage.modes.some((id, i) => current.current.modes[i] !== id)) interrupt();
        else finish(goal);
      };
    }

    select.current = next => {
      if (busy() || reduced.matches) {
        clear(); current.current.navigate(next); return;
      }
      if (!stage && next === current.current.mode) return;
      if (prepare()) settle(current.current.modes.indexOf(next));
      else current.current.navigate(next);
    };

    function cancel() {
      touch = undefined;
      if (stage && settling == null) settle(index());
    }
    function down(event) {
      if (event.touches.length !== 1 || busy()) { cancel(); return; }
      const point = event.touches[0], target = point.target;
      if (!(target instanceof Element) || target.closest(reserved)) return;
      touch = {id: point.identifier, target, nav: target.closest(".mode-switch"), x: point.clientX, y: point.clientY,
        lastX: point.clientX, time: event.timeStamp, lastTime: event.timeStamp, speed: 0, width: innerWidth};
    }

    function move(event) {
      if (!touch) return;
      const point = event.touches[0];
      if (event.touches.length !== 1 || point.identifier !== touch.id || current.current.blocked ||
          touch.nav?.hasAttribute("data-reordering")) { cancel(); return; }
      const dx = point.clientX - touch.x, dy = point.clientY - touch.y;
      if (!touch.claimed) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        const origin = position();
        if (!event.cancelable || Math.abs(dx) < Math.abs(dy) * 1.22 ||
            (dx > 0 ? origin <= 0 : origin >= lastPage) || busy() || railCanScroll(touch.target, dx)) {
          touch = undefined;
          return;
        }
        touch.claimed = suppressClick = true;
        touch.origin = origin;
        stopMotion();
        if (stage) place(origin);
        else prepare();
      }
      if (event.cancelable) event.preventDefault();
      const dt = event.timeStamp - touch.lastTime;
      if (dt > 0) touch.speed = .62 * (touch.lastX - point.clientX) / dt + .38 * touch.speed;
      touch.lastX = point.clientX;
      touch.lastTime = event.timeStamp;
      touch.fraction = page(touch.origin - dx / touch.width);
      if (stage && frame == null) frame = requestAnimationFrame(() => {
        frame = undefined;
        if (stage && touch?.claimed) place(touch.fraction);
      });
    }

    function up(event) {
      const input = touch;
      touch = undefined;
      if (!input?.claimed) return;
      const point = [...event.changedTouches].find(p => p.identifier === input.id);
      if (!point || busy()) { cancel(); return; }
      const dx = input.x - point.clientX;
      const elapsed = event.timeStamp - input.time;
      const speed = event.timeStamp - input.lastTime > 90 ? 0 :
        elapsed < 175 && Math.sign(dx) === Math.sign(input.speed) ?
          Math.sign(dx) * Math.max(Math.abs(input.speed), Math.abs(dx) / Math.max(1, elapsed - 30)) : input.speed;
      const fraction = page(input.origin + dx / input.width);
      const flick = Math.abs(dx) >= 28 && Math.abs(speed) > .42;
      const start = Math.round(input.origin);
      const delta = fraction - start;
      const goal = flick ? (speed > 0 ? Math.ceil(fraction) : Math.floor(fraction)) :
        Math.abs(delta) >= .24 ? start + Math.sign(delta) : start;
      if (stage) {
        // A release can arrive before the last queued drag frame.
        place(fraction);
        settle(goal, speed);
      }
      else if (index() !== goal) current.current.navigate(current.current.modes[goal]);
    }

    function click(event) {
      if (!event.detail || (!suppressClick && !(stage && !event.target.closest(".mode-switch")))) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function resetClick() { suppressClick = false; }
    function interrupt() {
      clear();
      if (document.hidden && resumeFrame) {
        cancelAnimationFrame(resumeFrame);
        resumeUpdates();
      }
    }
    const listeners = [["touchstart",down,true], ["touchmove",move,false], ["touchend",up,true],
      ["touchcancel",cancel,true], ["pointerdown",resetClick,true], ["click",click,false],
      ["visibilitychange",interrupt,true]];
    for (const [type, handler, passive] of listeners) document.addEventListener(type, handler, {capture:true, passive});
    window.addEventListener("resize", interrupt);
    return () => {
      clear();
      for (const [type, handler] of listeners) document.removeEventListener(type,handler,true);
      window.removeEventListener("resize", interrupt);
    };
  }, [positions]);
  return next => select.current?.(next);
}
