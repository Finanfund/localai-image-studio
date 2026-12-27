import {previewImage} from "./projectPreview.js";
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import CompareButton from "./CompareButton";
import {outputReview, resolvePrimary} from "./primaryImage";
import {filmstripTick} from "./filmstripHaptics";
import {desktopPreview} from "./useDesktopPreview";
import "./web-compare.css";

function positionComparison(stage, output, original) {
  if (!output.offsetWidth || !output.offsetHeight || !original.offsetWidth || !original.offsetHeight) return;
  const transform = new DOMMatrixReadOnly(output.style.transform || undefined);
  const limitX = Math.max(0, (original.offsetWidth * transform.a - stage.clientWidth) / 2);
  const limitY = Math.max(0, (original.offsetHeight * transform.a - stage.clientHeight) / 2);
  const x = Math.max(-limitX, Math.min(limitX, transform.e * original.offsetWidth / output.offsetWidth));
  const y = Math.max(-limitY, Math.min(limitY, transform.f * original.offsetHeight / output.offsetHeight));
  original.style.transform = `translate(${x}px, ${y}px) scale(${transform.a})`;
}

function CompareFrame({item, dialog, stage, footer, longPressCompare, compareHaptics, compareLayout, arrows}) {
  const image = useRef(null);
  const input = useRef(null);
  const [source, setSource] = useState(null);
  const [decodedSource, setDecodedSource] = useState(null);
  const [output, setOutput] = useState(null);
  const [holding, setHolding] = useState(false);

  const release = useCallback(() => {
    input.current = null;
    setHolding(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    void resolvePrimary(item, signal).then(asset => {
      if (!signal.aborted) setSource(asset ? previewImage(asset) : null);
    }).catch(() => {});
    return () => controller.abort();
  }, [item]);

  useLayoutEffect(() => {
    if (!source) return;
    let current = true;
    void image.current.decode().then(() => {
      if (current) setDecodedSource(source);
    }).catch(() => {});
    return () => { current = false; };
  }, [source]);

  const ready = Boolean(source && decodedSource === source);
  useLayoutEffect(() => {
    if (!desktopPreview || !ready || !output) return;
    function compare(event) {
      if (event.target.closest("dialog") !== dialog || event.defaultPrevented ||
          event.key !== " " || event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
          event.target.closest("input, textarea, select, video, [contenteditable=true]") ||
          event.target.matches(":focus-visible:is(button,a)") || stage.querySelector(".scrub-photo")) return;
      if (event.repeat || input.current !== null || !dialog.open || document.hidden) return;
      event.preventDefault();
      stage.dispatchEvent(new Event("localai:compare-hold"));
      input.current = " ";
      setHolding(true);
    }
    function cancel(event) {
      if (event.type !== "keyup" || event.key === " ") release();
    }
    dialog.addEventListener("keydown", compare);
    window.addEventListener("keyup", cancel, true);
    window.addEventListener("pointercancel", cancel, true);
    dialog.addEventListener("cancel", cancel);
    dialog.addEventListener("localai:preview-back", cancel);
    dialog.addEventListener("focusout", cancel);
    return () => {
      dialog.removeEventListener("keydown", compare);
      window.removeEventListener("keyup", cancel, true);
      window.removeEventListener("pointercancel", cancel, true);
      dialog.removeEventListener("cancel", cancel);
      dialog.removeEventListener("localai:preview-back", cancel);
      dialog.removeEventListener("focusout", cancel);
    };
  }, [dialog, output, ready, release, stage]);
  useLayoutEffect(() => {
    if (!ready) {
      release();
      setOutput(null);
      return;
    }
    function findOutput() {
      // The shared dialog keeps the previous output visible during navigation.
      const visible = dialog.open && !dialog.classList.contains("is-closing") &&
        footer.dataset.activeMedia === item.url;
      const next = visible ? stage.querySelector('.lai-preview-frame[data-state="active"] > img') : null;
      if (!next) release();
      setOutput(next);
    }
    findOutput();
    const observer = new MutationObserver(findOutput);
    observer.observe(dialog, {attributes: true, attributeFilter: ["class", "open"]});
    observer.observe(footer, {attributes: true, attributeFilter: ["data-active-media"]});
    observer.observe(stage, {childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"]});
    return () => observer.disconnect();
  }, [dialog, stage, footer, item, ready, release]);

  useLayoutEffect(() => {
    if (!holding || !output || !ready) return;
    function updatePosition() { positionComparison(stage, output, image.current); }
    updatePosition();
    const transform = new MutationObserver(updatePosition);
    transform.observe(output, {attributes: true, attributeFilter: ["style"]});
    const size = new ResizeObserver(updatePosition);
    size.observe(stage);
    document.addEventListener("visibilitychange", release);
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    return () => {
      transform.disconnect();
      size.disconnect();
      document.removeEventListener("visibilitychange", release);
      window.removeEventListener("blur", release);
      window.removeEventListener("pagehide", release);
    };
  }, [holding, output, stage, ready, release]);

  useEffect(() => {
    if (!longPressCompare || !output || !ready) return;
    let press, timer;
    function stop(event) {
      clearTimeout(timer);
      press = null;
      if (input.current === "hold") {
        if (event?.type === "pointerup") filmstripTick(compareHaptics);
        release();
      }
    }
    function down(event) {
      stop();
      if (!event.isPrimary || event.button !== 0 || input.current != null || event.target.closest('button')) return;
      press = event;
      timer = setTimeout(() => {
        if (!press || input.current != null || !dialog.open || document.hidden) return;
        stage.dispatchEvent(new Event("localai:compare-hold"));
        input.current = "hold";
        setHolding(true);
        filmstripTick(compareHaptics);
      }, 380);
    }
    function move(event) {
      if (press && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 10) stop();
    }
    const events = {pointerdown: down, pointerup: stop, pointercancel: stop, lostpointercapture: stop, pointermove: move};
    for (const [name, handler] of Object.entries(events)) stage.addEventListener(name, handler);
    window.addEventListener("blur", stop);
    return () => {
      stop();
      for (const [name, handler] of Object.entries(events)) stage.removeEventListener(name, handler);
      window.removeEventListener("blur", stop);
    };
  }, [longPressCompare, compareHaptics, ready, output, stage, dialog, release]);

  function startPointer(event) {
    if (!event.isPrimary || event.button !== 0 || input.current !== null) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    input.current = event.pointerId;
    setHolding(true);
  }

  function endPointer(event) {
    if (input.current === event.pointerId) release();
  }

  function movePointer(event) {
    if (input.current !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left - 8 || event.clientX > rect.right + 8 ||
        event.clientY < rect.top - 8 || event.clientY > rect.bottom + 8) release();
  }

  function handleKey(event) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (event.type === "keydown" && !event.repeat && input.current === null) {
      input.current = event.key;
      setHolding(true);
    } else if (event.type === "keyup" && input.current === event.key) {
      release();
    }
  }

  return <>
    {source && createPortal(
      <div className="lai-preview-frame lai-android-compare-layer" data-holding={holding && ready && Boolean(output)} aria-hidden="true">
        <img ref={image} src={source} alt="" draggable={false}/>
      </div>, stage)}
    {createPortal(
      <CompareButton layout={compareLayout} arrows={arrows} disabled={!ready || !output}
        title={desktopPreview ? (ready ? "按住空格键对比提交时的主图" : "输入主图尚不可用") : undefined}
        aria-keyshortcuts={desktopPreview ? "Space" : undefined}
        aria-label={ready ? "按住对比参考图" : "输入主图尚不可用"} aria-pressed={holding}
        onPointerDown={startPointer} onPointerMove={movePointer} onPointerUp={endPointer} onPointerCancel={endPointer} onLostPointerCapture={endPointer}
        onKeyDown={handleKey} onKeyUp={handleKey} onBlur={release} onContextMenu={event => event.preventDefault()}/>,
      compareLayout?.mode === "floating" ? stage : footer)}
  </>;
}

export default function WebCompare({item, quality, longPressCompare, compareHaptics, compareLayout, arrows}) {
  const marker = useRef(null);
  const [targets, setTargets] = useState(null);

  useLayoutEffect(() => {
    // MediaPreview is the preceding sibling within the Android fallback fragment.
    const dialog = marker.current.previousElementSibling;
    if (!dialog?.matches("dialog.lai-preview")) return;
    const stage = dialog.querySelector(".lai-preview-bed");
    const footer = dialog.querySelector(".preview-meta");
    if (stage && footer) setTargets({dialog, stage, footer});
  }, [item?.url]);

  return <>
    <span hidden ref={marker}/>
    {targets && outputReview(item) && <CompareFrame key={JSON.stringify([item.url, quality])} item={item}
      {...{longPressCompare, compareHaptics, compareLayout, arrows}} {...targets}/>}
  </>;
}
