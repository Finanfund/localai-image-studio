import React, {useContext, useLayoutEffect, useMemo, useRef, useState} from "react";
import PendingTile, {LiveSlots} from "./PendingTile";
import Marquee from "./Marquee";
import {slotStatus} from "./pendingSlots";
import {jobEntry, mapJobs, nextMapJob} from "./branchJobFocus";
import {stackGesture} from "./branchStackGesture";
import {branchSelection} from "./branchSelection";
import {iconHints} from "./iconHints";
import {GitFork, ChevronDown, ChevronUp, Image as ImageIcon, LocateFixed,
  Pencil, SlidersHorizontal, Trash2} from "lucide-react";
import {canManageBranch} from "./BranchManage";
import {useBranchLayout} from "./useBranchLayout";
import {branchCamera} from "./branchCamera";
import {stackInset} from "./branchMotion";
import {previewThumb, previewImage} from "./projectPreview.js";
import "./branchMap.css";
import BranchTools from "./BranchTools";

const box = ({x, y, w, h}) => ({left:x, top:y, width:w, height:h});
const desktop = import.meta.env.VITE_LOCALAI_DESKTOP === "1";

// Safari reports trackpad pinches as GestureEvents with cumulative scale.
function trackpadZoom(surface, camera) {
  let scale = null;
  const life = new AbortController();
  function gesture(event) {
    if (!matchMedia("(pointer:fine)").matches) return;
    event.preventDefault();
    if (event.type === "gesturestart") { scale = 1; return; }
    if (event.type === "gestureend") { scale = null; return; }
    if (!scale || !Number.isFinite(event.scale) || event.scale <= 0) return;
    const rect = surface.getBoundingClientRect();
    if (!rect.width || !rect.height || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    camera.zoom(event.scale / scale, {
      x:(event.clientX - rect.left) * surface.clientWidth / rect.width,
      y:(event.clientY - rect.top) * surface.clientHeight / rect.height,
    });
    scale = event.scale;
  }
  for (const type of ["gesturestart", "gesturechange", "gestureend"])
    surface.addEventListener(type, gesture, {passive:false, signal:life.signal});
  return () => life.abort();
}

function Thumb({photo}) {
  const src = photo && (previewThumb(photo) || previewImage(photo));
  return src ? <img src={src} alt="" draggable={false} decoding="async" loading="lazy"/> : <ImageIcon size={24}/>;
}

function promptLabel(node) {
  return (node.labelNumber ? "提示词版本 " + node.labelNumber :
    node.running?.pending?.state === "queued" ? "排队中" : "生成中") + " · " + (node.title || "未命名");
}

function MapJobs({project, onLocate, busy}) {
  const slots = useContext(LiveSlots);
  const previous = useRef(null);
  const {running, queue} = mapJobs(slots, project);
  if (!running.length && !queue.length) return null;
  function cycle(list) {
    const next = nextMapJob(list, previous.current);
    previous.current = next.id;
    onLocate(next);
  }
  const current = running[0];
  const status = current && slotStatus(current.progress?.completed ?? 0, current);
  const phase = status?.percent != null ? status.percent + "%" : status?.text;
  const total = current?.progress?.total;
  const frame = total > 1 ? Math.min((current.progress.completed ?? 0) + 1, total) + "/" + total : "";
  return <div className="bm-jobs" role="group" aria-label="本项目生成任务">
    {current && <button type="button" disabled={busy} onClick={() => cycle(running)}
      title="定位生成任务" aria-label={`定位生成任务，共 ${running.length} 个，${frame} ${phase}`}>
      <LocateFixed size={16} aria-hidden="true"/>
      <strong>{current.state === "stopping" ? "停止中" : "生成中"} {running.length}</strong>
      {current.state !== "stopping" && <Marquee>{[frame, phase !== "生成中" && phase].filter(Boolean).join(" ")}</Marquee>}
    </button>}
    {!!queue.length && <button type="button" data-queue="" disabled={busy} onClick={() => cycle(queue)}
      title="依次定位排队任务" aria-label={`依次定位排队任务，共 ${queue.length} 个`}>
      <LocateFixed size={16} aria-hidden="true"/>
      <strong>{queue[0].progress?.paused ? "排队已暂停" : "排队"} {queue.length}</strong>
    </button>}
  </div>;
}

function QueuePosition({card}) {
  const job = useContext(LiveSlots)?.get(card.version) ?? card.pending;
  if (job.state !== "queued" || !Number.isInteger(job.queuePosition)) return null;
  return <span className="bm-queue-position">排队 {job.queuePosition+1}</span>;
}

function RunningCaption({card, onSnapshot}) {
  const job = useContext(LiveSlots)?.get(card.version) ?? card.pending;
  const index = job.progress?.completed ?? card.index;
  const {percent, text} = slotStatus(index, job);
  const total = job.progress?.total ?? card.pending.requested;
  return <button className="bm-running" type="button" onClick={() => onSnapshot(card)}>
    {percent != null ? "生成中 " + percent + "%" : text}
    {job.state === "queued" && Number.isInteger(job.queuePosition) ? " · 第 " + (job.queuePosition+1) + " 位" :
      total > 1 && " · " + Math.min(index+1,total) + "/" + total}
  </button>;
}

function TreeGroup({node, selected, active, onToggle, onSelect, onPreview, onSnapshot, busy, returning, titles,
  actions, byVersion, onManage, doubleTap, gesture}) {
  const multiple = node.cards.length > 1;
  const tapStack = multiple && doubleTap;
  const cover = returning || node.cover;
  const label = promptLabel(node);
  const snapshot = node.expanded && selected ? selected : cover;
  const version = byVersion.get(snapshot.version);
  const title = version?.name?.trim() || version?.progress?.queueName || version?.title || node.title;
  const locked = busy || !canManageBranch(version);
  function activate(event, card) {
    const action = gesture.activate(node, card, selected, tapStack && event.detail !== 0, event.timeStamp,
      () => card.pending ? onSnapshot(card) : onPreview(card, node.cards));
    if (action === "toggle") onToggle(node);
    else if (action === "preview") onPreview(card, node.cards);
    else if (action === "snapshot") onSnapshot(card);
    else if (action === "select") onSelect(card);
  }
  return <div className="bm-group" data-node-id={node.id} data-side={node.incomingSide ?? "top"}
    data-selected={Boolean(selected)} data-expanded={node.expanded}
    style={{...box(node), "--version":node.color}} role="group" aria-label={label}>
    {titles && <Marquee className="bm-prompt-title" lines={node.expanded ? 2 : 1}
      title={title}>{title || "未命名任务"}</Marquee>}
    {actions && <div className="bm-row-actions">
      <button type="button" aria-label="编辑名称和标签" disabled={locked}
        onClick={() => onManage("rename", snapshot)}><Pencil size={18}/></button>
      <button type="button" aria-label="查看生成快照" disabled={busy}
        onClick={() => onSnapshot(snapshot)}><SlidersHorizontal size={19}/></button>
      <button type="button" aria-label="删除这轮生成" disabled={locked}
        onClick={() => onManage("delete", snapshot)}><Trash2 size={18}/></button>
    </div>}
    {!node.expanded && cover.pending && <QueuePosition card={cover}/>}
    {node.labelNumber && <button type="button" className="bm-version" aria-label={"查看快照 · " + label} disabled={busy}
      onClick={() => onSnapshot(snapshot)}><span>V{node.labelNumber}</span></button>}
    {!node.expanded && node.running && !cover.pending &&
      <RunningCaption card={node.running} onSnapshot={onSnapshot}/>}
    {tapStack && <span className="bm-count" aria-hidden="true">{node.cards.length}</span>}
    {multiple && <button className={tapStack ? "bm-stack-toggle" : "bm-expand"} type="button" aria-expanded={node.expanded}
      aria-label={(node.expanded ? "收起" : "展开") + label + "，共 " + node.cards.length + " 张"}
      onClick={() => onToggle(node)}>
      <span>{node.cards.length}{node.expanded ? <ChevronUp size={15}/> : <ChevronDown size={15}/>}</span>
    </button>}
    {node.missingParent && <span className="bm-missing">来源不可用</span>}
    {(node.expanded ? node.cards : [cover]).map((card, index) => {
      const number = (node.expanded ? index : node.cards.indexOf(card)) + 1;
      return <div className="bm-card" key={card.key} data-card-key={card.key} style={box(card)}
        data-stack={multiple && !node.expanded} data-selected={card === selected}>
        {card.pending ? <button className="bm-photo" type="button" disabled={busy}
          aria-label={(tapStack && card !== selected ? "选择生成任务" : "查看生成进度") + "，第 " + (card.index+1) + " 张" +
            (tapStack ? node.expanded ? "，双击收起" : "，双击展开" : "")}
          onClick={event => activate(event,card)}>
          <PendingTile version={card.version} index={card.index} job={card.pending}/>
        </button> :
        <button className="bm-photo" type="button" data-version-id={card.version}
          aria-label={(card === selected ? "全屏预览" : "选择") + label + "，第 " + number + " 张" +
            (tapStack ? node.expanded ? "，双击收起" : "，双击展开" : "")}
          aria-current={active === card} aria-pressed={card === selected} disabled={busy}
          onClick={event => activate(event,card)}>
          <Thumb photo={card.output}/>
        </button>}
      </div>;
    })}
  </div>;
}

function indexTree(tree) {
  const entries = new Map();
  for (const node of tree.nodes) {
    const inset = !node.expanded && node.cards?.length > 1 ? stackInset : 0;
    node.cards?.forEach((card, index) => entries.set(card.key, {node, card, number:index + 1,
      x:node.x + card.x, y:node.y + card.y + inset, w:card.w - inset, h:card.h - inset}));
  }
  const sources = new Map(tree.edges.map(edge => [edge.to, entries.get(edge.cardKey)]));
  // All children share one origin per visible photo. Folded stacks and
  // the root each contribute one origin regardless of their child count.
  const origins = new Map();
  for (const edge of tree.edges) origins.set(edge.sourceDot ? edge.cardKey : edge.from, edge);
  return {entries, sources, origins};
}

export default function BranchMap({header, project, versions, current, tools, onPreview, onContinue, onSnapshot, onRoot,
  onManage, busy, rootPhoto, previewing, suspended = false}) {
  const [chosen, setChosen] = useState(null);
  const [gesture] = useState(stackGesture);
  const [doubleTap, showDoubleTap] = useState(() => {
    try {return localStorage.getItem("local.AI.branch-double-tap") === "1";} catch {return false;}
  });
  function setDoubleTap(value) {
    gesture.reset();
    showDoubleTap(value);
    try {localStorage.setItem("local.AI.branch-double-tap",value ? "1" : "0");} catch { /* Session only. */ }
  }
  const byVersion = useMemo(() => new Map(versions.map(v=>[v.id,v])),[versions]);
  const [actions, showActions] = useState(() => {
    try {return localStorage.getItem("local.AI.branch-actions") === "1";} catch {return false;}
  });
  function setActions(value) {
    if (value === actions) return;
    layout.prepare();
    showActions(value);
    try {localStorage.setItem("local.AI.branch-actions",value ? "1" : "0");} catch { /* Session only. */ }
  }
  const [returnKey, setReturnKey] = useState(null);
  const [titles, showTitles] = useState(() => {
    try {return localStorage.getItem("local.AI.branch-titles") === "1";} catch {return false;}
  });
  function setTitles(value) {
    if (value === titles) return;
    layout.prepare();
    showTitles(value);
    try {localStorage.setItem("local.AI.branch-titles",value ? "1" : "0");} catch { /* Session only. */ }
  }
  const surface = useRef(null), world = useRef(null), zoomLabel = useRef(null), cue = useRef(null);
  const camera = useRef(null), target = useRef(null);
  const [inertia, showInertia] = useState(() => {
    try {return localStorage.getItem("local.AI.branch-inertia") === "1";} catch {return false;}
  });
  function setInertia(value) {
    if (!value) camera.current.stopInertia();
    showInertia(value);
    try {localStorage.setItem("local.AI.branch-inertia",value ? "1" : "0");} catch { /* Session only. */ }
  }
  const layout = useBranchLayout(project, versions, camera, world, surface, titles, actions);
  const {tree, drag} = layout;
  const {entries, sources, origins} = useMemo(() => indexTree(tree), [tree]);
  const active = current && entries.get(current.version + ":" + current.index);
  const selected = chosen === null ? active : entries.get(chosen);
  const returning = entries.get(returnKey);

  const visibleSelection = selected && (selected.node.expanded || selected.node.cover === selected.card || selected === returning);
  const highlighted = visibleSelection && !selected.card.pending;
  useLayoutEffect(() => {
    target.current = {selected:busy || !highlighted ? null : selected, onContinue, inertia};
  }, [selected, highlighted, busy, onContinue, inertia]);

  useLayoutEffect(() => {
    camera.current = branchCamera(surface.current, world.current, zoomLabel.current, cue.current,
        () => target.current.selected, card => target.current.onContinue(card), drag, layout.stop,
        () => target.current.inertia && !tools.current?.open);
    const stopTrackpad = desktop && trackpadZoom(surface.current, camera.current);
    return () => {
      if (desktop) stopTrackpad();
      camera.current.dispose();
    };
  }, [drag]);

  useLayoutEffect(() => iconHints(surface.current.closest(".branch-map")), []);
  useLayoutEffect(() => gesture.reset, [gesture, project, doubleTap]);
  useLayoutEffect(() => {
    gesture.reconcile(selected?.node, selected?.card);
  }, [gesture, selected]);
  useLayoutEffect(() => {
    window.addEventListener("blur", gesture.reset);
    document.addEventListener("visibilitychange", gesture.reset);
    return () => {
      window.removeEventListener("blur", gesture.reset);
      document.removeEventListener("visibilitychange", gesture.reset);
    };
  }, [gesture]);

  useLayoutEffect(() => {
    if (busy || previewing || suspended) {
      camera.current.stopInertia();
      gesture.reset();
    }
  }, [busy, previewing, suspended]);

  useLayoutEffect(() => {
    layout.update();
  }, [tree]);

  useLayoutEffect(() => {
    // Keep the last viewed photo on top until the next explicit selection.
    if (!returning || !previewing) return;
    const view = camera.current.read();
    if (!view) return;
    const left = view.x + returning.x * view.z, top = view.y + returning.y * view.z;
    if (left + returning.w * view.z <= 0 || left >= surface.current.clientWidth ||
        top + returning.h * view.z <= 0 || top >= surface.current.clientHeight)
      camera.current.locate(returning);
  }, [returning,previewing]);

  function select(card) {
    if (card.key !== returnKey) setReturnKey(null);
    setChosen(card.key);
  }
  function display(card, cards) {
    onPreview(card, cards.filter(c => !c.pending), next => {
      select(next);
      setReturnKey(next.key);
    });
  }
  function toggle(node) {
    setReturnKey(null);
    layout.expand(node.id);
    if (node.expanded) select(node.cover);
    else if (selected?.node !== node) select(active?.node === node ? active.card : node.cover);
  }
  function collapseAll() {
    if (selected?.node.expanded) select(selected.node.cover);
    layout.collapseAll();
  }
  function locate(entry) {
    if (entry && !entry.node.expanded && entry.card !== entry.node.cover) {
      layout.expand(entry.node.id, entry.card.key);
    } else layout.moveCamera(() => camera.current.locate(entry || tree.nodes[0]));
  }
  function locateCurrent() {
    if (rootSelected || highlighted) {
      locate(selected);
      return;
    }
    setReturnKey(null);
    setChosen(null);
    locate(active);
  }
  function stopGesture() {
    layout.stop();
    camera.current.stopInertia();
  }
  function scrubZoom(factor) {
    stopGesture();
    camera.current.zoom(factor);
  }
  function locateJob(job) {
    const entry = jobEntry(entries, job);
    if (!entry) return;
    select(entry.card);
    if (!entry.node.expanded && entry.node.cards.length > 1)
      layout.expand(entry.node.id, entry.card.key);
    else layout.moveCamera(() => camera.current.locate(entry));
  }

  function inspect(card) {
    const item = entries.get(card.key);
    const source = sources.get(item.node.id);
    onSnapshot(card, {title:item.node.title, label:item.node.labelNumber ? "V"+item.node.labelNumber+" · 第 "+item.number+" 张" :
      card.pending?.state === "queued" ? "排队中" : "生成中",
      color:item.node.color, from:source ? "V"+source.node.labelNumber+" · 第 "+source.number+" 张" :
        item.node.missingParent ? "来源不可用" : "原图"});
  }
  const rootSelected = chosen === "root";
  const nodes = useMemo(() => new Map(tree.nodes.map(n => [n.id,n])), [tree]);
  const rootCard = {key:"root", output:rootPhoto};
  const toolbar = branchSelection({
    busy:busy || suspended || previewing, root:rootSelected ? rootCard : null,
    entry:visibleSelection ? selected : null, version:byVersion.get(selected?.card.version),
    canManage:canManageBranch, display, inspect, onManage, onContinue, onRoot,
  });
  return <div className="branch-map" data-workspace-swipe-ignore="" style={{"--bm-inset":stackInset + "px"}}
    onPointerDownCapture={event => {
      if (doubleTap && event.isPrimary && event.target.closest(".bm-photo")) gesture.begin();
      else gesture.reset();
    }}
    onPointerCancelCapture={gesture.reset} onWheelCapture={gesture.reset} onKeyDownCapture={gesture.reset}
    onClickCapture={event => {
      if (!event.target.closest(".bm-photo")) gesture.reset();
      // Include the header, pinned tools and keyboard activation. A synthetic
      // click after a canvas fling is suppressed by the camera itself.
      if (!event.detail || !surface.current.contains(event.target)) camera.current.stopInertia();
    }}>
    {header}
    <MapJobs project={project} onLocate={locateJob} busy={busy}/>
    <div className="bm-viewport">
      <div className="bm-surface" ref={surface} aria-label="分支图，拖动平移，双指或滚轮缩放"
        onClick={event => {
          if (!event.target.matches(".bm-world,.bm-surface")) return;
          setChosen("");
        }}
        role="region" onContextMenu={event => event.preventDefault()}>
        <div ref={world} className="bm-world" style={{width:tree.width, height:tree.height}}>
          <svg className="bm-lines" aria-hidden="true" width={tree.width} height={tree.height}>
            <defs>
              <marker id="bm-end" markerUnits="userSpaceOnUse" orient="auto" refX="11" refY="6" markerWidth="12" markerHeight="12">
                <polygon points="0,0 12,6 0,12" fill="#a8c5df" stroke="none"/>
              </marker>
              <marker id="bm-start" markerUnits="userSpaceOnUse" refX="6" refY="6" markerWidth="12" markerHeight="12">
                <circle cx="6" cy="6" r="4.5" fill="#def3ff" stroke="#20354c" strokeWidth="2"/>
              </marker>
              <marker id="bm-start-selected" markerUnits="userSpaceOnUse" refX="8" refY="8" markerWidth="16" markerHeight="16">
                <circle cx="8" cy="8" r="6" fill="#53daff" stroke="#092c44" strokeWidth="2.5"/>
              </marker>
            </defs>
            {tree.edges.map(edge => {
              const node = nodes.get(edge.to);
              const card = selected?.node === node && node.expanded ? selected.card :
                returning?.node === node ? returning.card : node.cover;
              const id = "bm-line-"+edge.to;
              return <React.Fragment key={edge.to}>
                <defs><path id={id} data-child={edge.to} d={edge.path}/></defs>
                {!edge.sourceDot && <use href={"#"+id} markerEnd="url(#bm-end)"
                  data-lit={selected?.node === node || selected?.card.key === edge.cardKey}/>}
                <use href={"#"+id} className="bm-link" onClick={() => {if (!busy) inspect(card);}}/>
              </React.Fragment>;
            })}
          </svg>
          {tree.nodes.map(node => node.root ?
            <button type="button" key={node.id} data-node-id="root" className="bm-root" style={box(node)}
              aria-pressed={rootSelected} disabled={busy} aria-label="原图"
              onClick={() => {if (rootSelected && rootPhoto) display(rootCard,[rootCard]); else setChosen("root");}}>
              <Thumb photo={rootPhoto}/><span>原图</span>
            </button> :
            <TreeGroup key={node.id} node={node} {...{titles,actions,byVersion,onManage,doubleTap,gesture}}
              selected={selected?.node === node ? selected.card : null} active={active?.node === node ? active.card : null}
              returning={returning?.node === node ? returning.card : null}
              onToggle={toggle} onSelect={select} onPreview={display} onSnapshot={inspect} busy={busy}/>)}
          <svg className="bm-lines bm-over-links" aria-hidden="true" width={tree.width} height={tree.height}>
          {tree.edges.map(edge => edge.sourceDot && <React.Fragment key={edge.to}>
            <use href={"#bm-line-"+edge.to} className="bm-link-halo"/>
            <use href={"#bm-line-"+edge.to} markerEnd="url(#bm-end)"
              data-lit={selected?.node.id === edge.to || selected?.card.key === edge.cardKey}/>
          </React.Fragment>)}
          {Array.from(origins, ([key, edge]) => {
            // Reference the animated path itself so the marker follows its M during a drag.
            const lit = edge.sourceDot ? selected?.card.key === key :
              edge.from === "root" ? rootSelected : selected?.node.id === edge.from;
            return <use key={key} href={"#bm-line-"+edge.to} stroke="none" fill="none"
              markerStart={lit ? "url(#bm-start-selected)" : "url(#bm-start)"}/>;
          })}
          </svg>
        </div>
        <div ref={cue} className="bm-cue" hidden role="status">
          <span>继续放大可新开分支</span><strong>松手选择提示词来源 · 回捏取消</strong>
        </div>
      </div>
      {layout.notice && <small className="bm-notice" role="status">{layout.notice}</small>}
    </div>
    <BranchTools {...{tools, zoomLabel, titles, setTitles, actions, setActions, inertia, setInertia}} versionCount={tree.versionCount}
      doubleTap={doubleTap} setDoubleTap={setDoubleTap}
      selectionActions={{
        preview:<button type="button" className="bm-preview" aria-label="预览" title="预览" disabled={!toolbar.preview}
          onClick={toolbar.preview}>预览</button>,
        snapshot:<button type="button" className="bm-snapshot" aria-label="快照" title="快照" disabled={!toolbar.snapshot}
          onClick={toolbar.snapshot}>快照</button>,
        remove:!actions && <button type="button" className="bm-delete" data-icon-hint="删除这轮生成"
          aria-label="删除这轮生成" disabled={!toolbar.deleteRound}
          title="删除这轮生成" onClick={toolbar.deleteRound}><Trash2 size={18} aria-hidden="true"/></button>,
        continueBranch:<button type="button" className="bm-continue" aria-label="新建分支" title="新建分支"
          data-icon-hint="用当前图片新建分支" disabled={!toolbar.continueBranch} onClick={toolbar.continueBranch}>
          <GitFork size={19} aria-hidden="true"/>
        </button>,
      }}
      defaultExpanded={layout.defaultExpanded} setDefaultExpanded={layout.setDefaultExpanded}
      avoid={layout.avoid} setAvoid={layout.setAvoid} imageSize={layout.imageSize} setImageSize={layout.setImageSize}
      expandAll={layout.expandAll} collapseAll={collapseAll} canExpand={layout.canExpand} canCollapse={layout.canCollapse}
      direction={layout.direction} chooseDirection={layout.chooseDirection}
      stopGesture={stopGesture} scrubZoom={scrubZoom}
      zoom={factor => layout.moveCamera(() => camera.current.zoom(factor))}
      fit={() => layout.moveCamera(() => camera.current.fit())} locate={locateCurrent} tidy={layout.tidy}/>
  </div>;
}
