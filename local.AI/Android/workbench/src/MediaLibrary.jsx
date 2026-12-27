import {desktopAlbum, useAlbumSelection} from "./desktopAlbum";
import {memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Columns2, Square, GripVertical, ChevronLeft, Image as ImageIcon, Layers, Maximize2, Plus} from "lucide-react";
import {useRecentOutputs} from "./liveGallery";
import {slotKey} from "./pendingSlots";
import useLibraryReturn, {readLibraryPages, useLibraryIndex} from "./useLibraryReturn";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import AlbumGrid from "./AlbumGrid";
import AlbumFilter from "./AlbumFilter";
import {albumSort, appendPhotos, groupRefreshKey, joinAlbumPages, mergeRecentOutputs} from "./albumGroups";
import {albumPreview, albumView} from "./albumIndex";
import {readAlbum, rememberAlbum} from "./albumMemory";
import AndroidMediaPreview from "./AndroidMediaPreview";
import FastScroll from "./FastScroll";
import {closeSheet} from "./workspaceNavigation";
import "./MediaLibrary.css";
import "./AlbumLibrary.css";
import "./PickerPreview.css";

const filters = [["all", "全部"], ["input", "输入"], ["output", "输出"], ["grouped", "分组"]];
const newTimeline = (kind, project, sorts) =>
  ({kind, project, sorts, items: [], next: null, error: "", request: {before: null}});

export default memo(MediaLibrary);

function LibraryFilters({kind, project, sort, projects, projectNames, filter, legacy}) {
  return <>
    <div className="media-library-filters" role="group" aria-label="图片类型">
      {filters.map(([value, label]) => <button key={value} type="button" className="button"
        aria-pressed={value === kind} title={value === "grouped" ? "按提交的输入图组合分组" : label}
        onClick={() => filter(value, project)}>
        {value === "grouped" && <Layers size={14} aria-hidden="true"/>}{label}</button>)}
    </div>
    <AlbumFilter label="按项目筛选" value={project} onChange={id => filter(kind, id)}
      options={[["","全部项目"], ...projects.map(item => [item.id,projectNames?.[item.id] ?? item.name])]}/>
    <AlbumFilter sort label={kind === "grouped" ? "分组排序" : "时间排序"}
      value={sort} onChange={order => filter(kind, project, order)}
      options={kind === "grouped" ? [
        ["latest", legacy ? "输入时间" : "最近生成"], ["first", legacy ? "首次生成（请更新电脑端）" : "首次生成", legacy],
      ] : [
        ["desc","时间降序"], ["asc",legacy ? "时间升序（请更新电脑端）" : "时间升序", legacy],
      ]}/>
  </>;
}

function MediaLibrary(props) {
  const index = useLibraryIndex(props.committed ?? true, props.live, props.removedPhoto);
  // The paged fallback cannot derive two complete views from a partial page.
  // Keep a single reader for that protocol and for the reference picker.
  if (desktopAlbum && !props.picker && !index.paged) return <DesktopLibrary {...props} index={index}/>;
  return <LibraryPage {...props} index={index}/>;
}

const splitScope = "desktop:library-layout";
const minPane = 412;
const grip = 18;
const minSplit = 2 * minPane + grip;
const noPhotos = [];
function desktopView(scope, fallback) {
  const saved = readAlbum(scope);
  const kind = filters.some(([key]) => key === saved.kind) ? saved.kind : fallback;
  const sorts = Object.fromEntries(filters.map(([key]) => [key, albumSort(key, saved.sorts?.[key])]));
  return {kind, sorts, project: typeof saved.project === "string" ? saved.project : ""};
}

function DesktopLibrary({index, ...props}) {
  const container = useRef(null);
  const [saved] = useState(() => readAlbum(splitScope));
  const [split, setSplit] = useState(saved.split !== false);
  const [ratio, setRatio] = useState(() => Number.isFinite(saved.ratio) ? Math.min(.95, Math.max(.05, saved.ratio)) : .5);
  const [width, setWidth] = useState(() => innerWidth / (parseFloat(getComputedStyle(document.documentElement).zoom) || 1));
  const [active, setActive] = useState("single");
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => {
    const node = container.current;
    function measure() {
      if (!node.clientWidth) return;
      const style = getComputedStyle(node);
      setWidth(node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [props.committed]);
  useEffect(() => {
    if (!dragging) rememberAlbum(splitScope, {split, ratio});
  }, [dragging, split, ratio]);
  const available = width - grip;
  const minimum = minPane / Math.max(1, available);
  const left = Math.max(minimum, Math.min(1 - minimum, ratio));
  const wide = width >= minSplit;
  const paired = split && wide;
  useEffect(() => {
    if (!paired || !props.committed) setDragging(false);
  }, [paired, props.committed]);
  const layout = useMemo(() => <div className="desktop-library-layout" role="group" aria-label="图库布局">
    <button type="button" title="单栏" aria-label="单栏" aria-pressed={!paired} onClick={() => {setActive("single"); setSplit(false);}}>
      <Square size={15}/><span>单栏</span>
    </button>
    <button type="button" title={wide ? "双栏" : "加宽窗口后可使用双栏"} aria-label="双栏" aria-pressed={paired}
      disabled={!wide} onClick={() => setSplit(true)}><Columns2 size={16}/><span>双栏</span></button>
  </div>, [paired, wide]);

  function resize(event) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const rect = container.current.getBoundingClientRect();
    const x = (event.clientX - rect.left) * container.current.offsetWidth / rect.width;
    const padding = (container.current.clientWidth - width) / 2;
    setRatio(Math.max(minimum, Math.min(1 - minimum, (x - padding - grip / 2) / available)));
  }
  function move(event) {
    const change = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    if (!change && event.key !== "Home" && event.key !== "End" && event.key !== "Enter") return;
    event.preventDefault();
    const next = event.key === "Home" ? minimum : event.key === "End" ? 1 - minimum :
      event.key === "Enter" ? .5 : left + change * (event.shiftKey ? .1 : .025);
    setRatio(Math.max(minimum, Math.min(1 - minimum, next)));
  }

  // Keep the originating pane alive if the viewport narrows under the viewer.
  // Before the first preview, narrow windows open the ordinary all-photo view.
  const origin = paired ? (active === "right" ? "right" : "left") : split ? active : "single";
  const leading = paired || origin === "left" ? "left" : "single";
  const shared = {...props, photos: index.items, error: index.error, retry: index.error ? index.retry : undefined};
  return <div ref={container} className="desktop-library" data-split={paired}
    style={paired ? {"--left-pane": left + "fr", "--right-pane": (1 - left) + "fr", "--grip": grip + "px"} : undefined}>
    {(paired || origin !== "right") && <LibraryPane key={leading} {...shared}
      pane={leading} inactive={origin === "right"} layout={layout} activate={setActive}/>}
    {paired && <div className="desktop-library-divider" role="separator" aria-orientation="vertical"
      aria-label="调整左右图库宽度" title="拖动调整宽度，双击平分" tabIndex={0}
      aria-valuemin={Math.round(minimum * 100)} aria-valuemax={Math.round((1 - minimum) * 100)}
      aria-valuenow={Math.round(left * 100)}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }} onPointerMove={resize} onLostPointerCapture={() => setDragging(false)}
      onDoubleClick={() => setRatio(.5)} onKeyDown={move}>
      <GripVertical size={15} aria-hidden="true"/>
    </div>}
    {(paired || origin === "right") && <LibraryPane key="right" {...shared} pane="right"
      inactive={origin !== "right"} layout={paired ? null : layout} activate={setActive}/>}
  </div>;
}

const LibraryPane = memo(function LibraryPane({pane, photos, projects, projectNames, continuous = true, committed,
  onPreview, activate, inactive, layout, error, retry}) {
  const scrollRoot = useRef(null);
  const scope = pane === "single" ? "library" : "desktop:library:" + pane;
  const [{kind, project, sorts}, setFilter] = useState(() =>
    desktopView(scope, pane === "left" ? "input" : pane === "right" ? "output" : "all"));
  const sort = sorts[kind];
  const view = useMemo(() => albumView(kind, project, sort, projects), [kind, project, sort, projects]);
  const items = useMemo(() => photos ? view(photos) : noPhotos, [photos, view]);
  const key = scope + ":" + kind + ":" + project + ":" + sort;
  useEffect(() => {
    if (!committed) return;
    if (project && projects.length && !projects.some(entry => entry.id === project)) {
      setFilter({kind, project: "", sorts});
      return;
    }
    rememberAlbum(scope, {kind, project, sorts});
  }, [scope, committed, projects, kind, project, sorts]);
  function filter(type, id, order = sorts[type]) {
    if (type === kind && id === project && order === sort) return;
    setFilter({kind: type, project: id, sorts: {...sorts, [type]: order}});
  }
  function open(item, position) {
    if (items[position] !== item) return;
    activate(pane);
    onPreview(albumPreview(items, position, continuous, false));
  }
  const tools = <>
    {layout}
    <LibraryFilters {...{kind, project, sort, projects, projectNames, filter}}/>
  </>;
  return <section ref={scrollRoot} className="media-library album-library desktop-library-pane"
    data-pane={pane} data-inactive-album={inactive ? "" : undefined}
    aria-label={pane === "single" ? "总览图库" : pane === "left" ? "左侧图库" : "右侧图库"}>
    <AlbumGrid key={key} positionKey={key} densityKey={scope} desktopPane items={items} scrollRef={scrollRoot} tools={tools}
      maintainScroll={key} committed={committed}
      labelFor={item => `预览${item.kind === "input" ? "输入" : "输出"}图片 ${item.name} · ${projectNames?.[item.project] ?? item.projectName}`}
      onPreview={open}
      renderOverlay={kind === "all" ? item => <span className="media-library-kind" data-kind={item.kind}>
        {item.kind === "input" ? "输入" : "输出"}
      </span> : null}/>
    {error ? <div className="media-library-status">
      <p className="error-text" role="alert">无法加载图库。{error}</p>
      <button type="button" className="button" onClick={retry}>重试</button>
    </div> : !photos ? <div className="desktop-library-loading" role="status" aria-label="正在加载图库"/>
      : !items.length && <div className="media-library-status">
        <ImageIcon size={24} aria-hidden="true"/><p>{kind === "input" ? "暂无输入图片" : kind === "output" ? "暂无输出图片" : "暂无图片"}</p>
      </div>}
  </section>;
});

function LibraryPage({index, picker = false, destination, previewSettings = {}, committed = true, continuous = true, projects = [], projectNames, onPreview, onSelect, onClose, live, removedPhoto}) {
  const dialog = useRef(null);
  const scrollRoot = useRef(null);
  const sentinel = useRef(null);
  const scope = picker ? "picker:" + destination : "library";
  const [{kind, project, sorts, items: pageItems, next, error: pageError, request, legacy}, setTimeline] = useState(() => {
    const saved = readAlbum(scope);
    const kind = filters.some(([value]) => value === saved.kind) ? saved.kind : "all";
    const sorts = Object.fromEntries(filters.map(([key]) => [key, albumSort(key, saved.sorts?.[key])]));
    return newTimeline(kind, saved.project && (!projects.length || projects.some(item => item.id === saved.project)) ? saved.project : "", sorts);
  });
  const sort = sorts[kind];
  const view = useMemo(() => albumView(kind, project, sort, projects), [kind, project, sort, projects]);
  const items = useMemo(() => index.items ? view(index.items) : pageItems, [view, index.items, pageItems]);
  const error = index.paged ? pageError : index.error;
  const loading = index.paged ? request : !index.items;
  useEffect(() => {
    if (committed && project && projects.length && !projects.some(item => item.id === project)) {
      setTimeline(newTimeline(kind, "", sorts));
    }
  }, [committed, projects, project, kind, sorts]);
  const positionKey = picker ? scope + ":" + kind + ":" + project + (sort === "desc" ? "" : ":" + sort) : null;
  useEffect(() => {
    if (committed) rememberAlbum(scope, {kind, project, sorts});
  }, [scope, kind, project, sorts, committed]);
  const [groupRefresh, setGroupRefresh] = useState("");
  const changes = !index.paged || kind === "input" ? "" : slotKey(live?.jobs, project);
  useLibraryReturn(index.paged && committed && (!picker || kind !== "input"), setTimeline,
    {kind, project, sort, items: pageItems, request, removed: live?.removed, groupRefresh: changes || groupRefresh, removedPhoto});
  const [selecting, setSelecting] = useState(null);
  const [selectionError, setSelectionError] = useState("");
  const [multiple, setMultiple] = useState(false);
  const [preview, setPreview] = useState(null);
  const [picked, setPicked] = useState([]);
  const ranks = useMemo(() => new Map(picked.map((item, i) => [item.url, i + 1])), [picked]);
  const [progress, setProgress] = useState(0);
  const importing = useRef(false);
  useEffect(() => {
    if (!removedPhoto) return;
    setTimeline(current => ({...current, items: current.items.filter(item => item.url !== removedPhoto.url)}));
    setPicked(current => current.filter(item => item.url !== removedPhoto.url));
  }, [removedPhoto]);
  const hasSelection = picked.length > 0 || !!preview;
  useLayoutEffect(() => {
    if (!picker || !index.items || !hasSelection) return;
    const visible = new Set(projects.map(item => item.id));
    const urls = new Set();
    for (const item of index.items) if (item.url && visible.has(item.project)) urls.add(item.url);
    setPicked(current => {
      if (!current.length) return current;
      const kept = current.filter(item => urls.has(item.url));
      return kept.length === current.length ? current : kept;
    });
    // A remote hide or deletion must also revoke a frozen picker preview.
    setPreview(current => current?.items.some(item => !urls.has(item.url)) ? null : current);
  }, [picker, index.items, projects, hasSelection]);
  const hasRunning = useMemo(() => pageItems.some(item => item.running || item.pending), [pageItems]);
  useRecentOutputs(!index.paged || live?.jobs != null || kind === "input" || request && !request.before ? null : {...live, hasRunning}, (recent, running) => {
    if (kind === "grouped") {
      // A new result can move an entire combination across the cursor.
      setGroupRefresh(groupRefreshKey(recent, running, project));
      return;
    }
    setTimeline(current => {
      if (current.kind !== kind || !current.items.length && current.request) return current;
      const items = mergeRecentOutputs({...current, sort}, recent, running);
      return current.items === items ? current : {...current, items};
    });
  });

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    return () => modal.close();
  }, [picker]);

  useEffect(() => {
    if (!index.paged || !committed || !request) return;
    const controller = new AbortController();
    const saved = positionKey && !request.before ? readAlbum(positionKey) : null;
    readLibraryPages({kind, project, sort, before: request.before, saved}, controller.signal)
      .then(async ({items, next, legacy}) => {
        await afterWorkspaceSwipe(controller.signal);
        if (controller.signal.aborted) return;
        setTimeline(current => {
          if (current.request !== request) return current;
          const fresh = current.project ? items.filter(item => item.project === current.project) : items;
          return {...current, items: joinAlbumPages(current.items, fresh, current.kind === "grouped", next), next, legacy, request: null};
        });
      }).catch((failure) => {
        if (controller.signal.aborted) return;
        setTimeline((current) => current.request !== request ? current : {
          ...current, error: failure.message || "请稍后重试。", request: null,
        });
      });
    return () => controller.abort();
  }, [index.paged, committed, request, positionKey, kind, project, sort]);

  const loadNext = useCallback(() => {
    setTimeline((current) => current.request || !(current.next || current.error) ? current : {
      ...current, error: "", request: {before: current.next},
    });
  }, []);

  useEffect(() => {
    if (!index.paged || !next || request || error) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadNext();
    }, {root: picker ? scrollRoot.current : null, rootMargin: "0px 0px 500px"});
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [index.paged, error, loadNext, next, picker, request]);

  function toggleMode() {
    if (importing.current) return;
    setMultiple(value => !value);
    setPicked([]);
    setSelectionError("");
  }

  const clickPhoto = useAlbumSelection(items, multiple, toggle, openPreview, setPicked, picker && toggleMode, importing);

  function toggle(item) {
    if (importing.current) return;
    setSelectionError("");
    setPicked(current => current.some(entry => entry.url === item.url)
      ? current.filter(entry => entry.url !== item.url) : [...current, item]);
  }

  async function select(batch) {
    if (importing.current || !batch.length) return;
    importing.current = true;
    setSelectionError("");
    setSelecting(batch[0].url);
    setProgress(0);
    try {
      const {added, error} = await onSelect(batch, setProgress);
      if (!error) { closeSheet(dialog.current); return; }
      if (multiple) setPicked(batch.slice(added));
      setSelectionError((added ? `已添加 ${added} 张。` : "") + error);
    } catch (failure) {
      setSelectionError(failure.message || "请稍后重试。");
    } finally {
      importing.current = false;
      setSelecting(null);
    }
  }

  function filter(nextKind, nextProject, nextSort = sorts[nextKind]) {
    if (nextKind === kind && nextProject === project && sort === nextSort) return;
    if (!picker) window.scrollTo({top: 0, behavior: "instant"});
    setTimeline(newTimeline(nextKind, nextProject, {...sorts, [nextKind]: nextSort}));
  }

  function openPreview(item, position) {
    if (importing.current || items[position] !== item) return;
    // Freeze the order while live results arrive behind the viewer.
    const album = albumPreview(items, position, continuous, !!window.localaiNativePreview?.addEventListener);
    if (picker) setPreview(album);
    else onPreview(album);
  }

  function pickFromPreview(action, index) {
    const item = preview?.items[index];
    if (!item || importing.current) return;
    if (action === "togglePick") {
      setMultiple(true);
      toggle(item);
    } else if (action === "addPicked" && (!multiple || picked.length)) {
      setPreview(null);
      void select(multiple ? picked : [item]);
    }
  }

  const tools = <LibraryFilters {...{kind, project, sort, projects, projectNames, filter, legacy}}/>;

  const listing = <section ref={scrollRoot} className="media-library album-library" aria-label="总览图库">
    <AlbumGrid key={positionKey} positionKey={positionKey} items={items} scrollRef={picker ? scrollRoot : undefined} tools={tools}
      maintainScroll={kind + ":" + project + ":" + sort}
      selectedRanks={multiple ? ranks : null}
      labelFor={item => `${multiple ? (ranks.has(item.url) ? "取消选择" : "选择") : "预览"}${item.kind === "input" ? "输入" : "输出"}图片 ${item.name} · ${projectNames?.[item.project] ?? item.projectName}`}
      onPreview={clickPhoto}
      renderOverlay={(item, index, columns) => <>
        {kind === "all" && columns <= 3 && <span className="media-library-kind" data-kind={item.kind}>
          {item.kind === "input" ? "输入" : "输出"}
        </span>}
        {multiple && <>
          <span aria-hidden="true" className="album-rank">{ranks.get(item.url)}</span>
          <button type="button" className="album-add album-enlarge" disabled={selecting !== null}
            aria-label={`预览大图 ${item.name}`} onClick={() => openPreview(item, index)}><Maximize2 size={15}/></button>
        </>}
        {picker && !multiple && <button type="button" className="album-add" disabled={selecting !== null}
          aria-label={`${selecting === item.url ? "正在添加参考图" : "添加参考图"} ${item.name}`} onClick={() => select([item])}>
          {selecting === item.url ? "…" : <Plus size={17}/>}
        </button>}
      </>}/>
    {index.paged && <div ref={sentinel} className="media-library-sentinel" aria-hidden="true"/>}
    {error ? <div className="media-library-status">
      <p className="error-text" role="alert">无法加载图库。{error}</p>
      <button type="button" className="button" onClick={index.paged ? loadNext : index.retry}>重试</button>
    </div> : loading ? <p className="media-library-status" role="status">正在加载图片…</p>
      : !items.length && <div className="media-library-status">
        <ImageIcon size={24} aria-hidden="true"/><p>{kind === "all" ? "暂无图片" : kind === "input" ? "暂无输入图片" : "暂无输出图片"}</p>
      </div>}
  </section>;

  if (!picker) return listing;
  return <>
  <dialog ref={dialog} className="media-library-dialog" aria-label="从图库添加参考图" onClose={onClose}
    onCancel={(event) => {
      event.preventDefault();
      if (selecting === null) multiple ? toggleMode() : closeSheet(dialog.current);
    }}>
    <header className="media-library-heading">
      <button type="button" className="page-back" aria-label={multiple ? "退出多选" : "返回项目"}
        disabled={selecting !== null} onClick={multiple ? toggleMode : () => closeSheet(dialog.current)}><ChevronLeft size={24}/></button>
      <h2>{multiple ? `已选 ${picked.length} 张` : "从图库添加参考图"}</h2>
      {!multiple && <button type="button" className="button album-select-mode" disabled={selecting !== null}
        onClick={toggleMode}>多选</button>}
    </header>
    {selectionError && <p className="media-library-selection-error error-text" role="alert">{selectionError}</p>}
    {listing}
    {multiple && <footer className="album-batch">
      {desktopAlbum && <small className="desktop-range-hint">Shift + 单击连续选择</small>}
      <button type="button" className="button" disabled={!items.some(item => !item.pending) || selecting !== null}
        onClick={() => setPicked(current => appendPhotos(current, items.filter(item => !item.pending)))}>{index.paged ? "全选已加载" : "全选"}</button>
      <button type="button" className="button" disabled={!picked.length || selecting !== null}
        onClick={() => {setPicked([]);setSelectionError("");}}>清除选择</button>
      <button type="button" className="primary-button" disabled={!picked.length || selecting !== null}
        onClick={() => select(picked)}>{selecting !== null ? `${progress} / ${picked.length}` : picked.length ? `添加 ${picked.length} 张` : "添加"}</button>
    </footer>}
    {!preview && <FastScroll scrollRef={scrollRoot}/>}
  </dialog>
  {preview && <AndroidMediaPreview {...preview} picker={{multiple, ranks, onAction: pickFromPreview}}
    animate={previewSettings.imageTransitions} quality={previewSettings.previewQuality}
    filmstrip={previewSettings.filmstrip} filmstripLayout={previewSettings.filmstripLayout} compareLayout={previewSettings.compareLayout} longPressCompare={previewSettings.longPressCompare}
    compareHaptics={previewSettings.longPressCompare && previewSettings.compareHaptics ? previewSettings.hapticStrength : 0}
    showPreviewArrows={previewSettings.showPreviewArrows} scrollLongText={previewSettings.scrollLongText}
    haptics={previewSettings.filmstrip && previewSettings.filmstripHaptics ? previewSettings.hapticStrength : 0}
    onIndex={index => setPreview(old => old && {...old, index})} onClose={() => setPreview(null)}/>}
  </>;
}
