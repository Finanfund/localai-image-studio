import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {ArrowUpRight, CheckCircle2, ChevronLeft, ChevronRight, Columns2, Download, FileClock, Images,
  ListVideo, Maximize2, PauseCircle, RefreshCw, Upload, X} from "lucide-react";
import {newestOutputs} from "@workbench/albumGroups";
import {outputReview, resolvePrimary} from "@workbench/primaryImage";
import {previewImage, previewThumb} from "@workbench/projectPreview";
import {previewInputs} from "@workbench/References";
import {useDialogLightDismiss} from "@workbench/workspaceNavigation";
import {blocked, inField, useWindowEvent} from "./DesktopSession";
import {HomeDivider, StageControls, useDesktopHome} from "./HomePreferences";
export {Brand, DesktopTools, DesktopSession} from "./DesktopSession";

function useCompare(item, active) {
  const cache = useRef(new Map());
  const [image, setImage] = useState(null);
  const [loaded, setLoaded] = useState(null);
  const [held, setHeld] = useState(null);
  const [retry, setRetry] = useState(0);
  const id = outputReview(item);
  useEffect(() => {
    setHeld(null);
    if (!id || !active) return;
    const life = new AbortController();
    if (cache.current.size > 12) cache.current.clear();
    resolvePrimary(item, life.signal, cache.current).then(source => {
      if (!life.signal.aborted) setImage({id, url: source && previewImage(source)});
    }).catch(() => {if (!life.signal.aborted) setImage({id, failed:true});});
    return () => life.abort();
  }, [id, active, retry]);
  const release = () => setHeld(null);
  useWindowEvent("keyup", e => {if (e.code === "Space") release();}, active);
  useWindowEvent("blur", release, active);
  useWindowEvent("pagehide", release, !!held);
  useEffect(() => {
    if (!held) return;
    document.addEventListener("visibilitychange", release);
    return () => document.removeEventListener("visibilitychange", release);
  }, [held]);
  const valid = image?.id === id ? image : null;
  const press = () => {
    if (valid?.failed) setRetry(i => i + 1);
    else if (valid?.url && loaded === valid.url) setHeld(item.url);
  };
  return {url: valid?.url, failed: valid?.failed, loading: valid?.url && loaded !== valid.url,
    visible: !!held && held === item?.url, press, release,
    onLoad: () => setLoaded(valid.url), onError: () => setImage({id, failed:true})};
}

function useWheelPaging(canvas, select, enabled) {
  const update = useRef(select);
  useLayoutEffect(() => { update.current = select; });
  useEffect(() => {
    const node = canvas.current;
    if (!enabled || !node) return;
    let dx = 0, last = 0, used = false;
    function wheel(e) {
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY) || blocked(e)) return;
      e.preventDefault();
      const time = performance.now();
      if (time - last > 160) {used = false; dx = 0;}
      last = time;
      dx += e.deltaX * (e.deltaMode === 1 ? 16 : 1);
      if (!used && Math.abs(dx) > 48) {used = true; update.current(Math.sign(dx));}
    }
    node.addEventListener("wheel", wheel, {passive:false});
    return () => node.removeEventListener("wheel", wheel);
  }, [enabled]);
}

function horizontalWheel(event) {
  const rail = event.currentTarget;
  if (event.ctrlKey || event.metaKey || rail.scrollWidth <= rail.clientWidth ||
      Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  event.preventDefault();
  rail.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 28 : 1);
}

function useRail(node, selector) {
  useEffect(() => {
    const rail = selector ? node.current?.querySelector(selector) : node.current;
    if (!rail) return;
    rail.addEventListener("wheel", horizontalWheel, {passive:false});
    return () => rail.removeEventListener("wheel", horizontalWheel);
  }, [selector]);
}

function OutputStage({board, mainAsset, position, focused, current, currentAssets, ordered, onPreview, onInput,
  onOpen, active, onLibrary, inspector, onQueue}) {
  const [picked, updatePicked] = useState(() => position.photo);
  function setPicked(url) {
    position.photo = url;
    updatePicked(url);
  }
  const [broken, setBroken] = useState(null);
  const [retry, setRetry] = useState(0);
  const canvas = useRef(null);
  const strip = useRef(null);
  const inputs = useMemo(() => previewInputs(current, currentAssets, ordered), [current.groups, currentAssets, ordered]);
  const outputs = useMemo(() => [
    ...newestOutputs(board.active?.outputs || []),
    ...newestOutputs(board.latest?.outputs || []),
  ], [board.active?.outputs, board.latest?.outputs]);
  const files = outputs.length ? outputs : inputs;
  const focus = (focused && files.some(file => file.url === focused) ? focused : picked) || (!outputs.length && mainAsset?.url);
  useLayoutEffect(() => {
    if (focused && files.some(file => file.url === focused)) setPicked(focused);
  }, [focused, position, files]);
  const index = Math.max(0, focus ? files.findIndex(item => item.url === focus) : 0);
  const item = files[index];
  const source = item && previewImage(item);
  const compare = useCompare(item, active);
  const home = useDesktopHome();
  const grid = home.grid && files.length > 1;
  const pageStart = grid ? Math.floor(index / 4) * 4 : index;
  const tiles = files.slice(pageStart, pageStart + (grid ? 4 : 1));
  const preview = (at = index) => {
    if (!files[at]) return;
    (outputs.length ? onPreview : onInput)({items:files, index:at, fromStage:true});
  };
  function select(delta) {
    if (files[index + delta]) {
      setPicked(files[index + delta].url);
      compare.release();
    }
  }
  useRail(strip);
  useWheelPaging(canvas, select, active && files.length > 1);
  useLayoutEffect(() => {
    if (!active || !item) return;
    const rail = strip.current, button = rail?.children[index];
    if (!button) return;
    const tile = button.getBoundingClientRect(), row = rail.getBoundingClientRect();
    if (tile.left < row.left || tile.right > row.right) {
      rail.scrollLeft = button.offsetLeft - (rail.clientWidth - button.offsetWidth) / 2;
    }
  }, [index, item?.url, active, files.length, home.strip, home.filmstrip, home.pane]);
  useWindowEvent("keydown", event => {
    if (blocked(event) || inField(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target.closest?.(".pm-drag-handle,.home-divider")) return;
    const key = event.key.toLowerCase();
    if (key === "arrowleft" || key === "arrowright") {
      if (event.target.closest?.(".desk-inspector")) return;
      event.preventDefault();
      select(key === "arrowleft" ? -1 : 1);
    } else if (event.code === "Space" && !event.target.closest?.("button:not(.desk-photo,.desk-frame,.desk-compare,.desk-prev,.desk-next),a,summary")) {
      event.preventDefault();
      if (!event.repeat) compare.press();
    } else if (!event.repeat && key === "f") preview();
    else if (!event.repeat && key === "q") onQueue();
  }, active);
  const version = outputReview(item)?.split("/").at(-2);
  return <section className="desk-stage" aria-label="图片工作区">
    <header className="desk-title">
      <h2>{outputs.length ? "生成结果" : "参考图预览"}</h2>
      {item && <span className="desk-count">{index + 1} / {files.length}</span>}
      <StageControls/>
      <div className="desk-actions">
        {version && <button className="desk-icon" title="本次生成快照" aria-label="本次生成快照"
          onClick={() => onOpen(version)}><FileClock/></button>}
        {(compare.url || compare.failed) && <button className="desk-icon desk-compare" aria-label="按住对照主图" disabled={compare.loading}
          title={compare.failed ? "重新加载主图" : "按住对照提交时的主图 (空格)"}
          onPointerDown={e => {if (e.button === 0) {e.currentTarget.setPointerCapture(e.pointerId); compare.press();}}}
          onPointerUp={compare.release} onLostPointerCapture={compare.release} onPointerCancel={compare.release}
          aria-pressed={compare.visible}>{compare.failed ? <RefreshCw/> : <Columns2/>}</button>}
        {item && <a className="desk-icon" href={item.downloadUrl || item.url} download={item.downloadUrl ? "" : item.name}
          title="下载图片" aria-label="下载图片"><Download/></a>}
        {item && <button className="desk-icon" onClick={() => preview()} title="打开大图 (F)" aria-label="打开大图"><Maximize2/></button>}
      </div>
    </header>
    <div className="desk-canvas" ref={canvas}>
      {item ? <>
        <button type="button" aria-label="上一张" className="desk-icon desk-prev" onClick={() => select(-1)} disabled={!index}><ChevronLeft/></button>
        <div className="home-photos" data-count={tiles.length}>
        {tiles.map((file, offset) => {
          const at = pageStart + offset;
          if (at !== index) return <button type="button" className="desk-photo" key={at}
            aria-label={`选择第 ${at + 1} 张`} aria-pressed={false} onClick={() => setPicked(file.url)}
            onDoubleClick={() => preview(at)}>
            <img src={previewThumb(file) || previewImage(file)} alt={file.name} draggable={false}/>
          </button>;
          return broken === source ? <button key={at} className="button desk-reload" onClick={() => {setBroken(null);setRetry(n => n + 1);}}><RefreshCw size={16}/>重新载入图片</button> :
          <button type="button" key={at} className="desk-photo" onClick={() => preview()} aria-label="放大当前图片" aria-pressed={grid ? true : undefined} data-comparing={compare.visible}>
            {previewThumb(item) && <img key={previewThumb(item)} alt="" className="desk-placeholder" draggable={false} src={previewThumb(item)}/>}
            <img key={source + retry} draggable={false} alt={item.name} src={source} onError={() => setBroken(source)}
              onLoad={event => {
                const thumb = event.currentTarget.previousElementSibling;
                if (thumb?.classList.contains("desk-placeholder")) thumb.hidden = true;
              }}/>
            {compare.url && <img className="desk-primary" key={compare.url} alt="提交时的主图" draggable={false}
              src={compare.url} onLoad={compare.onLoad} onError={compare.onError}/>}
            {compare.visible && <span>提交时的主图</span>}
          </button>;
        })}
        </div>
        <button type="button" aria-label="下一张" className="desk-icon desk-next" onClick={() => select(1)} disabled={index === files.length - 1}><ChevronRight/></button>
      </> : <div className="desk-empty">
        <Images size={40} strokeWidth={1.4}/>
        <h2>添加第一张参考图</h2><p>将图片拖到这里，或直接粘贴截图</p>
        <div><button className="primary-button" onClick={() => inspector.current.querySelector('input[type=file]')?.click()}><Upload size={16}/>本地图片</button>
          <button className="button" onClick={onLibrary}>从图库选择</button></div>
      </div>}
    </div>
    <div className="desk-strip" ref={strip} aria-label="工作区胶片" style={{"--strip-size": Math.min(8, files.length)}}>
      {home.filmstrip && files.length > 1 && files.map((file, i) => <button className="desk-frame" key={file.referenceId || file.url}
        aria-pressed={index === i} title={file.name} aria-label={"第 " + (i + 1) + " 张"}
        onClick={() => setPicked(file.url)} onDoubleClick={() => preview(i)}>
        <img src={previewThumb(file) || file.url} alt="" draggable={false} loading="lazy"/>
      </button>)}
    </div>
  </section>;
}

const label = job => job?.state === "queued" ? (job.progress?.paused ? "已暂停" : "排队中") :
  job?.state === "stopping" ? "正在停止" : job?.progress?.message || (job ? "生成中" : "就绪");

function QueueBar({board, queueState, jobs, projects, projectId, projectNames, status, onSwitch, online, modal, onQueue}) {
  const dismiss = useDialogLightDismiss(modal);
  const others = (jobs || []).filter(item => item.project !== projectId);
  const otherRunning = others.find(item => item.state !== "queued");
  const current = board.active || otherRunning || board.queued[0] || others[0];
  const project = id => projectNames[id] || projects.find(p => p.id === id)?.name || "其他项目";
  const p = current?.progress;
  const running = current?.state === "running";
  const sampling = running && p?.steps > 0;
  const percent = sampling ? Math.max(0, Math.min(100, Math.round(100 * (p.step || 0) / p.steps))) : null;
  const count = board.queued.length + others.filter(job => job.state === "queued").length;
  const state = !online ? "连接中断" : current ? label(current) : queueState?.queuePaused ? "队列已暂停" :
    board.latest?.state === "error" ? "生成失败" : board.latest?.state === "cancelled" ? "已停止" :
    board.latest ? "已完成 " + board.latest.outputs.length + " 张" : "就绪";
  return <div className="desk-status">
    <div className="desk-phase" role="status" title={state}>
      {running && online ? <span className="spinner"/> : queueState?.queuePaused ? <PauseCircle/> : <CheckCircle2/>}
      <strong>{state}</strong>
    </div>
    {current === otherRunning && otherRunning && <button className="desk-link" onClick={() => onSwitch(current.project)}>
      {project(current.project)}<ArrowUpRight size={14}/></button>}
    {sampling && <span className="desk-steps">{p.step || 0} / {p.steps} 步</span>}
    {p?.total > 1 && <span className="desk-tally">{p.completed || 0} / {p.total} 张</span>}
    {running && Number.isFinite(p?.etaSeconds) && <span className="desk-eta">预计剩余 {Math.ceil(p.etaSeconds)} 秒</span>}
    {sampling && <div className="desk-progress"><progress aria-label="采样进度" max="100" value={percent}/>{percent}%</div>}
    <button className="button desk-queue-button" aria-label="打开任务队列" onClick={onQueue} title="队列 (Q)">
      <ListVideo size={18}/>队列{count > 0 && " " + count}</button>
    <dialog ref={modal} {...dismiss} className="desk-dialog desk-queue" aria-label="任务队列">
      <header><h2>任务队列</h2><button className="desk-icon" aria-label="关闭队列" onClick={() => modal.current.close()}><X/></button></header>
      {others.length > 0 && <section className="desk-others"><h3>其他项目</h3>{others.map(job =>
        <button key={job.id} onClick={() => {modal.current.close();onSwitch(job.project);}}>
          <strong>{project(job.project)}</strong><span>{label(job)}{job.progress?.steps > 0 ? " · " + job.progress.step + "/" + job.progress.steps : ""}</span><ArrowUpRight size={17}/>
        </button>)}</section>}
      <h3>{project(projectId)}</h3>
      {!board.active && !board.queued.length && <p>当前项目没有正在运行或排队的任务。</p>}
      {status}
    </dialog>
  </div>;
}

export function DesktopHome({references, prompts, ...props}) {
  const modal = useRef(null), inspector = useRef(null);
  const onQueue = () => modal.current?.showModal();
  useRail(inspector, ".reference-strip");
  return <>
    <div className="desk-view">
      <OutputStage {...props} {...{inspector, onQueue}}/>
      <QueueBar {...props} {...{modal, onQueue}}/>
    </div>
    <HomeDivider/>
    <aside className="desk-inspector" aria-label="生成编辑器" ref={inspector}>
      {references}{prompts}
    </aside>
  </>;
}
