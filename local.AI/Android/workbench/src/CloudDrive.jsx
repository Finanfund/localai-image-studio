import Marquee from "./Marquee";
import {desktopAlbum, useAlbumSelection} from "./desktopAlbum";
import {usbAvailable, UsbControls} from "./desktopBridge";
import {memo, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState} from "react";
import {flushSync} from "react-dom";
import {Camera, Cloud, CloudOff, Maximize2, Plus, Smartphone} from "lucide-react";
import {api, readWithRetry, withRequestTimeout} from "./api";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import {readAlbum, rememberAlbum} from "./albumMemory";
import {appendPhotos} from "./albumGroups";
import {cloudPhotos, cloudPreview, cloudSorts} from "./cloudPhotos";
import {cloudCollection, cloudModes, cloudOrder, filterCloud, phoneModes, sectionProvider, timeLevels} from "./cloudTimeline";
import CloudControls from "./CloudControls";
import {PeopleGrid, PeopleStatus, usePeople, warmPerson} from "./PeopleAlbum";
import {orderPeople} from "./peopleGroups";
import {createCloudThumbnails, readCloudBatch} from "./cloudThumbnails";
import {usePhoneAlbum} from "./usePhoneAlbum";
import {createPhoneThumbnails} from "./phoneThumbnails";
import AlbumGrid from "./AlbumGrid";
import AndroidMediaPreview from "./AndroidMediaPreview";
import "./CloudDrive.css";

const empty = [];
// Use the device screen so rotating a phone or narrowing a tablet window
// does not change which device the photo source label describes.
const tablet = !desktopAlbum && /Android/i.test(globalThis.navigator?.userAgent ?? "") &&
  Math.min(globalThis.screen?.width ?? 0, globalThis.screen?.height ?? 0) >= 600;
const deviceLabel = tablet ? "本机" : "手机";
const tabletPhotoScope = "平板可查看云盘和本机已授权的照片。仅保存在手机上的照片不会出现在这里。";
const byTime = sort => sort === "newest" || sort === "oldest";
const initialView = source => {
  const saved = readAlbum(source);
  const sort = cloudSorts.some(([value]) => value === saved.sort) ? saved.sort : "newest";
  const modes = source === "phone" ? phoneModes : cloudModes;
  const mode = modes.some(([key]) => key === saved.mode) ? saved.mode : byTime(sort) ? "time" : "all";
  const level = timeLevels.some(([key]) => key === saved.level) ? saved.level : "auto";
  return {mode, sort, level, combine: saved.combine !== false, cameras: empty, places: empty, period: ""};
};

export function ResourceSource({source, visible, onSwitch}) {
  if (desktopAlbum && !usbAvailable) return null;
  return <div className="resource-source" data-tab-part="cloud" role="group" aria-label="资源来源" hidden={!visible}>
    <button type="button" aria-pressed={source === "cloud"} onClick={() => onSwitch("cloud")}><Cloud size={15}/>云盘</button>
    <button type="button" aria-pressed={source === "phone"} onClick={() => onSwitch("phone")}><Smartphone size={15}/>{deviceLabel}</button>
  </div>;
}

// Keep the catalogs, filters and scroll positions separate. Never persist a
// local photo list or ask for permission when entering the cloud album.
function CloudDrive({ref, active, visible, online, source: requestedSource, onSource, draftToken, projectName, settings, preview, onPreview, onSelect, onDone}) {
  const source = desktopAlbum && !usbAvailable ? "cloud" : requestedSource;
  const phone = source === "phone";
  const [cloud, setCloud] = useState(null);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState("");
  const [views, setViews] = useState(() => ({phone: initialView("phone"), cloud: initialView("cloud")}));
  const view = views[source];
  const positions = useRef({cloud: 0, phone: 0});
  const peoplePositions = useRef({cloud: 0, phone: 0});
  const entering = useRef(null);
  const [columns, setColumns] = useState(4);
  const [picker, setPicker] = useState(false);
  const [multiple, setMultiple] = useState(false);
  const [picked, setPicked] = useState(empty);
  const [progress, setProgress] = useState(null);
  const [notice, setNotice] = useState("");
  const [thumbnails] = useState(() => createCloudThumbnails((ids, signal) =>
    desktopAlbum ? readCloudBatch(ids, signal) : readWithRetry(signal, () => readCloudBatch(ids, signal))));
  const [phoneTiles] = useState(createPhoneThumbnails);
  const grid = useRef(null);
  const request = useRef(null);
  const importing = useRef(null);
  const busy = progress !== null;
  const local = usePhoneAlbum(active && visible && phone, busy || !!preview, next => {
    if (!next && preview?.items[0]?.kind === "phone") onPreview(null);
    pruneSelection("phone", next);
  });
  const {catalog, loading, error, refresh} = phone ? local :
    {catalog: cloud, loading: cloudLoading, error: cloudError, refresh: refreshCloud};
  const pool = useMemo(() => desktopAlbum ? undefined : new Map(), [source,catalog?.revision]);
  useEffect(() => {
    if (!phone || !active || !visible) phoneTiles.clear();
    else if (!loading) phoneTiles.retry(grid.current);
  }, [phone, active, visible, loading, phoneTiles]);
  useEffect(() => () => phoneTiles.clear(), [phoneTiles]);
  const ranks = useMemo(() => new Map(picked.map((item, i) => [item.url, i + 1])), [picked]);
  const {combine, cameras, places, period, sort, mode, level} = view;
  const people = !desktopAlbum && view.people;
  const browsing = people === "list";
  const detail = people && !browsing;
  const filtered = !!(cameras.length || places.length || period);
  const timeline = phone && mode !== "camera" && !cameras.length && catalog?.timeline;
  const rows = timeline || catalog?.items || empty;
  const collection = useMemo(() => phone ? rows : cloudCollection(rows, combine), [phone, rows, combine]);
  const allFacets = useMemo(() => filterCloud(collection, cameras, period, places), [collection, cameras, period, places]);
  const {album, error: peopleError, reload} = usePeople(source, !!people && active && visible && !loading,
    (phone && catalog?.timeline) || collection, browsing && filtered ? allFacets.items : null, browsing);
  const person = detail && album && album.revision === people.revision && album.groups.get(people.id);
  const peopleList = useMemo(() => orderPeople(album?.list || empty, view.peopleSort), [album,view.peopleSort]);
  useLayoutEffect(() => () => {
    entering.current?.abort();
    entering.current = null;
  }, [source, view, album, active, visible, busy, pool]);
  async function openPerson(id) {
    const group = album?.groups.get(id);
    if (!group || importing.current || !browsing || !active) return;
    entering.current?.abort();
    const controller = entering.current = new AbortController();
    const ordered = cloudOrder(group.photos, mode, sort);
    await warmPerson(ordered, phone ? phoneTiles : thumbnails, pool, controller.signal, columns);
    if (controller.signal.aborted || controller !== entering.current || importing.current) return;
    entering.current = null;
    changeView({...view, people: {id, revision: album.revision}});
  }
  const personRows = useMemo(() => !person ? empty : phone && !timeline ?
    person.photos.map(item => catalog.items[item.phoneIndex]) : person.photos, [person, phone, timeline, catalog]);
  const deviceRows = useMemo(() => timeline && timeline !== catalog.items ?
    (detail ? personRows.map(item => catalog.items[item.phoneIndex]) : catalog.items) : null,
    [timeline, catalog, detail, personRows]);
  const facets = useMemo(() => detail ? filterCloud(personRows, cameras, period, places) : allFacets,
    [detail, personRows, cameras, period, places, allFacets]);
  const items = useMemo(() => browsing ? empty : cloudOrder(facets.items, mode, sort), [browsing, facets, mode, sort]);
  const sections = useMemo(() => browsing ? undefined : sectionProvider(items, mode, level), [browsing, items, mode, level]);
  const scope = useMemo(() => source + ":" + JSON.stringify(view), [source, view]);
  const selectedHere = useMemo(() => !picked.length ? 0 : items.reduce((n,item) => n + ranks.has(item.url), 0),
    [items, ranks, picked.length]);
  const phoneCount = useMemo(() => picked.filter(item => item.kind === "phone").length, [picked]);
  function pruneSelection(kind, next) {
    setPicked(previous => {
      if (!previous.some(item => item.kind === kind)) return previous;
      const ids = new Set(next?.items.map(item => item.id));
      return previous.filter(item => item.kind !== kind || ids.has(item.id));
    });
  }

  function reset() {
    setMultiple(false);
    setPicked(empty);
    setNotice("");
  }
  useImperativeHandle(ref, () => ({
    switchSource(next) {
      if ((desktopAlbum && !usbAvailable) || !active || source === next || importing.current || preview) return;
      positions.current[source] = window.scrollY;
      if (browsing) peoplePositions.current[source] = window.scrollY;
      setNotice("");
      onSource(next);
    },
    pick() { if (!importing.current) setPicker(true); },
    back() {
      if (importing.current) return true;
      if (entering.current) { entering.current.abort(); entering.current = null; return true; }
      if (multiple) reset();
      else if (people) changeView({...view, people: browsing ? null : "list"});
      else return false;
      return true;
    },
  }));
  useLayoutEffect(() => {
    if (active) window.scrollTo({top: positions.current[source], behavior: "instant"});
  }, [source]);
  useLayoutEffect(() => {
    reset();
    setPicker(false);
  }, [draftToken]);
  useEffect(() => {
    if (!active) setPicker(false);
  }, [active]);
  useEffect(() => () => {
    request.current?.abort();
    thumbnails.clear();
    if (importing.current) importing.current.stop = true;
  }, [thumbnails]);
  useEffect(() => {
    if (phone || !active || !online || !cloud) return;
    const retry = () => thumbnails.retry(grid.current);
    retry();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [active, online, phone, cloud, thumbnails]);

  async function refreshCloud(background = false) {
    if (request.current || importing.current) return;
    const quiet = background === true && !!cloud;
    const controller = request.current = new AbortController();
    const {signal} = controller;
    if (!quiet) {
      setCloudLoading(true);
      setCloudError("");
    }
    try {
      await afterWorkspaceSwipe(signal);
      const path = "/api/cloud/index" + (cloud?.revision ? "?revision=" + encodeURIComponent(cloud.revision) : "");
      const page = await withRequestTimeout(child => api(path, {signal: child, cache: "no-store"}),
        30000, "等待云盘目录超时。", signal);
      await afterWorkspaceSwipe(signal);
      if (signal.aborted) return;
      const next = cloudPhotos(page, cloud);
      setCloudError("");
      if (next === cloud) thumbnails.retry(grid.current);
      else {
        setCloud(next);
        pruneSelection("cloud", next);
      }
    } catch (issue) {
      if (!quiet && !signal.aborted) setCloudError(issue.status === 404 || issue.status === 405
        ? "电脑端尚不支持云盘，请更新工作台。" : issue.message || "无法读取云盘目录。");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setCloudLoading(false);
      }
    }
  }
  // The revision also reflects mounted drives. Revalidate when returning
  // and while browsing, without blocking scrolling or starting a disk scan.
  const checkVolumes = useEffectEvent(() => {
    if (!preview && !busy && !document.hidden) void refreshCloud(true);
  });
  useEffect(() => {
    if (phone || !active || !online) return;
    checkVolumes();
    const timer = setInterval(checkVolumes, 20000);
    return () => clearInterval(timer);
  }, [phone, active, online]);

  function changeView(next) {
    if (next.mode === "time" && !byTime(next.sort)) {
      next = mode === "time" ? {...next, mode: "all"} : {...next, sort: "newest"};
    }
    if (JSON.stringify(view) === JSON.stringify(next)) return;
    if (next.people === "list" && !detail) peoplePositions.current[source] = 0;
    else if (browsing && next.people) peoplePositions.current[source] = window.scrollY;
    const apply = () => setViews(previous => ({...previous, [source]: next}));
    if (browsing && next.people?.id || detail && next.people === "list") {
      // An async warmup finishes outside the input event. A scroll before
      // React commits can expose the empty end of the old virtual window.
      flushSync(apply);
    } else {
      window.scrollTo({top: 0, behavior: "instant"});
      apply();
    }
    rememberAlbum(source, {mode: next.mode, sort: next.sort, combine: next.combine, level: next.level});
  }
  const clickPhoto = useAlbumSelection(items, multiple, toggle, show, setPicked,
    draftToken && online && !busy && (() => setMultiple(true)), importing);

  function toggle(item) {
    if (importing.current) return;
    setNotice("");
    setPicked(previous => previous.some(entry => entry.url === item.url)
      ? previous.filter(entry => entry.url !== item.url) : [...previous, item]);
  }
  function show(item, index) {
    if (importing.current || items[index] !== item) return;
    const album = cloudPreview(items, index, settings.gallery, !desktopAlbum && !!window.localaiNativePreview?.addEventListener);
    if (timeline && timeline !== catalog.items) {
      album.items = album.items.map(photo => catalog.items[photo.phoneIndex]);
    }
    onPreview(album);
  }
  async function add(batch) {
    if (!batch.length || !draftToken || importing.current) return;
    if (!online) { setNotice("请连接电脑后再添加参考图。"); return; }
    const localCount = batch.filter(item => item.kind === "phone").length;
    if (batch.length > 32 || (localCount && (!phone || localCount !== batch.length))) {
      const mb = Math.ceil(batch.reduce((bytes, item) => bytes + item.size, 0) / 1048576);
      const summary = [localCount && `${deviceLabel}上传 ${localCount} 张`, batch.length > localCount &&
        `云盘复制 ${batch.length - localCount} 张`].filter(Boolean).join("，");
      if (!window.confirm(`添加到「${projectName}」？${summary}，原图共约 ${mb.toLocaleString()} MB。`)) return;
    }
    const operation = importing.current = {stop: false};
    setProgress({done: 0, total: batch.length});
    setNotice("");
    try {
      const {added, error} = await onSelect(batch, done => setProgress(old => ({...old, done})), () => operation.stop);
      if (error) {
        if (multiple) setPicked(batch.slice(added));
        setNotice((added ? `已添加 ${added} 张。` : "") + error);
        return;
      }
      reset();
      setPicker(false);
      onDone();
    } catch (issue) {
      setNotice(issue.message || "添加失败，请重试。");
    } finally {
      importing.current = null;
      setProgress(null);
    }
  }
  function previewAction(action, index) {
    const item = preview?.items[index];
    if (!item || importing.current) return;
    if (action === "togglePick") {
      setMultiple(true);
      toggle(item);
    } else if (action === "addPicked" && (!multiple || picked.length)) {
      onPreview(null);
      void add(multiple ? picked : [item]);
    }
  }
  const tools = <div className="cloud-tools">
    {desktopAlbum && phone && !busy && <UsbControls local={local} onDisconnect={reset}/>}
    {desktopAlbum && phone && catalog?.access !== "full" ? null : busy ? <div className="cloud-row">
        <span role="status">正在添加参考图　{progress.done} / {progress.total}</span>
        <button type="button" className="button" disabled={progress.stopping} onClick={() => {
          importing.current.stop = true;
          setProgress(old => ({...old, stopping: true}));
        }}>{progress.stopping ? "正在停止…" : "停止"}</button>
    </div> : <CloudControls key={source} settings={view} {...{phone, facets, columns, loading, online, picker, multiple, reset, deviceRows}}
      refresh={() => {if (people) reload(); refresh();}}
      peopleCount={desktopAlbum ? null : album?.list.length || 0} personId={person?.id}
      modelMatches={catalog?.modelMatches} placeMatches={catalog?.placeMatches}
      count={items.length} selected={picked.length} onApply={changeView} canPick={!!draftToken}
      back={() => {setPicker(false); reset(); onDone();}} add={() => add(picked)}
      start={() => {setNotice(""); setMultiple(true);}}/>}
    {phone && !busy && catalog?.access === "limited" && <div className="cloud-row cloud-target">
      <span>仅显示已授权的相机照片</span>
      <button type="button" className="button" onClick={() => local.authorize()}>调整授权</button>
    </div>}
    {browsing && album?.partial && album.list.length > 0 && !busy &&
      <div role="status" className="cloud-row people-progress">人物索引尚未覆盖全部原图</div>}
    {tablet && browsing && !busy && <p className="tablet-photo-scope">{tabletPhotoScope}</p>}
    {phone && !busy && !error && catalog?.remaining > 0 && <div className="cloud-row phone-progress" role="status">
      <span>正在识别拍摄设备</span>
      <progress max={catalog.items.length} value={catalog.items.length - catalog.remaining}/>
      <small>{(catalog.items.length - catalog.remaining).toLocaleString()} / {catalog.items.length.toLocaleString()}</small>
    </div>}
    {multiple && !busy && <div className="cloud-row cloud-target">
      {desktopAlbum && <small className="desktop-range-hint">Shift + 单击连续选择</small>}
      <Marquee>{phoneCount > 0 && phoneCount < picked.length ? `${deviceLabel} ${phoneCount} · 云盘 ${picked.length - phoneCount}` :
        (picked.length > selectedHere ? "另选 " + (picked.length - selectedHere) + " 张 · " : "") + "添加到「" + projectName + "」"}</Marquee>
      {!browsing && <button type="button" className="button" disabled={!items.length || selectedHere === items.length}
        onClick={() => setPicked(previous => appendPhotos(previous, items))}>全选当前</button>}
      <button type="button" className="button" disabled={!picked.length} onClick={() => {setPicked(empty);setNotice("");}}>清除选择</button>
    </div>}
    {notice && <div className="cloud-row cloud-notice" role="alert"><span>{notice}</span>
      <button type="button" className="button" onClick={() => setNotice("")}>知道了</button></div>}
    {error && !(desktopAlbum && phone) && <div className="cloud-row cloud-notice" role="alert"><span>{error}</span>
      <button type="button" className="button" onClick={refresh} disabled={!phone && !online}>重试</button></div>}
  </div>;
  return <>
    <section ref={grid} className="media-library album-library cloud-library" data-person-detail={!!person || undefined}
      aria-label={phone ? deviceLabel + "相机照片" : "云盘相册"}>
      <AlbumGrid items={items} tools={tools} thumbnails={phone ? phoneTiles : thumbnails} densityKey="cloud" maintainScroll={scope}
        resourcePool={pool} holdingCovers={browsing}
        sectionsForColumns={sections} onColumnsChange={setColumns}
        selectedRanks={multiple ? ranks : null} onPreview={clickPhoto}
        labelFor={item => (multiple ? (ranks.has(item.url) ? "取消选择 " : "选择 ") : "预览 ") + item.name}
        renderOverlay={multiple ? (item, index) => <>
          <span aria-hidden="true" className="album-rank">{ranks.get(item.url)}</span>
          <button type="button" className="album-add album-enlarge" disabled={busy} aria-label={"预览大图 " + item.name}
            onClick={() => show(item, index)}><Maximize2 size={15}/></button>
        </> : picker && draftToken ? item => <button type="button" className="album-add"
          aria-label={"添加参考图 " + item.name} disabled={busy || !online} onClick={() => add([item])}><Plus size={17}/></button> : null}/>
      {people && (browsing || !filtered) && album?.list.length > 0 && <PeopleGrid key={source}
        active={active && visible} hidden={!browsing} busy={busy}
        list={peopleList} thumbnails={phone ? phoneTiles : thumbnails} restoreTop={peoplePositions.current[source]}
        onOpen={openPerson}/>}
      {people && catalog?.items.length && (browsing ? !album?.list.length : !person) ?
        <PeopleStatus {...{album, reload, detail, filtered, phone, deviceLabel}} error={peopleError}
          clear={() => changeView({...view, period:"", cameras:empty, places:empty})}/> :
      !(browsing && catalog?.items.length) && !items.length && !error && !(desktopAlbum && phone && catalog?.access !== "full") && <div className="media-library-status" role="status">
        {!phone && !online ? <><CloudOff size={24}/>等待连接电脑…</> :
          !catalog || loading ? (phone ? "正在读取" + deviceLabel + "照片…" : "正在读取云盘目录…") :
          phone && catalog.access === "none" ? <div className="phone-access">
            <Smartphone size={30}/><strong>查看{deviceLabel}相机照片</strong>
            <p>只显示 DCIM/Camera 及子目录里的照片。浏览和识别设备在本机完成，添加参考图时才上传所选照片。</p>
            <button type="button" className="primary-button" onClick={() => local.authorize()}>允许访问照片</button>
            <button type="button" className="button" onClick={() => local.authorize(true)}>前往系统设置</button>
          </div> :
          catalog.items.length ? <><Camera size={25}/>没有符合条件的照片
            <button type="button" className="button" onClick={() => changeView({...view, period:"", cameras:empty, places:empty})}>清除筛选</button></> :
            <><Camera size={25}/>{phone ? "DCIM/Camera 中暂无可访问的照片" : "电脑上还没有已索引的照片"}
              {tablet && phone && !browsing && <small>{tabletPhotoScope}</small>}</>}
      </div>}
    </section>
    {preview && <AndroidMediaPreview {...preview} picker={draftToken ? {multiple, ranks, onAction: previewAction} : null}
      animate={settings.imageTransitions} quality={settings.previewQuality} filmstrip={settings.filmstrip}
      filmstripLayout={settings.filmstripLayout} showPreviewArrows={settings.showPreviewArrows} scrollLongText={settings.scrollLongText}
      haptics={settings.filmstrip && settings.filmstripHaptics ? settings.hapticStrength : 0}
      onIndex={index => onPreview(previous => previous?.cloud ? {...previous, index} : previous)}
      onClose={() => onPreview(null)}/>}
  </>;
}

export default memo(CloudDrive);
