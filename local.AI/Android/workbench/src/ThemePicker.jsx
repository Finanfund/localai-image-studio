import React, {useRef} from "react";
import {createPortal} from "react-dom";
import {Check, ChevronLeft, ChevronRight, MoreHorizontal, Plus} from "lucide-react";
import {useDialogLightDismiss, cancelSheet, closeSheet} from "./workspaceNavigation";
import {themes, themeFor} from "./themes";
import "./palettes.css";
import "./ThemePicker.css";

// Draw the same sample workspace in each local palette, without loading user images.
function MiniStudio({palette, first}) {
  return <span className="theme-preview" data-palette={palette} aria-hidden="true">
    <span className="theme-demo-bar">
      <span>工作台</span><span>图库</span><MoreHorizontal size={14}/>
    </span>
    <span className="theme-demo-body">
      <span className="theme-demo-row" style={{order:first === "reference" ? 1 : 0}}>
        <span className="theme-demo-scene"/><span className="theme-demo-scene"/>
      </span>
      <span className="theme-demo-references"><Plus size={13}/><span/><span/><span/></span>
    </span>
    <span className="theme-demo-compose"><span/><span>生成</span></span>
  </span>;
}

export default function ThemePicker({open, settings, onChange}) {
  const picker = useRef(null);
  const dismiss = useDialogLightDismiss(picker);
  const active = themeFor(settings.theme);
  return <>
    <button className="theme-choice" type="button" aria-haspopup="dialog" onClick={() => picker.current.showModal()}>
      <span>主题</span><i style={{background:active.color}}/>{active.name}<ChevronRight size={17}/>
    </button>
    {createPortal(<dialog ref={picker} className="app-settings settings-page theme-picker"
      aria-labelledby="theme-title" onCancel={cancelSheet} {...dismiss}>
      <header>
        <button type="button" className="page-back" aria-label="返回设置" onClick={() => closeSheet(picker.current)}>
          <ChevronLeft/>
        </button>
        <h2 id="theme-title">主题</h2>
      </header>
      {open && <div className="theme-list">{themes.map(item =>
        <button type="button" key={item.id} data-theme-id={item.id} className="theme-tile"
          aria-pressed={item.id === active.id} style={{"--swatch":item.color}}
          onClick={() => onChange({theme:item.id})}>
          <MiniStudio palette={item.id} first={settings.homeLayouts?.tide?.first}/>
          <strong><i/>{item.name}{item.id === active.id && <Check size={17}/>}</strong>
        </button>)}</div>}
    </dialog>, document.body)}
  </>;
}
