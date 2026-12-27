import {desktopAlbum, useAlbumWheel} from "./desktopAlbum";
import {useCallback, useEffect, useEffectEvent, useState} from "react";
import {flushSync} from "react-dom";
import {readPinchDuration} from "./pinchSettings.js";
import {alignProjectTile, desktopProjectStops, mobileProjectStops, projectGesture, projectPinchFrame, projectPreview,
  readProjectDensity, saveProjectDensity} from "./projectPinch";
import "./projectPinch.css";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distance = (a, b) => Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
const stops = desktopAlbum ? desktopProjectStops : mobileProjectStops;

function contentTop(root) {
  return Math.max(document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0,
    root.querySelector(".lg-project-list")?.getBoundingClientRect().bottom ?? 0,
    desktopAlbum ? root.querySelector(".desktop-project-tools")?.getBoundingClientRect().bottom ?? 0 : 0);
}

function anchorAt(root, x, y, top) {
  let anchor, best = Infinity;
  function consider(node, rect) {
    // In the gap between cards, use the nearest edge of either neighbor.
    const px = clamp(x, rect.left, rect.right), py = clamp(y, rect.top, rect.bottom);
    const d = Math.hypot(x - px, y - py);
    if (d < best) {
      best = d;
      anchor = {node, id: node.dataset.versionId, x: px, y: py,
        fx: (px - rect.left) / rect.width, fy: (py - rect.top) / rect.height};
    }
  }
  const target = document.elementFromPoint(x, y);
  const hit = target?.closest(".lg-version");
  if (hit && root.contains(hit)) {
    consider(hit, hit.getBoundingClientRect());
    if (root.dataset.density === "0") {
      const input = hit.querySelector(".lg-version-media[data-kind=in] .lg-media-strip");
      anchor.keepInput = input && Math.abs(input.scrollLeft) < .5;
    }
    let tile = target.closest(".lg-tile");
    // The midpoint commonly lands inside the four-pixel gutter. Anchor
    // that gesture to the nearest photo edge rather than the entire card.
    if (!tile && target.closest(".lg-photos")) {
      let nearest = Infinity;
      for (const candidate of hit.querySelectorAll(".lg-tile")) {
        const rect = candidate.getBoundingClientRect();
        const distance = Math.hypot(x - clamp(x, rect.left, rect.right), y - clamp(y, rect.top, rect.bottom));
        if (distance < nearest) {
          nearest = distance;
          tile = candidate;
        }
      }
    }
    if (tile) {
      const rect = tile.getBoundingClientRect();
      anchor.x = clamp(x, rect.left, rect.right);
      anchor.y = clamp(y, rect.top, rect.bottom);
      anchor.tile = Array.prototype.indexOf.call(hit.querySelectorAll(".lg-tile"), tile);
      anchor.tx = clamp((x - rect.left) / rect.width, 0, 1);
      anchor.ty = clamp((y - rect.top) / rect.height, 0, 1);
    }
    return anchor;
  }
  for (const group of root.querySelectorAll(".lg-history, .lg-project-expansion[data-expanded=true] .lg-version-rail")) {
    const bounds = group.getBoundingClientRect();
    if (bounds.top >= innerHeight) break;
    if (bounds.bottom <= top) continue;
    const horizontal = root.dataset.density === "0" && group.classList.contains("lg-version-rail");
    const cards = group.children;
    let first = 0, end = cards.length;
    while (first < end) {
      const mid = (first + end) >>> 1;
      const rect = cards[mid].getBoundingClientRect();
      if (horizontal ? rect.right <= bounds.left : rect.bottom <= top) first = mid + 1;
      else end = mid;
    }
    for (let i = first; i < cards.length; i++) {
      const node = cards[i];
      const rect = node.getBoundingClientRect();
      if (rect.top >= innerHeight || rect.left >= bounds.right) break;
      if (node.hasAttribute("data-version-id") && rect.bottom > top && rect.width && rect.height) consider(node, rect);
    }
  }
  return anchor;
}

function align(root, anchor, scale) {
  const node = root.querySelector('[data-version-id="' + CSS.escape(anchor.id) + '"]');
  if (!node) return;
  const rect = node.getBoundingClientRect();
  // Window scroll and client rects use viewport pixels. Horizontal scroll
  // inside a version rail and transforms use the app's zoomed CSS pixels.
  const rail = node.closest(".lg-version-rail");
  if (rail && rail.scrollWidth > rail.clientWidth) {
    rail.scrollLeft += (rect.left + anchor.fx * rect.width - anchor.x) / scale;
  }
  const dy = alignProjectTile(node, anchor, scale) - Math.max(contentTop(root), anchor.y);
  window.scrollBy({top: dy, behavior: "instant"});
}

export function useProjectPinch(gallery, committed, layout) {
  const [density, setDensity] = useState(() => {
    if (!desktopAlbum) return readProjectDensity();
    try {
      const saved = localStorage.getItem("localai.desktop.projectDensity");
      if (saved && /^[0-3]$/.test(saved)) return Number(saved);
    } catch { /* Storage may be unavailable. */ }
    return 1;
  });
  const resize = useCallback((level, x, y) => {
    if (density === level || !committed || !stops.includes(level)) return;
    const root = gallery.current;
    const top = contentTop(root);
    const rect = root.getBoundingClientRect();
    const anchor = anchorAt(root, x ?? rect.left + rect.width / 2, y ?? (top + innerHeight) / 2, top);
    const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    flushSync(() => setDensity(level));
    if (anchor) align(root, anchor, scale);
    if (desktopAlbum) {
      try { localStorage.setItem("localai.desktop.projectDensity", String(level)); } catch { /* Session only. */ }
    } else saveProjectDensity(level);
  }, [density, committed, gallery]);
  useAlbumWheel(gallery, (step, x, y) => resize(clamp(density + step, 0, 3), x, y), committed);
  const currentDensity = useEffectEvent(() => density);

  useEffect(() => {
    if (!committed) return;
    const root = gallery.current;
    let pinch, handoff, locked = false, blockUntil = 0;
    function removePreview() {
      if (!handoff) return;
      cancelAnimationFrame(handoff.frame);
      handoff.preview.clear();
      handoff = null;
    }
    function cancel() {
      removePreview();
      if (!pinch) return;
      // The workspace can hide a mounted gallery during the snap. Match the
      // saved stop even when that interrupts the final anchor adjustment.
      if (!desktopAlbum && pinch.released != null) setDensity(stops[Math.round(pinch.value)]);
      pinch.listeners.abort();
      cancelAnimationFrame(pinch.frame);
      pinch.preview?.clear();
      pinch = null;
      blockUntil = performance.now() + 400;
    }
    function commit() {
      if (root.closest("[hidden],[inert]") || !root.contains(pinch.anchor.node)) return cancel();
      const {anchor, scale, value, finger, preview, base, reduced} = pinch;
      const target = Math.round(value);
      preview?.paint(target, finger);
      pinch.preview = null;
      pinch.released = null;
      cancel();
      flushSync(() => setDensity(stops[target]));
      align(root, {...anchor, y: finger}, scale);
      // Keep the fixed snapshot through the first paint of the new density.
      if (preview) {
        handoff = {preview, frame: requestAnimationFrame(() => {
          if (!desktopAlbum && !reduced && target !== base) {
            preview.fade(() => { if (handoff?.preview === preview) removePreview(); });
          } else handoff.frame = requestAnimationFrame(removePreview);
        })};
      }
    }
    function draw(now) {
      const p = pinch;
      p.frame = null;
      if (!root.contains(p.anchor.node) || root.closest("[hidden],[inert]")) return cancel();
      const value = projectPinchFrame(p, now);
      p.shown = value;
      p.last = Math.max(now, p.last);
      const released = p.released != null;
      if (released && value === Math.round(p.value)) return commit();
      if (released || (!p.reduced && value !== p.value)) p.frame = requestAnimationFrame(draw);
      if (!p.preview && value === p.base) return;
      p.preview ??= projectPreview(root, p.anchor, p.scale, p.top, stops);
      p.preview.paint(value, p.finger);
    }
    function end(event) {
      if (!pinch || pinch.released != null || event.touches.length >= 2) return;
      pinch.listeners.abort();
      // Exiting during the short snap animation must keep the released stop.
      const target = Math.round(pinch.value);
      if (!desktopAlbum && target !== pinch.base) saveProjectDensity(stops[target]);
      const settled = pinch.duration ? pinch.shown === target : Math.abs(pinch.value - target) < .01;
      if (pinch.reduced || settled) return commit();
      pinch.released = performance.now();
      pinch.frame ??= requestAnimationFrame(draw);
    }
    function move(event) {
      if (!pinch || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      const [a, b] = event.touches;
      const span = distance(a, b);
      // Holding still earns no time credit for a subsequent fast movement.
      if (pinch.frame == null) pinch.last = performance.now();
      pinch.value = pinch.densityAt(span);
      const delta = (a.clientY + b.clientY) / 2 - pinch.midpoint;
      const limit = (innerHeight - pinch.top) * .3;
      pinch.finger = clamp(pinch.anchor.y + clamp(delta, -limit, limit), pinch.top, innerHeight);
      pinch.frame ??= requestAnimationFrame(draw);
    }
    function inGallery(target) {
      return (root.contains(target) || target.contains(root)) &&
        !target.closest('dialog,[role="menu"],[role="dialog"],.lg-editor,.lg-project-list,input,textarea,select');
    }
    function unlock(event) {
      if (!event.touches.length) locked = false;
    }
    function start(event) {
      removePreview();
      // The original target may have detached before its last touchend.
      if (event.touches.length === 1) locked = false;
      if (locked) {
        if (event.cancelable && inGallery(event.target)) event.preventDefault();
        if (event.touches.length > 2) cancel();
        return;
      }
      if (pinch?.released != null) commit();
      else cancel();
      if (event.touches.length === 1) blockUntil = 0;
      if (event.touches.length !== 2 || root.closest("[hidden],[inert]")) return;
      const [a, b] = event.touches;
      if (!inGallery(a.target) || !inGallery(b.target)) return;
      const top = contentTop(root);
      const midpoint = (a.clientY + b.clientY) / 2;
      const anchor = anchorAt(root, (a.clientX + b.clientX) / 2, midpoint, top);
      if (!anchor) return;
      if (event.cancelable) event.preventDefault();
      const listeners = new AbortController();
      const level = stops.indexOf(currentDensity());
      locked = true;
      pinch = {anchor, listeners, value: level, base: level, shown: level, last: performance.now(),
        duration: readPinchDuration(), densityAt: projectGesture(level, distance(a, b), stops), top, midpoint, finger: anchor.y,
        reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
        scale: parseFloat(getComputedStyle(document.documentElement).zoom) || 1};
      // A live update can detach the original touch target during a pinch.
      for (const target of new Set([a.target, b.target])) {
        target.addEventListener("touchmove", move, {signal: listeners.signal, passive: false});
        target.addEventListener("touchend", end, {signal: listeners.signal});
        target.addEventListener("touchcancel", cancel, {signal: listeners.signal});
      }
    }
    function click(event) {
      if (event.detail && (pinch || performance.now() < blockUntil) && inGallery(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    document.addEventListener("touchstart", start, {capture: true, passive: false});
    // Keep listening after the snap. A replacement finger must not open
    // the next interval while any contact from this gesture is still down.
    document.addEventListener("touchend", unlock, true);
    document.addEventListener("touchcancel", unlock, true);
    root.addEventListener("click", click, true);
    window.addEventListener("resize", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      cancel();
      document.removeEventListener("touchstart", start, true);
      document.removeEventListener("touchend", unlock, true);
      document.removeEventListener("touchcancel", unlock, true);
      root.removeEventListener("click", click, true);
      window.removeEventListener("resize", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, [gallery, committed, layout]);
  return [density, resize];
}
