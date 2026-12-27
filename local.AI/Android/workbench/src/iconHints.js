// Delegate only explicitly labelled controls. Preview comparison and reorder
// gestures use their own long presses and never participate in this listener.
export function iconHints(root) {
  const life = new AbortController();
  const options = {capture:true, signal:life.signal};
  let press, timer, hint, blocked;
  function clear() {
    clearTimeout(timer);
    hint?.remove();
    hint = press = null;
  }
  function down(event) {
    clear();
    blocked = null;
    const button = event.target.closest("[data-icon-hint]");
    if (!button || button.disabled || !event.isPrimary || event.button !== 0) return;
    press = event;
    timer = setTimeout(() => {
      if (!button.isConnected || button.disabled || document.hidden) return;
      blocked = button;
      hint = document.createElement("div");
      hint.className = "lai-icon-hint";
      hint.setAttribute("role", "tooltip");
      hint.textContent = button.dataset.iconHint || button.getAttribute("aria-label");
      // A modal dialog is in the top layer, above any tooltip in body.
      (button.closest("dialog") || document.body).append(hint);
      const box = button.getBoundingClientRect();
      // Client rects include the workspace CSS zoom; fixed-position offsets
      // are local CSS pixels. Keep the hint on the free side of the control.
      const scale = hint.currentCSSZoom || hint.getBoundingClientRect?.().width / hint.offsetWidth || 1;
      const width = document.documentElement.clientWidth / scale;
      const height = document.documentElement.clientHeight / scale;
      const left = (box.left + box.right) / (2 * scale) - hint.offsetWidth / 2;
      const below = box.bottom / scale + 8;
      const top = below + hint.offsetHeight <= height - 8 ? below : box.top / scale - 8 - hint.offsetHeight;
      hint.style.left = Math.max(8, Math.min(width - hint.offsetWidth - 8, left)) + "px";
      hint.style.top = Math.max(8, top) + "px";
    }, 450);
  }
  function move(event) {
    if (press?.pointerId === event.pointerId &&
        Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 10) clear();
  }
  function release(event) {
    if (press?.pointerId === event.pointerId) clear();
  }
  root.addEventListener("pointerdown", down, options);
  root.addEventListener("contextmenu", event => {
    if (press && event.target.closest("[data-icon-hint]")) event.preventDefault();
  }, options);
  root.addEventListener("click", event => {
    if (!blocked?.contains(event.target) || !event.detail) return;
    blocked = null;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, options);
  root.addEventListener("close", clear, options);
  window.addEventListener("pointermove", move, options);
  window.addEventListener("pointerup", release, options);
  window.addEventListener("pointercancel", release, options);
  window.addEventListener("blur", clear, options);
  document.addEventListener("visibilitychange", clear, options);
  return () => {life.abort(); clear();};
}
