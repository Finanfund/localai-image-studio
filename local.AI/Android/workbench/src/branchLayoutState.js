import {buildBranchTree, floatBranch} from "./branchTree.js";
import {placeBranches} from "./branchPlacement.js";
import {floatPanels, resolvePanels} from "./branchPanels.js";

export function imagePercent(value) {
  const percent = Number(value);
  return Number.isFinite(percent) && percent > 0 ? Math.max(75, Math.min(200, Math.round(percent))) : 100;
}

export function readLayoutSettings(storage) {
  try {
    return {avoid:storage.getItem("local.AI.branch-avoid") === "1",
      imageSize:imagePercent(storage.getItem("local.AI.branch-image-size"))};
  } catch {
    return {avoid:false, imageSize:100};
  }
}

// Preserve stacking order as well as geometry when an earlier panel reopens.
function restoreOrder(panels, remembered) {
  const next = {};
  for (const id of Object.keys(remembered)) {
    if (Object.hasOwn(panels,id)) next[id] = panels[id];
  }
  return {...next,...panels};
}

export function togglePanel(base, visible, panels, remembered, direction, view) {
  const id = visible.id;
  const next = {...panels};
  if (next[id]) {
    delete next[id];
    return next;
  }
  if (Object.hasOwn(remembered,id)) {
    next[id] = remembered[id];
    return restoreOrder(next,remembered);
  }
  // Clamp only on first opening. Avoidance may have displaced the visible
  // stack, so measure the offset from the original folded rectangle.
  const folded = base.nodes.find(node => node.id === id);
  const opened = floatBranch({nodes:[visible]},id,direction,view).nodes[0];
  next[id] = {dx:opened.x-folded.x+(opened.w-folded.w)/2,dy:opened.y-folded.y+(opened.h-folded.h)/2};
  return next;
}

export function openAllPanels(nodes, panels, remembered = {}) {
  const next = {...panels};
  for (const node of nodes) {
    if (!node.root && node.cards.length > 1 && !next[node.id]) next[node.id] = remembered[node.id] ?? {dx:0, dy:0};
  }
  return restoreOrder(next,remembered);
}

// Incoming stacks get one durable position. Reopening the map, publishing
// the first photo or polling progress must not arrange the rest of the map.
export function appendBranches(natural, pins, saved, direction, avoid, rows, previous, seen) {
  const panels = resolvePanels(natural,saved);
  const prior = new Map(previous?.nodes.map(node => [node.id,node]));
  const parents = new Map(natural.edges.map(edge => [edge.to,edge]));
  const first = new Map();
  for (const row of rows) {
    const old = first.get(row.groupKey);
    if (!old || row.created < old.created) first.set(row.groupKey,row);
  }
  const incoming = new Set();
  const loadingHistory = !seen && previous?.nodes.every(node => node.root || node.running);
  let next = pins;
  for (const node of natural.nodes) {
    if (node.root) continue;
    const pin = pins[node.id], panel = panels[node.id], edge = parents.get(node.id);
    if (panel?.moved || panel?.movedAt) continue;
    // The first board-only frame may have no parent. Correct that one
    // provisional placement once the accepted submission supplies its link.
    if (pin) {
      if (pin.autoJob && node.cards.some(card => card.version !== pin.autoJob)) {
        // Publishing a reroll into a pre-existing group cancels the temporary
        // job's anchor. The older group's own position wins.
        if (next === pins) next = {...pins};
        delete next[node.id];
      } else if (pin.autoParent === "root" && edge.from !== "root") incoming.add(node.id);
      continue;
    }
    const newlySeen = seen ? !seen.has(node.id) : previous && !loadingHistory && !prior.has(node.id);
    const pending = !seen && node.running && node.cards.every(card => card.version === node.running.version);
    const legacyParent = !previous && !seen && (pins[edge.from] || panels[edge.from]?.moved);
    if (newlySeen || pending || legacyParent) {
      incoming.add(node.id);
    }
  }
  if (!incoming.size) return next;

  if (next === pins) next = {...pins};
  // A new subtree can widen the natural tree. Keep the previous folded
  // anchors for existing neighbours. A drag always takes precedence.
  for (const node of natural.nodes) {
    const old = prior.get(node.id);
    if (!old || node.root || incoming.has(node.id) || next[node.id]) continue;
    const panel = panels[node.id];
    if (old.expanded && (!panel || panel.moved || panel.movedAt)) continue;
    const x = old.x + (old.w-node.w)/2 - (old.expanded ? panel.dx : 0);
    const y = old.y + (old.h-node.h)/2 - (old.expanded ? panel.dy : 0);
    if (x !== node.x || y !== node.y) next[node.id] = {x,y};
  }
  const existing = {...natural,nodes:natural.nodes.filter(node => !incoming.has(node.id)),
    edges:natural.edges.filter(edge => !incoming.has(edge.to) && !incoming.has(edge.from))};
  const visible = floatPanels(placeBranches(existing,next,null,false),panels,direction,avoid);
  const fixed = new Map(visible.nodes.map(node => [node.id,node]));
  const shapes = floatPanels(natural,panels,direction,false);
  const byId = new Map(shapes.nodes.map(node => [node.id,node]));
  const order = new Map(natural.nodes.map((node,index) => [node.id,index]));
  // Parents precede their children in the natural tree. Within a generation
  // use submission time, not the current queue order or the source's column.
  const levels = new Map([["root",0]]);
  for (const edge of natural.edges) levels.set(edge.to,levels.get(edge.from)+1);
  const jobs = [...incoming].sort((a,b) => levels.get(a)-levels.get(b) ||
    first.get(a).created-first.get(b).created || order.get(a)-order.get(b));
  for (const id of jobs) {
    const edge = parents.get(id), parent = fixed.get(edge.from);
    const photo = parent.cards?.find(card => card.key === edge.cardKey);
    const center = parent.x + (photo ? photo.x + photo.w/2 : parent.w/2);
    const folded = natural.nodes[order.get(id)], shape = byId.get(id);
    const node = {...shape,x:center-shape.w/2,y:parent.y+parent.h+66};
    for (const other of fixed.values()) {
      if (parents.get(other.id)?.from === parent.id && Math.abs(other.y-node.y) < 54)
        node.x = Math.max(node.x,other.x+other.w+36);
    }
    // Only this new footprint moves. A dragged obstacle may cover several
    // rows, so scan top to bottom and never search above the source.
    const band = [...fixed.values()].filter(other =>
      node.x < other.x+other.w+24 && other.x < node.x+node.w+24).sort((a,b) => a.y-b.y);
    for (const other of band) {
      if (other.y >= node.y+node.h+54) break;
      node.y = Math.max(node.y,other.y+other.h+54);
    }
    const point = {x:node.x-(shape.x-folded.x),y:node.y-(shape.y-folded.y)};
    if (edge.from === "root" && node.running) point.autoParent = "root";
    if (id.startsWith("running-")) point.autoJob = id.slice("running-".length);
    next[id] = point;
    fixed.set(id,node);
  }
  return next;
}

// The root is fixed, even when the expanded subtrees make the diagram wider.
// Keep each folded stack directly under the header of its expanded grid.
export function tidyLayout(rows, natural, panels, display) {
  const pins = {}, opened = {};
  if (!Object.keys(panels).length) return {pins, panels:opened};
  const arranged = buildBranchTree(rows, new Set(Object.keys(panels)), display);
  const shift = natural.nodes[0].x - arranged.nodes[0].x;
  const byId = new Map(natural.nodes.map(node => [node.id,node]));
  for (const node of arranged.nodes) {
    if (node.root) continue;
    const folded = byId.get(node.id);
    const x = node.x + shift + (node.w - folded.w)/2;
    if (x !== folded.x || node.y !== folded.y) pins[node.id] = {x, y:node.y};
    if (node.expanded) opened[node.id] = {dx:0, dy:(node.h - folded.h)/2};
  }
  return {pins, panels:opened};
}
