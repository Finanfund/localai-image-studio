import {connector, sourceAnchor} from "./branchConnector.js";

// Interpolate the camera, photographed groups, and Bezier links on one clock.
// No DOM measurements during animation, and no React updates per frame.
export const wantsMotion = () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
export const stackInset = 6;
const mix = (a, b, t) => a + (b - a) * t;
const shift = (x, y) => "translate3d(" + x + "px," + y + "px,0)";
const nodesIn = world => new Map(Array.from(world.querySelectorAll("[data-node-id]"), el => [el.dataset.nodeId, el]));
const edgesIn = world => new Map(Array.from(world.querySelectorAll("path[data-child]"), el => [el.dataset.child, el]));

export function rememberTree(world, tree, camera) {
  const view = camera?.read();
  if (!view || !wantsMotion()) return null;
  // Keep the actual visible cover of each folded stack, including preview returns.
  const groups = new Map();
  for (const [id, el] of nodesIn(world)) {
    const cards = [...el.querySelectorAll(".bm-card")];
    groups.set(id, {front:cards[0]?.dataset.cardKey, cards});
  }
  return {tree, view, groups};
}

export function tweenTree(world, camera, previous, next, duration = 255) {
  const to = camera.read();
  if (!previous || !to || !wantsMotion()) return;
  const {tree, view:from, groups} = previous;
  const old = new Map(tree.nodes.map(node => [node.id, node]));
  const oldPaths = new Map(tree.edges.map(edge => [edge.to, edge.path]));
  const nodes = nodesIn(world), paths = edgesIn(world);
  const paint = [], clean = [];
  if (to.x !== from.x || to.y !== from.y || to.z !== from.z) {
    paint.push(t => camera.set({x:mix(from.x,to.x,t), y:mix(from.y,to.y,t), z:mix(from.z,to.z,t)}));
    clean.push(() => camera.set(to));
  }
  for (const n of next.nodes) {
    const el = nodes.get(n.id), start = old.get(n.id);
    if (!start || !el) continue;
    const dx = start.x - n.x, dy = start.y - n.y;
    if (dx || dy) {
      paint.push(t => {el.style.transform = shift(dx * (1-t), dy * (1-t));});
      clean.push(() => {el.style.transform = "";});
    }
    const toggled = start.expanded !== n.expanded;
    const resized = start.w !== n.w || start.h !== n.h;
    if (!resized && !toggled && (n.root || !n.expanded)) continue;
    if (toggled) el.dataset.morph = "";
    if (resized) {
      paint.push(t => {
        el.style.width = mix(start.w,n.w,t) + "px";
        el.style.height = mix(start.h,n.h,t) + "px";
      });
      clean.push(() => {
        el.style.width = n.w + "px";
        el.style.height = n.h + "px";
      });
    }
    if (n.root) continue;
    if (toggled) clean.push(() => {delete el.dataset.morph;});
    const group = groups.get(n.id);
    const startCards = new Map(start.cards.map(c => [c.key,c]));
    const endCards = new Map(n.cards.map(c => [c.key,c]));
    const cards = [...el.querySelectorAll(".bm-card")];
    // React has unmounted the folded photos. Retain noninteractive copies
    // only during their return to the stack.
    const frontKey = n.expanded ? group?.front ?? start.cover.key : cards[0]?.dataset.cardKey ?? n.cover.key;
    if (toggled && !n.expanded) {
      for (const item of group?.cards ?? []) {
        const key = item.dataset.cardKey;
        if (!endCards.has(key) || key === frontKey) continue;
        const shadow = item.cloneNode(true);
        shadow.setAttribute("inert", "");
        shadow.setAttribute("aria-hidden","true");
        shadow.style.pointerEvents = "none";
        shadow.style.left = endCards.get(key).x + "px";
        shadow.style.top = endCards.get(key).y + "px";
        el.append(shadow);
        cards.push(shadow);
        clean.push(() => shadow.remove());
      }
    }
    for (const photo of cards) {
      const key = photo.dataset.cardKey;
      const a = startCards.get(key), b = endCards.get(key);
      if (!a || !b) continue;
      const front = key === frontKey;
      const resize = a.w !== b.w || a.h !== b.h;
      const move = a.x !== b.x || a.y !== b.y;
      if (!toggled && !resize && !move) continue;
      if (toggled) photo.style.zIndex = front ? "2" : "1";
      // Animate the stack margin separately so badges and controls stay fixed.
      const image = toggled && front && photo.querySelector(".bm-photo");
      paint.push(t => {
        const fraction = n.expanded ? t : 1-t;
        if (move) photo.style.transform = shift((a.x-b.x)*(1-t), (a.y-b.y)*(1-t));
        if (resize) {
          photo.style.width = mix(a.w,b.w,t) + "px";
          photo.style.height = mix(a.h,b.h,t) + "px";
        }
        if (image) image.style.margin = (1-fraction)*stackInset + "px " + (1-fraction)*stackInset + "px 0 0";
        if (toggled && !front) photo.style.opacity = Math.min(1, fraction * 3.5);
      });
      clean.push(() => {
        if (move) photo.style.transform = "";
        if (resize) {
          photo.style.width = b.w + "px";
          photo.style.height = b.h + "px";
        }
        if (image) image.style.margin = "";
        if (toggled) photo.style.zIndex = photo.style.opacity = "";
      });
    }
  }
  for (const edge of next.edges) {
    const path = paths.get(edge.to), before = oldPaths.get(edge.to);
    if (!path || !before || before === edge.path) continue;
    const numbers = d => d.replace(/[MC]/g," ").trim().split(/\s+/).map(Number);
    const a = numbers(before), b = numbers(edge.path);
    if (a.length !== 8 || b.length !== 8) continue;
    paint.push(t => {
      const p = a.map((v,i) => mix(v,b[i],t));
      path.setAttribute("d","M"+p[0]+" "+p[1]+" C"+p.slice(2).join(" "));
    });
    clean.push(() => path.setAttribute("d",edge.path));
  }
  if (!paint.length) return;
  let frame, done = false;
  let begin;
  function finish() {
    if (done) return;
    done = true;
    cancelAnimationFrame(frame);
    clean.forEach(f => f());
  }
  function tick(time) {
    // Start at the first paint, not when React is still mounting thumbnails.
    begin ??= time;
    const progress = Math.min(1, Math.max(0,(time-begin)/duration));
    if (progress >= 1) return finish();
    const eased = 1-(1-progress)**3;
    paint.forEach(f => f(eased));
    frame = requestAnimationFrame(tick);
  }
  paint.forEach(f => f(0));
  frame = requestAnimationFrame(tick);
  return finish;
}

// Drag updates only changed boxes and links. Commit one layout on release.
export function dragLayer(world, tree, id) {
  const nodes = nodesIn(world), paths = edgesIn(world);
  const base = new Map(tree.nodes.map(n => [n.id, n]));
  const cards = new Map(tree.nodes.flatMap(n => (n.cards ?? []).map(card => [card.key,card])));
  const moved = new Set(), changed = new Map(), animating = new Set();
  const smooth = wantsMotion();
  let frame = null, cleared = false;
  // Recompute only affected curves from the painted positions. The arrow
  // can slide along a side even when the incoming side itself hasn't changed.
  function track(value) { return {value, target:value}; }
  const points = new Map(tree.nodes.map(n => [n.id,track([n.x,n.y])]));
  const routes = new Map(tree.edges.map(e => [e.to,{side:e.incomingSide}]));
  function aim(item, target, now, instant) {
    if (target.every((v,i) => v === item.target[i])) return;
    item.target = target;
    if (instant || !smooth) {
      item.value = target;
      animating.delete(item);
    } else {
      item.from = item.value;
      item.start = now;
      animating.add(item);
    }
  }
  function paint(now) {
    if (cleared) return;
    for (const item of animating) {
      const t = Math.min(1, Math.max(0, (now - item.start)/105));
      item.value = t === 1 ? item.target : item.from.map((v,i) => mix(v,item.target[i],1-(1-t)**3));
      if (t === 1) animating.delete(item);
    }
    for (const node of tree.nodes) {
      const el = nodes.get(node.id), point = points.get(node.id);
      if (!el || point.painted === point.value) continue;
      point.painted = point.value;
      const [x,y] = point.value;
      if (x === node.x && y === node.y && !moved.has(el)) continue;
      el.style.transform = shift(x-node.x,y-node.y);
      moved.add(el);
    }
    for (const edge of tree.edges) {
      const route = routes.get(edge.to), parent = points.get(edge.from).value, child = points.get(edge.to).value;
      if (route.parent === parent && route.child === child) continue;
      route.parent = parent;
      route.child = child;
      const from = {...base.get(edge.from),x:parent[0],y:parent[1]};
      const to = {...base.get(edge.to),x:child[0],y:child[1]};
      const card = cards.get(edge.cardKey);
      const source = card && from.expanded ? {...card,id:from.id,x:from.x+card.x,y:from.y+card.y} : null;
      const {path:d,incomingSide} = source ? connector(source,to) : connector(from,to,card);
      if (edge.sourceDot && source) route.dot = sourceAnchor(source);
      if (route.side !== incomingSide) {
        route.side = incomingSide;
        const el = nodes.get(edge.to);
        if (el) { el.dataset.side = incomingSide; moved.add(el); }
      }
      if ((changed.get(edge.to) ?? edge.path) !== d) {
        paths.get(edge.to)?.setAttribute("d",d);
        changed.set(edge.to,d);
      }
    }
    if (animating.size && frame == null) frame = requestAnimationFrame(time => {
      frame = null;
      paint(time);
    });
  }
  const held = nodes.get(id);
  if (held) held.dataset.held = "";
  return {
    draw(next, pointer) {
      if (cleared) return;
      const now = performance.now();
      for (const node of next.nodes) {
        const target = node.id === id && pointer ? pointer : node;
        aim(points.get(node.id),[target.x,target.y],now,node.id === id);
      }
      paint(now);
    },
    read() {
      return {...tree, nodes:tree.nodes.map(n => {
        const [x,y] = points.get(n.id).value;
        return {...n,x,y,incomingSide:routes.get(n.id)?.side ?? n.incomingSide};
      }),edges:tree.edges.map(e => {
        const route = routes.get(e.to);
        const link = {...e,path:changed.get(e.to) ?? e.path,incomingSide:route.side};
        if (route.dot) link.sourceDot = route.dot;
        return link;
      })};
    },
    clear() {
      cleared = true;
      if (frame != null) cancelAnimationFrame(frame);
      animating.clear();
      if (held) delete held.dataset.held;
      for (const el of moved) {
        el.style.transform = "";
        el.dataset.side = base.get(el.dataset.nodeId).incomingSide ?? "top";
      }
      for (const edge of tree.edges) if (changed.has(edge.to)) paths.get(edge.to)?.setAttribute("d",edge.path);
    },
  };
}
