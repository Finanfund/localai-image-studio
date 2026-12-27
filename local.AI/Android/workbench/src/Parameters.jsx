import React from "react";
import {randomSeed} from "./generation";
import {ChevronLeft, Images, ListPlus, Shuffle, Square} from "lucide-react";
import StartingNoise from "./StartingNoise";
import {OutputResolution} from "./ResolutionSummary";
import {imageLabel} from "./previewMetadata";
import "./Parameters.css";

const resolutions = [384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192];
const ratios = ["1:1", "4:3", "3:2", "16:9", "21:9", "3:4", "2:3", "9:16"];

const weightParts = [["main", "主模型"], ["encoder", "文本编码器"], ["vae", "VAE"]];
const sources = [["ram", "优先 RAM"], ["ssd", "SSD 按需"]];

export function weightPreferences(settings) {
  // Legacy documents have one flag for the whole model.
  return weightParts.map(([id, label]) => {
    const preferRam = settings.ram !== false && (!Array.isArray(settings.ramParts) || settings.ramParts.includes(id));
    return {id, label, source:preferRam ? "ram" : "ssd"};
  });
}

function WeightSettings({settings, patch, readonly}) {
  const parts = weightPreferences(settings);
  function choose(id, source) {
    const ramParts = parts.filter(part => (part.id === id ? source : part.source) === "ram").map(part => part.id);
    patch({ram:ramParts.length > 0, ramParts});
  }
  const usingRam = parts.some(part => part.source === "ram");
  return <section className="parameter-weights" aria-label="权重加载偏好">
    {parts.map(({id, label, source}) => <div key={id} className="parameter-row" data-ram-part={id}>
      <span>{label}</span>
      <div className="layout-choices" role="group" aria-label={label + "权重加载"}>
        {sources.map(([value, text]) => <button key={value} type="button" data-source={value}
          aria-pressed={source === value} disabled={readonly}
          onClick={() => choose(id, value)}>{text}</button>)}
      </div>
    </div>)}
    {!readonly && usingRam && <p className="parameter-note">
      内存不足时，优先让较小的组件改从 SSD 读取。下次生成会重新尝试载入 RAM。
    </p>}
  </section>;
}

function CustomNumber({label, value, presets, min, max, patch, readonly}) {
  const [custom, setCustom] = React.useState(() => !presets.some(([v]) => v === value));
  const [draft, setDraft] = React.useState(String(value));
  React.useEffect(() => {
    setDraft(String(value));
    if (!presets.some(([v]) => v === value)) setCustom(true);
  }, [value]);
  const valid = /^\d+$/.test(draft) && Number(draft) >= min && Number(draft) <= max;
  return <div className="parameter-custom-field">
    <select aria-label={label} disabled={readonly} value={custom ? "custom" : String(value)} onChange={(event) => {
      if (event.target.value === "custom") {
        setCustom(true); setDraft(value ? String(value) : "");
      }
      else { setCustom(false); patch(Number(event.target.value)); }
    }}>
      {presets.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      <option value="custom">自定义</option>
    </select>
    {custom && <><input type="text" inputMode="numeric" aria-label={`自定义${label}`} aria-invalid={!valid}
      aria-describedby={!valid ? `${label}-error` : undefined} readOnly={readonly} value={draft} onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        if (/^\d+$/.test(next) && Number(next) >= min && Number(next) <= max) patch(Number(next));
      }}/>{!valid && <span id={`${label}-error`} className="parameter-validation" role="alert">请输入 {min}–{max} 的整数</span>}</>}
  </div>;
}

function CustomRatio({value, options, patch, readonly}) {
  const preset = (v) => options.some(([option]) => option === v);
  const [custom, setCustom] = React.useState(() => !preset(value));
  const [parts, setParts] = React.useState(() => value.split(":"));
  React.useEffect(() => {
    if (!preset(value)) setCustom(true);
    if (value.includes(":")) setParts(value.split(":"));
  }, [value]);
  const validPart = (part) => /^\d+$/.test(part || "") && Number(part) >= 1 && Number(part) <= 999;
  const valid = validPart(parts[0]) && validPart(parts[1]);
  return <div className="parameter-custom-field">
    <select aria-label="输出比例" disabled={readonly} value={custom ? "custom" : value} onChange={(event) => {
      if (event.target.value === "custom") {
        setCustom(true);
        setParts(value.includes(":") ? value.split(":") : ["", ""]);
      } else { setCustom(false); patch(event.target.value); }
    }}>
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      <option value="custom">自定义</option>
    </select>
    {custom && <><div className="parameter-ratio-inputs">{[0, 1].map((index) => <React.Fragment key={index}>
      {index === 1 && <span aria-hidden="true">:</span>}
      <input type="text" inputMode="numeric" aria-label={index === 0 ? "自定义比例宽度" : "自定义比例高度"}
        aria-invalid={!validPart(parts[index])} aria-describedby={!valid ? "ratio-error" : undefined}
        readOnly={readonly} value={parts[index] || ""} onChange={(event) => {
          const next = [...parts]; next[index] = event.target.value; setParts(next);
          if (validPart(next[0]) && validPart(next[1])) patch(`${Number(next[0])}:${Number(next[1])}`);
        }}/>
    </React.Fragment>)}</div>{!valid && <span id="ratio-error" className="parameter-validation" role="alert">宽和高须为 1–999 的整数</span>}</>}
  </div>;
}

export function GenerationButton({onGenerate, onStop, busy, pendingState, changed, modelUnavailable, inputHint, queuePaused}) {
  const stopping = pendingState === "stopping";
  const enqueue = pendingState && changed && !stopping && !modelUnavailable && !inputHint;
  const stop = pendingState && !enqueue;
  const label = stopping ? "正在停止…" : stop ? (pendingState === "queued" ? "取消排队" : "停止生成") :
    busy ? "正在提交…" : enqueue ? "加入队列" : inputHint || (queuePaused ? "加入队列" : "生成图片");
  const Icon = stop ? Square : enqueue ? ListPlus : Images;
  return <button type="button" className={`primary-button${stop ? " generation-stop" : ""}`}
    disabled={busy || stopping || (!stop && (modelUnavailable || !!inputHint))} onClick={stop ? onStop : onGenerate}>
    <Icon size={17}/> {label}
  </button>;
}

export default function Parameters({settings, patch, main, masked, readonly, generation, onDone, embedded = false, children}) {
  const select = (key, options) => <select aria-label={{model: "图片模型", precision: "模型精度", resolution: "处理分辨率",
    ratio: "输出比例", count: "输出张数"}[key]} value={settings[key]} disabled={readonly}
    onChange={(event) => patch({[key]: typeof settings[key] === "number" ? Number(event.target.value) : event.target.value})}>
    {options.map(([value, label, disabled]) => <option key={value} value={value} disabled={disabled}>{label}</option>)}
  </select>;
  const toggle = (key, label) => <label className="toggle-row"><span>{label}</span>
    <input type="checkbox" role="switch" checked={settings[key]} disabled={readonly}
      onChange={(event) => patch({[key]: event.target.checked})}/></label>;
  const ratioOptions = [["follow", ["跟随主图", imageLabel(main?.width, main?.height)].filter(Boolean).join(" · ")],
    ...ratios.map((ratio) => [ratio, ratio])];
  const modelOptions = [["qwen-turbo", "Qwen 2.1 Turbo"], ["h3", "MiniMax H3 Image"]];
  if (settings.model === "qwen-base") {
    modelOptions.unshift(["qwen-base", readonly ? "Qwen 2.1 标准版" : "请选择可用模型", !readonly]);
  }
  return <aside id="parameters" className="panel parameter-panel" aria-labelledby="parameters-title">
    <div className="panel-heading">
      {onDone && <button type="button" className="page-back" aria-label="返回项目" onClick={onDone}><ChevronLeft/></button>}
      <h2 id="parameters-title">生成参数</h2></div>
    <div className="parameter-body">
      <label className="parameter-row"><span>模型</span>{select("model", modelOptions)}</label>
      <label className="parameter-row"><span>精度</span>{select("precision", [
        ["int8", settings.model === "h3" ? "INT8 ConvRot" : "INT8"], ["bf16", "BF16"],
      ])}</label>
      <WeightSettings {...{settings, patch, readonly}}/>
      <div className="parameter-divider"/>
      <StartingNoise {...{settings, masked, readonly, patch}}/>
      {toggle("condition", "参考图参与绘制")}
      <div className="parameter-row"><span>处理分辨率</span><CustomNumber label="处理分辨率" value={settings.resolution}
        presets={[[0, "主图原尺寸"], ...resolutions.map((size) => [size, `${size} px`])]}
        min={1} max={8192} readonly={readonly} patch={(resolution) => patch({resolution})}/></div>
      <div className="parameter-row"><span>输出比例</span><CustomRatio value={settings.ratio} options={ratioOptions}
        readonly={readonly} patch={(ratio) => patch({ratio})}/></div>
      <OutputResolution formatSize={imageLabel} {...{main, settings}}/>
      <div className="parameter-divider"/>
      <label className="parameter-row"><span>Seed</span>
        <div className="seed-field"><input aria-label="Seed" inputMode="numeric" maxLength={20} readOnly={readonly}
          value={settings.seed} onChange={(event) => patch({seed: event.target.value.replace(/\D/g, "")})}/>
          {!readonly && <button className="icon-button" aria-label="随机 Seed" title="随机 Seed" onClick={() =>
            patch({seed: randomSeed()})}><Shuffle size={16}/></button>}
        </div>
      </label>
      <div className="parameter-row"><span>张数</span><CustomNumber label="张数" value={settings.count}
        presets={Array.from({length: 6}, (_, i) => [i + 1, i + 1])} min={1} max={16}
        readonly={readonly} patch={(count) => patch({count})}/></div>
      {children}
    </div>
    {!readonly && !onDone && !embedded && <div className="parameter-footer"><GenerationButton {...generation}/></div>}
  </aside>;
}
