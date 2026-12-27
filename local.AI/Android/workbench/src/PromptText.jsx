import {useLayoutEffect, useRef} from "react";

const sizesToContent = CSS.supports("field-sizing", "content");

// Modern WebViews lay out the text directly, including IME composition and
// wrapping. Older versions need a measurement when text or line width changes.
function measure(field) {
  if (!field.clientWidth) return;
  // Collapsing the live field to auto can clamp the page scroll while typing.
  const probe = field.cloneNode(false);
  probe.value = field.value;
  probe.inert = true;
  Object.assign(probe.style, {position: "fixed", visibility: "hidden", top: "0", left: "0",
    width: getComputedStyle(field).width, height: "auto"});
  field.after(probe);
  const height = probe.scrollHeight + probe.offsetHeight - probe.clientHeight;
  probe.remove();
  field.style.height = Math.ceil(height) + "px";
}

// Textarea selections have no DOM Range. Mirror the wrapped text at its exact
// content width, without changing focus, selection or the IME composition.
function caretLine(field, rect) {
  const style = getComputedStyle(field);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", top: "0", left: "0", pointerEvents: "none",
    width: style.width, boxSizing: style.boxSizing, border: style.border, padding: style.padding,
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    whiteSpace: "pre-wrap", overflowWrap: style.overflowWrap, wordBreak: style.wordBreak,
    tabSize: style.tabSize, direction: style.direction,
  });
  mirror.textContent = field.value + "\u200b";
  document.body.append(mirror);
  // Android WebView may apply the system font scale a second time to
  // computed pixel lengths. Match the actual field before measuring wraps.
  const measured = getComputedStyle(mirror);
  const fontRatio = parseFloat(style.fontSize) / parseFloat(measured.fontSize);
  const lineRatio = parseFloat(style.lineHeight) / parseFloat(measured.lineHeight);
  if (Number.isFinite(fontRatio) && Math.abs(fontRatio - 1) > .001) {
    mirror.style.fontSize = parseFloat(style.fontSize) * fontRatio + "px";
  }
  if (Number.isFinite(lineRatio) && Math.abs(lineRatio - 1) > .001) {
    mirror.style.lineHeight = parseFloat(style.lineHeight) * lineRatio + "px";
  }
  const range = document.createRange();
  range.setStart(mirror.firstChild, field.selectionStart);
  range.collapse(true);
  const caret = range.getBoundingClientRect();
  const scale = rect.width / parseFloat(style.width);
  const middle = rect.top + caret.top + caret.height / 2 - mirror.getBoundingClientRect().top - field.scrollTop * scale;
  mirror.remove();
  return {middle, height: parseFloat(style.lineHeight) * scale};
}

function revealCaret(field) {
  if (document.activeElement !== field || field.selectionStart !== field.selectionEnd) return;
  const rect = field.getBoundingClientRect();
  if (!rect.width) return;
  const viewport = window.visualViewport;
  const y = viewport?.offsetTop || 0;
  const header = document.querySelector(".snapshot-heading, .app-header:not([hidden])");
  const dock = document.querySelector(".mobile-dock");
  const pane = promptScrollPane(field);
  const bounds = pane?.getBoundingClientRect();
  const top = Math.max(y, header?.getBoundingClientRect().bottom || 0, bounds?.top || 0);
  let bottom = y + (viewport?.height || window.innerHeight);
  if (bounds) bottom = Math.min(bottom, bounds.bottom);
  if (dock?.offsetHeight && getComputedStyle(dock).visibility === "visible") {
    const bar = dock.getBoundingClientRect();
    if (bar.right > rect.left && bar.left < rect.right) bottom = Math.min(bottom, bar.top);
  }
  if (bottom <= top || (rect.top >= top && rect.bottom <= bottom)) return;
  const {middle, height} = caretLine(field, rect);
  const margin = Math.min((bottom - top) / 2, height / 2 + 10);
  const delta = middle - Math.max(top + margin, Math.min(bottom - margin, middle));
  if (Math.abs(delta) > 1) {
    const scale = pane ? bounds.width / pane.offsetWidth : 1;
    (pane || window).scrollBy({top: delta / scale, behavior: "instant"});
  }
}

export function promptScrollPane(node) {
  const panel = node.closest("[data-touch-home] > .prompt-panel");
  return panel && getComputedStyle(panel).overflowY === "auto" ? panel : null;
}

function watchCaret(field) {
  let frame;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => revealCaret(field));
  };
  // Follow editing and keyboard geometry only. Never fight manual page scroll.
  const viewport = window.visualViewport;
  const ime = new MutationObserver(schedule);
  ime.observe(document.documentElement, {attributes: true, attributeFilter: ["class"]});
  const events = [[document, "selectionchange"], [field, "input"], [field, "click"],
    [window, "resize"], [viewport, "resize"], [viewport, "scroll"]];
  for (const [target, type] of events) target?.addEventListener(type, schedule);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    ime.disconnect();
    for (const [target, type] of events) target?.removeEventListener(type, schedule);
  };
}

export default function PromptText(props) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (props.readOnly || import.meta.env.VITE_LOCALAI_DESKTOP === "1") return;
    const field = ref.current;
    let stop;
    const focus = () => { stop = watchCaret(field); };
    const blur = () => { stop?.(); stop = null; };
    field.addEventListener("focus", focus);
    field.addEventListener("blur", blur);
    return () => {
      blur();
      field.removeEventListener("focus", focus);
      field.removeEventListener("blur", blur);
    };
  }, [props.readOnly]);
  useLayoutEffect(() => {
    if (!sizesToContent) measure(ref.current);
  }, [props.value]);
  useLayoutEffect(() => {
    if (sizesToContent) return;
    const field = ref.current;
    const resize = () => measure(field);
    let width;
    const observer = new ResizeObserver(([entry]) => {
      if (width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      resize();
    });
    observer.observe(field);
    const theme = new MutationObserver(resize);
    theme.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "style"]});
    const details = field.closest("details");
    details?.addEventListener("toggle", resize);
    return () => {
      observer.disconnect();
      theme.disconnect();
      details?.removeEventListener("toggle", resize);
    };
  }, []);
  return <textarea ref={ref} {...props}/>;
}
