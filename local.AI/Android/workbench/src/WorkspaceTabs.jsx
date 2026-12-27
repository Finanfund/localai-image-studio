import {useEffect, useRef} from "react";
import {workspaceModes} from "./useWorkspaceSwipe";
import "./workspaceTabs.css";

const desktop = import.meta.env.VITE_LOCALAI_DESKTOP === "1";
const storageKey = desktop ? "local.AI.desktop.workspaceOrder" : "local.AI.android.workspaceOrder";
const labels = {project: "首页", gallery: "图库", projectGallery: "项目", cloud: "资源"};

export function readTabOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? (desktop ? localStorage.getItem("local.AI.android.workspaceOrder") : null));
    if (Array.isArray(saved)) {
      // Preserve the user's order when upgrading from the three-tab workspace.
      if (!saved.includes("cloud")) saved.push("cloud");
      if (saved.length === workspaceModes.length && workspaceModes.every(id => saved.includes(id))) return saved;
    }
  } catch { /* Use the built-in order when the preference is unavailable. */ }
  return workspaceModes;
}

// Work in viewport pixels during the gesture. Preserve the active workspace
// and its scroll position: only the buttons move until release.
function position(drag) {
  const {tabs, held, initial, slots, scale} = drag;
  const left = Math.min(slots.at(-1), Math.max(0, slots[initial] + drag.x - drag.start));
  const to = slots.reduce((best, slot, i) =>
    Math.abs(left - slot) < Math.abs(left - slots[best]) ? i : best, 0);
  if (to !== drag.to) {
    drag.to = to;
    tabs.forEach((tab, i) => {
      if (tab === held) return;
      const shift = i >= to && i < initial ? 1 : i > initial && i <= to ? -1 : 0;
      tab.style.transform = "translateX(" + shift * drag.width / scale + "px)";
    });
  }
  held.style.transform = "translate3d(" + (left - slots[initial]) / scale + "px,-3px,0) scale(1.04)";
}

function release(drag) {
  if (!drag) return;
  clearTimeout(drag.timer);
  cancelAnimationFrame(drag.frame);
  if (!drag.tabs) return;
  delete drag.nav.dataset.reordering;
  delete drag.held.dataset.lifted;
  for (const tab of drag.tabs) tab.style.removeProperty("transform");
}

export default function WorkspaceTabs({order, mode, onSelect, onOrder, onIntent, disabled}) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  useEffect(() => {
    const cancel = () => { release(gesture.current); gesture.current = null; };
    window.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    const escape = event => {
      if (desktop && event.key === "Escape" && gesture.current) {
        event.preventDefault();
        suppressClick.current = true;
        cancel();
      }
    };
    window.addEventListener("keydown", escape, true);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("visibilitychange", cancel);
      cancel();
    };
  }, [order, disabled, mode]);

  function start(event) {
    if (gesture.current) { release(gesture.current); gesture.current = null; return; }
    suppressClick.current = false;
    if (!event.isPrimary || disabled || event.button !== 0) return;
    const held = event.currentTarget;
    const nav = held.parentElement;
    const drag = {held, nav, id: event.pointerId, x: event.clientX, start: event.clientX, y: event.clientY};
    gesture.current = drag;
    held.setPointerCapture(drag.id);
    drag.mouse = desktop && event.pointerType === "mouse";
    drag.begin = () => {
      if (gesture.current !== drag || document.documentElement.hasAttribute("data-paging") ||
          !held.isConnected || document.querySelector("dialog[open]")) return;
      const tabs = Array.from(nav.querySelectorAll("button"));
      const widths = tabs.map(t => t.getBoundingClientRect().width);
      const initial = tabs.indexOf(held);
      const slots = [0];
      for (const [i, width] of widths.entries()) if (i !== initial) slots.push(slots.at(-1) + width);
      const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      Object.assign(drag, {tabs, initial, width: widths[initial], slots, scale});
      suppressClick.current = true;
      nav.dataset.reordering = "";
      held.dataset.lifted = "";
      position(drag);
    };
    drag.timer = setTimeout(drag.begin, drag.mouse ? 245 : 420);
  }
  function move(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    drag.x = event.clientX;
    if (!drag.tabs) {
      if (drag.mouse && Math.abs(drag.x - drag.start) >= 5) {
        clearTimeout(drag.timer);
        drag.begin();
        return;
      }
      if (Math.hypot(drag.x - drag.start, event.clientY - drag.y) >= 8) {
        suppressClick.current = true;
        release(drag);
        gesture.current = null;
      }
    } else if (drag.frame == null) {
      drag.frame = requestAnimationFrame(() => { drag.frame = null; position(drag); });
    }
  }
  function reorder(from, to) {
    if (disabled || to < 0 || to >= order.length || from === to) return;
    const next = order.slice();
    next.splice(to, 0, next.splice(from, 1)[0]);
    onOrder(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Session only. */ }
  }
  function finish(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    gesture.current = null;
    // A WebView may consume the synthetic click following a horizontal fling.
    // Handle a clean finger tap once on release, retaining keyboard clicks.
    // Opening the branch dialog on pointerup lets WebView retarget this same
    // tap's subsequent click to the new Home/restore button. On Home re-tap,
    // use the ordinary click below. Keep release navigation for other tabs.
    const homeTap = mode === "project" && drag.held.dataset.mode === "project";
    if (event.type === "pointerup" && !homeTap && !drag.tabs && event.pointerType === "touch" &&
        Math.hypot(event.clientX - drag.start, event.clientY - drag.y) < 8) {
      suppressClick.current = true;
      onSelect(drag.held.dataset.mode);
    }
    if (event.type === "pointerup" && drag.tabs) {
      drag.x = event.clientX;
      position(drag);
      reorder(drag.initial, drag.to);
    }
    release(drag);
  }
  return <nav className="mode-switch" aria-label="工作区视图，长按拖动可排序"
    style={{"--tab-count": order.length, "--tab-column": order.indexOf(mode) + 1}}
    onContextMenu={event => event.preventDefault()}>
    {order.map((id,i) => <button key={id} type="button" data-mode={id} disabled={disabled}
      title={desktop ? labels[id] + " · 拖动排序，或按 Alt + 左右键" : undefined}
      onPointerEnter={onIntent && !disabled ? () => onIntent(id) : undefined}
      onFocus={onIntent && !disabled ? () => onIntent(id) : undefined}
      onKeyDown={desktop ? event => {
        if (gesture.current || !event.altKey || !["ArrowLeft","ArrowRight"].includes(event.key)) return;
        event.preventDefault();
        reorder(i, i + (event.key === "ArrowLeft" ? -1 : 1));
      } : undefined}
      aria-pressed={mode === id} onPointerDown={start} onPointerMove={move}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onClick={event => { if (!suppressClick.current || !event.detail) onSelect(id); }}>
      {labels[id]}
    </button>)}
    <span className="mode-indicator" aria-hidden="true"/>
  </nav>;
}
