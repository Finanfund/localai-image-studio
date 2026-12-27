import {nativeUrls, phonePreview, previewThumb, projectPreview} from "./projectPreview.js";
import {useEffect, useEffectEvent, useMemo, useRef, useState} from "react";
import MediaPreview from "./MediaPreview";
import WebCompare from "./WebCompare";
import {inputTrace, outputReview, resolvePrimary} from "./primaryImage";
import TraceGallery from "./TraceGallery";
import {InputSettings} from "./PreviewInput";
import {previewSource, previewThumbnails} from "./previewSource";
import {revealPreview} from "./previewFollow";
import {previewMetadata} from "./previewMetadata";
import {branchEnabled, branchReply} from "./previewBranch.js";

let nextRequest = 0;

function localPath(value) {
  if (!value) return "";
  try {
    const url = new URL(value, window.location.href);
    return url.origin === window.location.origin && !url.search && !url.hash ? url.pathname : "";
  } catch {
    return "";
  }
}

function presentable(item) {
  if (item?.kind === "phone") return !!phonePreview(item);
  if (item?.kind === "cloud") {
    const base = `/api/cloud/${item.id}`;
    return typeof item.id === "string" && /^[a-f0-9]{32}$/.test(item.id) && item.url === base + "/image" && item.thumb === base + "/thumb"
      && (!item.downloadUrl || item.downloadUrl === item.url);
  }
  if (item?.archived === true) return /^\/api\/recycle-bin\/[a-f0-9]{32}\/media\/\d+\/image$/.test(localPath(item.url));
  return Boolean(projectPreview(item) || localPath(item?.heicUrl));
}

// Send only the opaque ID for local images. Their names and paths are
// unnecessary because the native viewer never offers a download.
function photoEntry(item) {
  if (item.kind === "phone") {
    if (!phonePreview(item)) throw new Error("手机照片地址无效。");
    return {phoneId: item.id, metadata: previewMetadata(item).slice(0, 96)};
  }
  if (!presentable(item)) throw new Error("云端照片地址无效。");
  return {cloudId: item.id, metadata: previewMetadata(item), name: item.name?.slice(0, 240)};
}

function removable(item, canDelete) {
  return item?.kind !== "cloud" && item?.kind !== "phone" && !!canDelete?.(item);
}

function nativeSource(item, thumbnails) {
  const rect = previewSource(item, null, thumbnails);
  if (!rect || !innerWidth || !innerHeight) return null;
  return {left: rect.left / innerWidth, top: rect.top / innerHeight,
    width: rect.width / innerWidth, height: rect.height / innerHeight, cover: rect.cover};
}

function previewGeneration(generation) {
  if (!generation?.onGenerate) return null;
  const {busy, pendingState, changed, modelUnavailable, inputHint, statusText} = generation;
  const blocked = modelUnavailable ? "请选择模型" : inputHint;
  const stopping = pendingState === "stopping";
  const waiting = pendingState && !changed;
  const label = busy ? "提交中…" : stopping ? "停止中…" : waiting ?
    (pendingState === "queued" ? "排队中" : "生成中") : pendingState || generation.queuePaused ? "加入队列" : "生成图片";
  return {enabled: !(busy || blocked || stopping || waiting), label, status: blocked || statusText || "按当前设置生成"};
}

function NativePreview({bridge, items, index, animate, quality, filmstrip, filmstripLayout, compareLayout, referenceGray, haptics, compareHaptics, longPressCompare, showPreviewArrows, onFallback, onClose, flags, onAction, settingsIndex, generation, canDelete, onConfirmDelete, picker, snapshots, branches, scrollLongText}) {
  const fallback = useEffectEvent(onFallback);
  const close = useEffectEvent(onClose);
  const act = useEffectEvent(onAction);
  const confirmDelete = useEffectEvent(async (i, item) => {
    if (!item || item !== items[i] || settingsIndex != null || !removable(item, canDelete) || !onConfirmDelete) {
      throw new Error("图片已变化，请重新打开预览。");
    }
    if (!await onConfirmDelete(i)) throw new Error("删除结果还未确认，请返回图库核对。");
  });
  const initialState = useEffectEvent(() => ({flags, generation, referenceGray}));
  const session = useRef(null);
  const viewer = useRef(null);
  const [opened, setOpened] = useState(null);
  const [displayed, setDisplayed] = useState(null);
  const picking = Boolean(picker);
  const {multiple, ranks} = picker ?? {};
  const deletable = displayed != null && displayed.item === items[displayed.index] && removable(displayed.item, canDelete);
  const generationState = JSON.stringify(generation);
  const sendGeneration = useEffectEvent(() => {
    if (session.current) bridge.postMessage(JSON.stringify({action: "generation", id: session.current, generation}));
  });

  useEffect(() => () => viewer.current?.dispose(), []);
  useEffect(() => {
    if (viewer.current?.applyDeletion(items, index)) return;
    viewer.current?.dispose();
    const id = String(++nextRequest);
    session.current = id;
    const pending = window.setTimeout(() => fallback(index), 1800);
    const cache = new Map();
    let album = items, deleting = null, currentIndex = index;
    let displayedIndex = null;
    // The filmstrip can move several images before the full decoder reports
    // "displayed". Let native Back and pull resolve those targets immediately.
    function sendSources(follow) {
      if (session.current !== id) return;
      const thumbnails = previewThumbnails();
      const sources = [];
      album.forEach((item, i) => {
        // Camera items have unique unversioned thumbnails. Skip geometry
        // helpers for the thousands of photos outside the mounted grid.
        if ((item.kind === "cloud" || item.kind === "phone") && !thumbnails.has(item.thumb)) return;
        const source = nativeSource(item, thumbnails);
        if (source) sources.push({index: i, source});
      });
      bridge.postMessage(JSON.stringify({action: "sources", id, sources,
        follow: Number.isInteger(follow) ? follow : undefined}));
    }
    let request;
    async function remove(target) {
      if (deleting != null) return;
      deleting = target;
      try {
        await confirmDelete(target, album[target]);
        // The committed React album supplies the actual survivors and next index.
      } catch (error) {
        if (session.current !== id || deleting !== target) return;
        deleting = null;
        bridge.postMessage(JSON.stringify({action: "deleteFailed", id, target,
          error: String(error?.message || "删除失败，请重试。").slice(0, 512)}));
      }
    }
    async function prepare(current) {
      request?.abort();
      const item = album[current];
      if (!outputReview(item)) return;
      const controller = request = new AbortController();
      let asset;
      try {
        asset = await resolvePrimary(item, controller.signal, cache);
      } catch { /* Unavailable comparisons must not interrupt the output preview. */ }
      if (controller.signal.aborted) return;
      const urls = asset ? nativeUrls(asset, quality) : [];
      bridge.postMessage(JSON.stringify({action: "primary", id, index: current, urls}));
    }
    function receive(event) {
      let reply;
      try { reply = JSON.parse(event.data); }
      catch { return; }
      if (reply.id !== id) return;
      window.clearTimeout(pending);
      // Large albums open asynchronously. Refresh with the latest job state once attached.
      if (reply.type === "opened") {
        setOpened(id);
        sendGeneration();
        sendSources();
        window.addEventListener("resize", sendSources);
      }
      if (reply.type === "follow" && album[reply.index]) {
        const item = album[reply.index];
        if (revealPreview(item)) sendSources(reply.index);
        else bridge.postMessage(JSON.stringify({action: "source", id, index: reply.index,
          source: nativeSource(item), follow: reply.index}));
      }
      if (reply.type === "generate") void act(reply.type, reply.index).finally(() => {
        if (session.current === id) sendGeneration();
      });
      if (reply.type === "displayed") {
        if (reply.index !== currentIndex) act("cancelSnapshot", currentIndex);
        currentIndex = reply.index;
        displayedIndex = reply.index;
        setDisplayed({id, index: reply.index, item: album[reply.index]});
        bridge.postMessage(JSON.stringify({action: "source", id, index: reply.index,
          source: nativeSource(album[reply.index])}));
        void prepare(reply.index);
      }
      if (!picking && reply.type === "confirmDelete") void remove(reply.index);
      if (branches && reply.type === "branch" && session.current === id) {
        const item = branchReply(reply.index, displayedIndex, album, deleting);
        if (item) act("branch", reply.index, id, item);
      }
      if (reply.type === "snapshot" && reply.index === currentIndex && deleting == null) act("snapshot", reply.index, id);
      if (["toggleReference", "referenceSettings", "togglePick", "addPicked", "trace"].includes(reply.type)) act(reply.type, reply.index, id);
      if (reply.type === "closed") close(currentIndex);
      if (reply.type === "fallback") fallback(album[reply.index] ? reply.index : 0);
    }

    bridge.addEventListener("message", receive);
    try {
      const {flags: states, generation, referenceGray} = initialState();
      const payload = JSON.stringify({action: "open", id, index, picking, animate, filmstrip, filmstripLayout, compareLayout, referenceGray, hapticLevel: haptics, compareHaptics, longPressCompare, showPreviewArrows, scrollLongText, generation,
        source: nativeSource(items[index]), items: items.map((item, i) => item.kind === "cloud" || item.kind === "phone" ? photoEntry(item) : ({
        ...states[i],
        tool: inputTrace(item) ? "trace" : outputReview(item) ? "compare" : undefined,
        snapshot: snapshots && !item.archived && !!outputReview(item) || undefined,
        branch: branches && branchEnabled(item) || undefined,
        archivePrimary: item.archived && item.primaryUrl ? localPath(item.primaryUrl) : undefined,
        metadata: previewMetadata(item),
        name: item.name,
        downloadUrl: item.archived ? "" : localPath(item.downloadUrl || item.url),
        // The native pager also uses thumbnails when the strip is hidden.
        thumb: localPath(previewThumb(item)),
        urls: presentable(item) ? nativeUrls(item, quality).map(localPath).filter(Boolean) : [],
      }))});
      // NativePreviewBridge silently drops larger messages. JS and Java
      // String.length both count UTF-16 code units.
      if (payload.length > 2 * 1024 * 1024) throw new RangeError("预览列表超出原生接口限制。");
      bridge.postMessage(payload);
    } catch {
      window.clearTimeout(pending);
      fallback(index);
    }
    viewer.current = {
      applyDeletion(next, selected) {
        // A trace deletion removes outputs elsewhere in the album. Keep the
        // displayed input and its transform while remapping the filmstrip.
        const retain = deleting == null && album[currentIndex] === next[selected] && !!inputTrace(next[selected]);
        if (next.length >= album.length || (!retain && !album[deleting])) return false;
        // Map by position, not URL. References can share an asset, while one
        // recycled output can occur more than once in the same album.
        const keep = [];
        album.forEach((item, i) => {
          if (i !== deleting && item === next[keep.length]) keep.push(i);
        });
        if (keep.length !== next.length || (retain && keep[selected] !== currentIndex)) return false;
        request?.abort();
        album = next;
        displayedIndex = null;
        setDisplayed(null);
        bridge.postMessage(JSON.stringify({action: retain ? "retained" : "deleted", id, target: deleting ?? currentIndex, index: selected, keep,
          source: nativeSource(next[selected])}));
        sendSources();
        currentIndex = selected;
        deleting = null;
        return true;
      },
      dispose() {
        window.removeEventListener("resize", sendSources);
        viewer.current = null;
        session.current = null;
        request?.abort();
        window.clearTimeout(pending);
        bridge.removeEventListener("message", receive);
        bridge.postMessage(JSON.stringify({action: "close", id}));
      },
    };
  }, [bridge, items, index, picking, animate, quality, filmstrip, filmstripLayout, compareLayout, haptics, compareHaptics, longPressCompare, showPreviewArrows, snapshots, branches, scrollLongText]);
  // Metadata changes must not re-open the viewer or reset its pan and zoom.
  useEffect(() => {
    if (opened && opened === session.current && flags.length) bridge.postMessage(JSON.stringify({
      action: "references", id: opened, referenceGray, items: flags.filter(Boolean),
    }));
  }, [bridge, opened, flags, referenceGray]);
  useEffect(() => { sendGeneration(); }, [bridge, generationState]);
  useEffect(() => {
    if (!displayed || displayed.id !== session.current || displayed.item !== items[displayed.index]) return;
    const {id, index, item} = displayed;
    bridge.postMessage(JSON.stringify(picking ? {
      action: "picker", id, index, multiple, count: ranks.size, rank: ranks.get(item.url) ?? 0,
    } : {action: "deleteAllowed", id, index, allowed: deletable}));
  }, [bridge, displayed, deletable, items, picking, multiple, ranks]);
  useEffect(() => {
    const id = session.current;
    const index = settingsIndex;
    if (index == null || !id) return;
    const show = visible => bridge.postMessage(JSON.stringify({action: "settingsVisible", id, index, visible}));
    show(true);
    return () => {if (session.current === id) show(false);};
  }, [bridge, settingsIndex]);
  return null;
}

export default function AndroidMediaPreview({items, index, quality, animate, onIndex, onClose, onTracePruned, onSnapshot, onBranch, scrollLongText = document.documentElement.dataset.scrollLongText !== "false", suspended, controls, picker, filmstrip, filmstripLayout, compareLayout, referenceGray = 85, haptics,
  canDelete, onDelete, onConfirmDelete, deletingIndex, compareHaptics = 0, longPressCompare = false, showPreviewArrows = false}) {
  const [useBrowser, setUseBrowser] = useState(false);
  const [settingsIndex, setSettingsIndex] = useState(null);
  const [trace, setTrace] = useState(null);
  const bridge = window.localaiNativePreview;
  const submitting = useRef(false);
  const opening = useRef(null);
  const snapshots = Boolean(onSnapshot);
  const branches = Boolean(onBranch && !picker);
  const branched = useRef(false);
  useEffect(() => () => opening.current?.abort(), [items, index, deletingIndex, useBrowser]);
  const generation = previewGeneration(controls?.generation);
  const {excluded, primaryId, document: draft} = controls ?? {};
  const flags = useMemo(() => excluded ? items.map(({referenceId}, i) => referenceId ? {
    index: i, reference: true, enabled: !excluded.has(referenceId), primary: referenceId === primaryId,
  } : null) : [], [items, excluded, primaryId]);
  const input = i => {
    const id = items[i]?.referenceId;
    return id && draft?.groups.flatMap(group => group.items).find(item => item.id === id);
  };
  async function onAction(type, i, sessionId, displayedItem) {
    if (type === "cancelSnapshot") {opening.current?.abort(); return;}
    if (!Number.isInteger(i) || !items[i] || trace || settingsIndex != null || deletingIndex != null) return;
    if (type === "branch") {
      if (!branches || suspended || branched.current || displayedItem !== items[i] || !branchEnabled(displayedItem)
          || opening.current && !opening.current.signal.aborted) return;
      branched.current = true;
      onBranch(displayedItem, i);
      return;
    }
    if (type === "snapshot") {
      const path = outputReview(items[i]);
      if (!onSnapshot || items[i].archived || !path || opening.current && !opening.current.signal.aborted) return;
      const request = opening.current = new AbortController();
      // Native filmstrip navigation is independent of the initial React index.
      const [, , , project, , version] = path.split("/");
      try { await onSnapshot(project, version, i, request.signal, sessionId ? {bridge, id: sessionId, index: i} : null); }
      finally { if (opening.current === request) opening.current = null; }
      return;
    }
    if (type === "trace") {
      const source = inputTrace(items[i]);
      if (source) setTrace({index: i, source, album: items,
        nativeSession: sessionId ? {bridge, id: sessionId, index: i} : null});
      return;
    }
    if (picker) return picker.onAction(type, i);
    const ref = input(i);
    if (!ref) return;
    if (type === "toggleReference") controls.onToggle(ref.id);
    else if (type === "referenceSettings") setSettingsIndex(i);
    else if (type === "generate" && generation?.enabled && !submitting.current) {
      submitting.current = true;
      try { await controls.generation.onGenerate(); }
      finally { submitting.current = false; }
    }
  }
  function closeTrace(deletedUrls) {
    setTrace(current => current === trace ? null : current);
    if (trace.album !== items || !deletedUrls?.size || !onTracePruned) return;
    let selected = -1;
    const survivors = [];
    items.forEach((item, i) => {
      if (deletedUrls.has(item.url)) return;
      if (i === trace.index) selected = survivors.length;
      survivors.push(item);
    });
    if (selected >= 0 && survivors.length < items.length) onTracePruned(items, survivors, selected);
  }
  const editing = input(settingsIndex);
  const native = bridge?.addEventListener && !useBrowser && items.length <= 4096 && presentable(items[index]);
  return <>
    {native ? <NativePreview {...{bridge, items, index, picker, animate, quality, filmstrip, filmstripLayout, compareLayout, referenceGray, haptics, compareHaptics, longPressCompare, showPreviewArrows, onClose, flags, onAction, generation}}
      snapshots={snapshots} branches={branches} scrollLongText={scrollLongText} settingsIndex={settingsIndex} canDelete={onConfirmDelete && canDelete} onConfirmDelete={onConfirmDelete} onFallback={(next) => {
      setUseBrowser(true);
      if (next !== index) onIndex(next);
    }}/> : <>
      <MediaPreview {...{items, index, picker, animate, filmstrip, filmstripLayout, haptics, quality, longPressCompare, showPreviewArrows, onClose, onAction, generation, suspended}} references={flags}
        traceable={Boolean(inputTrace(items[index]))}
        snapshot={snapshots && !items[index].archived && !!outputReview(items[index])}
        branch={branches && deletingIndex == null && branchEnabled(items[index])}
        onDelete={onDelete && removable(items[index], canDelete) ? () => onDelete(index) : undefined} onIndex={(next) => {
        if (trace || settingsIndex != null || deletingIndex != null) return;
        setUseBrowser(true);
        onIndex(next);
      }}/>
      <WebCompare item={items[index]} quality={quality} compareLayout={compareLayout} arrows={showPreviewArrows && items.length > 1} longPressCompare={longPressCompare} compareHaptics={compareHaptics}/>
    </>}
    {trace && <TraceGallery source={trace.source} nativeSession={trace.nativeSession} readOnly={Boolean(picker || items[trace.index]?.archived)}
      viewer={{quality, filmstrip, filmstripLayout, compareLayout, haptics, animate, referenceGray, compareHaptics, longPressCompare, showPreviewArrows, scrollLongText}}
      onClose={closeTrace}/>}
    {editing && <InputSettings item={editing} controls={{...controls,
      onEdit: (item, mode) => controls.onEdit(item, mode, () => setSettingsIndex(null))}}
      onClose={() => setSettingsIndex(null)}/>}
  </>;
}
