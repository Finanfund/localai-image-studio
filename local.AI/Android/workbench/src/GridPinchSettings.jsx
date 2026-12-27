import {memo, useState} from "react";
import {ArrowRight, RotateCcw} from "lucide-react";
import {RangeScene} from "./FilmstripSettings";
import {defaultPinchDuration, readPinchDuration, savePinchDuration} from "./pinchSettings.js";
import "./pinchSettings.css";

const GridExample = memo(function GridExample({columns}) {
  return <div className="pinch-grid" style={{gridTemplateColumns:"repeat(" + columns + ", 1fr)"}}>
    {Array.from({length:columns * 2}, (_, index) => <RangeScene key={index} n={index}/>)}
  </div>;
});

export default function GridPinchSettings() {
  const [duration, setDuration] = useState(() => readPinchDuration());
  const update = ms => setDuration(savePinchDuration(ms));
  const label = duration ? (duration / 1000).toFixed(2) + " 秒" : "跟手";
  return <div className="haptic-level pinch-settings" data-option="pinch">
    <div>
      <label htmlFor="pinch-duration">最短换栏时间</label>
      <output htmlFor="pinch-duration">{label}</output>
    </div>
    <div className="pinch-demo" aria-hidden="true">
      <GridExample columns={3}/><ArrowRight size={16}/><GridExample columns={4}/>
    </div>
    <input id="pinch-duration" type="range" min="0" max="0.4" step="0.01" value={duration / 1000}
      aria-valuetext={label} aria-describedby="pinch-description"
      onChange={event => update(Math.round(event.target.valueAsNumber * 1000))}/>
    <div className="pinch-actions">
      <button className="button" type="button" data-pinch="direct" aria-pressed={duration === 0}
        onClick={() => update(0)}>跟手</button>
      <button className="button" type="button" data-pinch="reset" disabled={duration === defaultPinchDuration}
        onClick={() => update(defaultPinchDuration)}><RotateCcw size={14}/>恢复默认</button>
    </div>
    <p className="muted" id="pinch-description">资源、图库和项目双指缩放时，间隔越长，换栏越慢。快速松手直接到最终布局，跳过中间档位。</p>
  </div>;
}
