import {createContext, useContext, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Grid2X2, Image as Picture, RotateCcw} from "lucide-react";

const key = "local.AI.desktop.home.v1";
const ranges = {
  pane: [35, 60, 1, "编辑区宽度", "%"],
  photo: [240, 1200, 20, "预览图边长上限", "px"],
  reference: [72, 160, 4, "参考图高度", "px"],
  strip: [36, 108, 4, "胶片高度", "px"],
};
const defaults = {pane: 48, photo: 540, reference: 88, strip: 56, grid: false,
  filmstrip: true, editorLeft: false, square: false};
const HomeContext = createContext(null);

function limit(name, value) {
  const [min, max, step] = ranges[name];
  return Math.min(max, Math.max(min, Math.round(value / step) * step));
}

function readHome() {
  const home = {...defaults};
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    for (const name of Object.keys(home)) {
      if (ranges[name] && Number.isFinite(saved?.[name])) home[name] = limit(name, saved[name]);
      else if (typeof saved?.[name] === "boolean" && typeof home[name] === "boolean") home[name] = saved[name];
    }
  } catch { /* Storage can be unavailable in private browsing. */ }
  return home;
}

export function DesktopHomeProvider({children}) {
  const [home, setHome] = useState(readHome);
  const [localOnly, setLocalOnly] = useState(false);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--home-editor", home.pane + "%");
    root.style.setProperty("--home-photo", home.photo + "px");
    root.style.setProperty("--home-reference", home.reference + "px");
    root.style.setProperty("--home-strip", home.strip + "px");
    root.toggleAttribute("data-editor-left", home.editorLeft);
    root.toggleAttribute("data-square-thumbs", home.square);
  }, [home]);
  useEffect(() => {
    function save() {
      try {
        localStorage.setItem(key, JSON.stringify(home));
        setLocalOnly(false);
      } catch { setLocalOnly(true); }
    }
    const timer = setTimeout(save, 150);
    window.addEventListener("pagehide", save);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [home]);
  function change(patch) {
    setHome(previous => ({...previous, ...patch}));
  }
  return <HomeContext.Provider value={{home, change, localOnly}}>{children}</HomeContext.Provider>;
}

function LayoutSwitch() {
  const {home, change} = useContext(HomeContext);
  return <div className="home-layout-switch" role="group" aria-label="生成结果布局">
    {[[false, "单图", Picture], [true, "网格", Grid2X2]].map(([grid, label, Icon]) =>
      <button key={label} type="button" title={label} aria-label={label} aria-pressed={home.grid === grid}
        onClick={() => change({grid})}><Icon size={16}/><span>{label}</span></button>)}
  </div>;
}

function SizeSlider({name, disabled = false}) {
  const {home, change} = useContext(HomeContext);
  const [min, max, step, label, unit] = ranges[name];
  return <label className="home-size" data-size={name}>
    <span>{label}</span>
    <input type="range" min={min} max={max} step={step} disabled={disabled} value={home[name]}
      aria-label={label} aria-valuetext={home[name] + unit}
      onChange={event => change({[name]: event.target.valueAsNumber})}/>
    <output>{home[name]}{unit}</output>
  </label>;
}

export function DesktopHomeSettings({settings, onChange}) {
  const {home, change, localOnly} = useContext(HomeContext);
  return <section className="settings-group desk-home-settings" aria-label="首页布局">
    <h3>首页布局<button type="button" className="desk-icon" title="恢复首页默认布局"
      aria-label="恢复首页默认布局" onClick={() => {change(defaults); onChange({referenceGray:85});}}><RotateCcw/></button></h3>
    <div className="app-settings-row"><span>生成结果</span><LayoutSwitch/></div>
    <label className="app-settings-row toggle-row editor-left-option"><span>编辑区放在左侧</span>
      <input type="checkbox" role="switch" checked={home.editorLeft}
        onChange={event => change({editorLeft: event.target.checked})}/></label>
    <SizeSlider name="pane"/>
    <SizeSlider name="photo"/>
    <SizeSlider name="reference"/>
    <label className="app-settings-row toggle-row"><span>显示首页胶片条</span>
      <input type="checkbox" role="switch" checked={home.filmstrip}
        onChange={event => change({filmstrip: event.target.checked})}/></label>
    <SizeSlider name="strip" disabled={!home.filmstrip}/>
    <label className="app-settings-row toggle-row"><span>参考图与胶片使用方形缩略图</span>
      <input type="checkbox" role="switch" checked={home.square}
        onChange={event => change({square:event.target.checked})}/></label>
    <label className="home-size">
      <span>停用参考图灰度</span>
      <input type="range" min="0" max="100" step="5" value={settings.referenceGray}
        aria-label="停用参考图灰度" aria-valuetext={settings.referenceGray + "%"}
        onChange={event => onChange({referenceGray:event.target.valueAsNumber})}/>
      <output>{settings.referenceGray}%</output>
    </label>
    <p className="muted">{localOnly ? "此浏览器无法保存布局，修改仅在本次打开期间有效。" :
      "拖动首页分隔线可调整左右宽度，双击恢复默认比例。窄窗口自动上下排列。"}</p>
  </section>;
}

export function StageControls() {
  const {home, change} = useContext(HomeContext);
  const [min, max, step] = ranges.photo;
  return <div className="desk-home-tools">
    <LayoutSwitch/>
    <input type="range" min={min} max={max} step={step} value={home.photo} aria-label="预览图边长上限"
      title={"预览图最大边长 " + home.photo + " px"} aria-valuetext={home.photo + "px"}
      onChange={event => change({photo: event.target.valueAsNumber})}/>
  </div>;
}

export function HomeDivider() {
  const {home, change} = useContext(HomeContext);
  const drag = useRef(null);
  function move(event) {
    if (drag.current?.id !== event.pointerId) return;
    const {left, right, width} = drag.current;
    const pane = limit("pane", (home.editorLeft ? event.clientX - left : right - event.clientX) / width * 100);
    if (pane !== home.pane) change({pane});
  }
  return <div role="separator" tabIndex={0} aria-orientation="vertical" className="home-divider"
    aria-label="调整编辑区宽度" aria-valuemin={ranges.pane[0]} aria-valuemax={ranges.pane[1]}
    aria-valuenow={home.pane} aria-valuetext={home.pane + "%"} title="拖动调整编辑区宽度，双击恢复默认"
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      const {width, left, right} = event.currentTarget.parentElement.getBoundingClientRect();
      drag.current = {id: event.pointerId, width, left, right};
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={move} onLostPointerCapture={() => {drag.current = null;}}
    onDoubleClick={() => change({pane: defaults.pane})}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) return;
      event.preventDefault();
      const step = (event.key === "ArrowLeft" ? 1 : -1) * (home.editorLeft ? -1 : 1);
      change({pane: event.key === "Enter" ? defaults.pane : limit("pane", home.pane + step)});
    }}/>;
}

export function useDesktopHome() {
  return useContext(HomeContext).home;
}
