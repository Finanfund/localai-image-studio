import {useLayoutEffect, useState} from "react";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";

// Keep a size-only shell for distant tasks. All version metadata stays in
// memory, including the order used by continuous full-screen navigation.
export function useCardWindow(root, projects, layout, selected, collapsed) {
  const [pool] = useState(() => new WeakMap());
  useLayoutEffect(() => {
    if (!projects) return;
    const gallery = root.current;
    const cards = gallery.querySelectorAll("article[data-version-id]");
    const alive = new Set();
    const nearby = new Set();
    const lifetime = new AbortController();
    // A filmstrip jump can land beyond the observer's margin. Mount only
    // that card and let the normal window reclaim it once it leaves view.
    gallery.addEventListener("localai:reveal-photo", ({detail}) => {
      const id = detail.item?.previewVersionId;
      if (id == null) return;
      const card = gallery.querySelector(`article[data-version-id="${CSS.escape(String(id))}"]`);
      if (!card || card.closest(".lg-project-expansion[data-expanded=false]")) return;
      const activate = pool.get(card);
      if (!activate) return;
      if (card.hasAttribute("data-spacer")) activate(true);
      alive.add(card);
      detail.handled = true;
    }, {signal: lifetime.signal});
    let scheduled = false;
    function render() {
      scheduled = false;
      if (lifetime.signal.aborted) return;
      if (document.documentElement.hasAttribute("data-paging")) {
        scheduled = true;
        afterWorkspaceSwipe(lifetime.signal).then(render);
        return;
      }
      const next = new Set();
      for (const node of nearby) {
        if (!node.isConnected || node.closest(".lg-project-expansion[data-expanded=false]")) continue;
        next.add(node);
        // A pinch needs the neighbouring cards of the next density too.
        // Nested horizontal scrollers clip the observer's viewport margin.
        let before = node, after = node;
        const radius = gallery.dataset.density === "0" ? 6 : 10;
        for (let n = 0; n < radius; n++) {
          before = before?.previousElementSibling;
          after = after?.nextElementSibling;
          if (before) next.add(before);
          if (after) next.add(after);
        }
      }
      for (const node of alive) {
        if (!next.has(node) && !node.contains(document.activeElement)) {
          pool.get(node)?.(false);
          alive.delete(node);
        }
      }
      for (const node of next) {
        if (alive.has(node)) continue;
        pool.get(node)?.(true);
        alive.add(node);
      }
    }
    if (cards.length <= 32 || !window.IntersectionObserver) {
      for (const node of cards) pool.get(node)?.(true);
      return () => lifetime.abort();
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) nearby.add(entry.target);
        else nearby.delete(entry.target);
      }
      if (!scheduled) render();
    }, {rootMargin: "720px 250%"});
    for (const node of cards) {
      if (!node.hasAttribute("data-spacer")) alive.add(node);
      observer.observe(node);
    }
    return () => { lifetime.abort(); observer.disconnect(); };
  }, [root, projects, layout, selected, collapsed, pool]);
  return pool;
}
