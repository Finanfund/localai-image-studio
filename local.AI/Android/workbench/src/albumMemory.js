import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {firstTile} from "./albumLayout";
import {groupedInputKey} from "./albumGroups";

// Retain identifiers only. Never store photos, URLs with query strings, or a
// pending multi-selection that could accidentally be submitted next time.
const key = scope => "local.AI.album.v1:" + scope;
export function readAlbum(scope) {
  try {
    const saved = JSON.parse(localStorage.getItem(key(scope)));
    if (saved && typeof saved === "object") return saved;
  } catch { /* Storage is optional. */ }
  return {};
}

export function rememberAlbum(scope, data) {
  try {
    const value = JSON.stringify(data);
    if (localStorage.getItem(key(scope)) !== value) localStorage.setItem(key(scope), value);
  } catch { /* Keep browsing if private storage is unavailable. */ }
}

export const photoKey = item => groupedInputKey(item) || item.referenceId || item.assetId || (item.version + ":" + item.index);

export function useAlbumPosition(scope, scrollRef, items, layout, refresh) {
  const [initial] = useState(() => scope && readAlbum(scope));
  const restored = useRef(!initial?.anchor);
  const current = useRef(null);
  useLayoutEffect(() => {
    if (!scope || !layout.tiles.length) return;
    const root = scrollRef.current;
    if (!root || root.closest("dialog:not([open]), dialog.is-closing")) return;
    if (!restored.current) {
      const found = items.findIndex(item => photoKey(item) === initial.anchor);
      const slot = found >= 0 ? found : Math.min(layout.tiles.length - 1, initial.index);
      const tile = layout.tiles[slot];
      if (tile) {
        root.scrollTop = tile.top + tile.height * (initial.offset || 0);
        refresh();
      }
      restored.current = true;
    }
    current.current = {items, tiles: layout.tiles, top: root.scrollTop};
  }, [scope, scrollRef, items, layout, initial]);

  useEffect(() => {
    if (!scope) return;
    const root = scrollRef.current;
    const dialog = root.closest("dialog");
    function track() {
      // Closing a dialog restores focus and can reset scrollTop to zero before
      // React unmounts it. Keep the last position seen while it was open.
      if (dialog && (!dialog.open || dialog.classList.contains("is-closing"))) return;
      if (current.current) current.current.top = root.scrollTop;
    }
    function save() {
      const snapshot = current.current;
      if (!snapshot) return;
      const {items, tiles, top} = snapshot;
      const index = Math.min(tiles.length - 1, firstTile(tiles, top));
      const tile = tiles[index];
      const anchor = top > 1 ? photoKey(items[index]) : null;
      rememberAlbum(scope, {anchor, index, offset: (top - tile.top) / tile.height});
    }
    function background() { if (document.hidden) save(); }
    root.addEventListener("scroll", track, {passive: true});
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", background);
    return () => {
      save();
      root.removeEventListener("scroll", track);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", background);
    };
  }, [scope, scrollRef]);
}
