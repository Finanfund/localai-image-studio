import React, {useLayoutEffect, useRef, useState} from "react";
import {ChevronsDownUp, ChevronsUpDown, Image as ImageIcon, ImagePlus, Layers, LocateFixed, Maximize, Minus,
  Move, Network, Palette, Pin, PinOff, Plus, Pointer, SlidersHorizontal, Type, ChevronLeft, Wind, ZoomIn, PanelBottom} from "lucide-react";
import {versionColor, versionRamp} from "./branchTree";
import {branchToolbarGesture} from "./branchToolbarGesture";
import {toolbarReorderKey} from "./branchToolbarReorder";
import "./branchToolbarReorder.css";
import {readShortcuts, toggleShortcut, reorderShortcut, readToolbarStyle, saveToolbarStyle,
  readSelectionPosition, saveSelectionPosition, readPhotoActions, savePhotoActions, readZoomPreference, saveZoomPreference} from "./branchShortcuts";
import {createPortal} from "react-dom";
import BranchZoomControl from "./BranchZoomControl";
import BranchSizeControl from "./BranchSizeControl";
import {cancelSheet, closeSheet} from "./workspaceNavigation";
import "./branchTools.css";

const directions = {vertical:"纵向", horizontal:"横向", compact:"紧凑"};

function VersionKey({count}) {
  return <section className="bm-key" aria-label="提示词版本色卡">
    <div className="bm-key-direction"><span>较早</span><span>较新</span></div>
    <div className="bm-key-ramp" aria-hidden="true" style={{background:versionRamp}}/>
    <div className="bm-swatches">{Array.from({length:count}, (_, i) =>
      <span key={i} style={{background:versionColor(i)}}>V{i+1}</span>)}</div>
    <p>按模块内容首次使用的顺序编号。只改开关不换色，重新用旧版仍保留原色。</p>
  </section>;
}

export default function BranchTools({selectionActions, scrubZoom, stopGesture, tools, zoomLabel, versionCount, zoom, fit, locate, tidy,
  direction, chooseDirection, doubleTap = false, setDoubleTap, titles, setTitles, actions, setActions, avoid, setAvoid,
  inertia, setInertia, defaultExpanded, setDefaultExpanded, imageSize, setImageSize, expandAll, collapseAll, canExpand, canCollapse}) {
  function run(action) {
    if (tools.current.open) closeSheet(tools.current);
    action();
  }
  function reveal(id) {
    const dialog = tools.current;
    dialog.showModal();
    const row = dialog.querySelector('[data-option="' + id + '"]');
    row.focus({preventScroll:true});
    row.scrollIntoView({block:id === "size" || id === "zoom" ? "start" : "center"});
  }

  const [shown, setShown] = useState(readPhotoActions);
  const [position, setPosition] = useState(readSelectionPosition);
  const [style, setStyle] = useState(readToolbarStyle);
  const [zoomStep, setStep] = useState(() => readZoomPreference("zoomStep"));
  const [zoomDistance, setDistance] = useState(() => readZoomPreference("zoomDistance"));
  const tapFactor = 1 + zoomStep / 100;
  const items = [
    {id:"zoom", label:"缩放设置", icon:ZoomIn, click:() => reveal("zoom")},
    {id:"style", label:"快捷栏样式", icon:SlidersHorizontal, value:style === "bubble" ? "气泡" : "通栏",
      click:() => reveal("style")},
    {id:"selectionPosition", label:"图片操作位置", icon:PanelBottom, value:position === "above" ? "上方独立" : "底栏固定",
      click:() => reveal("selectionPosition")},
    {id:"tidy", label:"整理", icon:Network, click:() => run(tidy), hint:"整理位置，保留各组形状和展开状态"},
    {id:"expand", label:"全部展开", icon:ChevronsUpDown, click:() => run(expandAll), disabled:!canExpand},
    {id:"collapse", label:"全部收起", icon:ChevronsDownUp, click:() => run(collapseAll), disabled:!canCollapse},
    {id:"out", label:"缩小", icon:Minus, click:() => zoom(1 / tapFactor)},
    {id:"in", label:"放大", icon:Plus, click:() => zoom(tapFactor)},
    {id:"fit", label:"全图", icon:Maximize, click:() => run(fit)},
    {id:"locate", label:"定位", icon:LocateFixed, click:() => run(locate)},
    {id:"doubleTap", label:"展开手势", icon:Pointer, value:doubleTap ? "双击" : "展开按钮",
      click:() => reveal("doubleTap")},
    {id:"direction", label:"展开排列", icon:Layers, value:directions[direction], click:() => reveal("direction")},
    {id:"defaultExpanded", label:"新节点", icon:ImagePlus, value:defaultExpanded ? "默认展开" : "默认折叠",
      click:() => reveal("defaultExpanded"), hint:"仅影响新节点，已有节点保持当前状态"},
    {id:"size", label:"单图大小", icon:ImageIcon, click:() => reveal("size")},
    {id:"inertia", label:"滑动惯性", icon:Wind, checked:inertia, change:setInertia},
    {id:"avoid", label:"自动避让", icon:Move, checked:avoid, change:setAvoid},
    {id:"titles", label:"显示标题", icon:Type, checked:titles, change:setTitles},
    {id:"actions", label:"显示管理按钮", icon:SlidersHorizontal, checked:actions, change:setActions},
    {id:"legend", label:"提示词版本", icon:Palette, click:() => reveal("legend")},
  ];
  const [pins, setPins] = useState(() => readShortcuts(items.map(item => item.id)));

  const toolbar = useRef(null);
  const separate = position === "above";
  const imageActions = <>
    {shown.preview && selectionActions.preview}
    {shown.snapshot && selectionActions.snapshot}
    {selectionActions.remove}
    {selectionActions.continueBranch}
  </>;
  const visible = !separate || pins.length > 0;
  function onReorder(from, to) {
    setPins(reorderShortcut(pins, from, to));
  }

  // Keep an active drag intact across camera and job updates.
  const callbacks = useRef(null);
  useLayoutEffect(() => {callbacks.current = {scrubZoom, stopGesture, onReorder, zoomDistance};});
  useLayoutEffect(() => {
    if (!visible) return;
    return branchToolbarGesture(toolbar.current, {
      getZoomDistance:() => callbacks.current.zoomDistance,
      zoom:factor => callbacks.current.scrubZoom(factor),
      stop:() => callbacks.current.stopGesture(),
      onReorder:(from, to) => callbacks.current.onReorder(from, to),
    });
  }, [visible]);

  function control(item, quick) {
    const {id, label, icon:Icon, disabled, click, change, checked, value, hint} = item;
    if (quick) {
      const description = value ? label + " · " + value : label;
      return <button key={id} type="button" data-shortcut={id} aria-disabled={disabled}
        aria-pressed={checked} aria-label={label} title={hint || description}
        onClick={disabled ? undefined : change ? () => change(!checked) : click}>
        <Icon size={19}/>
      </button>;
    }
    if (change) return <label className="app-settings-row toggle-row">{label}
      <input type="checkbox" role="switch" checked={checked} onChange={e => change(e.target.checked)}/>
    </label>;
    if (id === "style") return <div className="app-settings-row">
      <span>{label}</span>
      <div className="task-alignment-control">
        {Object.entries({bar:"通栏", bubble:"气泡"}).map(([mode, name]) =>
          <button type="button" key={mode} data-style={mode} aria-pressed={style === mode}
            onClick={() => setStyle(saveToolbarStyle(mode))}>{name}</button>)}
      </div>
    </div>;
    if (id === "selectionPosition") return <div className="app-settings-row">
      <span>{label}</span>
      <div className="task-alignment-control">
        {Object.entries({inline:"底栏固定", above:"上方独立"}).map(([mode, name]) =>
          <button type="button" key={mode} data-position={mode} aria-pressed={position === mode}
            onClick={() => setPosition(saveSelectionPosition(mode))}>{name}</button>)}
      </div>
    </div>;
    if (id === "direction") return <div className="app-settings-row">
      <span>{label}</span>
      <div className="task-alignment-control">
        {Object.entries(directions).map(([mode, name]) =>
          <button type="button" key={mode} aria-pressed={direction === mode}
            onClick={() => chooseDirection(mode)}>{name}</button>)}
      </div>
    </div>;
    if (id === "doubleTap") return <div className="app-settings-row">
      <span>{label}</span>
      <div className="task-alignment-control">
        <button type="button" aria-pressed={!doubleTap} onClick={() => setDoubleTap(false)}>展开按钮</button>
        <button type="button" aria-pressed={doubleTap} onClick={() => setDoubleTap(true)}>双击</button>
      </div>
    </div>;
    if (id === "defaultExpanded") return <div className="app-settings-row" title={hint}>
      <span>{label}</span>
      <div className="task-alignment-control">
        <button type="button" aria-pressed={defaultExpanded} onClick={() => setDefaultExpanded(true)}>默认展开</button>
        <button type="button" aria-pressed={!defaultExpanded} onClick={() => setDefaultExpanded(false)}>默认折叠</button>
      </div>
    </div>;
    if (id === "size" || id === "legend" || id === "zoom") return <strong>{label}</strong>;
    return <button type="button" className="bm-command" onClick={click} disabled={disabled} title={hint}>
      <Icon size={17}/>{label}
    </button>;
  }

  function option(item) {
    const pinned = pins.includes(item.id);
    const PinIcon = pinned ? Pin : PinOff;
    return <div key={item.id} data-option={item.id} tabIndex={-1} aria-label={item.label} role="group">
      {control(item, false)}
      <button type="button" className="bm-pin" aria-pressed={pinned} aria-label={item.label + "固定到底栏"}
        title={(pinned ? "取消固定" : "固定到底栏") + " · " + item.label}
        onClick={() => setPins(toggleShortcut(pins, item.id))}><PinIcon size={17}/></button>
      {item.id === "zoom" && <BranchZoomControl zoomStep={zoomStep} zoomDistance={zoomDistance}
        setZoomStep={value => setStep(saveZoomPreference("zoomStep", value))}
        setZoomDistance={value => setDistance(saveZoomPreference("zoomDistance", value))}/>}
      {item.id === "size" && <BranchSizeControl {...{imageSize, setImageSize, titles, actions}}/>}
      {item.id === "doubleTap" && doubleTap && <small className="bm-gesture-hint">
        双击同一张图展开或收起。单击选中，再点一次预览。
      </small>}
      {item.id === "legend" && <VersionKey count={versionCount}/>}
    </div>;
  }

  const byId = new Map(items.map(item => [item.id, item]));
  function group(title, ids, status) {
    return <section className="settings-group">
      <h3>{title}{status}</h3>
      {ids.map(id => option(byId.get(id)))}
      {ids.includes("selectionPosition") && <div data-option="photoActions" role="group" aria-label="图片操作">
        <span>图片操作</span>
        {Object.entries({preview:"预览", snapshot:"快照"}).map(([key, label]) =>
          <label key={key}>
            <input type="checkbox" data-action={key} checked={shown[key]}
              onChange={event => setShown(savePhotoActions({...shown, [key]:event.target.checked}))}/>
            {label}
          </label>)}
      </div>}
    </section>;
  }

  return <>
    {createPortal(<dialog className="app-settings settings-page bm-options" ref={tools}
      aria-labelledby="bm-settings-title" onCancel={cancelSheet}
      onClose={event => {event.currentTarget.querySelector("form").scrollTop = 0;}}>
      <header>
        <button type="button" className="page-back" aria-label="返回" onClick={() => closeSheet(tools.current)}>
          <ChevronLeft/>
        </button>
        <h2 id="bm-settings-title">分支图设置</h2>
      </header>
      <form method="dialog" onSubmit={event => {event.preventDefault(); closeSheet(tools.current);}}>
        <div className="settings-column">
          {group("工具栏", ["style", "selectionPosition"], <small>固定到底栏</small>)}
          {group("画布与手势", ["out", "in", "fit", "locate", "inertia", "zoom"],
            <span ref={zoomLabel} className="bm-scale"/>)}
          {group("分支整理", ["tidy", "expand", "collapse"])}
        </div>
        <div className="settings-column">
          {group("节点布局", ["doubleTap", "direction", "defaultExpanded", "avoid"])}
          {group("显示", ["titles", "actions", "size"])}
          {group("版本色卡", ["legend"])}
        </div>
      </form>
    </dialog>, document.body)}
    {separate && <div className="bm-quick bm-selection-row" data-style={style}
      data-position={position} role="group" aria-label="图片操作">
      {imageActions}
    </div>}
    {visible && <div ref={toolbar} className="bm-quick" data-shortcut-list="" data-style={style} data-position={position}
      onKeyDown={event => toolbarReorderKey(event, onReorder)} role="group" aria-label="分支图快捷操作">
      {!separate && imageActions}
      {pins.map(id => control(byId.get(id), true))}
    </div>}
  </>;
}
