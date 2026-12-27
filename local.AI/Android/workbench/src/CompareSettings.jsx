import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {ChevronLeft, ChevronRight, RotateCcw} from "lucide-react";
import {cancelSheet, closeSheet} from "./workspaceNavigation";
import {RangeScene} from "./FilmstripSettings";
import PreviewFilmstrip from "./PreviewFilmstrip";
import CompareButton from "./CompareButton";
import {compareAt, compareLayout} from "./compareLayout";
import "./compareSettings.css";

function CompareEditor({settings, onClose, onApply}) {
  const modal = useRef(null);
  const press = useRef(null);
  const [layout, setLayout] = useState(settings.compareLayout);
  const [gesture, setGesture] = useState("");
  const [index, setIndex] = useState(13);
  const [scrub, setScrub] = useState(null);
  const samples = useMemo(() => Array.from({length: 27}, (_, n) => ({demo: <RangeScene n={n}/>})), []);
  const floating = layout.mode === "floating";
  const film = settings.filmstripLayout;
  const bottom = film.bottom ?? (Math.ceil(film.size * film.zoom / 100) + 12) / 2;
  const holding = gesture === "hold";

  useLayoutEffect(() => {
    const dialog = modal.current;
    dialog.showModal();
    function cancel() {
      clearTimeout(press.current?.timer);
      if (press.current) setLayout(press.current.previous);
      press.current = null;
      setGesture("");
    }
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    return () => {
      clearTimeout(press.current?.timer);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      dialog.close();
    };
  }, []);

  function down(event) {
    if (event.button !== 0 || !event.isPrimary || press.current) return;
    event.preventDefault();
    const button = event.currentTarget, area = button.parentElement;
    const bounds = button.getBoundingClientRect();
    button.setPointerCapture(event.pointerId);
    press.current = {id: event.pointerId, previous: layout, startX: event.clientX, startY: event.clientY,
      dx: bounds.left + bounds.width / 2 - event.clientX, dy: bounds.top + bounds.height / 2 - event.clientY,
      area: area.getBoundingClientRect(), width: area.clientWidth, height: area.clientHeight};
    // A placement drag should not flash the demo's alternate photo.
    // Only the settings demo waits. Live comparison still starts on down.
    if (floating) press.current.timer = setTimeout(() => setGesture("hold"), 145);
    else setGesture("hold");
  }
  function move(event) {
    const p = press.current;
    if (!floating || p?.id !== event.pointerId) return;
    if (!p.dragging && Math.hypot(event.clientX - p.startX, event.clientY - p.startY) < 5) return;
    clearTimeout(p.timer);
    p.dragging = true;
    setGesture("move");
    setLayout(compareAt((event.clientX + p.dx - p.area.left) * p.width / p.area.width,
      (event.clientY + p.dy - p.area.top) * p.height / p.area.height, p.width, p.height));
  }
  function end(event) {
    const p = press.current;
    if (p?.id !== event.pointerId) return;
    clearTimeout(p.timer);
    if (event.type === "pointerup") move(event);
    else setLayout(p.previous);
    press.current = null;
    setGesture("");
  }
  function key(event) {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      setGesture(event.type === "keydown" ? "hold" : "");
      return;
    }
    if (!floating || event.type !== "keydown" || !event.key.startsWith("Arrow")) return;
    event.preventDefault();
    const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
    setLayout(compareLayout({...layout, x: layout.x + dx * .025, y: layout.y + dy * .025}));
  }
  const button = <CompareButton layout={layout} arrows={settings.showPreviewArrows}
    aria-label={floating ? "拖动调整对照按钮位置，按住试用" : "按住试用对照"} aria-pressed={holding}
    onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    onLostPointerCapture={end} onKeyDown={key} onKeyUp={key} onContextMenu={event => event.preventDefault()}/>;
  return <dialog ref={modal} className="app-settings compare-editor" aria-label="对照按钮位置"
    onClose={onClose} onCancel={cancelSheet}>
    <div className="compare-screen">
      <header>
        <button type="button" className="page-back" aria-label="返回设置" onClick={() => closeSheet(modal.current)}><ChevronLeft/></button>
        <div className="layout-choices" role="group" aria-label="对照按钮位置">
          {["toolbar","floating"].map(mode => <button key={mode} type="button" aria-pressed={layout.mode === mode}
            onClick={() => setLayout({...layout, mode})}>{mode === "toolbar" ? "工具栏" : "浮动"}</button>)}
        </div>
        <button type="button" className="compare-apply" onClick={() => {onApply(layout);closeSheet(modal.current);}}>应用</button>
        {floating ? <button type="button" className="compare-reset" aria-label="重置浮动位置"
          onClick={() => setLayout(compareLayout({mode: "floating"}))}><RotateCcw size={18}/></button> : button}
      </header>
      <div className="compare-stage" data-gesture={gesture}>
        <RangeScene n={scrub ?? index}/>
        <span className="compare-hint" data-bottom={floating && layout.y < .18}>{holding ? "输入主图" : floating ? "拖动图标调整位置，按住试用" : "按住右上角的对照按钮试用"}</span>
        {settings.showPreviewArrows && <>
          <ChevronLeft className="compare-left" aria-hidden="true"/><ChevronRight className="compare-right" aria-hidden="true"/>
        </>}
        {floating && button}
      </div>
      {settings.filmstrip && <div className="compare-strip" style={{paddingBottom: bottom}}>
        <PreviewFilmstrip demo layout={film} items={samples} index={index} onScrub={setScrub} onIndex={setIndex}/>
      </div>}
    </div>
  </dialog>;
}

export default function CompareSettings({settings, onChange}) {
  const [editing, setEditing] = useState(false);
  return <>
    <button type="button" className="theme-choice compare-choice" aria-haspopup="dialog" onClick={() => setEditing(true)}>
      <span>对照按钮位置</span>
      <small className="muted">{settings.compareLayout.mode === "floating" ? "浮动" : "工具栏"}</small>
      <ChevronRight size={17}/>
    </button>
    {editing && <CompareEditor settings={settings} onClose={() => setEditing(false)} onApply={compareLayout => onChange({compareLayout})}/>}
  </>;
}
