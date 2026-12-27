import assert from "node:assert/strict";
import test from "node:test";
import {branchCamera, enterProgress, fitMap, moveMap} from "../workbench/src/branchCamera.js";

const tree = {width: 1000, height: 1200};
const phone = {width: 390, height: 650};

test("fit includes the entire tree at phone, tablet and desktop widths", () => {
  for (const width of [390, 753, 1181, 1920]) {
    const view = {width, height: 650};
    const {x, y, z} = fitMap(view, tree);
    assert.ok(x >= 12 && y >= 12 && x + z * tree.width <= width - 12 && y + z * tree.height <= view.height - 12);
    assert.ok(fitMap(view, {width:200, height:200}).z <= 1.15);
  }
});

test("moving pinch midpoint anchors a fixed world pixel through zoom and pan", () => {
  const start = fitMap(phone, tree);
  const from = {x:135, y:230}, to = {x:186, y:254};
  const next = moveMap(phone, tree, start, from, to, 2.5);
  for (const key of ["x", "y"]) {
    const at = (from[key] - start[key]) / start.z;
    assert.ok(Math.abs(at * next.z + next[key] - to[key]) < .001);
  }
  const back = moveMap(phone, tree, next, to, from, .4);
  assert.ok(Math.abs(back.z - start.z) < .001);
});

test("entry only arms over a selected photo after deliberate enlargement", () => {
  const photo = {x:0, y:0, w:146, h:134}, point = {x:130, y:120};
  const progress = (z, start = 1, p = point) => enterProgress(phone, {x:0,y:0,z}, start, photo, p);
  assert.ok(progress(2.25) < 1);
  assert.equal(progress(3), 1);
  assert.equal(progress(3, 3), 0);
  assert.equal(progress(3, 1, {x:450, y:120}), 0);
  assert.equal(progress(3, 1, {x:80, y:410}), 0);
});

function fixture(t, drag, stopMotion, inertiaEnabled) {
  const previousWindow = globalThis.window, previousObserver = globalThis.ResizeObserver;
  globalThis.window = new EventTarget();
  window.document = new EventTarget();
  window.matchMedia = () => window.motionPreference;
  window.motionPreference = {matches:false};
  let measure;
  globalThis.ResizeObserver = class { constructor(fn) { measure = fn; } observe() {} disconnect() {} };
  t.after(() => {
    if (previousWindow) globalThis.window = previousWindow; else delete globalThis.window;
    if (previousObserver) globalThis.ResizeObserver = previousObserver; else delete globalThis.ResizeObserver;
  });
  const selected = {card:{key:"a:1"}, x:127, y:258, w:146, h:134};
  const surface = Object.assign(new EventTarget(), {
    clientWidth:390, clientHeight:650, dataset:{}, closest() {}, setPointerCapture() {},
    getBoundingClientRect:() => ({left:15, top:35, width:468, height:780}),
  });
  const cue = {dataset:{}, style:{setProperty() {}}};
  const continued = [];
  const camera = branchCamera(surface, {style:{}}, {}, cue, () => selected, card => continued.push(card), drag, stopMotion, inertiaEnabled);
  t.after(() => camera.dispose());
  camera.update({width:400, height:650});
  const pointer = (name, id, x, y = 325, time) => {
    const event = Object.assign(new Event("pointer" + name),
      {pointerId:id, clientX:15 + x * 1.2, clientY:35 + y * 1.2, button:0});
    if (time != null) Object.defineProperty(event, "timeStamp", {value:time});
    return surface.dispatchEvent(event);
  };
  const click = detail => surface.dispatchEvent(Object.assign(new Event("click", {cancelable:true}), {detail}));
  function resize(width,height) {
    surface.clientWidth = width;
    surface.clientHeight = height;
    measure();
  }
  return {camera, pointer, click, surface, continued, cue, selected, resize};
}

test("an expanded tablet tree refits after rotation and cancels motion from the old viewport", t => {
  let stops = 0;
  const {camera, resize} = fixture(t, null, () => stops++);
  resize(753,1125);
  camera.update({...tree,nodes:[{id:"a",x:0,y:20,w:166}]});
  const open = {...tree,nodes:[{id:"a",x:0,y:20,w:646}]};
  camera.update(open,"a");
  resize(1181,697);
  assert.deepEqual(camera.read(),fitMap({width:1181,height:697},open));
  resize(1181,697);
  assert.equal(stops,2);
  resize(400,710);
  assert.deepEqual(camera.read(),fitMap({width:400,height:710},open));
});

test("a zoomed tablet keeps the same center and ends a pinch safely on split-screen resize", t => {
  const {camera, resize, selected, pointer, continued} = fixture(t);
  camera.update(tree);
  resize(1181,697);
  camera.locate(selected);
  const before = camera.read();
  assert.ok(before.z > 1.35);
  pointer("down",1,205);
  pointer("down",2,240);
  resize(400,650);
  pointer("up",1,205);
  pointer("up",2,240);
  assert.equal(continued.length,0);
  const after = camera.read();
  assert.equal(before.z,after.z);
  assert.ok(Math.abs((1181/2-before.x)-(400/2-after.x)) < .001);
  assert.ok(Math.abs((697/2-before.y)-(650/2-after.y)) < .001);
});

test("pinch release enters once, reversal, cancellation and a remaining finger drag do not", t => {
  const {camera, pointer, click, continued, cue, selected} = fixture(t);
  pointer("down", 1, 165);
  pointer("move", 1, 209);
  pointer("up", 1, 209);
  assert.equal(click(1), false, "drag must suppress a generated click");
  assert.equal(click(0), true, "keyboard activation remains available");
  pointer("down", 1, 130);
  pointer("up", 1, 130);
  assert.equal(click(1), true, "fresh tap reaches the photo");
  function pinch() {
    camera.fit();
    pointer("down", 1, 155);
    pointer("down", 2, 235);
    pointer("move", 1, 50);
    pointer("move", 2, 340);
    assert.equal(cue.dataset.ready, "true");
  }
  pinch();
  pointer("move", 1, 135);
  pointer("move", 2, 245);
  pointer("up", 1, 135);
  pointer("up", 2, 245);
  pinch();
  pointer("cancel", 1, 50);
  pointer("up", 2, 340);
  pinch();
  pointer("up", 1, 50);
  pointer("move", 2, 315);
  pointer("up", 2, 315);
  pinch();
  pointer("up", 1, 50);
  assert.deepEqual(continued, []);
  pointer("up", 2, 340);
  assert.deepEqual(continued, [selected.card]);
  assert.equal(click(1), false, "pinch must not also open the preview");
  assert.equal(cue.hidden, true);
});

test("negative world coordinates shift both fit and pan limits", () => {
  const bounds = {x:-900, y:-1350, width:1240, height:1500};
  const shifted = {...tree, bounds};
  const start = fitMap(phone, shifted);
  const origin = {x:0, y:0};
  for (const [axis, size] of [["x","width"], ["y","height"]]) {
    const center = bounds[axis] + bounds[size] / 2;
    assert.ok(Math.abs(center * start.z + start[axis] - phone[size] / 2) < .001);
    const left = moveMap(phone, shifted, start, origin, {...origin, [axis]:-10000});
    const right = moveMap(phone, shifted, start, origin, {...origin, [axis]:10000});
    assert.ok(Math.abs(left[axis] + (bounds[axis] + bounds[size]) * start.z - 56) < .001);
    assert.ok(Math.abs(right[axis] + bounds[axis] * start.z - phone[size] + 56) < .001);
  }
});

test("full view includes distant panels without rescaling on expand, drag or the first pan after collapse", t => {
  const {camera} = fixture(t);
  const folded = {width:400, height:650};
  const open = {...folded, panBounds:{x:-2200, y:-300, width:3000, height:2200}};
  const start = camera.read();
  camera.update(open, null, true);
  assert.deepEqual(camera.read(), start);
  const dragged = {...folded, panBounds:{...open.panBounds, width:4200}};
  camera.update(dragged, null, true);
  assert.deepEqual(camera.read(), start);
  camera.fit();
  const all = camera.read();
  assert.deepEqual(all, fitMap(phone, dragged.panBounds));
  camera.update(folded, null, true);
  assert.deepEqual(camera.read(), all);
  const point = {x:100, y:100};
  assert.equal(moveMap(phone, folded, all, point, {x:120,y:130}).z, all.z);
});

test("manual frames preserve camera and toggles preserve an off-center header", t => {
  const {camera} = fixture(t);
  const compact = {...tree, nodes:[{id:"g", x:25, y:30, w:166}]};
  const expanded = {...tree, nodes:[{id:"g", x:-270, y:-160, w:634}]};
  const original = camera.read();
  camera.update(compact, null, true);
  assert.deepEqual(camera.read(), original);
  const input = {x:-92, y:10, z:1.25};
  camera.set(input);
  const before = camera.read();
  input.z = 2;
  assert.equal(camera.read().z, 1.25);
  camera.update(expanded, "g");
  const after = camera.read();
  const anchor = (pose, {nodes:[group]}) => [pose.x + (group.x + group.w / 2) * pose.z, pose.y + group.y * pose.z];
  assert.deepEqual(anchor(after, expanded), anchor(before, compact));
  assert.equal(before.z, after.z);
  camera.update(compact, "g");
  assert.deepEqual(camera.read(), before);
  camera.fit();
  assert.deepEqual(camera.read(), fitMap(phone, compact));
});

function dragFixture(t, inertiaEnabled) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const events = [];
  const f = fixture(t, {
    start:id => events.push(["start", id]),
    move:(id, dx, dy) => events.push(["move", id, dx, dy]),
    end:(id, commit) => events.push(["end", id, commit]),
  }, null, inertiaEnabled);
  f.surface.closest = s => s === ".bm-group[data-node-id]" ? {dataset:{nodeId:"g"}} : null;
  return {...f, events, tick:ms => t.mock.timers.tick(ms)};
}

test("hold moves a group by total world displacement, suppresses click, and only commits movement", t => {
  const {camera, click, pointer, events, tick} = dragFixture(t);
  const start = {x:-220, y:-220, z:2};
  camera.set(start);
  pointer("down", 1, 100, 200);
  tick(359);
  assert.deepEqual(events, []);
  tick(1);
  pointer("move", 1, 140, 180);
  pointer("move", 1, 150, 160);
  pointer("up", 1, 150, 160);
  assert.deepEqual(camera.read(), start);
  assert.deepEqual(events, [["start","g"], ["move","g",20,-10], ["move","g",25,-20], ["end","g",true]]);
  assert.equal(click(1), false);
  pointer("down", 2, 200);
  tick(400);
  pointer("up", 2, 200);
  assert.deepEqual(events.slice(-2), [["start","g"], ["end","g",false]]);
  assert.equal(click(1), false);
});

test("tap, fast pan, pinch, blank canvas and disposal disarm the hold timer", t => {
  const {camera, pointer, click, events, tick, surface} = dragFixture(t);
  pointer("down", 1, 80);
  pointer("up", 1, 80);
  assert.equal(click(1), true);
  const start = camera.read();
  pointer("down", 1, 80);
  pointer("move", 1, 125);
  tick(400);
  pointer("up", 1, 125);
  assert.ok(camera.read().x > start.x);
  pointer("down", 1, 100);
  pointer("down", 2, 200);
  tick(400);
  pointer("up", 1, 100);
  pointer("up", 2, 200);
  const lookup = surface.closest;
  surface.closest = () => null;
  pointer("down", 1, 130);
  tick(400);
  pointer("up", 1, 130);
  surface.closest = lookup;
  pointer("down", 1, 130);
  camera.dispose();
  tick(400);
  assert.deepEqual(events, []);
});

test("cancellation rolls back group drag and a second finger takes over zoom", t => {
  const {surface, pointer, camera, events, tick, continued} = dragFixture(t);
  function hold() {
    pointer("down", 1, 125);
    tick(360);
    pointer("move", 1, 155);
  }
  hold();
  pointer("cancel", 1, 155);
  camera.update(tree);
  assert.deepEqual(camera.read(), fitMap(phone, tree), "cancellation restores automatic fitting");
  camera.update({width:400, height:650});
  hold();
  surface.dispatchEvent(Object.assign(new Event("lostpointercapture"), {pointerId:1}));
  hold();
  const before = camera.read();
  pointer("down", 2, 235);
  pointer("move", 1, 50);
  pointer("move", 2, 340);
  pointer("up", 1, 50);
  pointer("up", 2, 340);
  assert.ok(camera.read().z > before.z * 3);
  assert.deepEqual(continued, []);
  assert.deepEqual(events.filter(([type]) => type === "end"), Array(3).fill(["end","g",false]));
});

function panFixture(t, enabled = () => true) {
  const f = fixture(t, null, null, enabled);
  const {pointer, camera} = f;
  let callback = null;
  window.requestAnimationFrame = fn => {
    assert.equal(callback, null);
    callback = fn;
    return 0;
  };
  window.cancelAnimationFrame = () => { callback = null; };
  t.mock.method(performance, "now", () => 100);
  function swipe(released = 42) {
    camera.set({x:-180,y:-250,z:2});
    pointer("down", 1, 100, 220, 0);
    pointer("move", 1, 140, 240, 40);
    pointer("up", 1, 140, 240, released);
  }
  function frame(ms) {
    const next = callback;
    callback = null;
    next(100 + ms);
  }
  return {...f, swipe, frame, scheduled:() => callback != null};
}

for (const hz of [60,120]) test(`inertial pan integrates both axes by elapsed time at ${hz} Hz`, t => {
  const {camera, swipe, frame, scheduled} = panFixture(t);
  swipe();
  const start = camera.read();
  for (let i = 1; i <= hz / 2; i++) frame(i * 1000 / hz);
  const delta = 185 * (1 - Math.exp(-500 / 185));
  assert.ok(Math.abs(camera.read().x - start.x - delta) < .001);
  assert.ok(Math.abs(camera.read().y - start.y - delta / 2) < .001);
  assert.equal(camera.read().z, start.z);
  frame(1000);
  assert.equal(scheduled(), false);
});

test("camera changes, wheel, new touches, hidden page and disposal cancel a moving map", t => {
  const {camera, swipe, pointer, scheduled, surface} = panFixture(t);
  for (const stop of [
    () => camera.stopInertia(), () => camera.fit(), () => camera.zoom(1.2),
    () => camera.locate({x:12,y:5,w:40,h:30}), () => camera.set(camera.read()),
    () => camera.update(tree), () => pointer("down",2,50),
    () => surface.dispatchEvent(Object.assign(new Event("wheel"), {clientX:120,clientY:130,deltaY:30})),
    () => window.dispatchEvent(new Event("blur")),
    () => window.document.dispatchEvent(new Event("visibilitychange")), () => camera.dispose(),
  ]) {
    swipe();
    assert.equal(scheduled(), true);
    stop();
    assert.equal(scheduled(), false);
    pointer("up",2,50);
  }
});

test("instant mode, pauses, reduced motion, cancellation, taps and post-pinch pans stay still on release", t => {
  let enabled = false;
  const {camera, swipe, pointer, click, scheduled} = panFixture(t, () => enabled);
  swipe();
  assert.equal(scheduled(), false);
  enabled = true;
  swipe(130);
  assert.equal(scheduled(), false);
  window.document.hidden = true;
  swipe();
  assert.equal(scheduled(), false);
  window.document.hidden = false;
  window.motionPreference.matches = true;
  swipe();
  assert.equal(scheduled(), false);
  window.motionPreference.matches = false;
  const start = camera.read();
  pointer("down",1,90,240,0);
  pointer("move",1,93,241,10);
  pointer("up",1,93,241,11);
  assert.equal(click(1),true);
  assert.deepEqual(camera.read(),start);
  pointer("down",1,90,240,0);
  pointer("move",1,130,240,15);
  pointer("cancel",1,130,240,20);
  assert.equal(scheduled(),false);
  pointer("down",1,90,240,0);
  pointer("down",2,170,240,10);
  pointer("move",2,230,240,20);
  pointer("up",2,230,240,30);
  pointer("move",1,140,240,40);
  pointer("up",1,150,240,45);
  assert.equal(scheduled(),false);
});

test("holding and moving a node never launches a pan", t => {
  const {pointer,tick,events} = dragFixture(t, () => true);
  window.requestAnimationFrame = assert.fail;
  pointer("down",1,100,250,0);
  tick(360);
  pointer("move",1,150,250,380);
  pointer("up",1,160,250,390);
  assert.deepEqual(events.at(-1),["end","g",true]);
});

test("pinch reverses at the zoom ceiling and a remaining finger continues without a jump", t => {
  const {pointer, camera, scheduled} = panFixture(t);
  camera.set({x:-900,y:-1250,z:5});
  pointer("down",1,100);
  pointer("down",2,200);
  pointer("move",2,300);
  assert.equal(camera.read().z,6);
  const limit = camera.read();
  const worldX = (200 - limit.x) / limit.z;
  pointer("move",2,280);
  const after = camera.read();
  assert.ok(Math.abs(after.z - 5.4) < .001);
  assert.ok(Math.abs(worldX * after.z + after.x - 190) < .001);
  pointer("up",2,280);
  pointer("move",1,130);
  assert.ok(Math.abs(camera.read().x - after.x - 30) < .001);
  pointer("up",1,130);
  assert.equal(scheduled(),false);
});

test("collapsing bounds and lowering the scale ceiling cannot snap a one-pixel pan", () => {
  const camera = {x:-8000, y:2000, z:9};
  assert.deepEqual(moveMap(phone,tree,camera,{x:50,y:50},{x:51,y:49}),{x:-7999,y:1999,z:9});
});

test("a second toolbar row preserves both fitted and manual cameras until a real viewport change", t => {
  const {camera, resize} = fixture(t);
  const fitted = camera.read();
  resize(390,550);
  assert.deepEqual(camera.read(), fitted);
  camera.fit();
  assert.deepEqual(camera.read(),fitMap({width:390,height:550},{width:400,height:650}));
  resize(390,810);
  assert.deepEqual(camera.read(),fitMap({width:390,height:810},{width:400,height:650}));
  camera.set({x:21,y:-133,z:2});
  const manual = camera.read();
  resize(390,760);
  assert.deepEqual(camera.read(),manual);
});
