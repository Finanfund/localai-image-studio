import assert from "node:assert/strict";
import {test} from "node:test";
import {beginToolbarReorder, toolbarReorderKey} from "../workbench/src/branchToolbarReorder.js";

function toolbar() {
  // A non-pinnable action and three pins at 90% CSS zoom. The last row is centered.
  const rect = (left, top, width, height) => ({left,top,width,height,right:left+width,bottom:top+height});
  const drops = [], reorder = (...args) => drops.push(args);
  const list = {
    getBoundingClientRect:() => rect(10,110,140,88),
    querySelectorAll:selector => selector === "button" ? buttons : buttons.slice(1),
    contains:button => buttons.includes(button),
    scrollTop:0, clientHeight:98, scrollHeight:98,
  };
  const buttons = [undefined,"tidy","expand","fit"].map((shortcut,i) => ({
    dataset:{shortcut}, disabled:i === 2,
    closest:selector => selector === "[data-shortcut-list]" ? list : buttons[i],
    classList:new Set(),
    getBoundingClientRect:() => rect([18,59.4,100.8,59.4][i], (i === 3 ? 155.4 : 114)-list.scrollTop,39.6,39.6),
  }));
  for (const button of buttons) button.classList.remove = button.classList.delete;
  const drag = beginToolbarReorder(buttons[1],78,130,reorder);
  return {list,buttons,drag,drops,reorder};
}

test("wrapped pins use client coordinates, bridge flex gaps and commit exactly once", () => {
  const {buttons,drag,drops} = toolbar();
  drag.move(100,130);
  assert.ok(buttons[2].classList.has("bm-pin-target"));
  drag.move(61,157);
  assert.ok(!buttons[2].classList.has("bm-pin-target"));
  assert.ok(buttons[3].classList.has("bm-pin-target"));
  assert.deepEqual(drops,[]);
  drag.end();
  drag.end();
  assert.deepEqual(drops,[["tidy","fit"]]);
  assert.ok(buttons.every(button => !button.classList.size));
});

test("cancellation, actions, blank space, outside releases and self-drops leave order intact", () => {
  for (const [x,y,cancelled] of [[80,170,true],[38,130],[130,172],[76,109],[70,128]]) {
    const {buttons,drag,drops} = toolbar();
    drag.move(x,y);
    drag.end(cancelled);
    assert.deepEqual(drops,[]);
    assert.ok(buttons.every(button => !button.classList.size));
  }
});

test("edge scrolling stops when cancelled, keyboard alt-down targets the wrapped row", t => {
  let frame;
  const previous = [globalThis.requestAnimationFrame,globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = fn => {frame = fn; return 1;};
  globalThis.cancelAnimationFrame = () => {frame = null;};
  t.after(() => { [globalThis.requestAnimationFrame,globalThis.cancelAnimationFrame] = previous; });
  const {buttons,drag,drops,reorder,list} = toolbar();
  list.scrollHeight = 156;
  drag.move(65,192);
  assert.ok(list.scrollTop > 0 && frame);
  drag.end(true);
  assert.equal(frame,null);
  const event = {key:"ArrowDown",target:buttons[1],preventDefault(){},stopPropagation(){}};
  toolbarReorderKey(event,reorder);
  assert.deepEqual(drops,[]);
  toolbarReorderKey({...event,altKey:true},reorder);
  assert.deepEqual(drops,[["tidy","fit"]]);
});
