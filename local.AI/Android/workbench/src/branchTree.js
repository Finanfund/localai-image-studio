import {connector} from "./branchConnector.js";
export {connector};
import {missingSlots} from "./pendingSlots.js";

// Fixed stops keep old versions recognisable when new jobs arrive.
// Continue into darker reds instead of cycling back through blue.
const palette = ["#5062c5","#2071b3","#00798e","#007969","#37773c",
  "#696f1e","#906207","#ae5010","#bb3c23","#bd2831"];
export const versionRamp = "linear-gradient(90deg," + palette.join(",") + ")";
export function versionColor(index) {
  if (index < palette.length) return palette[index];
  const t = 1 - 8 / (index - palette.length + 9);
  return `hsl(${(356-22*t).toFixed(5)}, 68%, ${(45-18*t).toFixed(5)}%)`;
}

const gap = 6;
const margin = 40, siblingGap = 36, levelGap = 66;
const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;

function sizeGroup(node, expanded, direction = "grid", cardW, cardH) {
  node.cards.sort((a, b) => a.created - b.created || compare(a.version, b.version) || a.index - b.index);
  node.expanded = expanded.has(node.id) && node.cards.length > 1;
  const count = node.cards.length;
  node.columns = !node.expanded || direction === "vertical" ? 1 :
    direction === "horizontal" ? count : direction === "compact" ? Math.ceil(Math.sqrt(count)) : Math.min(4, count);
  node.rows = node.expanded ? Math.ceil(node.cards.length / node.columns) : 1;
  node.w = gap + node.columns * (cardW + gap);
  // Keep optional controls outside the images in both floating and folded groups.
  const top = node.titled ? (node.expanded ? 48 : 28) : 0;
  node.h = top + gap + node.rows * (cardH + gap) + (node.managed ? 44 : 0);
  node.cards.forEach((card, i) => {
    const slot = node.expanded ? i : 0;
    const last = direction === "compact" && Math.floor(slot / node.columns) === node.rows-1;
    const indent = last ? (node.columns * node.rows - count) / 2 : 0;
    card.x = gap + (indent + slot % node.columns) * (cardW + gap);
    card.y = top + gap + Math.floor(slot / node.columns) * (cardH + gap);
    card.w = cardW;
    card.h = cardH;
  });
}

// Place the temporary grid after layout and collision resolution. Connectors
// stay anchored to the underlying stack. Only extend the pan limits, never fit.
export function floatBranch(tree, id, direction, view) {
  const base = id && tree.nodes.find(node => node.id === id);
  if (!base || base.root || base.cards.length < 2) return tree;
  const panel = {...base, cards:base.cards.map(c => ({...c}))};
  sizeGroup(panel, new Set([id]), direction, base.cards[0].w, base.cards[0].h);
  panel.cover = panel.cards.find(c => c.key === base.cover.key);
  const place = (axis, size, extent, padding) => {
    const ideal = base[axis] + (base[size] - panel[size])/2;
    if (!view) return ideal;
    const lo = (10 - view[axis])/view.z, hi = (view[extent] - padding - view[axis])/view.z - panel[size];
    // A long single row/column may exceed the screen. Reveal its first
    // card and let the ordinary canvas pan reach the rest.
    return Math.max(lo, Math.min(ideal, hi));
  };
  panel.x = place("x","w","width",10);
  panel.y = place("y","h","height",view?.width < 960 ? 74 : 10);
  const bounds = tree.bounds ?? {x:0,y:0,width:tree.width,height:tree.height};
  const x = Math.min(bounds.x,panel.x-margin), y = Math.min(bounds.y,panel.y-margin);
  const width = Math.max(bounds.x+bounds.width,panel.x+panel.w+margin)-x;
  const height = Math.max(bounds.y+bounds.height,panel.y+panel.h+margin)-y;
  return {...tree, nodes:tree.nodes.map(n => n === base ? panel : n), panBounds:{x,y,width,height}};
}

function collectGroups(versions, expanded, display, cardW, cardH) {
  const groups = new Map(), photos = new Map(), prompts = new Map();
  // Assign numbers by the first submission, independent of which reroll is on top.
  const ordered = versions.slice().sort((a, b) => a.created - b.created || compare(a.id, b.id));
  for (const version of ordered) {
    const {groupKey, promptKey, parent, referenceCount, primaryAsset, missingParent = false} = version;
    const title = version.progress?.queueName || version.title;
    const slots = [...(version.outputs ?? [])];
    if (version.state === "running" || version.state === "queued") {
      const missing = missingSlots(version).reverse();
      if (!missing.length && !slots.length) missing.push(0);
      for (const index of missing) slots.push({index, pending:true});
    } else if (version.state === "stopping" && !slots.length) slots.push({index:0, pending:true});
    slots.forEach((output, position) => {
      if (!output) return;
      if (!groups.has(groupKey)) {
        if (promptKey != null && !prompts.has(promptKey)) prompts.set(promptKey, prompts.size);
        const colorIndex = prompts.get(promptKey);
        const node = {id:groupKey, promptKey, title, parent, primaryAsset, referenceCount, missingParent,
          titled:display?.titles, managed:display?.actions,
          colorIndex, labelNumber:colorIndex == null ? null : colorIndex + 1,
          color:colorIndex == null ? "#486378" : versionColor(colorIndex), cards:[]};
        groups.set(groupKey, {node, children:[]});
      }
      const group = groups.get(groupKey);
      // public_job compacts deleted outputs but retains their original URL slots.
      const index = output.index ?? position;
      const card = {key:`${version.id}:${index}`, version:version.id, index, output,
        created:output.pending ? Infinity : output.generatedAt ?? version.created, used:false};
      if (output.pending) {
        card.pending = version;
        group.node.running ??= card;
      }
      group.node.cards.push(card);
      if (!card.pending) photos.set(card.key, {group, card});
    });
  }
  for (const {node} of groups.values()) sizeGroup(node, expanded, display?.direction, cardW, cardH);
  return {groups, photos, versionCount:prompts.size};
}

function linkGroups(root, groups, photos) {
  // Follow parent chains iteratively so even deep or damaged histories terminate.
  const linked = new Set();
  for (const group of groups.values()) {
    const chain = new Set();
    let child = group;
    while (!linked.has(child)) {
      linked.add(child);
      chain.add(child);
      const {parent} = child.node;
      const source = parent && photos.get(`${parent.version}:${parent.index}`);
      if (!source || chain.has(source.group)) {
        if (parent) child.node.missingParent = true;
        root.children.push(child);
        break;
      }
      source.card.used = true;
      child.source = source.card;
      source.group.children.push(child);
      child = source.group;
    }
  }
  for (const {node, children} of groups.values()) {
    node.cover = node.cards.findLast(card => !card.pending) ?? node.running;
    for (const card of node.cards) if (card.used) node.cover = card;
    // Lay out siblings beneath their source columns, keeping ties in submission order.
    children.sort((a, b) => a.source.x - b.source.x);
  }
}

export function buildBranchTree(versions, expanded = new Set(), display) {
  const percent = display?.imageSize;
  const scale = Number.isFinite(percent) ? Math.max(75, Math.min(200, percent)) / 100 : 1;
  const cardW = 154 * scale, cardH = 128 * scale;
  const root = {node:{id:"root", root:true, w:cardW+2*gap, h:cardH+2*gap}, children:[], level:0, left:margin};
  const {groups, photos, versionCount} = collectGroups(versions, expanded, display, cardW, cardH);
  linkGroups(root, groups, photos);

  const order = [root], heights = [];
  for (const {node, children, level} of order) {
    heights[level] = Math.max(heights[level] ?? 0, node.h);
    for (const child of children) {
      child.level = level + 1;
      order.push(child);
    }
  }
  // Reserve room for the child subtrees side by side, or the group's own grid
  // if wider. A chain of single children never adds width.
  for (let i = order.length - 1; i >= 0; i--) {
    const group = order[i];
    group.childrenWidth = group.children.reduce((sum, child) => sum + child.width + siblingGap, 0);
    if (group.children.length) group.childrenWidth -= siblingGap;
    group.width = Math.max(group.node.w, group.childrenWidth);
  }
  const tops = [margin], edges = [];
  for (const [level, height] of heights.entries()) tops.push(tops[level] + height + levelGap);
  for (const {node, children, left, level, width, childrenWidth} of order) {
    node.x = left + (width - node.w) / 2;
    node.y = tops[level];
    let start = left + (width - childrenWidth) / 2;
    for (const child of children) {
      child.left = start;
      start += child.width + siblingGap;
    }
  }
  for (const {node, children} of order) {
    for (const child of children) edges.push(connector(node, child.node, child.source));
  }
  return {nodes:order.map(group => group.node), edges, versionCount, width:root.width + 2 * margin,
    height:tops[heights.length] - levelGap + margin};
}
