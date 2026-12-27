import {useRef, useState} from "react";
import {Check, ChevronRight, Copy, Maximize2, Minimize2, RotateCcw} from "lucide-react";
import {PreviewEditor} from "./HomeLayoutSettings";
import {RangeScene} from "./FilmstripSettings";
import {cardDetails, ProjectCardHeader} from "./ProjectCardHeader";
import {projectFields, projectLayouts, projectLayoutStyle, projectModes} from "./projectLayouts";
import {cancelSheet, closeSheet, useDialogLightDismiss} from "./workspaceNavigation";
import "./projectLayoutSettings.css";

const densities = {stacked: 0, row: 1, columns: 3};
const placements = [["bar", "标题栏"], ["more", "更多"], ["off", "隐藏"]];
const ranges = [
  ["height", "行高上限", 56, 320, "px"],
  ["ratio", "输出比例", 50, 150, "%"],
  ["header", "标题高度", 32, 88, "px"],
  ["width", "每栏宽度", 30, 50, "%"],
];

// Bundled artwork only. Keep the same mix of portrait and landscape images
// when switching modes so that size and cropping can be compared directly.
const examples = [
  {name: "雪山日出 + 湖面倒影 + 清晨薄雾", inputs: [.75, 1.5], outputs: [1.4, .8, 1]},
  {name: "蓝调时刻 + 远山", inputs: [1.25], outputs: [1, 1.5, .75]},
  {name: "云海 + 暮色", inputs: [1, .8], outputs: [.8, 1.5]},
  {name: "日落 + 暖色胶片", inputs: [.8], outputs: [1.4, 1]},
];

function SampleStrip({ratios, start, square, output = false}) {
  return <div className="lg-version-media" data-kind={output ? "out" : "in"} role="group"
    aria-label={output ? "输出示例" : "输入示例"}>
    <div className="lg-media-strip">
      {ratios.map((ratio, i) => <div key={i} className="lg-tile"
        style={{"--ratio": ratio, "--sequence": output ? ratios.length - i : 0}}>
        <span className="lg-picture" style={{"--sample-ratio": square ? ratio : 1}}>
          <RangeScene n={start + i}/>
        </span>
      </div>)}
    </div>
  </div>;
}

function Preview({mode, layouts, alignment}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  const [sample, setSample] = useState(null);
  const [versions] = useState(() => examples.map((sample, i) => ({
    ...sample, state: "completed", requested: sample.outputs.length,
    created: Math.floor(Date.now() / 1000) - i * 1860,
  })));
  const {square, fields} = layouts[mode];
  function explain(version, action) {
    setSample({action, details: cardDetails(version)});
    dialog.current.showModal();
  }
  return <section className="lai-gallery project-layout-sample" aria-label="项目布局预览"
    data-project-layouts="" data-gallery-layout="timeline" data-density={densities[mode]}
    data-align={alignment} style={projectLayoutStyle(layouts)}>
    <div className="lg-timeline">
      <div className="lg-history">
        {versions.map((version, i) => <article key={i} className="lg-version">
          <ProjectCardHeader version={version} fields={fields} onMore={() => explain(version, "more")}
            onEdit={() => explain(version, "edit")} onDelete={() => explain(version, "delete")}
            onReview={() => explain(version, "snapshot")}/>
          <div className="lg-photos">
            <SampleStrip ratios={version.inputs} start={i * 5} square={square}/>
            <SampleStrip ratios={version.outputs} start={i * 5 + 2} square={square} output/>
          </div>
        </article>)}
      </div>
    </div>
    <dialog ref={dialog} className="lg-sheet project-layout-more" aria-label="布局示例"
      onCancel={cancelSheet} onClose={event => event.stopPropagation()} {...dismiss}>
      <h2>{sample?.action === "more" ? "更多菜单预览" : "按钮预览"}</h2>
      {sample && projectFields.filter(([key]) => sample.action === "more" ? fields[key] === "more" : key === sample.action)
        .map(([key, label]) => <p key={key}>{label}<span>{sample.details[key]}</span></p>)}
      <button type="button" className="lg-action lg-cancel" onClick={() => closeSheet(dialog.current)}>关闭</button>
    </dialog>
  </section>;
}

function Options({label, items, value, onSelect}) {
  return <div role="group" aria-label={label} className="layout-choices">
    {items.map(([key, text]) => <button type="button" key={text} aria-pressed={value === key}
      onClick={() => onSelect(key)}>{text}</button>)}
  </div>;
}

function Dimension({label, value, min, max, unit, onChange}) {
  const [typing, setTyping] = useState(null);
  return <div className="layout-height">
    <span>{label}</span>
    <input type="range" min={min} max={max} value={value} aria-label={label} aria-valuetext={value + unit}
      onChange={event => onChange(event.target.valueAsNumber)}/>
    <label className="layout-pixels">
      <input type="text" inputMode="numeric" enterKeyHint="done" autoComplete="off"
        aria-label={label + "输入（" + min + "–" + max + " " + unit + "）"} value={typing ?? value}
        onFocus={event => event.currentTarget.select()} onBlur={() => setTyping(null)}
        onKeyDown={event => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onChange={event => {
          const digits = event.target.value.normalize("NFKC").trim();
          if (!/^\d*$/.test(digits)) return;
          setTyping(digits);
          if (digits) onChange(Math.max(min, Math.min(max, Number(digits))));
        }}/>
      <span>{unit}</span>
    </label>
  </div>;
}

function Editor({settings, onChange, onClose}) {
  const [draft, setDraft] = useState(() => projectLayouts(settings.projectLayouts));
  const [mode, setMode] = useState("stacked");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const layout = draft[mode];
  const name = projectModes.find(([key]) => key === mode)[1];
  function update(patch) {
    setCopied(false);
    setDraft({...draft, [mode]: {...layout, ...patch}});
  }
  function copy() {
    // Column width has no counterpart in the two full-width modes.
    const next = {...draft};
    for (const [key] of projectModes) {
      if (key !== mode) next[key] = {...layout, width: draft[key].width, fields: {...layout.fields}};
    }
    setDraft(next);
    setCopied(true);
  }
  return <PreviewEditor title="项目布局" className={"project-layout-editor" + (expanded ? " expanded" : "")}
    onClose={onClose} onApply={() => onChange({projectLayouts: draft})}>
    <div className="project-layout-preview">
      <div className="layout-caption">
        <Options label="预览与调整布局" items={projectModes} value={mode}
          onSelect={key => {setCopied(false); setMode(key);}}/>
        <button type="button" className="button" aria-label={expanded ? "显示调整面板" : "放大预览"}
          aria-expanded={!expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? <Minimize2 size={18}/> : <Maximize2 size={18}/>}
        </button>
      </div>
      <Preview key={mode} mode={mode} layouts={draft} alignment={settings.taskAlignment}/>
    </div>
    <div className="layout-controls" hidden={expanded}>
      <div className="project-layout-actions">
        <button type="button" onClick={() => update(projectLayouts()[mode])}>
          <RotateCcw size={15}/>重置{name}
        </button>
        <button type="button" onClick={copy} aria-live="polite">
          {copied ? <><Check size={15}/>已复制到另两种布局</> : <><Copy size={15}/>复制到另两种布局</>}
        </button>
      </div>
      <div className="project-layout-option">
        <span>缩略图</span>
        <Options label="缩略图裁剪" items={[[false, "原比例"], [true, "正方形"]]} value={layout.square}
          onSelect={square => update({square})}/>
      </div>
      {ranges.map(([field, label, min, max, unit]) => (field !== "width" || mode === "columns") &&
        <Dimension key={field} {...{label, min, max, unit}} value={layout[field]}
          onChange={value => update({[field]: value})}/>)}
      <p className="layout-scale-note">输入图高度按 100% 计算，两种图片都不超过行高上限。</p>
      <h3>标题栏与更多菜单</h3>
      {projectFields.map(([field, label]) => <div className="project-layout-option" key={field}>
        <span>{label}</span>
        <Options label={label + "位置"} items={placements} value={layout.fields[field]}
          onSelect={position => update({fields: {...layout.fields, [field]: position}})}/>
      </div>)}
    </div>
  </PreviewEditor>;
}

export default function ProjectLayoutSettings({settings, onChange}) {
  const [editing, setEditing] = useState(false);
  return <>
    <button type="button" className="theme-choice" aria-haspopup="dialog" onClick={() => setEditing(true)}>
      <span>项目布局</span><small className="muted">双行 · 单行 · 双栏</small><ChevronRight size={17}/>
    </button>
    {editing && <Editor {...{settings, onChange}} onClose={() => setEditing(false)}/>}
  </>;
}
