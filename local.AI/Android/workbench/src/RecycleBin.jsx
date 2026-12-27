import Marquee from "./Marquee";
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {ChevronLeft, ChevronRight, Folder, Images, Layers, RefreshCw, Trash2} from "lucide-react";
import AlbumGrid from "./AlbumGrid";
import AlbumFilter from "./AlbumFilter";
import {groupArchivePhotos, newestOutputs, orderArchivePhotos} from "./albumGroups";
import {readAlbum, rememberAlbum} from "./albumMemory";
import FastScroll from "./FastScroll";
import AndroidMediaPreview from "./AndroidMediaPreview";
import {api, withRequestTimeout} from "./api";
import {useDialogLightDismiss, closeSheet, cancelSheet} from "./workspaceNavigation";
import "./AlbumLibrary.css";
import "./RecycleBin.css";

const path = "/api/recycle-bin";
const scope = "recycle-bin";
const filters = [["all", "全部"], ["input", "输入"], ["output", "输出"]];
const deletedAt = new Intl.DateTimeFormat("zh-CN", {dateStyle: "short", timeStyle: "short"});

function sizeText(bytes) {
  if (!Number.isFinite(bytes)) return "";
  const power = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** power).toFixed(power ? 1 : 0) + " " + ["B", "KB", "MB", "GB", "TB"][power];
}

const photoType = kind => kind === "input" ? "输入图" : kind === "output" ? "输出图" : "图片";
const photoLabel = image => "预览" + photoType(image.kind) + " " + (image.name || "");

function ArchiveRow({item, rails, disabled, restore, preview}) {
  const project = item.kind === "project";
  const type = {project: "项目", version: "版本", input: "输入图", output: "输出图"}[item.kind] || "图片";
  const single = item.kind === "input" || item.kind === "output";
  const action = project ? "恢复整个项目" : single ? "恢复图片" : "恢复整个版本";
  function thumbnails(images) {
    return images.map(image => <button type="button" key={image.url} className="archive-photo"
      aria-label={photoLabel(image)} disabled={disabled} onClick={() => preview(image, images)}>
      <img alt="" src={image.thumb || image.url} decoding="async" loading="lazy" draggable={false}/>
    </button>);
  }
  return <li className="archive-entry">
    {single && rails.map(([, images]) => thumbnails(images))}
    <div className="archive-description">
      <Marquee as="strong">{project ? `${item.versionCount} 个版本 · ${item.outputCount} 个输出` : item.name}</Marquee>
      <small>{type}{item.kind === "version" && " · " + item.outputCount + " 个输出"} · {sizeText(item.sizeBytes) || "大小未知"}</small>
      <small>{deletedAt.format(item.deleted * 1000)}</small>
    </div>
    <button type="button" className="button archive-restore" disabled={disabled || !!item.restoreBlocked}
      aria-label={`${action}「${item.name}」`} onClick={() => restore(item)}>{action}</button>
    {!single && rails.map(([kind, images]) => <div className="archive-rail" key={kind}>
      <small>{photoType(kind)} · {images.length} 张</small>
      <div className="archive-photos" data-rail={item.archiveId + ":" + kind}>{thumbnails(images)}</div>
    </div>)}
    {item.restoreBlocked && <p className="muted">{item.restoreBlocked}</p>}
    {item.purgeBlocked && item.purgeBlocked !== item.restoreBlocked && <p className="muted">{item.purgeBlocked}</p>}
  </li>;
}

function ArchiveProjects({groups, positionKey, disabled, restore, preview, continuous}) {
  const root = useRef(null);
  // Remember rail offsets as well as the list, without writing on each scroll.
  useLayoutEffect(() => {
    const list = root.current;
    const saved = readAlbum(positionKey);
    const rails = new Map();
    list.scrollTop = saved.top || 0;
    for (const rail of list.querySelectorAll("[data-rail]")) {
      const left = saved.rails?.[rail.dataset.rail];
      if (left) {
        rail.scrollLeft = left;
        rails.set(rail.dataset.rail, rail.scrollLeft);
      }
    }
    let top = list.scrollTop;
    function track({target}) {
      if (!list.clientHeight) return;
      if (target === list) top = list.scrollTop;
      else if (target.dataset.rail) rails.set(target.dataset.rail, target.scrollLeft);
    }
    function save() { rememberAlbum(positionKey, {top, rails: Object.fromEntries(rails)}); }
    function background() { if (document.hidden) save(); }
    list.addEventListener("scroll", track, true);
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", background);
    return () => {
      save();
      list.removeEventListener("scroll", track, true);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", background);
    };
  }, [positionKey]);

  return <div className="archive-projects" ref={root}>
    {groups.map(group => <section className="archive-project" key={group.id}>
      <h3><Folder size={17} aria-hidden="true"/><Marquee>{group.name}</Marquee><small>{group.entries.length} 项</small></h3>
      <ul>{group.entries.map(({item, rails}) => <ArchiveRow key={item.archiveId} {...{item, rails, disabled, restore}}
        preview={(image, strip) => {
          const album = continuous ? groups.flatMap(project =>
            project.entries.flatMap(entry => entry.rails.flatMap(([, images]) => images))) : strip;
          preview({items: album, index: album.indexOf(image)});
        }}/>)}</ul>
    </section>)}
  </div>;
}

function ArchiveGallery({items, disabled, restore, viewer, preview, continuous, blocked, confirmPurge}) {
  const scroll = useRef(null);
  const [saved] = useState(() => readAlbum(scope));
  const [view, setView] = useState(saved.view === "album" ? "album" : "projects");
  const [kind, setKind] = useState(saved.kind === "grouped" || filters.some(([key]) => key === saved.kind) ? saved.kind : "all");
  const album = view === "album";
  const grouped = album && kind === "grouped";
  const filter = kind === "grouped" ? "all" : kind;
  const projects = useMemo(() => new Map(items.filter(row => row.project).map(row => [row.project, row.projectName])), [items]);
  const [selected, setSelected] = useState(saved.project);
  const project = projects.has(selected) ? selected : "";
  const positionKey = [scope, view, grouped ? "grouped" : filter, project].join(":");
  useEffect(() => { rememberAlbum(scope, {view, kind, project}); }, [view, kind, project]);
  const {groups, photos} = useMemo(() => {
    const byProject = new Map(), photos = [];
    for (const item of items) {
      if (project && item.project !== project) continue;
      const visible = filter === "all" ? item.previews : item.previews.filter(photo => photo.kind === filter);
      // Archives without thumbnails must remain recoverable in the unfiltered list.
      if (!visible.length && filter !== "all" && item.kind !== filter) continue;
      const id = item.project || item.archiveId;
      if (!byProject.has(id)) byProject.set(id, {id, name: item.projectName, entries: []});
      const strips = new Map([["input", []], ["output", []]]);
      for (const image of visible) {
        photos.push(image);
        const type = image.kind || "image";
        if (!strips.has(type)) strips.set(type, []);
        strips.get(type).push(image);
      }
      strips.set("output", newestOutputs(strips.get("output")));
      const rails = [...strips].filter(([, images]) => images.length);
      byProject.get(id).entries.push({item, rails});
    }
    return {groups: [...byProject.values()], photos};
  }, [items, filter, project]);
  const displayed = useMemo(() => {
    if (!album) return photos;
    return grouped ? groupArchivePhotos(photos) : orderArchivePhotos(photos);
  }, [album, grouped, photos]);
  const tools = <>
    <div className="media-library-filters" role="group" aria-label="图片类型">
      {filters.map(([key, label]) => <button type="button" className="button" key={key}
        aria-pressed={!grouped && filter === key} onClick={() => setKind(key)}>{label}</button>)}
      <button type="button" className="button" aria-pressed={grouped} title="按提交的输入图组合分组"
        onClick={() => {setView("album");setKind("grouped");}}><Layers size={14} aria-hidden="true"/>分组</button>
    </div>
    {projects.size > 0 && <AlbumFilter label="按项目筛选" value={project}
      onChange={setSelected} options={[["","全部项目"], ...projects]}/>}
  </>;
  return <>
    <nav className="archive-views" aria-label="回收站视图">
      <button type="button" aria-pressed={!album} onClick={() => setView("projects")}><Folder size={17}/>项目</button>
      <button type="button" aria-pressed={album} onClick={() => setView("album")}><Images size={17}/>纯相册</button>
    </nav>
    {album ? <>
      <section className="archive-album album-library" ref={scroll} aria-label="回收站相册" key={positionKey}>
        <AlbumGrid positionKey={positionKey} items={displayed} scrollRef={scroll} tools={tools} labelFor={photoLabel}
          onPreview={(image, index) => {
            if (!disabled) preview(continuous ? {items: displayed, index} : {items: [image], index: 0});
          }}/>
        {!photos.length && <p className="archive-empty">暂无可预览的图片</p>}
      </section>
      {!viewer && photos.length > 0 && <FastScroll key={"scroll:" + positionKey} scrollRef={scroll}/>}
    </> : <>
      <div className="archive-filters album-library"><div className="album-tools">{tools}</div></div>
      {groups.length ? <ArchiveProjects key={positionKey} {...{groups, positionKey, disabled, restore, preview, continuous}}/> :
        <p className="archive-empty">没有符合筛选条件的条目</p>}
    </>}
    <footer>
      <small>{blocked ? "部分条目暂时无法删除，请处理后再清空。" : album ?
        `${photos.length} 张 · 请切换到「项目」恢复` : `显示 ${groups.length} 个项目`}</small>
      <button type="button" className="button archive-delete" disabled={disabled || blocked}
        onClick={confirmPurge}>清空回收站</button>
    </footer>
  </>;
}

export default function RecycleBin({serverAvailable, onRestored, settings}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [viewer, setViewer] = useState(null);
  const blocked = items?.some(item => item.purgeBlocked);
  const total = items?.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
  const partial = items?.some(item => !Number.isFinite(item.sizeBytes));
  const usage = partial ? (total ? "至少 " + sizeText(total) : "大小暂不可用") : sizeText(total);

  async function refresh() {
    setBusy("正在读取回收站…");
    try {
      const result = await withRequestTimeout(signal => api(path, {signal}), 15000, "读取回收站超时。");
      const rows = result.items.map(entry => ({...entry, previews: (entry.previews || []).map(image => ({...image, archived: true}))}));
      const outputs = new Map(), inputs = new Map();
      for (const row of rows) for (const photo of row.previews) {
        if (photo.kind === "input") inputs.set(photo.project + ":" + photo.assetId, photo.url);
        if (photo.kind !== "output" || !photo.primaryAsset) continue;
        const key = photo.project + ":" + photo.primaryAsset;
        if (!outputs.has(key)) outputs.set(key, []);
        outputs.get(key).push(photo);
      }
      for (const row of rows) for (const photo of row.previews) {
        if (photo.kind === "input") photo.archiveOutputs = newestOutputs(outputs.get(photo.project + ":" + photo.assetId));
        else if (photo.primaryAsset) photo.primaryUrl = inputs.get(photo.project + ":" + photo.primaryAsset) || photo.primaryUrl;
      }
      setItems(rows);
    } catch (err) {
      setItems(null);
      setError(previous => [previous, "无法读取回收站。", err.message].filter(Boolean).join(" "));
    } finally {
      setBusy("");
    }
  }

  async function apply(item) {
    if (busy || !serverAvailable) return;
    setBusy(item ? "正在恢复…" : "正在清空回收站…");
    setMessage("");
    setError("");
    setConfirming(false);
    try {
      const endpoint = item ? `/${encodeURIComponent(item.archiveId)}/restore` : "/purge";
      const body = item ? undefined : {archiveIds: items.map(entry => entry.archiveId)};
      const result = await withRequestTimeout(signal => api(path + endpoint, {method: "POST", signal, body}),
        90000, "等待服务器处理超时，请核对回收站。");
      setMessage(item ? `已恢复「${item.name}」` : `已永久删除 ${result.count} 项`);
      if (item) onRestored?.(result);
    } catch (err) {
      setError(err.status ? err.message : "暂时无法确认操作结果，请核对回收站。");
    }
    await refresh();
  }

  function load() {
    setItems(null);
    setMessage("");
    setError("");
    setConfirming(false);
    void refresh();
  }

  return <>
    <button type="button" className="theme-choice" aria-haspopup="dialog" disabled={!serverAvailable}
      onClick={() => {dialog.current.showModal(); load();}}>
      <Trash2 size={18} aria-hidden="true"/><span>回收站</span><ChevronRight size={17} aria-hidden="true"/>
    </button>
    <dialog ref={dialog} className="app-settings recycle-bin" aria-labelledby="recycle-title" {...dismiss}
      onClose={event => {if (event.target === dialog.current) {setItems(null);setViewer(null);}}}
      onCancel={event => {
        if (event.currentTarget !== event.target) return;
        if (busy || confirming) event.preventDefault();
        if (confirming) setConfirming(false);
        else if (!busy) cancelSheet(event);
      }}>
      <header>
        <button type="button" className="page-back" disabled={!!busy} aria-label="返回"
          onClick={() => confirming ? setConfirming(false) : closeSheet(dialog.current)}><ChevronLeft/></button>
        <h2 id="recycle-title">回收站{items && <small>{items.length} 项 · {usage}</small>}</h2>
        {items && !confirming && <button type="button" aria-label="刷新" className="page-back"
          disabled={!!busy || !serverAvailable} onClick={load}><RefreshCw size={18}/></button>}
      </header>
      {busy && <p role="status" className="muted">{busy}</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
      {message && <p role="status">{message}</p>}
      {!serverAvailable && <p role="status" className="muted">请先连接工作台。</p>}
      {!items && !busy && <button type="button" className="button" disabled={!serverAvailable} onClick={load}>重试</button>}
      {items?.length === 0 && <div className="archive-empty">
        <Trash2 size={30} aria-hidden="true"/>回收站为空
      </div>}
      {items?.length > 0 && (confirming ? <>
        <p role="alert">确定永久删除回收站中的 {items.length} 项（{usage}）吗？包括筛选后未显示的条目，不含 Archive 中隐藏的项目。删除后无法恢复。</p>
        <footer>
          <button type="button" className="button" onClick={() => setConfirming(false)}>取消</button>
          <button type="button" className="button archive-delete" disabled={!serverAvailable}
            onClick={() => apply(null)}>永久删除 {items.length} 项</button>
        </footer>
      </> : <ArchiveGallery {...{items, blocked, viewer}} disabled={!!busy || !serverAvailable}
        continuous={settings.gallery} restore={apply} preview={setViewer} confirmPurge={() => setConfirming(true)}/>)}
    </dialog>
    {viewer && <AndroidMediaPreview {...viewer} quality="original" animate={settings.imageTransitions} scrollLongText={settings.scrollLongText}
      longPressCompare={settings.longPressCompare} compareHaptics={settings.longPressCompare && settings.compareHaptics ? settings.hapticStrength : 0}
      filmstrip={settings.filmstrip} filmstripLayout={settings.filmstripLayout} compareLayout={settings.compareLayout} showPreviewArrows={settings.showPreviewArrows}
      haptics={settings.filmstrip && settings.filmstripHaptics ? settings.hapticStrength : 0}
      onIndex={index => setViewer(old => old && {...old, index})} onClose={() => setViewer(null)}/>}
  </>;
}
