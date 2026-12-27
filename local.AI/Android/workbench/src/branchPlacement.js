import {connector} from "./branchTree.js";

// Leave room for the incoming connector, including at fractional zoom.
const gapX = 24, gapY = 54, margin = 40;
const overlapsRow = (node, y, other) => y > other.y - node.h - gapY && y < other.y + other.h + gapY;
const overlaps = (node, other) => node.x > other.x - node.w - gapX && node.x < other.x + other.w + gapX &&
  overlapsRow(node, node.y, other);

// For a fixed y, merge the forbidden x intervals. Only the interval containing
// the requested x matters, and either of its ends is a valid placement.
function nearestX(node, y, sorted) {
  let left = -Infinity, right = -Infinity;
  for (const other of sorted) {
    const start = other.x - node.w - gapX;
    if (start >= Math.max(node.x, right)) break;
    if (!overlapsRow(node, y, other)) continue;
    if (start >= right) left = start;
    right = Math.max(right, other.x + other.w + gapX);
  }
  if (right <= node.x) return node.x;
  return node.x - left <= right - node.x ? left : right;
}

function makeRoom(node, fixed, sorted = fixed) {
  let x = nearestX(node, node.y, sorted), y = node.y;
  let best = (x - node.x) ** 2;
  // Between consecutive obstacle boundaries the same horizontal gaps are
  // available, so the nearest point must be on this row or a boundary.
  const rows = new Set();
  for (const other of fixed) {
    rows.add(other.y - node.h - gapY);
    rows.add(other.y + other.h + gapY);
  }
  for (const row of rows) {
    const dy2 = (row - node.y) ** 2;
    if (dy2 >= best) continue;
    const column = nearestX(node, row, sorted);
    const distance = dy2 + (column - node.x) ** 2;
    if (distance < best) {
      x = column;
      y = row;
      best = distance;
    }
  }
  node.x = x;
  node.y = y;
}

export function fitBounds(nodes) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x - margin);
    top = Math.min(top, node.y - (node.root ? margin : gapY));
    right = Math.max(right, node.x + node.w + margin);
    bottom = Math.max(bottom, node.y + node.h + margin);
  }
  return {x:left, y:top, width:right - left, height:bottom - top};
}

// Pin priority belongs to this folded layout, never to the stored history.
const layoutPins = new WeakMap();

// Only mutate the caller's fresh geometry copies, in stable priority order.
export function avoidCollisions(nodes, base, movingId, panels = {}) {
  const pins = layoutPins.get(base);
  const fixed = nodes.filter(node => node.root), displaced = [];
  const priority = node => {
    const panel = panels[node.id];
    const pin = pins?.get(node.id);
    const pinTime = pin ? pin.movedAt || 1 : -1;
    const panelTime = panel?.movedAt || (panel?.moved ? 1 : 0);
    return node.expanded ? Math.max(pinTime, panelTime) : pinTime;
  };
  const ordered = nodes.filter(node => !node.root).sort((a,b) => priority(b) - priority(a));
  const moving = ordered.find(node => node.id === movingId);
  if (moving) {
    if (fixed.some(other => overlaps(moving, other))) makeRoom(moving, fixed);
    fixed.push(moving);
  }
  // Reserve every unaffected position before moving a single displaced group.
  // A collision with the dragged node cannot push an entire row out of place.
  for (const node of ordered) {
    if (node === moving) continue;
    if (fixed.some(other => overlaps(node, other))) displaced.push(node);
    else fixed.push(node);
  }
  if (!displaced.length) return;
  // Keep fixed in its original order for equal-distance row ties. Reuse the
  // horizontal ordering instead of sorting every obstacle for every stack.
  const sorted = fixed.slice().sort((a,b) => a.x - b.x);
  for (const node of displaced) {
    makeRoom(node, fixed, sorted);
    fixed.push(node);
    let at = sorted.length;
    while (at && sorted[at-1].x > node.x) at--;
    sorted.splice(at,0,node);
  }
}

export function placeBranches(tree, positions, movingId = null, avoid = true) {
  const pins = new Map();
  const nodes = tree.nodes.map(node => {
    if (node.root) return node;
    const point = positions?.[node.id];
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return {...node};
    pins.set(node.id, point);
    return {...node, x:point.x, y:point.y};
  });
  if (!pins.size) return {...tree, bounds:{x:0, y:0, width:tree.width, height:tree.height}};
  const placed = {...tree, nodes};
  layoutPins.set(placed, pins);
  if (avoid) avoidCollisions(nodes, placed, movingId);

  const groups = new Map(nodes.map(node => [node.id, node]));
  const cards = new Map();
  for (const node of nodes) for (const card of node.cards ?? []) cards.set(card.key, card);
  const edges = tree.edges.map(edge => {
    const child = groups.get(edge.to);
    const link = connector(groups.get(edge.from), child, cards.get(edge.cardKey));
    child.incomingSide = link.incomingSide;
    return {...edge, ...link};
  });
  const bounds = fitBounds(nodes);
  return Object.assign(placed, {edges, bounds, width:bounds.width, height:bounds.height});
}
