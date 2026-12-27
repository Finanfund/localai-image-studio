import {createContext, useContext, useEffect, useLayoutEffect, useRef, useState} from "react";
import {ChevronLeft, Images} from "lucide-react";
import {usePreviewPage} from "./usePreviewPage";
import {api, withRequestTimeout} from "./api";
import {cancelSheet, closeSheet} from "./workspaceNavigation";
import AlbumGrid from "./AlbumGrid";
import FastScroll from "./FastScroll";
import AndroidMediaPreview from "./AndroidMediaPreview";
import DeletePhoto, {archivedPhoto} from "./DeletePhoto";
import "./traceGallery.css";

export const TraceDeletion = createContext(null);

export default function TraceGallery({source, viewer, onClose, readOnly, nativeSession}) {
  const modal = useRef(null);
  const scroll = useRef(null);
  const deletedUrls = useRef(new Set());
  const remove = useContext(TraceDeletion);
  const [preview, setPreview] = useState(null);
  const [items, setItems] = useState(source.archive ?? []);
  const [loading, setLoading] = useState(!source.archive);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const returnToPhoto = usePreviewPage(nativeSession, "traceReady",
    () => returnToPhoto.current?.(), () => modal.current?.close());
  useLayoutEffect(() => {
    const dialog = modal.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  function requestReturn(event) {
    if (!returnToPhoto.current) {
      if (event.type === "cancel") cancelSheet(event);
      else closeSheet(modal.current);
      return;
    }
    event.preventDefault();
    modal.current.inert = true;
    returnToPhoto.current();
  }
  useEffect(() => {
    if (source.archive) return;
    const controller = new AbortController();
    async function load() {
      const query = new URLSearchParams({kind: "output", sourceProject: source.project,
        primaryAsset: source.assetId, traceAll: "1", limit: "144", sort: "desc"});
      setError("");
      setLoading(true);
      const photos = new Map();
      try {
        for (;;) {
          const page = await withRequestTimeout(signal => api("/api/library?" + query, {signal}),
            30000, "读取生成记录超时。", controller.signal);
          // Old servers ignore unknown filters. Never show an unfiltered library.
          if (page.sourceProject !== source.project || page.primaryAsset !== source.assetId) {
            throw new Error("请更新电脑上的工作台后使用溯源。");
          }
          for (const photo of page.items) if (photo.kind === "output") photos.set(photo.url, photo);
          if (!page.next || page.next === query.get("before")) break;
          // Older hosts ignore traceAll and return the usual paged results.
          query.delete("traceAll");
          query.set("before", page.next);
        }
        if (!controller.signal.aborted) setItems([...photos.values()]);
      } catch (issue) {
        if (!controller.signal.aborted) setError(issue.message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [source, reload]);
  const deleting = items[preview?.deletingIndex];
  const canDelete = item => !readOnly && !!remove && archivedPhoto(item);
  async function confirm(index = preview.deletingIndex) {
    const photo = items[index];
    if (!canDelete(photo)) throw new Error("请重新打开照片后再试。");
    await remove(photo);
    deletedUrls.current.add(photo.url);
    const rest = items.filter(item => item !== photo);
    setItems(rest);
    setPreview(rest.length ? {index: Math.min(index, rest.length - 1)} : null);
    return true;
  }
  return <>
    <dialog ref={modal} className="media-library-dialog trace-gallery" aria-label="主图溯源"
      data-native-trace={nativeSession ? "" : undefined}
      onClose={event => {
        if (event.target === modal.current && !event.target.open) onClose(deletedUrls.current);
      }} onCancel={requestReturn}>
      <header className="media-library-heading">
        <button type="button" className="page-back" aria-label="返回输入图" onClick={requestReturn}><ChevronLeft/></button>
        <h2>主图溯源</h2>
        {source.thumb && <img src={source.thumb} alt="输入主图"/>}
      </header>
      <section className="media-library album-library" ref={scroll}>
        <AlbumGrid items={items} scrollRef={scroll} positionKey={"trace:" + source.project + ":" + source.assetId}
          tools={<span>{loading ? "正在查找…" : error ? "生成记录" : "生成结果 · " + items.length + " 张"}</span>}
          onPreview={(_, index) => setPreview({index})}/>
        {error ? <div className="media-library-status"><p role="alert">{error}</p>
          <button type="button" className="button" onClick={() => setReload(value => value + 1)}>重试</button></div> :
          !loading && !items.length && <div className="media-library-status"><Images size={24}/>
            <p>{source.archive ? "回收站里没有这张主图的生成结果" : "还没有用这张图作为主图生成的图片"}</p></div>}
      </section>
      {!preview && <FastScroll scrollRef={scroll}/>}
    </dialog>
    {preview && <AndroidMediaPreview {...viewer} items={items} index={preview.index}
      canDelete={canDelete} deletingIndex={preview.deletingIndex} onConfirmDelete={confirm}
      onDelete={deletingIndex => setPreview(old => ({...old, deletingIndex}))}
      onIndex={index => setPreview({index})} onClose={() => setPreview(null)}/>}
    {deleting && <DeletePhoto item={deleting} onConfirm={confirm}
      onDismiss={() => setPreview({index: preview.index})}/>}
  </>;
}
