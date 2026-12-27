import React, {useRef, useState} from "react";
import {Pencil, RotateCcw, SlidersHorizontal, Trash2} from "lucide-react";
import {RangeScene} from "./FilmstripSettings";
import {versionColor} from "./branchTree";
import "./branchSizeControl.css";

export default function BranchSizeControl({imageSize, setImageSize, titles, actions}) {
  // Keep the range local while dragging. Reflow the full tree once on release.
  const [draft, setDraft] = useState(null);
  const adjusting = useRef(null);
  const value = draft ?? imageSize;
  function finish(event) {
    if (adjusting.current == null || (event.pointerId != null && adjusting.current !== event.pointerId)) return;
    adjusting.current = null;
    setDraft(null);
    setImageSize(event.currentTarget.valueAsNumber);
  }

  return <div className="bm-size-control">
    <div className="bm-size-preview" role="img" aria-label="单图大小预览">
      <div className="bm-size-frame" style={{"--scale":value / 200, "--version":versionColor(0)}}>
        {titles && <span>雪山日出</span>}
        <RangeScene n={0}/>
        {actions && <div aria-hidden="true"><Pencil size={18}/><SlidersHorizontal size={19}/><Trash2 size={18}/></div>}
      </div>
    </div>
    <div className="bm-size-readout">
      <output>{value}%</output>
      <button type="button" aria-label="恢复单图大小为 100%" disabled={value === 100}
        onClick={() => setImageSize(100)}><RotateCcw size={15}/>重置</button>
    </div>
    <label className="bm-size-range">
      <span>小</span>
      <input type="range" aria-label="单图大小" min="75" max="200" step="1" value={value}
        aria-valuetext={value + "%"} style={{"--filled":(value - 75) * 100 / 125 + "%"}}
        onPointerDown={event => {
          if (event.isPrimary && event.button === 0) adjusting.current = event.pointerId;
        }}
        onKeyDown={event => {
          if (/^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key)) adjusting.current = "keyboard";
        }}
        onChange={event => {
          const next = event.target.valueAsNumber;
          if (adjusting.current == null) setImageSize(next);
          else setDraft(next);
        }}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyUp={finish} onBlur={finish}/>
      <span>大</span>
    </label>
  </div>;
}
