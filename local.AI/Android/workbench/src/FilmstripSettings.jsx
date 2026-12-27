import {memo, useId, useMemo, useState} from "react";
import {ChevronRight, Maximize2, Minimize2, RotateCcw} from "lucide-react";
import {PreviewEditor} from "./HomeLayoutSettings";
import PreviewFilmstrip from "./PreviewFilmstrip";
import {filmstripLayout} from "./filmstripLayout";
import "./filmstripSettings.css";

// Self-contained illustrations keep the editor usable offline without ever
// opening a project, the thumbnail cache or the user's own photographs.
const skies = [
  ["#37527d", "#f5bca0", "#aa737e", "#303657"],
  ["#187f92", "#cbe9cf", "#5ca7a1", "#124354"],
  ["#3c496e", "#fa9266", "#a7554a", "#492235"],
  ["#152b57", "#9696cd", "#797da5", "#242952"],
  ["#528fc7", "#faecd3", "#6285ab", "#26496b"],
  ["#805583", "#ffcfbf", "#b07599", "#4b355b"],
  ["#213964", "#ffca80", "#c8794c", "#263852"],
];

export const RangeScene = memo(function RangeScene({n}) {
  const id = useId();
  const [sky, light, slope, shade] = skies[n % skies.length];
  const peak = 162 + (n * 43) % 92;
  const sun = 86 + (n * 51) % 223;
  const tall = 45 + (n * 23) % 56;
  return <svg viewBox="0 0 400 240" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={sky}/><stop offset=".61" stopColor={light}/><stop offset="1" stopColor={shade}/>
      </linearGradient>
    </defs>
    <rect width="400" height="240" fill={"url(#" + id + ")"}/>
    <circle cx={sun} cy={tall + 5} r={n % 3 === 0 ? 28 : 19} fill="#fff8df"/>
    <path fill={slope} opacity=".55" d="M0 91l48 35 58-32 50 37 65-42 67 26 49-38 63 41v49H0z"/>
    <g transform={"translate(" + peak + " " + tall + ") scale(1 " + ((164-tall)/118) + ")"}>
      <path d="M-166 118l68-47 16 3 43-45 13 1L0 0l14 23 13 7 37 41 17-11 24 25 68 33Z" fill={shade}/>
      <path d="M-166 118l68-47 16 3 43-45 13 1L0 0l-18 48-30 29 9-19-56 43 14-20Z" fill={slope}/>
      <path d="M-73 64l34-35 13 1L0 0l14 23 13 7 22 25-30-17-3 9L0 21l-14 19 1-9-23 22 4-13Z" fill="#fff5db"/>
      <path d="M-15 24L0 0l14 23 13 7 20 23-28-15-3 9L0 21l-7 9 4-15Z" fill={light}/>
    </g>
    <path d="M0 119l61 16 21 11 68 14 48 8H0ZM400 126l-44 8-42 17-74 14h160Z" fill={shade}/>
    <path d="M0 165h400v75H0z" opacity=".17" fill={sky}/>
    <path fill={light} opacity=".7" d="M101 170h196l-92 3zm47 10h104l-44 3zm28 10h41l-29 2z"/>
    <path fill={shade} d="M0 186q69 6 120 24t151-1l129-32v63H0z"/>
    <path fill="#06162d" opacity=".7" d="M0 202q90 8 148 25t252-24v37H0z"/>
  </svg>;
});

const controls = [
  ["size", "缩略图大小", 28, 72, 2],
  ["gap", "图片间距", 0, 24, 1],
  ["zoom", "选中放大", 100, 160, 5],
  ["bottom", "距底边", 0, 120, 1],
];

function FilmstripEditor({value, onClose, onApply}) {
  const [draft, setDraft] = useState(value);
  const [index, setIndex] = useState(13);
  const [scrub, setScrub] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const examples = useMemo(() => Array.from({length: 27}, (_, n) => ({demo: <RangeScene n={n}/>})), []);
  const height = Math.ceil(draft.size * draft.zoom / 100) + 12;
  const bottom = draft.bottom ?? height / 2;
  const update = change => setDraft(prev => ({...prev, ...change}));
  return <PreviewEditor title="胶片布局" className="film-editor" onClose={onClose} onApply={() => onApply(draft)}>
    <div className="film-controls" hidden={expanded}>
      <div className="film-options">
        <div role="group" className="layout-choices" aria-label="排列方式">
          {[false, true].map(stacked => <button key={String(stacked)} type="button"
            aria-pressed={draft.stacked === stacked} onClick={() => update({stacked})}>
            {stacked ? "堆叠" : "平铺"}
          </button>)}
        </div>
        <button className="film-reset" type="button" onClick={() => setDraft(filmstripLayout())}>
          <RotateCcw size={15}/>重置
        </button>
      </div>
      {controls.map(([field, name, min, max, step]) => {
        const current = draft[field] ?? Math.round(bottom);
        const label = current + (field === "zoom" ? "%" : " dp");
        return <label className="film-range" key={field}>
          <span>{name}</span>
          <input type="range" min={min} max={max} step={step} value={current} aria-label={name}
            style={{"--filled": ((current - min) * 100 / (max - min)) + "%"}}
            aria-valuetext={label} onChange={event => update({[field]: event.target.valueAsNumber})}/>
          <output>{label}</output>
        </label>;
      })}
      <button className="film-auto" type="button" aria-pressed={draft.bottom == null}
        onClick={() => update({bottom: draft.bottom == null ? Math.round(bottom) : null})}>
        <span aria-hidden="true"/>随胶片高度自动留白
      </button>
    </div>
    <section className="film-live" aria-label="胶片实时预览">
      <button type="button" className="film-scene" aria-label={expanded ? "显示调整面板" : "收起调整面板"}
        aria-expanded={!expanded} onClick={() => setExpanded(!expanded)}>
        <RangeScene n={scrub ?? index}/>
        <span>{expanded ? <Minimize2 size={17}/> : <Maximize2 size={17}/>}</span>
      </button>
      <div className="film-sample" style={{paddingBottom: bottom}}>
        <PreviewFilmstrip demo layout={draft} items={examples} index={index} onScrub={setScrub} onIndex={setIndex}/>
      </div>
    </section>
  </PreviewEditor>;
}

export default function FilmstripSettings({value, onChange}) {
  const [editing, setEditing] = useState(false);
  return <>
    <button type="button" className="theme-choice film-choice" aria-haspopup="dialog" onClick={() => setEditing(true)}>
      <span>胶片布局</span><small className="muted">{value.stacked ? "堆叠" : "平铺"} · {value.size} dp</small>
      <ChevronRight size={17}/>
    </button>
    {editing && <FilmstripEditor value={value} onClose={() => setEditing(false)}
      onApply={next => onChange({filmstripLayout: next})}/>}
  </>;
}
