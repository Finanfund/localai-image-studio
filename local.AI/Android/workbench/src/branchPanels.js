import {sourceAnchor} from "./branchConnector.js";
import {publishedGroup} from "./branchRunning.js";
import {connector, floatBranch} from "./branchTree.js";
import {avoidCollisions, fitBounds} from "./branchPlacement.js";

function validOffset(offset) {
  return Number.isFinite(offset?.dx) && Number.isFinite(offset?.dy);
}

export function resolvePanels(tree, panels, known) {
  if (!panels || typeof panels !== "object" || Array.isArray(panels)) return {};
  const entries = Object.entries(panels);
  const resolved = new Map();
  let changed = false;
  for (const [id, offset] of entries) {
    if (!id || !validOffset(offset)) {
      changed = true;
      continue;
    }
    const key = tree ? publishedGroup(tree, id) : id;
    if (key !== id) {
      changed = true;
      // A provisional job joining a known stack cannot supply a dormant
      // expansion position for a different stack.
      if (known?.has(key)) continue;
      // The most recently dragged panel wins if a reroll joins an existing stack.
      const existing = resolved.get(key) ?? panels[key];
      if (validOffset(existing) && (existing.movedAt ?? 0) >= (offset.movedAt ?? 0)) continue;
    }
    if (resolved.has(key) && (resolved.get(key).movedAt ?? 0) > (offset.movedAt ?? 0)) continue;
    resolved.set(key, offset);
  }
  return changed ? Object.fromEntries(resolved) : panels;
}

export function readPanels(storage, key) {
  try {
    return resolvePanels(null, JSON.parse(storage.getItem(key)));
  } catch {
    return {};
  }
}

export function writePanels(storage, key, panels) {
  const saved = resolvePanels(null, panels);
  if (Object.keys(saved).length) storage.setItem(key, JSON.stringify(saved));
  else storage.removeItem(key);
}

function connectPanels(tree, folded, overlays, reconnectAll) {
  const sources = new Map(), sides = new Map();
  let changed = false;
  const edges = tree.edges.map(edge => {
    const openParent = overlays.get(edge.from);
    if (!reconnectAll && !openParent && !overlays.has(edge.to)) return edge;
    const parent = openParent ?? folded.get(edge.from);
    const child = overlays.get(edge.to) ?? folded.get(edge.to);
    let source;
    if (edge.cardKey != null) {
      if (!sources.has(parent)) sources.set(parent, new Map(parent.cards.map(card => [card.key, card])));
      source = sources.get(parent).get(edge.cardKey);
    }
    // An open grid can have several rows and columns. Each outgoing
    // link originates on the actual source photo in its own row and column.
    const photo = source && openParent
      ? {...source, id:parent.id, x:parent.x + source.x, y:parent.y + source.y}
      : null;
    const {path, incomingSide} = photo ? connector(photo, child) : connector(parent, child, source);
    sides.set(child.id, incomingSide);
    changed = true;
    const link = {...edge, path, incomingSide};
    if (photo) link.sourceDot = sourceAnchor(photo);
    return link;
  });
  if (!changed) return tree;
  const nodes = tree.nodes.map(node => {
    const side = sides.get(node.id);
    return side && side !== (node.incomingSide ?? "top") ? {...node, incomingSide:side} : node;
  });
  return {...tree, nodes, edges};
}

export function floatPanels(base, panels, direction, avoid = false, movingId = null) {
  const resolved = resolvePanels(base, panels);
  const entries = Object.entries(resolved);
  if (!entries.length && !avoid) return base;
  const groups = new Map(base.nodes.map(node => [node.id, avoid ? {...node} : node]));
  const overlays = new Map();
  let panBounds = base.panBounds ?? base.bounds ?? {x:0, y:0, width:base.width, height:base.height};
  for (const [id, {dx, dy, cx, cy}] of entries) {
    const group = groups.get(id);
    if (!group || group.root || group.cards.length < 2) continue;
    const anchor = {...group, x:Number.isFinite(cx) ? cx - group.w/2 : group.x + dx,
      y:Number.isFinite(cy) ? cy - group.h/2 : group.y + dy};
    // Reuse the single-stack geometry with a one-node tree. Its pan bounds
    // include this panel's margin and all panels accumulated so far.
    const result = floatBranch({nodes:[anchor], bounds:panBounds}, id, direction);
    overlays.set(id, result.nodes[0]);
    panBounds = result.panBounds;
  }
  if (!overlays.size && !avoid) return base;
  const nodes = [...groups.values()].filter(node => !overlays.has(node.id)).concat([...overlays.values()]);
  if (avoid) {
    // Resolve once at the final sizes. Folded placeholders are not obstacles.
    // Break equal timestamps by tree order, independent of panel z-order.
    const actual = [...groups.values()].map(node => overlays.get(node.id) ?? node);
    avoidCollisions(actual, base, movingId, resolved);
    const bounds = fitBounds(nodes);
    return connectPanels({...base, nodes, bounds, panBounds:bounds, width:bounds.width, height:bounds.height},
      groups, overlays, true);
  }
  const tree = {...base, nodes, panBounds};
  return connectPanels(tree, groups, overlays);
}
