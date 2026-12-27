// Use workspace pixels throughout. CSS zoom is independent of the camera.
const clamp = (v, min, max) => Math.max(min, Math.min(v, max));
const center = ({width, height}) => ({x: width / 2, y: height / 2});
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({x: (a.x + b.x) / 2, y: (a.y + b.y) / 2});

export function fitMap(view, tree) {
  const {x = 0, y = 0, width, height} = tree.panBounds ?? tree.bounds ?? tree;
  const z = Math.min(1.15, Math.max(1, view.width - 26) / width, Math.max(1, view.height - 26) / height);
  return {z, x: view.width / 2 - (x + width / 2) * z, y: view.height / 2 - (y + height / 2) * z};
}

export function moveMap(view, tree, camera, from, to, ratio = 1) {
  const bounds = tree.panBounds ?? tree.bounds ?? tree;
  // Collapsing a faraway stack can raise the minimum above the current zoom.
  // Panning or starting a new pinch should still begin at the displayed scale.
  const minimum = Math.min(camera.z, fitMap(view, tree).z * .7);
  const z = clamp(camera.z * ratio, minimum, Math.max(camera.z, 6, Math.min(view.width, view.height) / 70));
  const axis = (key, size) => {
    const next = to[key] - (from[key] - camera[key]) * z / camera.z;
    const start = (bounds[key] ?? 0) * z, extent = bounds[size] * z;
    const margin = Math.min(view[size] / 2, extent / 2, 56);
    // A collapsed panel may leave the current camera outside the new limits.
    // Ease back under the finger instead of jumping on the first movement.
    return clamp(next, Math.min(camera[key], margin - start - extent), Math.max(camera[key], view[size] - margin - start));
  };
  return {x: axis("x", "width"), y: axis("y", "height"), z};
}

export function enterProgress(view, camera, startZoom, photo, point) {
  const x = (point.x - camera.x) / camera.z - photo.x;
  const y = (point.y - camera.y) / camera.z - photo.y;
  if (x < 0 || x > photo.w || y < 0 || y > photo.h) return 0;
  // Require a nearly screen-filling image AND deliberate magnification in
  // this pinch. Panning at an already high zoom cannot trigger navigation.
  const threshold = .94 * Math.min(view.width / photo.w, view.height / photo.h);
  return clamp(Math.min(camera.z / threshold, (camera.z / startZoom - 1) / .4), 0, 1);
}

export function branchCamera(surface, world, zoomLabel, cue, selection, continueFrom, drag, stopMotion, inertiaEnabled = () => false) {
  let view, tree, camera, automatic = true, origin, gesture, pending, suppress = false;
  let holdTimer, moving;
  const fingers = new Map();
  const life = new AbortController();
  const listen = (name, handler) => surface.addEventListener(name, handler, {signal: life.signal});
  let frame = null;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  function stopInertia() {
    if (frame != null) window.cancelAnimationFrame(frame);
    frame = null;
    if (gesture) gesture.coast = false;
  }
  function allowed() {
    return inertiaEnabled() && !reduced?.matches && !window.document?.hidden && !life.signal.aborted;
  }
  // Same workspace-pixel velocity filter and exponential decay as MediaPreview.
  function glide({vx, vy}) {
    if (!allowed() || Math.hypot(vx, vy) < .06) return;
    const scale = Math.min(1, 8 / Math.hypot(vx, vy));
    vx *= scale;
    vy *= scale;
    let last = performance.now();
    function step(now) {
      frame = null;
      if (!allowed() || fingers.size) return;
      const decay = Math.exp(-Math.max(0, now - last) / 185);
      last = now;
      const delta = {x:vx * 185 * (1-decay), y:vy * 185 * (1-decay)};
      const next = moveMap(view, tree, camera, {x:0,y:0}, delta);
      if (Math.abs(next.x - camera.x - delta.x) > .001) vx = 0;
      if (Math.abs(next.y - camera.y - delta.y) > .001) vy = 0;
      paint(next);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) > .015) frame = window.requestAnimationFrame(step);
    }
    frame = window.requestAnimationFrame(step);
  }

  function paint(next, fit = false) {
    camera = next;
    automatic = fit;
    world.style.transform = "translate3d(" + next.x + "px," + next.y + "px,0) scale(" + next.z + ")";
    const percent = Math.round(next.z * 100) + "%";
    if (zoomLabel.textContent !== percent) zoomLabel.textContent = percent;
  }
  function fit() {
    stopInertia();
    if (view && tree) paint(fitMap(view, tree), true);
  }
  function locate(box) {
    stopInertia();
    if (!view || !box) return;
    const limit = Math.min(view.width,view.height) >= 600 ? 2.1 : 1.35;
    const z = Math.min(limit, view.width / (box.w + 44), view.height / (box.h + 64));
    paint({z, x: view.width / 2 - (box.x + box.w / 2) * z, y: view.height / 2 - (box.y + box.h / 2) * z});
  }
  function zoom(ratio, point = center(view)) {
    stopInertia();
    if (!fingers.size) paint(moveMap(view, tree, camera, point, point, ratio));
  }
  function measure() {
    const width = surface.clientWidth, height = surface.clientHeight;
    if (!width || !height || (width === view?.width && height === view.height)) return;
    const last = view;
    // A previous tween must not write its old viewport back after rotation.
    if (last) stopMotion?.();
    view = {width, height};
    cancel();
    // Selection actions and pinned tools can add or remove two rows below
    // the canvas. Its top-left origin has not moved; preserve the exact pose.
    if (last && width === last.width && Math.abs(height - last.height) <= 110) return;
    if (automatic) fit();
    else paint(moveMap(view, tree, camera, center(last), center(view)));
  }
  function update(next, changedGroup, keepCamera = false) {
    stopInertia();
    const old = changedGroup && tree?.nodes.find(node => node.id === changedGroup);
    tree = next;
    if (!view || (keepCamera && camera)) return;
    const node = old && tree.nodes.find(item => item.id === old.id);
    if (node && camera) {
      // A header near the edge must stay under the same finger as one in
      // the center. Clamping to the new grid would displace that anchor.
      const {x, y, z} = camera;
      paint({z, x: x + (old.x - node.x + (old.w - node.w) / 2) * z, y: y + (old.y - node.y) * z}, automatic);
    } else if (automatic) fit();
  }
  function feedback(progress) {
    cue.hidden = progress < .45;
    cue.dataset.ready = String(progress >= 1);
    cue.style.setProperty("--progress", progress);
  }
  function finishDrag(commit = false) {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    if (!moving) return;
    const {id, moved, wasAutomatic} = moving;
    moving = null;
    if (!commit || !moved) automatic = wasAutomatic;
    drag.end(id, commit && moved);
  }
  function cancel() {
    stopInertia();
    finishDrag();
    if (fingers.size) suppress = true;
    fingers.clear();
    gesture = pending = null;
    feedback(0);
    delete surface.dataset.dragging;
  }
  function point(event, rect) {
    return {x: (event.clientX - rect.left) * view.width / rect.width,
      y: (event.clientY - rect.top) * view.height / rect.height};
  }
  function begin(event) {
    stopInertia();
    if (event.button !== 0 || !camera) return;
    if (!fingers.size) {
      origin = surface.getBoundingClientRect();
      suppress = false;
    }
    // Capturing on the button preserves native tap and keyboard semantics.
    (event.target.closest("button, .bm-link") || surface).setPointerCapture(event.pointerId);
    fingers.set(event.pointerId, point(event, origin));
    const [a, b] = fingers.values();
    if (!b) {
      gesture = {a, camera, coast:inertiaEnabled(), lastTime:event.timeStamp, last:a};
      const id = drag && event.target.closest(".bm-group[data-node-id]")?.dataset.nodeId;
      if (id) holdTimer = setTimeout(() => {
        suppress = true;
        moving = {id, moved:false, wasAutomatic:automatic, start:fingers.get(event.pointerId)};
        drag.start(id);
      }, 360);
      return;
    }
    const wasMoving = Boolean(moving);
    finishDrag();
    suppress = true;
    pending = null;
    feedback(0);
    gesture = {anchor: midpoint(a, b), span: Math.max(1, distance(a, b)), startZoom:camera.z, photo: wasMoving ? null : selection()};
  }
  function move(event) {
    if (!fingers.has(event.pointerId)) return;
    fingers.set(event.pointerId, point(event, origin));
    const [a, b] = fingers.values();
    if (fingers.size > 2) return;
    if (b) {
      const focus = midpoint(a, b);
      const span = Math.max(1, distance(a, b));
      paint(moveMap(view, tree, camera, gesture.anchor, focus, span / gesture.span));
      // Rebase at the actual clamped scale so reversing at a limit is immediate.
      gesture.anchor = focus;
      gesture.span = span;
      const {photo} = gesture;
      const progress = photo ? enterProgress(view, camera, gesture.startZoom, photo, focus) : 0;
      pending = progress >= 1 ? photo : null;
      feedback(progress);
    } else if (moving) {
      if (!moving.moved && distance(a, moving.start) < 3) return;
      moving.moved = true;
      automatic = false;
      drag.move(moving.id, (a.x - gesture.a.x) / gesture.camera.z, (a.y - gesture.a.y) / gesture.camera.z);
    } else {
      if (!gesture.drag && distance(a, gesture.a) < 6) return;
      if (!gesture.drag) finishDrag();
      gesture.drag = suppress = true;
      surface.dataset.dragging = "";
      if (pending) { pending = null; feedback(0); }
      if (gesture.coast) {
        const elapsed = event.timeStamp - gesture.lastTime;
        if (elapsed > 0) {
          const weight = elapsed > 72 || gesture.vx == null ? 1 : 1 - Math.exp(-elapsed / 32);
          gesture.vx = (1 - weight) * (gesture.vx ?? 0) + weight * (a.x - gesture.last.x) / elapsed;
          gesture.vy = (1 - weight) * (gesture.vy ?? 0) + weight * (a.y - gesture.last.y) / elapsed;
          gesture.lastTime = event.timeStamp;
          gesture.last = a;
        }
      }
      paint(moveMap(view, tree, camera, gesture.a, a));
      gesture.a = a;
    }
  }
  function end(event) {
    if (fingers.size === 1 && fingers.has(event.pointerId) && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
        && distance(point(event, origin), fingers.get(event.pointerId)) > 0) move(event);
    if (!fingers.delete(event.pointerId)) return;
    finishDrag(true);
    const [a, b] = fingers.values();
    // Wait for both fingers. A remaining finger can instead pan to cancel,
    // or start a new pinch without a jump.
    if (b) gesture = {anchor: midpoint(a, b), span: Math.max(1, distance(a, b))};
    else if (a) gesture = {a, camera};
    else {
      const chosen = pending;
      const fling = gesture.coast && gesture.drag && gesture.vx != null && event.timeStamp - gesture.lastTime < 72;
      const release = gesture;
      cancel();
      if (chosen && chosen.card.key === selection()?.card.key) continueFrom(chosen.card);
      else if (fling) glide(release);
    }
  }
  listen("pointerdown", begin);
  listen("pointermove", move);
  listen("pointerup", end);
  listen("pointercancel", cancel);
  listen("lostpointercapture", event => { if (fingers.has(event.pointerId)) cancel(); });
  // The viewport is clipped, so native focus scrolling cannot reveal buttons
  // reached with Tab outside the visible portion of a zoomed tree.
  listen("focusin", event => {
    if (!camera || fingers.size || !event.target.matches(":focus-visible")) return;
    const bounds = surface.getBoundingClientRect(), button = event.target.getBoundingClientRect();
    if (button.left >= bounds.left && button.top >= bounds.top &&
        button.right <= bounds.right && button.bottom <= bounds.bottom) return;
    const from = point({clientX:button.left + button.width / 2, clientY:button.top + button.height / 2}, bounds);
    stopInertia();
    paint(moveMap(view, tree, camera, from, center(view)));
  });
  listen("wheel", event => {
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.height : 1);
    zoom(Math.exp(clamp(-delta * .002, -.6, .6)), point(event, surface.getBoundingClientRect()));
  });
  surface.addEventListener("click", event => {
    if (!suppress || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
  }, {capture: true, signal: life.signal});
  window.addEventListener("blur", cancel, {signal: life.signal});
  window.document?.addEventListener("visibilitychange", cancel, {signal: life.signal});
  const observer = new ResizeObserver(measure);
  observer.observe(surface);
  measure();
  return {fit, zoom, locate, update, stopInertia, read:() => camera ? {...camera} : null,
    set(next) { stopInertia(); paint({...next}, automatic); },
    dispose() { observer.disconnect(); life.abort(); cancel(); }};
}
