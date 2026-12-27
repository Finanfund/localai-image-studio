import Marquee from "./Marquee";
import {previewThumb} from "./projectPreview.js";
import React, {useLayoutEffect, useRef, useState} from "react";
import {GripVertical, Pause, Play} from "lucide-react";
import "./QueueList.css";

const holdTime = 340;
const dragSlop = 8;
const edgeSize = 68;
const clock = new Intl.DateTimeFormat("zh-CN", {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
const timestamp = value => clock.format(value * 1000);
const sameOrder = (first, second) => first.length === second.length && first.every((id, index) => id === second[index]);

function moveItem(ids, id, to) {
  const next = ids.filter((key) => key !== id);
  next.splice(to, 0, id);
  return next;
}

export default function QueueList({queue, queueState, onPause, submissions, assets, busy, onStop, onOpen, onReorder, onPromptAction}) {
  const list = useRef(null);
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  const submitting = useRef(false);
  const settling = useRef(null);
  const [drag, setDrag] = useState(null);
  const [pending, setPending] = useState(null);
  const [changing, setChanging] = useState(false);
  const [applying, setApplying] = useState(null);
  const [actions, setActions] = useState(null);
  const [error, setError] = useState("");
  const ids = queue.map((job) => job.id);
  const locked = busy || changing || Boolean(pending) || !!applying;
  const optimistic = pending && sameOrder(pending.before, ids) ? pending.order : null;
  const jobs = optimistic && new Map(queue.map((job) => [job.id, job]));
  const entries = optimistic ? optimistic.map((id) => jobs.get(id)) : queue;

  useLayoutEffect(() => () => {
    if (gesture.current) clearGesture(gesture.current);
  }, []);

  useLayoutEffect(() => {
    const press = gesture.current;
    if (!press) return;
    const changed = !sameOrder(press.before, ids);
    if (!locked && !changed) return;
    clearGesture(press);
    setDrag(null);
    if (press.active && changed) setError("排队任务已变化，请按新的队列顺序重新调整。");
  });

  useLayoutEffect(() => {
    const press = gesture.current;
    if (drag && press) press.frame = requestAnimationFrame((time) => dragFrame(press, time));
  }, [drag]);

  useLayoutEffect(() => {
    if (!settling.current) return;
    const positions = settling.current;
    settling.current = null;
    if (!list.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    for (const row of list.current.children) {
      const before = positions.get(row.dataset.job);
      if (!before) continue;
      const after = row.getBoundingClientRect();
      const x = (before.left - after.left) / scale;
      const y = (before.top - after.top) / scale;
      if (Math.hypot(x, y) < 1) continue;
      row.animate([
        {transform: `translate(${x}px, ${y}px)`},
        {transform: "none"},
      ], {duration: 170, easing: "ease-out"});
    }
  });

  async function submitOrder(before, order) {
    if (busy || submitting.current) return;
    submitting.current = true;
    setPending({before, order});
    setError("");
    try {
      await onReorder(before, order);
    } catch (issue) {
      setError(issue.message);
    } finally {
      submitting.current = false;
      setPending(null);
    }
  }

  function moveBy(id, step) {
    const index = ids.indexOf(id);
    const to = index + step;
    if (locked || gesture.current?.active || index < 0 || to < 0 || to >= ids.length) return;
    void submitOrder(ids, moveItem(ids, id, to));
  }

  function measureRows(press, bounds) {
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    const rows = Array.from(press.list.children, (row) => {
      const rect = row.getBoundingClientRect();
      return {row, rect, center: rect.top + rect.height / 2 - bounds.top};
    });
    const index = press.before.indexOf(press.id);
    const topEdge = document.querySelector(".app-header")?.getBoundingClientRect().bottom || 0;
    const bottomEdge = document.querySelector(".mobile-dock")?.getBoundingClientRect().top || innerHeight;
    return {scale, rows, index, lastTarget: index, origin: rows[index], top: bounds.top, topEdge, bottomEdge};
  }

  function updateDrag(press, bounds) {
    const geometry = press.geometry ??= measureRows(press, bounds);
    const {scale, rows, index, origin} = geometry;
    const y = press.y - press.startY + press.startRowTop - origin.rect.top + geometry.top - bounds.top;
    const x = Math.max(-origin.rect.left, Math.min(window.innerWidth - origin.rect.right, press.x - press.startX));
    if (x === geometry.x && y === geometry.y) return;
    geometry.x = x;
    geometry.y = y;
    const center = origin.center + y;
    const to = rows.filter((item, slot) => slot !== index && center >= item.center).length;
    origin.row.style.setProperty("--queue-offset-x", `${x / scale}px`);
    origin.row.style.setProperty("--queue-offset-y", `${y / scale}px`);
    if (to !== geometry.lastTarget) {
      geometry.lastTarget = to;
      press.order = moveItem(press.before, press.id, to);
      rows.forEach(({row}, slot) => {
        if (slot === index) return;
        const offset = slot > index && slot <= to ? -origin.rect.height :
          slot < index && slot >= to ? origin.rect.height : 0;
        row.style.setProperty("--queue-offset-y", `${offset / scale}px`);
      });
    }
  }

  function dragFrame(press, time) {
    if (gesture.current !== press) return;
    let bounds = press.list.getBoundingClientRect();
    const {topEdge, bottomEdge} = press.geometry ??= measureRows(press, bounds);
    const top = bounds.top < topEdge ? Math.max(0, topEdge + edgeSize - press.y) : 0;
    const bottom = bounds.bottom > bottomEdge ? Math.max(0, edgeSize + press.y - bottomEdge) : 0;
    if (top !== bottom) {
      const elapsed = Math.min(32, time - (press.time ?? time - 16));
      const speed = Math.max(-1, Math.min(1, (bottom - top) / edgeSize));
      window.scrollBy({top: speed * elapsed * 0.7, behavior: "instant"});
      bounds = press.list.getBoundingClientRect();
    }
    press.time = time;
    updateDrag(press, bounds);
    press.frame = requestAnimationFrame((nextTime) => dragFrame(press, nextTime));
  }

  function pointerDown(event, id) {
    if (!event.isPrimary || event.button !== 0 || locked || submitting.current || gesture.current) return;
    suppressClick.current = false;
    const press = {
      id, list: list.current, row: event.currentTarget.parentElement, pointer: event.pointerId,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
      before: ids, order: ids, active: false,
    };
    gesture.current = press;
    press.begin = () => {
      try {
        press.list.setPointerCapture(press.pointer);
      } catch {
        gesture.current = null;
        return;
      }
      press.startRowTop = press.row.getBoundingClientRect().top;
      press.active = true;
      suppressClick.current = true;
      setActions(null);
      setDrag(id);
    };
    press.mouse = import.meta.env.VITE_LOCALAI_DESKTOP === "1" && event.pointerType === "mouse";
    if (!press.mouse) press.timer = setTimeout(press.begin, holdTime);
  }

  function pointerMove(event) {
    const press = gesture.current;
    if (press?.pointer !== event.pointerId) return;
    if (press.active) {
      press.x = event.clientX;
      press.y = event.clientY;
    } else if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > dragSlop) {
      if (press.mouse) {
        press.x = event.clientX;
        press.y = event.clientY;
        press.begin();
        return;
      }
      suppressClick.current = true;
      finish(event);
    } else {
      press.x = event.clientX;
      press.y = event.clientY;
    }
  }

  function clearGesture(press) {
    gesture.current = null;
    clearTimeout(press.timer);
    cancelAnimationFrame(press.frame);
    if (press.list.hasPointerCapture(press.pointer)) press.list.releasePointerCapture(press.pointer);
    for (const {row} of press.geometry?.rows ?? []) {
      row.style.removeProperty("--queue-offset-x");
      row.style.removeProperty("--queue-offset-y");
    }
  }

  function finish(event, drop = false) {
    const press = gesture.current;
    if (press?.pointer !== event.pointerId) return;
    const valid = !locked && sameOrder(press.before, ids);
    if (press.active && valid) {
      if (drop && press.geometry) {
        press.x = event.clientX;
        press.y = event.clientY;
        updateDrag(press, press.list.getBoundingClientRect());
      }
      settling.current = new Map(Array.from(press.list.children, (row) => [
        row.dataset.job, row.getBoundingClientRect(),
      ]));
    }
    clearGesture(press);
    if (!press.active) return;
    setDrag(null);
    if (drop && valid && !sameOrder(press.before, press.order)) void submitOrder(press.before, press.order);
  }

  const paused = queueState?.queuePaused;
  const updating = queueState?.queueUpdating;
  const total = Math.max(queue.length, queueState?.queuedCount ?? 0);
  const Icon = paused ? Play : Pause;
  async function toggleQueue() {
    if (locked || drag) return;
    setChanging(true);
    setError("");
    try { await onPause(!paused); }
    catch (issue) { setError(issue.message); }
    finally { setChanging(false); }
  }
  async function alignPrompts(job) {
    if (locked || drag || submitting.current) return;
    submitting.current = true;
    setApplying(job.id);
    setError("");
    try { await onPromptAction(job); }
    catch (issue) { setError(issue.message); }
    finally {
      submitting.current = false;
      setApplying(null);
    }
  }
  return <section className="job-queue" aria-label="排队任务" data-paused={!!paused}>
    <div className="queue-bar">
      <h3>{paused ? "队列已暂停" : "排队任务"} <small className="muted">{queue.length === total ? total : `本项目 ${queue.length} / 共 ${total}`}</small></h3>
      {queueState && <button type="button" className="queue-pause" disabled={locked || !!drag} onClick={toggleQueue}
        aria-label={paused ? "继续全部项目的队列" : "暂停全部项目的队列"}>
        <Icon size={15} fill="currentColor" aria-hidden="true"/>
        {changing ? "同步中…" : paused ? "继续队列" : "暂停队列"}
      </button>}
    </div>
    {updating && <div className="queue-note" role="status">工作台等待更新，{paused ? "更新后仍保持暂停" : "更新后自动继续"}</div>}
    {paused && !updating && <div className="queue-note" role="status">所有项目暂不开始新任务，当前任务照常完成</div>}
    {error && <div className="queue-error">
      <span className="error-text" role="alert">{error}</span>
      <button type="button" className="button" onClick={() => setError("")}>知道了</button>
    </div>}
    <ol ref={list} hidden={!queue.length} className={drag ? "queue-reordering" : undefined}
      onPointerMove={pointerMove} onPointerUp={(event) => finish(event, true)}
      onPointerCancel={finish} onPointerLeave={(event) => {if (!gesture.current?.active) finish(event);}}
      onLostPointerCapture={(event) => {if (event.target === event.currentTarget) finish(event);}}>
      {entries.map((job, index) => {
        const name = (job.progress?.queueName ?? submissions[job.id]?.name) || "生成任务";
        const count = job.progress?.total ?? submissions[job.id]?.count;
        const inputs = job.inputIds ?? [];
        const thumb = previewThumb(assets?.get(inputs[0]));
        const label = `${index + 1}. ${name}`;
        const undo = job.promptAction === "undo";
        const canAlign = job.editToken && (undo || job.promptAction === "align");
        return <li key={job.id} data-job={job.id} className={drag === job.id ? "queue-dragging" : undefined}>
          {queue.length > 1 && <button type="button" className="queue-grip" aria-disabled={locked}
            title="长按拖动，轻触显示移动选项" aria-label={`调整 ${label} 的顺序`}
            aria-expanded={actions === job.id} onContextMenu={(event) => event.preventDefault()}
            onPointerDown={(event) => pointerDown(event, job.id)}
            onClick={(event) => {
              if (locked || (event.detail && suppressClick.current)) return;
              setActions((previous) => previous === job.id ? null : job.id);
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              moveBy(job.id, event.key === "ArrowUp" ? -1 : 1);
            }}>
            <GripVertical size={16} aria-hidden="true"/>
          </button>}
          <button type="button" className="queue-preview" aria-label={`编辑 ${label} 的生成参数`}
            disabled={!!applying} onClick={() => onOpen(job.id)}>
            {thumb && <span className="queue-thumb" key={thumb}>
              <img src={thumb} alt="输入主图" loading="lazy" decoding="async" draggable={false}
                onError={(event) => {event.currentTarget.hidden = true;}}/>
              {inputs.length > 1 && <span>+{inputs.length - 1}</span>}
            </span>}
            <span className="queue-copy">
              <Marquee as="strong" lines={2}>{label}</Marquee>
              <Marquee as="small" className="muted">{[count && `${count} 张`, job.created && timestamp(job.created)].filter(Boolean).join(" · ")}</Marquee>
            </span>
          </button>
          <div className="queue-actions">
            {canAlign && <button type="button" className="queue-align" data-action={job.promptAction}
              aria-label={`${undo ? "撤销提示词对齐" : "对齐提示词"} · ${label}`}
              disabled={locked || !!drag} onClick={() => alignPrompts(job)}>
              {applying === job.id ? "处理中" : undo ? "撤销" : "对齐"}
            </button>}
            <button type="button" className="queue-cancel" aria-label={`取消 ${label}`}
              disabled={locked || !!drag} onClick={() => onStop(job)}>取消</button>
          </div>
          {actions === job.id && queue.length > 1 && <div className="queue-move-actions">
            <button type="button" className="button" disabled={locked || index === 0}
              onClick={() => moveBy(job.id, -1)}>上移</button>
            <button type="button" className="button" disabled={locked || index === queue.length - 1}
              onClick={() => moveBy(job.id, 1)}>下移</button>
          </div>}
        </li>;
      })}
    </ol>
  </section>;
}
