import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {buildBranchTree} from "./branchTree";
import {placeBranches} from "./branchPlacement";
import {publishedPins} from "./branchRunning";
import {floatPanels, readPanels, resolvePanels, writePanels} from "./branchPanels";
import {applyBranchDefaults, expandSinceKey, readExpandSince, readSeenGroups} from "./branchDefaults";
import {dragLayer, rememberTree, tweenTree} from "./branchMotion";
import {appendBranches, imagePercent, openAllPanels, readLayoutSettings, tidyLayout, togglePanel} from "./branchLayoutState";

function loadPins(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch { /* The natural tree is always available. */ }
  return {};
}

// Coordinates are a viewing preference on this device. The history and
// generation snapshots never change when the graph is moved or arranged.
export function useBranchLayout(project, versions, camera, world, surface, titles, actions) {
  const key = "local.AI.branch-layout.v1:" + project;
  const [pins, setPins] = useState(() => loadPins(key));
  const panelKey = "local.AI.branch-open.v1:" + project;
  const [saved, setSaved] = useState(() => readPanels(localStorage,panelKey));
  const memoryKey = "local.AI.branch-positions.v1:" + project;
  const [positions, setPositions] = useState(() => readPanels(localStorage,memoryKey));
  const seenKey = "local.AI.branch-seen.v1:" + project;
  const [seen, setSeen] = useState(() => readSeenGroups(localStorage,seenKey));
  // The first frame may contain only board placeholders. It is not yet a
  // baseline for positioning all the older stacks in the first index.
  const placementSeen = useMemo(() => seen && [...seen].some(id => !id.startsWith("running-"))
    ? seen : undefined, [seen]);
  const [since, setSince] = useState(() => readExpandSince(localStorage));
  const latest = useRef(null);
  const [frozen, setFrozen] = useState(null);
  const rows = frozen ?? versions;
  const [notice, setNotice] = useState("");
  const [direction, setDirection] = useState(() => {
    try {
      const saved = localStorage.getItem("local.AI.branch-direction");
      if (["horizontal","vertical"].includes(saved)) return saved;
    } catch { /* Keep the session default. */ }
    return "compact";
  });
  const [{avoid,imageSize}, setSettings] = useState(() => readLayoutSettings(localStorage));
  const natural = useMemo(() => buildBranchTree(rows, undefined, {titles,actions,imageSize}), [rows,titles,actions,imageSize]);
  const {panels,seen:nextSeen} = useMemo(() => applyBranchDefaults(natural,rows,saved,pins,seen,since),
    [natural,rows,saved,pins,seen,since]);
  const remembered = useMemo(() => resolvePanels(natural,positions,seen), [natural,positions,seen]);
  const resolvedPins = useMemo(() => appendBranches(natural,publishedPins(natural,pins),panels,direction,
    avoid,rows,latest.current?.tree,placementSeen), [natural,pins,panels,direction,avoid,rows,placementSeen]);
  const base = useMemo(() => placeBranches(natural,resolvedPins,null,false), [natural,resolvedPins]);
  const tree = useMemo(() => floatPanels(base,panels,direction,avoid), [base,panels,direction,avoid]);
  function storePanels(next) {
    try { writePanels(localStorage,panelKey,next); setNotice(""); }
    catch {setNotice("展开位置只保留到关闭分支图。");}
    setSaved(next);
  }
  function rememberPositions(next) {
    try { writePanels(localStorage,memoryKey,next); }
    catch { setNotice("收起前的位置只保留到关闭分支图。"); }
    setPositions(next);
  }
  function forgetPosition(id) {
    if (!Object.hasOwn(remembered,id)) return;
    const next = {...remembered};
    delete next[id];
    rememberPositions(next);
  }
  function viewport() {
    return {...camera.current.read(),width:surface.current.clientWidth,height:surface.current.clientHeight};
  }
  const canExpand = tree.nodes.some(n => !n.root && n.cards.length > 1 && !n.expanded);
  const canCollapse = tree.nodes.some(n => n.expanded);
  function prepare(kind = "settings", id, focus) {
    stop();
    upcoming.current = {kind,id,focus,before:rememberTree(world.current,tree,camera.current,id)};
  }
  function setAvoid(value) {
    if (value === avoid) return;
    prepare();
    setSettings(current => ({...current,avoid:value}));
    try {localStorage.setItem("local.AI.branch-avoid",value ? "1" : "0");} catch { /* Session only. */ }
  }
  function setDefaultExpanded(value) {
    if (Boolean(since) === value) return;
    const timestamp = value ? Date.now() / 1000 : 0;
    setSince(timestamp);
    try { localStorage.setItem(expandSinceKey,String(timestamp)); }
    catch { setNotice("默认展开设置只保留到关闭分支图。"); }
  }
  function setImageSize(value) {
    const percent = imagePercent(value);
    if (percent === imageSize) return;
    prepare();
    setSettings(current => ({...current,imageSize:percent}));
    try {localStorage.setItem("local.AI.branch-image-size",String(percent));} catch { /* Session only. */ }
  }
  function chooseDirection(value) {
    if (direction === value) return;
    if (canCollapse) prepare();
    setDirection(value);
    try { localStorage.setItem("local.AI.branch-direction",value); } catch { /* Session only. */ }
  }
  useLayoutEffect(() => {
    if (saved !== panels) storePanels(panels);
    if (positions !== remembered) rememberPositions(remembered);
    if (seen !== nextSeen) {
      setSeen(nextSeen);
      try { localStorage.setItem(seenKey,JSON.stringify([...nextSeen])); }
      catch { setNotice("新节点的展开记录只保留到关闭分支图。"); }
    }
  }, [saved,panels,positions,remembered,seen,nextSeen,seenKey]);
  const active = useRef(null), upcoming = useRef(null), finish = useRef(null);
  const stop = () => {finish.current?.(); finish.current = null;};

  function storePins(next) {
    try {
      if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setNotice("");
    } catch {setNotice("布局只保留到关闭分支图。");}
    setPins(next);
  }
  useLayoutEffect(() => {
    latest.current = {natural, tree, base, rows, avoid, pins:resolvedPins, panels, direction, storePins, storePanels, forgetPosition};
  });
  useEffect(() => {
    if (pins !== resolvedPins) storePins(resolvedPins);
  }, [pins,resolvedPins]);
  const drag = useMemo(() => {
    function compute(a) {
      if (!a.start.expanded) {
        a.nextPins = {...a.pins,[a.id]:{...a.point,movedAt:a.time}};
        const nextBase = placeBranches(a.natural,a.nextPins,a.id,false);
        return floatPanels(nextBase,a.panels,a.direction,a.avoid,a.id);
      }
      // Keep the expanded panel's drag independent of the folded pin.
      const delta = a.panels[a.id];
      const dx = delta.dx + a.point.x - a.start.x, dy = delta.dy + a.point.y - a.start.y;
      const next = {...a.panels};
      delete next[a.id];
      next[a.id] = {dx,dy,moved:true, movedAt:a.time,
        cx:a.point.x + a.start.w/2, cy:a.point.y + a.start.h/2};
      a.nextPanels = next;
      return floatPanels(a.base,next,a.direction,a.avoid,a.id);
    }
    return {
      start(id) {
        const state = latest.current;
        const start = state.tree.nodes.find(n => n.id === id);
        if (!start || start.root) return;
        stop();
        // Do not unmount the captured task element when its first image
        // arrives under the user's finger. Apply the new rows on release.
        setFrozen(state.rows);
        active.current = {...state,id,start,time:Date.now(),layer:dragLayer(world.current,state.tree,id)};
      },
      move(id, dx, dy) {
        const a = active.current;
        if (!a || a.id !== id) return;
        a.point = {x:a.start.x + dx, y:a.start.y + dy};
        if (a.frame) return;
        a.frame = requestAnimationFrame(() => {
          a.frame = null;
          a.layer.draw(compute(a), a.point);
        });
      },
      end(id, commit) {
        const a = active.current;
        if (!a || a.id !== id) return;
        active.current = null;
        cancelAnimationFrame(a.frame);
        const save = commit && a.point && a.tree === latest.current.tree;
        const before = save ? rememberTree(world.current, a.layer.read(), camera.current) : null;
        a.layer.clear();
        setFrozen(null);
        if (!save) return;
        if (a.frame || (!a.nextPanels && !a.nextPins)) compute(a);
        upcoming.current = {kind:"drag", before};
        if (a.nextPanels) a.storePanels(a.nextPanels);
        else a.storePins(a.nextPins);
        // A folded drag establishes a new origin. A dragged open panel has
        // its own new center and will be last in the stacking order.
        a.forgetPosition(id);
      },
    };
  }, [world,camera]);

  // Register after camera initialization in the caller.
  function update() {
    const change = upcoming.current;
    upcoming.current = null;
    stop();
    if (active.current) drag.end(active.current.id,false);
    camera.current.update(tree, null, Boolean(change));
    if (change?.kind === "tidy") camera.current.fit();
    if (change?.focus) {
      const node = tree.nodes.find(n => n.id === change.id);
      const card = node?.cards.find(c => c.key === change.focus);
      if (card) camera.current.locate({...card, x:node.x+card.x, y:node.y+card.y});
    }
    if (change?.before) finish.current = tweenTree(world.current, camera.current, change.before, tree,
      change.kind === "tidy" ? 325 : change.kind === "drag" ? 105 : 250);
  }

  function expand(id, focus=null) {
    const visible = tree.nodes.find(n => n.id === id);
    if (!visible || visible.root || visible.cards.length < 2) return;
    prepare("expand",id,focus);
    storePanels(togglePanel(base,visible,panels,remembered,direction,viewport()));
    if (visible.expanded) rememberPositions({...remembered,...panels});
  }
  function expandAll() {
    if (!canExpand) return;
    prepare("expand");
    storePanels(openAllPanels(base.nodes,panels,remembered));
  }
  function collapseAll() {
    if (!canCollapse) return;
    prepare("expand");
    storePanels({});
    rememberPositions({...remembered,...panels});
  }
  function tidy() {
    prepare("tidy");
    const next = tidyLayout(rows,natural,panels,{titles,actions,imageSize,direction});
    storePanels(next.panels);
    storePins(next.pins);
    rememberPositions({});
  }
  function moveCamera(action) {
    stop();
    const before = rememberTree(world.current,tree,camera.current);
    action();
    finish.current = tweenTree(world.current,camera.current,before,tree,190);
  }
  useLayoutEffect(() => {
    const element = surface.current;
    for (const type of ["pointerdown","wheel","gesturestart"]) element.addEventListener(type,stop,true);
    return () => {
      stop();
      if (active.current) drag.end(active.current.id,false);
      for (const type of ["pointerdown","wheel","gesturestart"]) element.removeEventListener(type,stop,true);
    };
  }, [drag,surface]);
  return {tree, drag, update, expand, tidy, moveCamera, notice, stop,
    prepare, direction, chooseDirection, avoid, setAvoid, imageSize, setImageSize,
    defaultExpanded:Boolean(since), setDefaultExpanded, expandAll, collapseAll, canExpand, canCollapse};
}
