import Marquee from "./Marquee";
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Copy, CopyPlus, GripVertical, LockKeyhole, LockKeyholeOpen, MessageSquareText, MoreHorizontal, Plus, Redo2, Trash2, Undo2 } from 'lucide-react';
import { uid } from './api';
import { useDialogLightDismiss } from './workspaceNavigation';
import PromptText, {promptScrollPane} from './PromptText';
import './prompt.css';

const clipboardKey = 'localai.prompt-modules.clipboard';
const selectionKey = projectId => `localai.prompt-modules.selection.v1:${projectId}`;
const columnsKey = 'localai.prompt-modules.columns.v1';
const columnOptions = [1, 2, 3, 4];
const moduleLimit = 256;
let pageClipboard = [];

function enabledIds(modules) {
  return new Set(modules.filter(module => module.enabled).map(module => module.id));
}

function readSelection(projectId, modules) {
  try {
    const stored = JSON.parse(localStorage.getItem(selectionKey(projectId)));
    if (Array.isArray(stored)) {
      const ids = new Set(stored);
      return new Set(modules.map(module => module.id).filter(id => ids.has(id)));
    }
  } catch { /* Start with the enabled modules if no selection was saved. */ }
  return enabledIds(modules);
}

function validItems(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item.text === 'string') : [];
}

export function readColumns() {
  try {
    const saved = Number(localStorage.getItem(columnsKey));
    if (columnOptions.includes(saved)) return saved;
  } catch { /* Use the phone default without persistent storage. */ }
  return 2;
}

const holdDuration = 440;
const movementThreshold = 8;

const tileMotion = new WeakMap();
const bounds = tile => tile.getBoundingClientRect();
const slotInGrid = (rect, box) => ({x: rect.left - box.left, y: rect.top - box.top, w: rect.width, h: rect.height});

function stopTileMotion(tiles) {
  for (const tile of tiles) {
    tileMotion.get(tile)?.cancel();
    tileMotion.delete(tile);
  }
}

// Measure the browser's actual layout after each reorder. Sampling the currently
// painted rectangles first also handles an interrupted animation or a fast drop.
function animateTiles(g, before, after, skip = -1) {
  if (g.reduced) return;
  g.tiles.forEach((tile, i) => {
    const a = before[i], b = after[i];
    if (i === skip || !b.width || !b.height) return;
    const dx = (a.left - b.left) / g.scale, dy = (a.top - b.top) / g.scale;
    if (Math.abs(dx) + Math.abs(dy) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height) < .5) return;
    const transform = `translate3d(${dx}px,${dy}px,0) scale(${a.width / b.width},${a.height / b.height})`;
    const motion = tile.animate([{transform}, {transform: 'none'}],
      {duration: 165, easing: 'cubic-bezier(.2,.8,.25,1)'});
    tileMotion.set(tile, motion);
  });
}

function lift(g, grid) {
  const tiles = g.tiles = [...grid.children];
  if (tiles.length !== g.ids.length || !tiles.every((tile, i) => tile.dataset.moduleId === g.ids[i])) return;
  const before = tiles.map(bounds);
  stopTileMotion(tiles);
  const origin = bounds(grid);
  if (!origin.width || !grid.offsetWidth) return;
  g.scale = origin.width / grid.offsetWidth;
  g.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const layout = tiles.map(bounds);
  g.slots = layout.map(rect => slotInGrid(rect, origin));
  g.from = g.to = g.ids.indexOf(g.id);
  const source = tiles[g.from], rect = before[g.from];
  const ghost = g.ghost = source.cloneNode(true);
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.removeAttribute('data-module-id');
  ghost.classList.add('pm-floating');
  g.dx = -g.grabX * rect.width;
  g.dy = -g.grabY * rect.height;
  Object.assign(ghost.style, {
    width: rect.width / g.scale + 'px', height: rect.height / g.scale + 'px',
    transformOrigin: `${g.grabX * 100}% ${g.grabY * 100}%`,
  });
  g.tilesTop = document.querySelector('.snapshot-heading, .app-header:not([hidden])')?.getBoundingClientRect().bottom || 0;
  g.dock = document.querySelector('.mobile-dock')?.getBoundingClientRect().height || 0;
  g.homePane = promptScrollPane(grid);
  g.active = true;
  grid.classList.add('pm-sorting');
  source.classList.add('pm-vacant');
  document.body.append(ghost);
  animateTiles(g, before, layout, g.from);
  moveTile(g, grid);
  g.frame = requestAnimationFrame(t => frame(g, grid, t));
}

function moveTile(g, grid, box = bounds(grid)) {
  const x = g.clientX - box.left, y = g.clientY - box.top;
  g.ghost.style.transform = `translate3d(${(g.clientX + g.dx) / g.scale}px,${(g.clientY + g.dy) / g.scale}px,0) scale(${g.reduced ? 1 : 1.025})`;
  g.inside = x > -32 && x < box.width + 32 && y > -46 && y < box.height + 46;
  g.ghost.classList.toggle('pm-cancelling', !g.inside);
  const distance = slot => ((x - slot.x) / slot.w - .5) ** 2 + ((y - slot.y) / slot.h - .5) ** 2;
  let target = g.from;
  if (g.inside) {
    // A wrap can move the cell under a stationary finger. Wait for fresh
    // travel before choosing again, including travel produced by auto-scroll.
    if (Math.hypot(x - g.switchX, y - g.switchY) < movementThreshold) return;
    target = g.to;
    const current = distance(g.slots[target]);
    let best = current;
    g.slots.forEach((slot, i) => {
      const d = distance(slot);
      if (d < best) {best = d; target = i;}
    });
    if (current - best < .085) return;
  }
  if (g.to === target) return;
  const before = g.tiles.map(bounds);
  stopTileMotion(g.tiles);
  g.to = target;
  g.switchX = x;
  g.switchY = y;
  g.tiles.forEach((tile, i) => {
    const order = i === g.from ? target : i > g.from && i <= target ? i - 1 : i < g.from && i >= target ? i + 1 : i;
    tile.style.order = order;
  });
  const layout = g.tiles.map(bounds), origin = bounds(grid);
  g.tiles.forEach((tile, i) => { g.slots[Number(tile.style.order)] = slotInGrid(layout[i], origin); });
  animateTiles(g, before, layout, g.from);
}

function frame(g, grid, time) {
  g.frame = 0;
  if (!g.active || !grid?.isConnected) return;
  let box = bounds(grid);
  const viewport = g.homePane?.getBoundingClientRect();
  const top = viewport?.top ?? g.tilesTop, bottom = viewport?.bottom ?? innerHeight - g.dock;
  const edge = Math.min(68, (bottom - top) / 4);
  let speed = 0;
  if (box.top < top && g.clientY < top + edge) speed = -Math.min(1, (top + edge - g.clientY) / edge);
  else if (box.bottom > bottom && g.clientY > bottom - edge) speed = Math.min(1, (g.clientY - bottom + edge) / edge);
  if (speed && g.clientX >= box.left - 32 && g.clientX <= box.right + 32) {
    const pane = g.homePane || (import.meta.env.VITE_LOCALAI_DESKTOP === '1' && grid.closest('.desk-inspector'));
    const prior = pane ? pane.scrollTop : window.scrollY;
    const distance = speed * Math.min(32, time - (g.lastFrame || time - 16)) * .75 / g.scale;
    (pane || window).scrollBy({top: Math.sign(speed) * Math.max(1, Math.abs(distance)), behavior: 'instant'});
    if ((pane ? pane.scrollTop : window.scrollY) !== prior) {
      box = bounds(grid);
      g.frame = requestAnimationFrame(t => frame(g, grid, t));
    }
  }
  g.lastFrame = time;
  moveTile(g, grid, box);
}

function release(g, grid, commitMove) {
  g.pressedTile?.removeAttribute('data-grabbed');
  clearTimeout(g.timer);
  cancelAnimationFrame(g.frame);
  if (g.source.hasPointerCapture(g.pointerId)) g.source.releasePointerCapture(g.pointerId);
  if (!g.active) return;
  g.active = false;
  const animate = grid.isConnected && !g.reduced;
  const before = animate ? g.tiles.map(bounds) : [];
  if (animate) before[g.from] = bounds(g.ghost);
  stopTileMotion(g.tiles);
  g.ghost.remove();
  grid.classList.remove('pm-sorting');
  g.tiles.forEach(tile => {
    tile.classList.remove('pm-vacant');
    tile.style.removeProperty('order');
  });
  if (commitMove) flushSync(commitMove);
  if (animate) animateTiles(g, before, g.tiles.map(bounds));
}

function ModuleChips({ modules, columns, selected, onMenu, onSelect, onMove }) {
  const grid = useRef(null);
  const drag = useRef(null);
  const ignoreClick = useRef(false);
  const focusAfterMove = useRef(null);

  useEffect(() => {
    const element = grid.current;
    const preventScroll = event => {
      if (drag.current?.active && event.cancelable) event.preventDefault();
    };
    const cancel = () => {
      const g = drag.current;
      if (!g) return;
      drag.current = null;
      ignoreClick.current = true;
      release(g, element, false);
    };
    const anotherFinger = event => { if (event.touches.length > 1) cancel(); };
    const cancelPending = () => {
      if (drag.current && !drag.current.active) cancel();
    };
    element.addEventListener('touchmove', preventScroll, { passive: false });
    window.addEventListener('scroll', cancelPending, true);
    window.addEventListener('touchstart', anotherFinger, {passive: true});
    window.addEventListener('blur', cancel);
    window.addEventListener('resize', cancel);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      cancel();
      element.removeEventListener('touchmove', preventScroll);
      window.removeEventListener('scroll', cancelPending, true);
      window.removeEventListener('touchstart', anotherFinger);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('resize', cancel);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, []);

  useLayoutEffect(() => {
    focusAfterMove.current?.focus({ preventScroll: true });
    focusAfterMove.current = null;
  }, [modules]);

  const start = (event, id) => {
    if (!event.isPrimary || event.button !== 0 || drag.current) return;
    const source = event.currentTarget;
    const rect = bounds(source.parentElement);
    const g = {
      id, source, pointerId: event.pointerId,
      handle: source.classList.contains('pm-drag-handle'),
      x: event.clientX, y: event.clientY, clientX: event.clientX, clientY: event.clientY,
      grabX: (event.clientX - rect.left) / rect.width, grabY: (event.clientY - rect.top) / rect.height,
      ids: modules.map(module => String(module.id)), active: false,
    };
    drag.current = g;
    source.setPointerCapture(event.pointerId);
    if (g.handle) {
      // The floating copy inherits the ring, without changing grid geometry.
      g.pressedTile = source.parentElement;
      g.pressedTile.setAttribute('data-grabbed', '');
      if (import.meta.env.VITE_LOCALAI_DESKTOP === '1' && event.pointerType === 'mouse') {
        lift(g, grid.current);
        return;
      }
    }
    g.timer = setTimeout(() => {
      if (drag.current !== g) return;
      if (g.handle) {
        lift(g, grid.current);
        return;
      }
      ignoreClick.current = true;
      finish(g.pointerId);
      onMenu(id);
    }, holdDuration);
  };

  const finish = (pointerId, drop) => {
    const g = drag.current;
    if (!g || g.pointerId !== pointerId) return;
    drag.current = null;
    if (g.active && drop) {
      g.clientX = drop.clientX;
      g.clientY = drop.clientY;
      moveTile(g, grid.current);
    }
    if (g.active) ignoreClick.current = true;
    const commit = g.active && drop && g.inside && g.ids.length === modules.length &&
      modules.every((module, index) => String(module.id) === g.ids[index]);
    release(g, grid.current, commit && g.to !== g.from ? () => onMove(g.from, g.to) : null);
  };

  const pointerMove = event => {
    const g = drag.current;
    if (!g || g.pointerId !== event.pointerId) return;
    g.clientX = event.clientX;
    g.clientY = event.clientY;
    if (!g.active) {
      if (Math.hypot(event.clientX - g.x, event.clientY - g.y) < movementThreshold) return;
      ignoreClick.current = true;
      finish(event.pointerId);
      return;
    }
    if (!g.frame) g.frame = requestAnimationFrame(t => frame(g, grid.current, t));
  };

  const keyMove = (event, index) => {
    const direction = { ArrowLeft: -1, ArrowUp: -columns, ArrowRight: 1, ArrowDown: columns }[event.key];
    if (!direction || drag.current) return;
    event.preventDefault();
    if (!modules[index + direction]) return;
    focusAfterMove.current = event.currentTarget;
    onMove(index, index + direction);
  };

  return <div ref={grid} className="pm-chips" aria-label="提示词模块"
    style={{gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`}}
    onPointerDownCapture={event => {
      if (event.isPrimary) ignoreClick.current = false;
      else if (drag.current) {
        ignoreClick.current = true;
        finish(drag.current.pointerId);
      }
    }}
    onPointerMove={pointerMove} onPointerUp={event => finish(event.pointerId, event)}
    onPointerCancel={event => finish(event.pointerId)} onLostPointerCapture={event => finish(event.pointerId)}
    onContextMenu={event => {
      event.preventDefault();
      if (!event.target.closest('.pm-select') || drag.current) return;
      const id = event.target.closest('.pm-chip').dataset.moduleId;
      if (id !== referenceModule.id) onMenu(id);
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !drag.current) return;
      event.preventDefault();
      ignoreClick.current = true;
      finish(drag.current.pointerId);
    }}
    onClickCapture={event => {
      if (!ignoreClick.current || !event.detail) return;
      ignoreClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    }}>
    {modules.map((module, index) => {
      const id = String(module.id);
      const title = module.title || '未命名模块';
      return <div key={id} className="pm-chip" data-columns={columns} data-module-id={id}
        data-enabled={module === referenceModule ? selected.has(module.id) : !!module.enabled} data-open={selected.has(module.id)}>
        <button type="button" className="pm-select" aria-pressed={selected.has(module.id)} aria-haspopup={module === referenceModule ? undefined : 'dialog'}
          title={module === referenceModule ? '选中时将参考图说明加入提示词' : `${title} · 长按打开模块操作`}
          onClick={() => onSelect(module)} onPointerDown={module === referenceModule ? undefined : event => start(event, id)}>
          <Marquee lines={columns >= 3 ? 2 : 1}>{title}</Marquee>
        </button>
        <button type="button" className="pm-drag-handle" aria-label={`长按拖动调整 ${title} 的顺序`} aria-keyshortcuts="ArrowLeft ArrowUp ArrowRight ArrowDown"
          title="长按后拖动调整顺序，也可使用方向键" disabled={modules.length < 2}
          data-workspace-swipe-ignore=""
          onPointerDown={event => start(event, id)} onKeyDown={event => keyMove(event, index)}>
          <GripVertical size={15} aria-hidden="true" />
        </button>
      </div>;
    })}
  </div>;
}

// Keep the open height when the entire project is shown again during a swipe.
function PromptFold({ expanded, children }) {
  return <div className="pm-fold" data-expanded={expanded} inert={!expanded}>
    <div className="pm-fold-clip">{children}</div>
  </div>;
}

function ModuleMenu({ module, onCopy, onDuplicate, onDelete, onToggle, onDismiss }) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  const act = action => () => {
    dialog.current.close();
    action(module);
  };
  return <dialog className="pm-menu" ref={dialog} {...dismiss} onClose={onDismiss}
    aria-labelledby="pm-menu-title" onContextMenu={event => event.preventDefault()}>
    <strong id="pm-menu-title">{module.title || '未命名模块'}</strong>
    <button type="button" onClick={act(onCopy)}><Copy size={18}/>复制文本</button>
    <button type="button" disabled={!onDuplicate} onClick={act(onDuplicate)}><CopyPlus size={18}/>生成副本</button>
    {onToggle && <button type="button" onClick={act(onToggle)}>{module.enabled ? '停用模块' : '启用模块'}</button>}
    <button type="button" className="pm-delete" onClick={act(onDelete)}><Trash2 size={18}/>删除模块</button>
    <button type="button" onClick={() => dialog.current.close()}>取消</button>
  </dialog>;
}

function uniqueTitle(title, existing) {
  const base = String(title || '').trim().slice(0, 80) || '复制的模块';
  let candidate = base;
  for (let index = 1; existing.has(candidate); index++) {
    const suffix = ` (${index})`;
    candidate = base.slice(0, 80 - suffix.length) + suffix;
  }
  return candidate;
}

// Share immutable module objects between steps. Keep only recent projects in RAM.
const referenceModule = {id: 'reference-comments', title: '参考图说明', enabled: true};
const histories = new Map();
const historyLimit = 64;

export function clearPromptHistory(projectId) {
  if (projectId === undefined) histories.clear();
  else histories.delete(projectId);
}

export function sameModules(left, right) {
  return left === right || (left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return item.id === other.id && item.enabled === other.enabled &&
      item.title === other.title && item.text === other.text;
  }));
}

function openHistory(projectId, modules, position, showReference) {
  // A queue editor has no project key. Its history and layout live only until it closes.
  const saved = projectId && histories.get(projectId);
  const columns = readColumns();
  if (saved && sameModules(saved.current.modules, modules)) {
    // A different project may have changed the shared layout preference.
    const keep = step => (saved.current.columns === columns || !step.layout) &&
      ((saved.current.position === position && saved.current.showReference === showReference) || !step.referenceOnly);
    return {current: {...saved.current, modules, columns, position, showReference}, past: saved.past.filter(keep), future: saved.future.filter(keep)};
  }
  const independent = projectId ? readSelection(projectId, modules) : enabledIds(modules);
  return {current: {modules, position, showReference, independent, columns}, past: [], future: []};
}

export default function PromptModules({ projectId, modules = [], linked = true, onChange, merged,
  promptLocked = false, onTogglePromptLock, boundSelection = false,
  referenceText = null, includeComments = false, referencePosition = modules.length }) {
  const position = referenceText === null ? null : Math.max(0, Math.min(referencePosition ?? modules.length, modules.length));
  const ordered = [...modules];
  if (position !== null) ordered.splice(position, 0, referenceModule);
  // Opening an existing project must never change which prompts it generates with.
  const [history, setHistory] = useState(() => openHistory(projectId, modules, position, includeComments));
  const {current, past, future} = history;
  const {independent, columns} = current;
  const typing = useRef(null);
  const editor = useRef(null);
  const latest = useRef(null);
  const selected = linked ? enabledIds(modules) : new Set(independent);
  if (position !== null && current.showReference) selected.add(referenceModule.id);
  const [notice, setNotice] = useState('');
  const [tools, setTools] = useState(false);
  const [menuId, setMenuId] = useState(null);
  const menuModule = menuId === null ? null : modules.find(module => String(module.id) === menuId);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (linked || !projectId) return;
    try { localStorage.setItem(selectionKey(projectId), JSON.stringify([...independent])); }
    catch { /* Keep the selection while the editor is open. */ }
  }, [projectId, linked, independent]);
  const chosen = modules.filter(module => selected.has(module.id));
  useLayoutEffect(() => {
    if (!sameModules(current.modules, modules)) {
      if (boundSelection) {
        // Treat the automatic change as one undo step. Independent editor
        // selection, layout and the hidden reference block stay untouched.
        const after = {...current, modules};
        const step = {before: current, after};
        setHistory({current: after, past: [...past.slice(1 - historyLimit), step], future: []});
      } else {
        // A restored or externally replaced draft starts its own history.
        histories.delete(projectId);
        setHistory(openHistory(projectId, modules, position, includeComments));
      }
      typing.current = null;
      return;
    }
    // A mode change may hide the generated block. Preserve its preference.
    if (current.position !== position || current.showReference !== includeComments) {
      if (!projectId) {
        setHistory({...history, current: {...current, position, showReference: includeComments}});
      } else setHistory(openHistory(projectId, modules, position, includeComments));
      typing.current = null;
      return;
    }
    if (projectId) {
      histories.delete(projectId);
      histories.set(projectId, history);
      if (histories.size > 6) histories.delete(histories.keys().next().value);
    }
    latest.current = {history, linked};
    return () => { latest.current = null; };
  }, [projectId, history, modules, linked, position, includeComments, boundSelection]);

  const apply = (next, nextPast, nextFuture) => {
    if (next.modules !== current.modules || next.position !== current.position || next.showReference !== current.showReference) {
      onChange(next.modules, next.position, next.position === null ? undefined : next.showReference);
    }
    if (projectId && next.columns !== columns) {
      try { localStorage.setItem(columnsKey, String(next.columns)); } catch { /* Session only. */ }
    }
    setNotice('');
    setHistory({current: next, past: nextPast, future: nextFuture});
  };
  const commit = (patch, field = null, composing = false) => {
    const next = {...current, ...patch};
    const now = performance.now();
    const group = field && typing.current?.field === field && (composing || now - typing.current.time < 800);
    typing.current = field ? {field, time: now} : null;
    const referenceOnly = next.showReference !== current.showReference ||
      (next.position !== current.position && sameModules(next.modules, current.modules));
    const step = {before: group ? past.at(-1).before : current, after: next, layout: next.columns !== columns, referenceOnly};
    const previous = group ? past.slice(0, -1) : past.slice(1 - historyLimit);
    apply(next, [...previous, step], []);
  };
  const travel = redo => {
    const step = (redo ? future : past).at(-1);
    if (!step) return;
    typing.current = null;
    const target = redo ? step.after : step.before;
    // The setting and live reference text belong to the current document.
    const slot = position === null ? null : Math.min(target.position ?? position, target.modules.length);
    const next = step.layout ? {...current, columns: target.columns} :
      {...target, columns, position: slot, showReference: step.referenceOnly ? target.showReference : current.showReference};
    if (redo) apply(next, [...past, step], future.slice(0, -1));
    else apply(next, past.slice(0, -1), [...future, step]);
  };
  useLayoutEffect(() => {
    const node = editor.current;
    const nativeHistory = event => {
      if (!event.cancelable || event.isComposing || !['historyUndo', 'historyRedo'].includes(event.inputType)) return;
      event.preventDefault();
      travel(event.inputType === 'historyRedo');
    };
    node.addEventListener('beforeinput', nativeHistory);
    return () => node.removeEventListener('beforeinput', nativeHistory);
  }, [history]);
  const edit = (module, key, event) => {
    const {inputType, isComposing} = event.nativeEvent;
    if (inputType === 'historyUndo' || inputType === 'historyRedo') {
      event.target.value = module[key];
      travel(inputType === 'historyRedo');
      return;
    }
    const value = event.target.value;
    if (module[key] === value) return;
    const field = ['insertFromPaste', 'insertFromDrop', 'deleteByCut'].includes(inputType) ? null : event.target;
    commit({modules: modules.map(item => item === module ? {...item, [key]: value} : item)}, field, isComposing);
  };
  const toggleEnabled = module => commit({modules: modules.map(item =>
    item === module ? {...item, enabled: !item.enabled} : item)});
  const toggleSelection = ({id}) => {
    const next = new Set(independent);
    if (next.has(id)) next.delete(id); else next.add(id);
    commit({independent: next});
  };
  const allSelected = ordered.length > 0 && chosen.length === modules.length && (position === null || current.showReference);
  const toggleAll = () => {
    const showReference = position === null ? current.showReference : !allSelected;
    if (linked) commit({modules: modules.map(module => ({...module, enabled: !allSelected})), showReference});
    else commit({independent: allSelected ? new Set() : new Set(modules.map(module => module.id)), showReference});
  };
  const add = () => {
    if (modules.length >= moduleLimit) return;
    const names = new Set(modules.map(item => item.title));
    let title = '新模块';
    for (let n = 2; names.has(title); n++) title = '新模块 ' + n;
    const module = { id: uid(), title, text: '', enabled: true };
    commit({modules: [...modules, module], independent: linked ? independent : new Set([...independent, module.id])});
  };
  // Keep the generated text out of history and serialized prompt modules.
  const changeOrder = (items, selection = independent) => {
    const index = items.indexOf(referenceModule);
    commit({modules: items.filter(item => item !== referenceModule),
      position: index < 0 ? null : index, independent: selection});
  };
  const move = (index, target) => {
    if (index === target || target < 0 || target >= ordered.length) return;
    const next = [...ordered];
    const [module] = next.splice(index, 1);
    next.splice(target, 0, module);
    changeOrder(next);
    setNotice(`已将 ${module.title || '未命名模块'} 移到第 ${target + 1} 位。`);
  };
  const copyText = async module => {
    try {
      await navigator.clipboard.writeText(module.text);
      setNotice('已复制提示词文本。');
    } catch {
      // WebView can deny the asynchronous clipboard API on HTTP origins.
      const field = document.createElement('textarea');
      field.readOnly = true;
      field.value = module.text;
      field.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand('copy')) throw new Error();
        setNotice('已复制提示词文本。');
      } catch { setNotice('无法访问剪贴板，请在编辑框中手动复制。'); }
      finally { field.remove(); }
    }
  };
  const duplicate = module => {
    if (modules.length >= moduleLimit) return;
    const existing = new Set(modules.map(item => String(item.title).trim()));
    const copy = {...module, id: uid(), title: uniqueTitle(module.title, existing)};
    const next = [...ordered];
    next.splice(ordered.indexOf(module) + 1, 0, copy);
    changeOrder(next, linked ? independent : new Set([...independent, copy.id]));
    setNotice(`已生成副本「${copy.title}」。`);
  };
  const removeOne = module => {
    if (!window.confirm(`删除提示词模块「${module.title || '未命名模块'}」？`)) return;
    const next = new Set(independent);
    next.delete(module.id);
    changeOrder(ordered.filter(item => item !== module), next);
  };
  const copy = async () => {
    const items = chosen.map(({ title, text, enabled }) => ({ title, text, enabled }));
    if (!items.length) return;
    pageClipboard = items;
    const serialized = JSON.stringify({ localai_prompt_modules: items });
    try { localStorage.setItem(clipboardKey, serialized); } catch { /* In-page clipboard remains available. */ }
    try { await navigator.clipboard?.writeText(serialized); } catch { /* HTTP and denied permissions use the fallback. */ }
    setNotice(`已复制 ${items.length} 个模块，可在其他项目中粘贴。`);
  };
  const paste = async () => {
    let items = pageClipboard;
    try {
      const stored = validItems(JSON.parse(localStorage.getItem(clipboardKey) || '{}').localai_prompt_modules);
      if (stored.length) items = stored;
    } catch { /* Storage may be unavailable. */ }
    try {
      const system = validItems(JSON.parse(await navigator.clipboard.readText()).localai_prompt_modules);
      if (system.length) items = system;
    } catch { /* Use the persistent or in-page clipboard. */ }
    if (!items.length) { setNotice('剪贴板中没有可粘贴的模块。'); return; }
    if (latest.current?.history !== history || latest.current.linked !== linked) {
      setNotice('模块已变化，请重新粘贴。');
      return;
    }
    if (modules.length + items.length > moduleLimit) {
      setNotice(`每个项目最多 ${moduleLimit} 个模块，本次粘贴超过上限。`);
      return;
    }
    const existing = new Set(modules.map(module => String(module.title).trim()));
    const added = items.map(item => {
      const title = uniqueTitle(item.title, existing);
      existing.add(title);
      return { id: uid(), title, text: item.text.slice(0, 12000), enabled: item.enabled !== false };
    });
    commit({modules: [...modules, ...added],
      independent: linked ? independent : new Set([...independent, ...added.map(module => module.id)])});
    setNotice(`已粘贴 ${added.length} 个模块。`);
  };
  const remove = () => {
    if (!window.confirm(`删除选中的 ${chosen.length} 个提示词模块？`)) return;
    changeOrder(ordered.filter(module => module === referenceModule || !selected.has(module.id)),
      new Set([...independent].filter(id => !selected.has(id))));
  };
  const merge = () => {
    if (chosen.length < 2) return;
    const title = chosen.map(module => module.title || '未命名模块').join(' · ');
    const text = chosen.map(module => module.text).join('\n\n');
    if (Array.from(title).length > 80 || Array.from(text).length > 12000) {
      setNotice(Array.from(title).length > 80 ? '合并后的名称超过 80 字，请先缩短模块名称。' :
        '合并后的内容超过 12000 字，请先缩短内容或减少选中的模块。');
      return;
    }
    const first = chosen[0];
    const combined = {...first, title, text, enabled: chosen.some(module => module.enabled)};
    const next = ordered.filter(module => module === referenceModule || module === first || !selected.has(module.id));
    const selection = new Set(independent);
    for (const module of chosen.slice(1)) selection.delete(module.id);
    if (!linked) selection.add(first.id);
    changeOrder(next.map(module => module === first ? combined : module), selection);
    setNotice(`已合并 ${chosen.length} 个模块。`);
  };
  const preview = merged ?? ordered.filter(module => module === referenceModule ? current.showReference : module.enabled)
    .map(module => module === referenceModule ? referenceText : module.text).filter(Boolean).join('\n');
  const editors = ordered.filter(module => selected.has(module.id));

  return <div className="prompt-modules" ref={editor} onBlurCapture={() => { typing.current = null; }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      travel(key === 'y' || event.shiftKey);
    }}>
    <div className="panel-heading">
      <h2 id="prompts-title"><MessageSquareText size={19}/>提示词</h2>
      {onTogglePromptLock && <button type="button" className="pm-lock" aria-label="按参考图绑定提示词模块"
        aria-pressed={promptLocked} title="切换参考图时，恢复本项目上次用该图生成时启用的模块"
        onClick={() => {
          onTogglePromptLock();
          setNotice(promptLocked ? '已关闭本项目的提示词绑定。' : '已绑定。切换参考图时恢复上次生成的模块开关，保留当前文字。');
        }}>
        {promptLocked ? <LockKeyhole size={18}/> : <LockKeyholeOpen size={18}/>}
      </button>}
      <div className="pm-history">
        <button type="button" aria-label="撤销" title="撤销" disabled={!past.length} onClick={() => travel(false)}><Undo2 size={19}/></button>
        <button type="button" aria-label="重做" title="重做" disabled={!future.length} onClick={() => travel(true)}><Redo2 size={19}/></button>
      </div>
      <button type="button" className="pm-more" aria-label="模块操作" aria-controls="module-actions"
        aria-expanded={tools} onClick={() => setTools(value => !value)}><MoreHorizontal size={22}/></button>
    </div>
    <PromptFold expanded={tools}>
      <div id="module-actions" className="pm-toolbar">
        <button type="button" disabled={modules.length >= moduleLimit} onClick={add}><Plus size={15}/>新模块</button>
        <button type="button" onClick={copy} disabled={!chosen.length}>复制</button>
        <button type="button" onClick={paste}>粘贴</button>
        <button type="button" onClick={merge} disabled={chosen.length < 2}>合并选中</button>
        <button type="button" onClick={remove} disabled={!chosen.length}>删除选中</button>
        <button type="button" disabled={!ordered.length} onClick={toggleAll}>
          {linked ? (allSelected ? '全部停用' : '全部启用') : (allSelected ? '全不选' : '全选')}
        </button>
        <label className="pm-columns">
          <select aria-label="模块列数" value={columns} onChange={event => {
            const next = Number(event.target.value);
            commit({columns: next});
          }}>
            {columnOptions.map(count => <option key={count} value={count}>{count} 栏</option>)}
          </select>
        </label>
      </div>
      <div className="pm-hint">{import.meta.env.VITE_LOCALAI_DESKTOP === '1' ? '拖动把手排序，右键点击模块名称打开菜单。' : '长按把手后拖动排序，长按模块名称打开操作菜单。'}</div>
    </PromptFold>
    <ModuleChips modules={ordered} columns={columns} selected={selected} onSelect={module => {
      if (module === referenceModule) commit({showReference: !current.showReference});
      else if (linked) toggleEnabled(module);
      else toggleSelection(module);
    }}
      onMove={move} onMenu={setMenuId}/>
    {menuModule && <ModuleMenu module={menuModule} onCopy={copyText} onDelete={removeOne} onDismiss={() => setMenuId(null)}
      onDuplicate={modules.length < moduleLimit ? duplicate : null} onToggle={linked ? null : toggleEnabled}/>}
    {notice && <div className="pm-info" role="status">{notice}</div>}
    <div className="pm-editors">
      {editors.length ? editors.map(module => module === referenceModule ?
        <section className="pm-card" key={module.id}>
          <div className="pm-card-label">参考图说明 · 自动更新</div>
          <PromptText aria-label="参考图说明" readOnly value={referenceText} placeholder="为参考图填写说明后，内容会自动显示在这里。" />
        </section> : <section className="pm-card" key={module.id}>
        {(!linked || editors.length > 1) && <div className="pm-card-label">模块 {ordered.indexOf(module) + 1} · {module.enabled ? '本轮启用' : '本轮停用'}
          {!linked && <button type="button" onClick={() => toggleEnabled(module)}>{module.enabled ? '停用' : '启用'}</button>}
        </div>}
        <input aria-label="模块名称" value={module.title} onChange={event => edit(module, 'title', event)} placeholder="模块名称" />
        <PromptText aria-label={`${module.title || '模块'}内容`} value={module.text} onChange={event => edit(module, 'text', event)} placeholder="输入提示词…" />
      </section>) : <div className="pm-empty">{!ordered.length ? '暂无模块，点右上角的 ··· 添加新模块。' :
        !modules.length ? '点击参考图说明查看内容，点右上角的 ··· 添加新模块。' :
        linked ? '点击模块名称，即可展开并启用。' : '点击上方模块名称展开编辑，可同时选择多个模块。'}</div>}
    </div>
    <details className="pm-preview">
      <summary><Copy size={16}/>合并提示词<small>{String(preview).length.toLocaleString()} 字符</small></summary>
      <PromptText aria-label="合并后的提示词预览" readOnly value={preview} />
    </details>
  </div>;
}
