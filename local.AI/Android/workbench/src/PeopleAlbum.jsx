import {memo, useEffect, useLayoutEffect, useRef, useState} from "react";
import {UserRound, UsersRound} from "lucide-react";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import {avatarCrop, groupPeople, peopleAnchor, peopleOffset, peopleWindow} from "./peopleGroups";
import {readPeople} from "./peopleApi";
import Marquee from "./Marquee";

// Warm only what the first screen can use, through the same bounded queues
// as AlbumGrid. Reuse those exact image elements when the grid is mounted.
export function warmPerson(items, thumbnails, pool, signal, columns) {
  const first = items.slice(0, Math.min(24, Math.max(6, columns * 4)));
  if (signal.aborted || !first.length) return Promise.resolve();
  return new Promise(resolve => {
    let ready = 0;
    const waitFor = Math.min(first.length, Math.max(2, columns));
    const waiting = [];
    const timer = setTimeout(finish, 135);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      for (const image of waiting) image.removeEventListener("load", loaded);
      resolve();
    }
    function loaded() {
      if (++ready >= waitFor) finish();
    }
    signal.addEventListener("abort", finish, {once:true});
    for (const {thumb} of first) {
      let image = pool.get(thumb);
      if (!image) {
        image = new Image();
        image.alt = "";
        image.draggable = false;
        image.decoding = "async";
        pool.set(thumb, image);
      }
      if (image.complete && image.naturalWidth) { ready++; continue; }
      image.addEventListener("load", loaded);
      waiting.push(image);
      if (!image.hasAttribute("src")) thumbnails.enqueue(image,thumb,"high",signal);
    }
    if (ready >= waitFor) finish();
    while (pool.size > 96) pool.delete(pool.keys().next().value);
  });
}

// The phone timeline is immutable across incremental camera-label updates.
// A catalog replacement (including a permission change) invalidates every
// retained photo immediately, even before the replacement read starts.
export function usePeople(source, enabled, base, filtered, browsing) {
  const [cache, setCache] = useState({});
  const saved = cache[source];
  const entry = saved?.base === base ? saved : null;
  const ready = entry && (!filtered || entry.filtered === filtered);
  function reload() {
    setCache(old => ({...old, [source]: null}));
  }
  // Read a new snapshot on return to a partial list, keeping visible rows until
  // the replacement is ready. Never switch identities inside a person detail.
  const wasList = useRef(null);
  useEffect(() => {
    const invalidate = () => setCache(old => old.phone ? {...old, phone:null} : old);
    window.addEventListener("localai:photo-access", invalidate);
    return () => window.removeEventListener("localai:photo-access", invalidate);
  }, []);
  useEffect(() => {
    if (!enabled || !browsing) { wasList.current = null; return; }
    if (wasList.current === source) return;
    if (!entry?.index) { wasList.current = source; return; } // A full read is starting below.
    if (!ready) return;
    wasList.current = source;
    if (entry.index.revision && !entry.index.partial) return;
    const controller = new AbortController(), {signal} = controller;
    async function refreshIndex() {
      await afterWorkspaceSwipe(signal);
      const index = await readPeople(source, signal, entry.index.revision);
      if (signal.aborted || !index || !index.revision) return;
      const all = await groupPeople(base, index, signal);
      const subset = filtered && await groupPeople(filtered, index, signal);
      if (!signal.aborted) setCache(old => old[source] === entry ?
        {...old, [source]: {base,index,all,filtered,subset}} : old);
    }
    refreshIndex().catch(() => {}); // A transient refresh must not discard a valid list.
    return () => controller.abort();
  }, [source, enabled, browsing, base, filtered, entry, ready]);
  useEffect(() => {
    if (saved && !entry) { reload(); return; }
    if (!enabled || !base.length || ready || entry?.error) return;
    const controller = new AbortController(), {signal} = controller;
    async function load() {
      await afterWorkspaceSwipe(signal);
      if (signal.aborted) return;
      const index = entry?.index || await readPeople(source, signal);
      if (signal.aborted) return;
      const all = entry?.all || await groupPeople(base, index, signal);
      const subset = filtered && await groupPeople(filtered, index, signal);
      await afterWorkspaceSwipe(signal);
      if (!signal.aborted) setCache(old => ({...old, [source]: {base, index, all, filtered, subset}}));
    }
    load().catch(() => {
      if (!signal.aborted) setCache(old => ({...old, [source]: {base, error: true}}));
    });
    return () => controller.abort();
  }, [source, enabled, base, filtered, entry, ready, saved]);
  return {album: ready ? (filtered ? entry.subset : entry.all) : null, error: entry?.error, reload};
}

const Avatar = memo(function Avatar({group, thumbnails}) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const image = ref.current;
    function crop() {
      Object.assign(image.style, avatarCrop(group.face, image.naturalWidth, image.naturalHeight));
      image.hidden = false;
    }
    image.addEventListener("load", crop);
    thumbnails.enqueue(image, group.cover.thumb, "high");
    return () => image.removeEventListener("load", crop);
  }, [group, thumbnails]);
  return <span className="people-avatar" aria-hidden="true">
    <UserRound size={32}/><img key={group.cover.thumb + group.face} hidden alt="" draggable={false} decoding="async" ref={ref}/>
  </span>;
});

export function PeopleGrid({active, hidden, list, thumbnails, onOpen, restoreTop, busy}) {
  const ref = useRef(null);
  const [view, setView] = useState(null);
  const initial = useRef(restoreTop);
  const previous = useRef(null);
  useLayoutEffect(() => {
    if (hidden) { initial.current = restoreTop; return; }
    if (!active) return;
    const grid = ref.current;
    const bar = grid.parentElement.querySelector(".album-tools");
    const dock = document.querySelector(".mobile-dock:not([hidden])");
    function measure() {
      let rect = grid.getBoundingClientRect();
      if (!rect.width) return;
      const scale = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      // Establish the scroll range before requesting any covers. A return
      // from a deep album must not briefly enqueue the first screen as well.
      if (initial.current !== null) {
        grid.style.height = peopleWindow(list.length, rect.width / scale, 0, 0).height + "px";
        window.scrollTo({top: initial.current, behavior: "instant"});
        initial.current = null;
        rect = grid.getBoundingClientRect();
      }
      const top = bar.getBoundingClientRect().bottom;
      const bottom = dock?.offsetHeight ? dock.getBoundingClientRect().top : innerHeight;
      const layout = peopleWindow(list.length, rect.width / scale, 0, 0);
      const old = previous.current;
      const changed = old?.list === list && (old.columns !== layout.columns ||
        Math.abs(old.pitch - layout.pitch) > .1 || old.scale !== scale);
      if (changed && old.anchor.index > 0) {
        grid.style.height = layout.height + "px";
        const target = peopleOffset(old.anchor, layout, list.length);
        window.scrollBy({top: target * scale - (top - rect.top), behavior: "instant"});
        rect = grid.getBoundingClientRect();
      }
      const offset = (top - rect.top) / scale;
      // Keep the same person through a stream of divider resize events.
      // A real scroll establishes a new anchor.
      const anchor = old?.list === list && (changed || Math.abs(old.offset - offset) < 1)
        ? old.anchor : peopleAnchor(layout, offset);
      previous.current = {list, columns: layout.columns, pitch: layout.pitch, scale, anchor, offset};
      const next = peopleWindow(list.length, rect.width / scale, (top - rect.top) / scale - 160, (bottom - rect.top) / scale + 160);
      setView(old => old && old.start === next.start && old.end === next.end &&
        old.columns === next.columns && old.pitch === next.pitch && old.height === next.height ? old : next);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    observer.observe(bar);
    window.addEventListener("scroll", measure, {passive: true});
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [active, list, hidden, restoreTop]);
  // Keep only the previously visible rows while a detail is open. Back can
  // reuse their decoded covers without flashing a placeholder or refetching.
  return <div className="people-grid" hidden={hidden} inert={hidden} ref={ref} style={{height: view?.height}} role="group" aria-label="人物相册">
    {active && view && <div style={{gridTemplateColumns: "repeat(" + view.columns + ", minmax(0, 1fr))",
      gridAutoRows: view.pitch, top: view.start / view.columns * view.pitch}}>
      {list.slice(view.start, view.end).map(group => <button key={group.id} type="button" disabled={busy}
        aria-label={"人物 " + group.id + "，" + group.photos.length + " 张"} onClick={() => onOpen(group.id)}>
        <Avatar {...{group, thumbnails}}/>
        <Marquee as="strong">{"人物 " + group.id}</Marquee>
        <small>{group.photos.length.toLocaleString()} 张</small>
      </button>)}
    </div>}
  </div>;
}

export function PeopleStatus({error, reload, album, filtered, clear, detail, phone, deviceLabel = "手机"}) {
  return <div className="media-library-status people-status" role={error ? "alert" : "status"}>
    <UsersRound size={28}/>
    {error ? <>人物索引暂时无法读取<button type="button" className="button" onClick={reload}>重试</button></> :
      !album ? "正在读取人物索引…" :
      !album.revision ? <>暂无人物索引<button type="button" className="button" onClick={reload}>重新读取</button></> :
      detail ? "此人物已不在当前索引中" :
      filtered ? <>筛选范围内没有已归组的人物<button type="button" className="button" onClick={clear}>清除筛选</button></> :
      album.partial ? <>这批原图中暂无可显示的人物<button type="button" className="button" onClick={reload}>重新读取</button></> :
      phone ? "已授权的" + deviceLabel + "照片中暂无已归组的人物" : "当前云盘照片中暂无已归组的人物"}
  </div>;
}
