import React from "react";
import {ArrowRight, RotateCcw} from "lucide-react";
import {RangeScene} from "./FilmstripSettings";
import "./branchSizeControl.css";
import "./branchZoomControl.css";

function ZoomExample({label, gesture, factor, value, min, max, step, onChange, start, end, reset, text}) {
  return <div className="bm-zoom-example">
    <div className="bm-size-readout">
      <strong>{label}</strong>
      <button type="button" aria-label={"重置" + label} disabled={value === reset}
        onClick={() => onChange(reset)}><RotateCcw size={15}/>重置</button>
    </div>
    <div className="bm-zoom-scenes" aria-hidden="true">
      <div><RangeScene n={0}/></div>
      <ArrowRight size={18}/>
      <div style={{"--magnification":factor}}><RangeScene n={0}/></div>
    </div>
    <div className="bm-zoom-caption">
      <span>原图 <span>1.00×</span></span>
      <span>{gesture} <output>{factor.toFixed(2)}×</output></span>
    </div>
    <label className="bm-size-range">
      <span>{start}</span>
      <input type="range" aria-label={label} min={min} max={max} step={step} value={value}
        aria-valuetext={text} style={{"--filled":(value - min) * 100 / (max - min) + "%"}}
        onChange={event => onChange(event.currentTarget.valueAsNumber)}/>
      <span>{end}</span>
    </label>
  </div>;
}

// Reflect the distance so the right end of the slider always feels faster.
const speed = distance => 60 + 360 - distance;

export default function BranchZoomControl({zoomStep, setZoomStep, zoomDistance, setZoomDistance}) {
  return <div className="bm-size-control bm-zoom-control">
    <ZoomExample label="单次缩放幅度" gesture="点一次放大" factor={1 + zoomStep / 100}
      min={5} max={100} step={5} value={zoomStep} onChange={setZoomStep} reset={25}
      start="小" end="大" text={"点一次放大 " + zoomStep + "%"}/>
    <ZoomExample label="滑动缩放灵敏度" gesture="上滑 100 像素" factor={2 ** (100 / zoomDistance)}
      min={60} max={360} step={10} value={speed(zoomDistance)} onChange={value => setZoomDistance(speed(value))}
      reset={speed(160)} start="慢" end="快" text={"上滑 " + zoomDistance + " 像素放大到 2 倍"}/>
  </div>;
}
