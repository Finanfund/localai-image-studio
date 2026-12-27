import {useId, useLayoutEffect, useRef, useState} from "react";
import {ChevronLeft, ChevronRight, RotateCcw} from "lucide-react";
import {homeLayout, minHeight, maxHeight} from "./homeLayout";
import {cancelSheet, closeSheet} from "./workspaceNavigation";
import "./homeLayout.css";

function Choices({label, options, value, change}) {
  return <div className="layout-choices" role="group" aria-label={label}>
    {options.map(([key, name]) => <button type="button" key={name} aria-pressed={value === key}
      onClick={() => change(key)}>{name}</button>)}
  </div>;
}

function fixedHeight(value) {
  return Math.min(maxHeight, Math.max(minHeight, Math.round(value)));
}

function ImageControl({title, height, autoHeight, square, otherTitle, matchHeight, changeHeight, changeShape}) {
  const [typing, setTyping] = useState(null);
  const value = height ?? fixedHeight(autoHeight);
  return <section className="layout-control" aria-label={title}>
    <div><strong>{title}</strong>
      <button type="button" className="layout-match" aria-label={title + "对齐" + otherTitle + "高度"}
        onClick={matchHeight}>同{otherTitle}高</button>
      <Choices label={title + "形状"} options={[[false,"原比例"],[true,"方块"]]} value={square} change={changeShape}/>
    </div>
    <div className="layout-height">
      <input type="range" aria-label={title + "高度"} min={minHeight} max={maxHeight} step="1" value={value}
        aria-valuetext={height ? height + " 像素" : "自动"} onChange={event => changeHeight(event.target.valueAsNumber)}/>
      <label className="layout-pixels">
        <input type="text" inputMode="numeric" enterKeyHint="done" autoComplete="off" placeholder="自动"
          aria-label={title + "高度输入（" + minHeight + "–" + maxHeight + " px）"} value={typing ?? height ?? ""}
          onFocus={event => event.target.select()} onBlur={() => setTyping(null)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
          }}
          onChange={event => {
            const digits = event.target.value.normalize("NFKC").trim();
            if (!/^\d*$/.test(digits)) return;
            setTyping(digits);
            changeHeight(digits ? fixedHeight(Number(digits)) : null);
          }}/>
        <span>px</span>
      </label>
      <button type="button" className="icon-button" aria-label={title + "恢复自动高度"}
        disabled={!height} onClick={() => changeHeight(null)}><RotateCcw size={15}/></button>
    </div>
  </section>;
}

const resultScene = {ratio: 1.5, sky: "#ffac80", horizon: "#ffedb0", sea: "#548899", shore: "#28405d"};
const referenceScenes = [
  {ratio: 1.4, sky: "#7ebce5", horizon: "#ffe2ba", sea: "#4f90ae", shore: "#22435d"},
  {ratio: .75, sky: "#a59acb", horizon: "#ffd0ad", sea: "#857aa7", shore: "#373d69", mirror: true},
  {ratio: 1.1, sky: "#77c3c7", horizon: "#f6edb7", sea: "#41959b", shore: "#17465a", island: true},
  resultScene,
];

function Illustration({scene = resultScene}) {
  const id = useId();
  return <svg viewBox="0 0 400 260" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={scene.sky}/>
        <stop offset="1" stopColor={scene.horizon}/>
      </linearGradient>
    </defs>
    <g transform={scene.mirror ? "translate(400 0) scale(-1 1)" : undefined}>
    <path fill={"url(#" + id + ")"} d="M0 0h400v166H0z"/>
    <circle fill="#fffae1" cx="246" cy="89" r="34"/>
    <path fill={scene.sea} opacity=".6" d="M0 108Q50 90 107 116T236 127T400 83V166H0Z"/>
    <path fill={scene.sea} d="M0 89Q57 88 116 127T262 150Q301 120 400 111V260H0Z"/>
    <path fill={scene.horizon} opacity=".7" d="M207 164h77l-64 4zm19 10h50l-39 4zm-19 13h58l-41 3z"/>
    <path fill={scene.shore} d="M0 108Q66 117 100 153L178 174H0ZM400 119Q337 120 305 166L270 179H400Z"/>
    {scene.island ? <path fill={scene.shore} d="M122 193l50-12 20-70 23 70 30 12z"/> : <>
      <path fill="#fff7dd" d="M188 131v62h-40zm5 17v45h26z"/>
      <path fill={scene.shore} d="M143 197h81l-12 9h-55z"/>
    </>}
    <path fill={scene.shore} d="M0 173Q45 180 108 221T279 227Q337 190 400 184V260H0Z"/>
    </g>
  </svg>;
}

function PreviewRow({label, scenes, square, height, width, first}) {
  return <div className="layout-sample-row" style={{order: first ? -1 : 0}}>
    <span>{label}</span>
    <div>
      {scenes.map((scene, i) => {
        const ratio = square ? 1 : scene.ratio;
        const h = Math.min(height, width / ratio);
        return <div key={i} style={{width: h * ratio, height: h}}>
          <Illustration scene={scene}/>
        </div>;
      })}
    </div>
  </div>;
}

export function PreviewEditor({title, onApply, onClose, children, className = ""}) {
  const dialog = useRef(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog ref={dialog} className={"app-settings home-layout-editor " + className} aria-label={title} onClose={onClose} onCancel={cancelSheet}>
    <header>
      <button className="page-back" type="button" aria-label="返回设置" onClick={() => closeSheet(dialog.current)}><ChevronLeft/></button>
      <h2>{title}</h2>
      <button type="button" className="button" onClick={() => {onApply();closeSheet(dialog.current);}}>应用</button>
    </header>
    {children}
  </dialog>;
}

function GrayEditor({value, onApply, onClose}) {
  const [gray, setGray] = useState(value);
  return <PreviewEditor title="停用参考图灰度" onClose={onClose} onApply={() => onApply(gray)}>
    <section className="layout-sample gray-sample" style={{"--reference-gray": gray / 100}} aria-label="灰度对照预览">
      {[true, false].map(enabled => <figure key={String(enabled)} data-enabled={enabled}>
        <figcaption>{enabled ? "启用" : "停用"}</figcaption>
        <Illustration/>
      </figure>)}
    </section>
    <div className="layout-controls">
      <div className="layout-height">
        <input aria-label="停用参考图灰度" type="range" min="0" max="100" step="1" value={gray}
          aria-valuetext={gray + "%"} onChange={event => setGray(event.target.valueAsNumber)}/>
        <output>{gray}%</output>
        <button type="button" className="icon-button" aria-label="恢复默认灰度" disabled={gray === 85}
          onClick={() => setGray(85)}><RotateCcw size={17}/></button>
      </div>
      <p className="muted">仅影响停用的缩略图，打开大图时显示原色。</p>
    </div>
  </PreviewEditor>;
}

function LayoutEditor({value, onApply, onClose}) {
  const area = useRef(null);
  const [draft, setDraft] = useState(value);
  const [width, setWidth] = useState(360);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(area.current);
    return () => observer.disconnect();
  }, []);
  const resultAuto = 72;
  const referenceAuto = 96;
  const resultH = draft.resultHeight ?? resultAuto;
  const referenceH = draft.referenceHeight ?? referenceAuto;
  const first = draft.first === "result";
  const update = patch => setDraft(old => ({...old, ...patch}));
  const align = source => {
    const height = fixedHeight(source);
    update({resultHeight: height, referenceHeight: height});
  };
  return <PreviewEditor title="首页布局" onClose={onClose} onApply={() => onApply(draft)}>
    <section ref={area} className="layout-sample" aria-label="首页布局预览">
      <PreviewRow label="任务缩略图" first={first} scenes={[referenceScenes[0],resultScene]} square={draft.resultSquare}
        height={resultH} width={width}/>
      <PreviewRow label="参考图" first={!first} scenes={referenceScenes} square={draft.referenceSquare}
        height={referenceH} width={width}/>
    </section>
    <div className="layout-controls">
      <div className="layout-caption">
        <Choices label="首页顺序" options={[["result","任务在上"],["reference","参考图在上"]]}
          value={draft.first} change={first => update({first})}/>
        <button className="button" type="button" onClick={() => setDraft(homeLayout("tide"))}>重置</button>
      </div>
      <div className="layout-range">图片高度 · {minHeight}–{maxHeight} px</div>
      <ImageControl title="任务缩略图" height={draft.resultHeight} autoHeight={resultAuto} square={draft.resultSquare}
        otherTitle="参考图" matchHeight={() => align(referenceH)}
        changeHeight={resultHeight => update({resultHeight})} changeShape={resultSquare => update({resultSquare})}/>
      <ImageControl title="参考图" height={draft.referenceHeight} autoHeight={referenceAuto} square={draft.referenceSquare}
        otherTitle="任务缩略图" matchHeight={() => align(resultH)}
        changeHeight={referenceHeight => update({referenceHeight})} changeShape={referenceSquare => update({referenceSquare})}/>
    </div>
  </PreviewEditor>;
}

export default function HomeLayoutSettings({settings, onChange}) {
  const [editing, setEditing] = useState(false);
  const value = homeLayout("tide", settings.homeLayouts);
  return <>
    <button type="button" className="theme-choice" aria-haspopup="dialog" onClick={() => setEditing("layout")}>
      <span>首页布局</span><small className="muted">{value.first === "result" ? "任务在上" : "参考图在上"}</small>
      <ChevronRight size={17}/>
    </button>
    <button type="button" className="theme-choice" aria-haspopup="dialog" onClick={() => setEditing("gray")}>
      <span>停用参考图灰度</span><small className="muted">{settings.referenceGray}%</small><ChevronRight size={17}/>
    </button>
    {editing === "gray" && <GrayEditor value={settings.referenceGray} onClose={() => setEditing(false)}
      onApply={referenceGray => onChange({referenceGray})}/>}
    {editing === "layout" && <LayoutEditor value={value} onClose={() => setEditing(false)}
      onApply={next => onChange({homeLayouts: {...settings.homeLayouts, tide: next}})}/>}
  </>;
}
