import {useEffect, useEffectEvent, useLayoutEffect, useRef, useSyncExternalStore} from "react";
import {api, withRequestTimeout} from "./api.js";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import {albumItemKey, joinAlbumPages} from "./albumGroups";
import {photoKey} from "./albumMemory";
import {createAlbumIndex} from "./albumIndex";

async function readIndex(revision, signal) {
  await afterWorkspaceSwipe(signal);
  const path = "/api/library/index" + (revision ? "?revision=" + encodeURIComponent(revision) : "");
  const page = await withRequestTimeout(inner => api(path, {signal: inner}), 30000, "等待图库响应超时。", signal);
  await afterWorkspaceSwipe(signal);
  return page;
}

export function useLibraryIndex(committed, live, removedPhoto) {
  const local = useRef(null);
  const ref = live?.indexRef ?? local;
  if (!ref.current) ref.current = createAlbumIndex(readIndex);
  const store = ref.current;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const enabled = committed && live?.enabled !== false;
  const {revision, removed} = live ?? {};
  useLayoutEffect(() => store.remove(removed, removedPhoto), [store, removed, removedPhoto]);
  useEffect(() => {
    if (!enabled || state.paged) return;
    // If the status changed while a read was in flight, check the newest
    // token once after it settles. UI-only changes never invalidate a read.
    if (!state.error) void store.load(revision);
    else if (state.items) {
      const timer = setTimeout(() => store.load(revision), 5000);
      return () => clearTimeout(timer);
    }
  }, [store, state, enabled, revision, removed, removedPhoto]);
  return {...state, retry: () => store.load(revision)};
}

// Only used with older hosts that have no index endpoint.
export async function readLibraryPages({kind, project, sort, before, saved, loadedCount}, signal) {
  const query = new URLSearchParams({kind: kind === "grouped" ? "all" : kind, limit: "144", sort});
  if (kind !== "input") {
    query.set("pending", "1");
    query.set("queued", "1");
  }
  if (kind === "grouped") query.set("grouped", "1");
  if (project) query.set("project", project);
  const items = [];
  do {
    if (before) query.set("before", before);
    const page = await withRequestTimeout(inner => api(`/api/library?${query}`, {signal: inner}),
      15000, "等待图库响应超时。", signal);
    if (kind === "grouped" && !page.grouped) throw new Error("请更新电脑上的工作台以使用输入图分组。");
    const legacy = !page.sort;
    if (page.sort !== sort && !(legacy && (sort === "desc" || sort === "latest"))) {
      throw new Error("请更新电脑上的工作台以使用此排序方式。");
    }
    items.push(...page.items);
    // Only request metadata up to the saved neighborhood or visible prefix.
    const restore = saved?.anchor && Number.isSafeInteger(saved.index) && items.length <= saved.index + 144 &&
      !page.items.some(item => photoKey(item) === saved.anchor);
    if (!page.next || page.next === before || (!restore && (!loadedCount || items.length >= loadedCount()))) {
      return {items, next: page.next === before ? null : page.next, legacy};
    }
    before = page.next;
  } while (!signal.aborted);
  throw signal.reason;
}

export default function useLibraryReturn(enabled, setTimeline,
  {kind, project, sort, items, request, removed, groupRefresh, removedPhoto}) {
  // A local deletion may also affect older pages, outside the refreshed batch.
  useEffect(() => {
    if (!removed) return;
    setTimeline(current => {
      if (!removed.version && current.project === removed.project) {
        return {...current, project: "", items: [], next: null, error: "",
          request: {before: null}};
      }
      const kept = current.items.filter(item => item.project !== removed.project ||
        (removed.version && item.version !== removed.version));
      return kept.length === current.items.length ? current : {...current, items: kept};
    });
  }, [removed, setTimeline]);

  const snapshot = useEffectEvent(() => ({items, request}));
  useEffect(() => {
    if (!enabled) return;
    const initial = snapshot();
    if (initial.request && !initial.request.before) return;
    const controller = new AbortController();
    // A changed group can jump from beyond the cursor into page one.
    // Revalidate the loaded prefix together, without splicing an old tail
    // behind a new first page. In ascending order new photos arrive at the end.
    const refreshPrefix = kind === "grouped" || sort === "asc" ||
      initial.items.slice(144).some(item => item.running || item.pending);
    function loadedCount() {
      const {items, request} = snapshot();
      return items.length + (request?.before ? 144 : 0);
    }
    readLibraryPages({kind, project, sort, loadedCount: refreshPrefix ? loadedCount : null}, controller.signal).then(async page => {
      await afterWorkspaceSwipe(controller.signal);
      if (controller.signal.aborted) return;
      const keys = refreshPrefix ? null : new Set(page.items.map(albumItemKey));
      setTimeline(current => {
        if (current.kind !== kind || current.project !== project || current.sorts[kind] !== sort) return current;
        // A concurrent deletion may already have removed a tile locally.
        // The grouped request also restores its neighbours' order and inputs.
        if (kind !== "grouped" && current.items !== initial.items) return current;
        if (refreshPrefix) return {...current, ...page, request: null, error: ""};
        // Preserve older loaded pages and their cursor only across a known
        // overlap. With disjoint pages the server's cursor avoids a gap.
        const overlap = page.next ? current.items.findLastIndex(item => keys.has(albumItemKey(item))) : -1;
        if (overlap < 0 || overlap === current.items.length - 1) {
          return {...current, items: page.items, next: page.next, request: null, error: ""};
        }
        const tail = current.items.slice(overlap + 1);
        return {...current, items: joinAlbumPages(page.items, tail, false, current.next)};
      });
    }).catch(() => { /* Keep the existing page available while offline. */ });
    return () => controller.abort();
  }, [enabled, kind, project, sort, groupRefresh, removedPhoto, removed, setTimeline]);
}
