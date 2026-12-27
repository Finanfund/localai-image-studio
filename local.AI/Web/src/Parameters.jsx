import React from "react";
import {Images, Shuffle, Square} from "lucide-react";
import StartingNoise from "./StartingNoise";
import {OutputResolution} from "./ResolutionSummary";

const resolutions = [384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192];
const ratios = ["1:1", "4:3", "3:2", "16:9", "21:9", "3:4", "2:3", "9:16"];

export function GenerationButton({onAction, busy, active, stopping, modelUnavailable}) {
  const stop = active || stopping;
  const label = stopping || (busy && stop) ? "正在停止…" : stop ? "停止生成" : busy ? "正在提交…" : "生成图片";
  return <button type="button" className={`primary-button${stop ? " generation-stop" : ""}`}
    disabled={busy || stopping || (!stop && modelUnavailable)} onClick={onAction}>
    {stop ? <Square size={16}/> : <Images size={17}/>} {label}
  </button>;
}

export default function Parameters({settings, patch, main, masked, readonly, generation}) {
  const select = (key, options) => <select aria-label={{model: "图片模型", precision: "模型精度", resolution: "处理分辨率",
    ratio: "输出比例", count: "输出张数"}[key]} value={settings[key]} disabled={readonly}
    onChange={(event) => patch({[key]: typeof settings[key] === "number" ? Number(event.target.value) : event.target.value})}>
    {options.map(([value, label, disabled]) => <option key={value} value={value} disabled={disabled}>{label}</option>)}
  </select>;
  const toggle = (key, label) => <label className="toggle-row"><span>{label}</span>
    <input type="checkbox" role="switch" checked={settings[key]} disabled={readonly}
      onChange={(event) => patch({[key]: event.target.checked})}/></label>;
  const ratioOptions = [["follow", main ? `跟随主图 · ${main.width}×${main.height}` : "跟随主图"],
    ...ratios.map((ratio) => [ratio, ratio])];
  if (!ratioOptions.some(([value]) => value === settings.ratio)) ratioOptions.push([settings.ratio, settings.ratio]);
  const modelOptions = [["qwen-turbo", "Qwen 2.1 Turbo"], ["h3", "MiniMax H3 Image"]];
  if (settings.model === "qwen-base") {
    modelOptions.unshift(["qwen-base", readonly ? "Qwen 2.1 标准版" : "请选择可用模型", !readonly]);
  }
  return <aside id="parameters" className="panel parameter-panel" aria-labelledby="parameters-title">
    <div className="panel-heading"><h2 id="parameters-title">生成参数</h2></div>
    <div className="parameter-body">
      <label className="parameter-row"><span>模型</span>{select("model", modelOptions)}</label>
      <label className="parameter-row"><span>精度</span>{select("precision", [
        ["int8", settings.model === "h3" ? "INT8 ConvRot" : "INT8"], ["bf16", "BF16"],
      ])}</label>
      {toggle("ram", "主模型载入 RAM")}
      {settings.ram && !readonly && <p className="parameter-note">
        {settings.model === "h3" ? "H3 权重较大。内存余量不足时会提示切换 SSD。" : "编码器和 VAE 按需加载。"}
      </p>}
      <div className="parameter-divider"/>
      <StartingNoise {...{settings, masked, readonly, patch}}/>
      {toggle("condition", "参考图参与绘制")}
      <label className="parameter-row"><span>处理分辨率</span>{select("resolution", [
        [0, "主图原尺寸"], ...resolutions.map((size) => [size, `${size} px`]),
      ])}</label>
      <label className="parameter-row"><span>输出比例</span>{select("ratio", ratioOptions)}</label>
      <OutputResolution {...{main, settings}}/>
      <div className="parameter-divider"/>
      <label className="parameter-row"><span>Seed</span>
        <div className="seed-field"><input aria-label="Seed" inputMode="numeric" maxLength={20} readOnly={readonly}
          value={settings.seed} onChange={(event) => patch({seed: event.target.value.replace(/\D/g, "")})}/>
          {!readonly && <button className="icon-button" aria-label="随机 Seed" title="随机 Seed" onClick={() =>
            patch({seed: crypto.getRandomValues(new BigUint64Array(1))[0].toString()})}><Shuffle size={16}/></button>}
        </div>
      </label>
      <label className="parameter-row"><span>张数</span>{select("count", Array.from({length: 16}, (_, i) => [i + 1, i + 1]))}</label>
      {settings.condition && toggle("includeComments", "图片备注进入提示词")}
    </div>
    {!readonly && <div className="parameter-footer"><GenerationButton {...generation}/></div>}
  </aside>;
}
