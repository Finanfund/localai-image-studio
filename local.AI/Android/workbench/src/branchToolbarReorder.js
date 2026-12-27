// Pointer coordinates and DOMRects are both in viewport pixels, even when
// the WebView applies CSS zoom. Never convert through the map camera.
function targetAt(list, x, y) {
  const bounds = list.getBoundingClientRect();
  if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
  let closest = null, distance = Infinity;
  for (const button of list.querySelectorAll("button")) {
    const box = button.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    // Bridge the narrow flex gaps without turning blank space or selection
    // actions into drop targets. Disabled pins still occupy reorderable slots.
    const dx = Math.max(0,box.left-x,x-box.right), dy = Math.max(0,box.top-y,y-box.bottom);
    const d = dx*dx + dy*dy;
    if (d <= 9 && d < distance) {
      closest = button;
      distance = d;
    }
  }
  return closest?.dataset.shortcut ? closest : null;
}

export function beginToolbarReorder(button, clientX, clientY, onReorder) {
  const list = button.closest("[data-shortcut-list]");
  let target = null, frame = null, finished = false;
  let x = clientX, y = clientY;
  button.classList.add("bm-pin-lifted");

  function update() {
    frame = null;
    const next = targetAt(list,x,y);
    if (target !== next) {
      target?.classList.remove("bm-pin-target");
      target = next;
      if (target && target !== button) target.classList.add("bm-pin-target");
    }
    const box = list.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return;
    const edge = Math.min(20,box.height/4);
    const step = y < box.top+edge ? -5 : y > box.bottom-edge ? 5 : 0;
    if (!step || list.scrollHeight <= list.clientHeight) return;
    const before = list.scrollTop;
    list.scrollTop += step;
    if (before !== list.scrollTop) frame = requestAnimationFrame(update);
  }

  return {
    move(nextX,nextY) {
      if (finished) return;
      x = nextX;
      y = nextY;
      if (frame == null) update();
    },
    end(cancelled = false) {
      if (finished) return;
      finished = true;
      if (frame != null) cancelAnimationFrame(frame);
      button.classList.remove("bm-pin-lifted");
      target?.classList.remove("bm-pin-target");
      if (cancelled || !list.contains(button)) return;
      const drop = targetAt(list,x,y);
      if (drop && drop !== button) onReorder(button.dataset.shortcut, drop.dataset.shortcut);
    },
  };
}

export function toolbarReorderKey(event, onReorder) {
  if (!event.altKey || event.ctrlKey || event.metaKey || !/^Arrow(Left|Right|Up|Down)$/.test(event.key)) return;
  const button = event.target.closest("[data-shortcut]");
  const list = button?.closest("[data-shortcut-list]");
  if (!list) return;
  event.preventDefault();
  event.stopPropagation();
  const pins = [...list.querySelectorAll("[data-shortcut]")];
  const sign = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
  let target;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    target = pins[pins.indexOf(button)+sign];
  } else {
    const box = button.getBoundingClientRect();
    let best = Infinity;
    for (const pin of pins) {
      const rect = pin.getBoundingClientRect();
      const dy = (rect.top-box.top)*sign;
      if (dy < box.height/2) continue;
      const distance = dy*dy + (rect.left-box.left)**2;
      if (distance < best) {
        target = pin;
        best = distance;
      }
    }
  }
  if (target) {
    onReorder(button.dataset.shortcut, target.dataset.shortcut);
    requestAnimationFrame(() => button.scrollIntoView({block:"nearest",inline:"nearest"}));
  }
}
