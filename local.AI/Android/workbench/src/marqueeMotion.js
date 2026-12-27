let motion;

export function setMarqueePreference(enabled) {
  document.documentElement.dataset.scrollLongText = String(enabled !== false);
  motion?.refresh();
}

export function marqueeMotion() {
  if (!window.IntersectionObserver || !window.ResizeObserver || !window.Element?.prototype.animate) return null;
  return motion ??= createMarqueeMotion(window);
}

// One pair of observers for the workbench, including portals. Only visible
// titles need layout reads; the compositor handles the pauses and repetition.
export function createMarqueeMotion(host) {
  const doc = host.document;
  const reduced = host.matchMedia("(prefers-reduced-motion: reduce)");
  const visible = new Set(), dirty = new Set(), playing = new Map();
  const sizes = new WeakMap(), labels = new WeakMap(), mounted = new WeakSet();
  let frame = null;
  const enabled = () => doc.documentElement.dataset.scrollLongText !== "false" && !reduced.matches && !doc.hidden;

  function stop(node) {
    playing.get(node)?.cancel();
    playing.delete(node);
    delete node.dataset.moving;
    if (node.dataset.scrubbing) {
      delete node.dataset.scrubbing;
      node.scrollLeft = 0;
    }
  }
  function schedule(node) {
    if (!visible.has(node) || !enabled()) return;
    stop(node);
    dirty.add(node);
    if (frame == null) frame = host.requestAnimationFrame(measure);
  }
  function measure() {
    frame = null;
    const overflow = [];
    for (const node of dirty) {
      const text = node.firstElementChild;
      if (!node.isConnected || !text) continue;
      const available = text.clientWidth;
      if (!available) continue;
      const wrapped = node.dataset.lines === "2";
      if (text.scrollWidth > available || (wrapped && text.scrollHeight > text.clientHeight))
        overflow.push({node, text, available});
    }
    dirty.clear();
    // Separate the unclamp writes from the natural width reads so a page of
    // wrapped project names takes one layout pass, not one per row.
    for (const {node} of overflow) node.dataset.moving = "";
    for (const {node, text, available} of overflow) {
      const distance = text.scrollWidth - available;
      if (distance < 1) {stop(node); continue;}
      const duration = 1500 + Math.max(1000, distance * 32) + 1400;
      const end = "translateX(-" + distance + "px)";
      playing.set(node, text.animate([
        {transform:"none"}, {transform:"none", offset:1500/duration},
        {transform:end, offset:1-1400/duration}, {transform:end},
      ], {duration, iterations:Infinity, easing:"linear"}));
    }
  }
  const resize = new host.ResizeObserver(entries => {
    for (const {target,contentRect} of entries) {
      if (sizes.get(target) === contentRect.width) continue;
      sizes.set(target,contentRect.width);
      schedule(target);
    }
  });
  const viewport = new host.IntersectionObserver(entries => {
    for (const {target,isIntersecting} of entries) {
      if (isIntersecting && mounted.has(target)) {
        visible.add(target);
        if (enabled()) resize.observe(target);
      } else leave(target);
    }
  });
  function leave(node) {
    visible.delete(node);
    dirty.delete(node);
    resize.unobserve(node);
    sizes.delete(node);
    stop(node);
  }
  function refresh() {
    const run = enabled();
    for (const node of visible) {
      if (run) {
        resize.observe(node);
        schedule(node);
      } else {
        resize.unobserve(node);
        dirty.delete(node);
        stop(node);
      }
    }
  }
  doc.addEventListener("visibilitychange", refresh);
  reduced.addEventListener("change", refresh);
  doc.fonts?.addEventListener("loadingdone", refresh);

  function interrupt(event) {
    const node = event.currentTarget;
    if (!playing.has(node)) return;
    // Transfer the visible offset to native horizontal scrolling without
    // capturing touches, blocking the gallery, or dispatching another click.
    const offset = -new host.DOMMatrixReadOnly(host.getComputedStyle(node.firstElementChild).transform).m41;
    node.dataset.scrubbing = "true";
    playing.get(node).cancel();
    playing.delete(node);
    delete node.dataset.moving;
    node.scrollLeft = offset;
  }
  return {
    refresh,
    watch(node) {
      mounted.add(node);
      viewport.observe(node);
      if (node.hasAttribute("data-manual")) node.addEventListener("pointerdown", interrupt);
      return () => {
        mounted.delete(node);
        viewport.unobserve(node);
        node.removeEventListener("pointerdown", interrupt);
        labels.delete(node);
        leave(node);
      };
    },
    changed(node) {
      const label = node.dataset.lines + ":" + node.textContent;
      if (labels.get(node) === label) return;
      labels.set(node,label);
      schedule(node);
    },
  };
}
