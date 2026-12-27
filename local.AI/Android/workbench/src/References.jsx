import {previewThumb} from "./projectPreview.js";
import Marquee from "./Marquee";
import React, {useLayoutEffect, useRef, useState} from "react";
import {Brush, ChevronDown, ChevronRight, FolderOpen, Crop, Images, Plus, RotateCw, SlidersHorizontal, Trash2, Upload} from "lucide-react";
import {uid} from "./api";
import ReferenceImages from "./MaskPreview";
import {ReferenceResolution} from "./ResolutionSummary";
import {imageLabel} from "./previewMetadata";
import {referenceSizes} from "./imageDimensions";
import {nextPrimary, withPrimary} from "./referenceSelection";
import {photoRatio} from "./homeLayout";
import {useReferenceSort} from "./useReferenceSort";
import "./ReferenceBulk.css";

export function ReferenceBulk({used, total, onSetAll}) {
  if (!onSetAll || !total) return null;
  return <div className="reference-bulk" role="group" aria-label="参考图参与生成">
    <button type="button" disabled={used === total} onClick={() => onSetAll(true)}>全选</button>
    <button type="button" disabled={!used} onClick={() => onSetAll(false)}>全不选</button>
  </div>;
}

const reference = (asset) => ({id: uid(), assetId: asset.id, maskId: null, resolution: null,
  comment: "", maskMode: "edit"});

function SourceSelect({label, value, readonly, onChange}) {
  return <label className="reference-extras">
    <span>{label}</span>
    <select value={value} disabled={readonly} onChange={(event) => onChange(event.target.value)}>
      <option value="original">原图</option>
      <option value="mask">蒙版图</option>
    </select>
  </label>;
}

// Keep one empty group when the last reference is removed.
function storageGroups(groups) {
  const nonempty = groups.filter((group) => group.items.length);
  return nonempty.length ? nonempty : groups.slice(0, 1);
}

export function appendReferences(work, records) {
  const added = records.map(reference);
  const groups = storageGroups(work.groups);
  const last = groups.at(-1);
  groups[groups.length - 1] = {...last, items: [...last.items, ...added]};
  return {...work, groups, primary: work.primary ?? added[0].id};
}

export function Participation({item, asset, enabled, onToggle}) {
  return <button type="button" className="reference-switch" role="switch" aria-checked={enabled}
    aria-label={`${asset?.name ?? "参考图"} 参与生成`} title={enabled ? "关闭后本图不参与生成" : "启用本图参与生成"}
    onClick={() => onToggle(item.id)}><span aria-hidden="true"/></button>;
}

export function previewInputs(document, assets, orderedItems) {
  return (orderedItems ?? document.groups.flatMap(group => group.items)).filter(item => assets.has(item.assetId))
    .map(item => ({...assets.get(item.assetId), referenceId: item.id}));
}

export function dropReference(work, itemId, excluded) {
  const groups = storageGroups(work.groups.map(group => ({...group,
    items: group.items.filter(({id}) => id !== itemId)})));
  if (work.primary !== itemId) return {...work, groups};
  const next = nextPrimary(work, new Set([...excluded, itemId]));
  return withPrimary({...work, groups}, next ?? groups[0].items[0]?.id ?? null);
}

export function ReferenceFields({document, item, asset, mask, primary, readonly = false, patch, onEdit, onPreview}) {
  const hasMaskNoise = document.settings.maskNoise != null;
  const keepOrRemove = item.maskMode === "keep" || item.maskMode === "remove";
  const baseSource = item.baseSource ?? (keepOrRemove && !hasMaskNoise ? "mask" : "original");
  const referenceSource = item.referenceSource
    ?? (keepOrRemove || (primary && item.maskMode === "edit" && hasMaskNoise) ? "mask" : "original");
  function edit(changes) {
    patch((work) => ({...work, groups: work.groups.map((group) => ({...group,
      items: group.items.map((candidate) => candidate.id === item.id ? {...candidate, ...changes} : candidate)}))}));
  }
  return (
    <div className="reference-fields">
      <div className="reference-controls">
        <select aria-label="参考图处理分辨率" title={`原图 ${imageLabel(asset.width, asset.height)}`} disabled={readonly}
          value={item.resolution === null ? "" : item.resolution}
          onChange={(event) => edit({resolution: event.target.value === "" ? null : Number(event.target.value)})}>
          <option value="">跟随设置</option><option value="0">原图 · {imageLabel(asset.width, asset.height)}</option>
          {referenceSizes.map((size) => <option key={size} value={size}>{size} px</option>)}
          {item.resolution > 0 && !referenceSizes.includes(item.resolution) &&
            <option value={item.resolution}>{item.resolution} px</option>}
        </select>
        {!readonly && <>
          <button type="button" className="icon-button" aria-label="裁剪" title="裁剪" onClick={() => onEdit(item, "crop")}><Crop size={16}/></button>
          <button type="button" className="icon-button" aria-label="旋转" title="旋转" onClick={() => onEdit(item, "rotate")}><RotateCw size={16}/></button>
          <button type="button" className={`icon-button${mask ? " selected" : ""}`} aria-label="蒙版" title="蒙版" onClick={() => onEdit(item, "mask")}><Brush size={16}/></button>
        </>}
      </div>
      <ReferenceResolution formatSize={imageLabel} {...{asset, item, settings: document.settings, primary}}/>
      <input aria-label="图片备注" placeholder="用途备注" maxLength={1500} readOnly={readonly}
        value={item.comment} onChange={(event) => edit({comment: event.target.value})}/>
      {mask && primary && <SourceSelect label="起始底图" value={baseSource} readonly={readonly}
        onChange={(value) => edit({baseSource: value})}/>}
      {mask && <SourceSelect label="参考图来源" value={referenceSource} readonly={readonly}
        onChange={(value) => edit({referenceSource: value})}/>}
      {mask && <div className="reference-extras">
        <select aria-label="蒙版用途" value={item.maskMode} disabled={readonly}
          onChange={(event) => edit({maskMode: event.target.value})}>
          <option value="edit">局部修改</option><option value="keep">保留蒙版区域</option><option value="remove">排除蒙版区域</option>
        </select>
        {readonly ? <button type="button" className="button quiet" onClick={event =>
          onPreview({items: [{...mask, previewAnchor: event.currentTarget}], index: 0})}>查看蒙版</button> :
          <button type="button" className="button quiet"
            onClick={() => edit({maskId: null, baseSource: undefined, referenceSource: undefined})}>清除蒙版</button>}
      </div>}
    </div>
  );
}

export default function References({document, assets, patch, onUpload, onLibrary, onCloud, onEdit, onPreview, readonly = false,
  compact = false, excluded, primaryId, onToggle, onSetAll, onBrowse, railPosition, orderedItems, manual = true}) {
  const [expanded, setExpanded] = useState(null);
  const Strip = compact ? "div" : React.Fragment;
  const [uploading, setUploading] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [foldedBefore, setFoldedBefore] = useState(false);
  const uploader = useRef(null);
  const primaryThumb = useRef(null);
  const strip = useRef(null);
  const previousPrimary = useRef(undefined);
  useReferenceSort(strip, document.groups, compact && manual && !readonly && patch);
  useLayoutEffect(() => {
    const rail = strip.current;
    if (!rail || readonly || !railPosition) return;
    // A review temporarily unmounts the editor. Keep the position on the
    // active draft only, including when another tab hides it before unmount.
    function remember() {
      if (rail.clientWidth) railPosition.left = rail.scrollLeft;
    }
    rail.addEventListener("scroll", remember, {passive: true});
    return () => {
      remember();
      rail.removeEventListener("scroll", remember);
    };
  }, [compact, readonly, railPosition]);
  useLayoutEffect(() => {
    const rail = strip.current;
    if (!rail) return;
    const initial = previousPrimary.current === undefined;
    const saved = initial ? railPosition?.left : null;
    function place() {
      previousPrimary.current = primaryId;
      if (saved != null) {
        rail.scrollTo({left: saved, behavior: "instant"});
        return;
      }
      // Animate actual primary changes, never the first paint of a new editor.
      const thumb = primaryThumb.current;
      if (!thumb) return;
      const bounds = rail.getBoundingClientRect();
      const current = thumb.getBoundingClientRect();
      const distance = Math.min(0, current.left - bounds.left) + Math.max(0, current.right - bounds.right);
      if (Math.abs(distance) > 1) rail.scrollBy({left: distance * rail.clientWidth / bounds.width,
        behavior: initial || matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
    }
    if (rail.clientWidth) { place(); return; }
    // Returning to the gallery mounts the project behind a hidden tab.
    // A hidden scroller ignores scrollTo; wait for its first layout.
    const observer = new ResizeObserver(() => {
      if (!rail.clientWidth) return;
      observer.disconnect();
      place();
    });
    observer.observe(rail);
    return () => observer.disconnect();
  }, [primaryId, compact, readonly, railPosition]);
  const items = orderedItems ?? document.groups.flatMap((group) => group.items);
  const used = items.filter(item => !excluded?.has(item.id)).length;
  const heading = <>参考图<span className="reference-count">{used < items.length ? used + "/" : ""}{items.length}</span></>;

  async function files(picked) {
    if (!picked.length || uploading) return;
    setUploading(true);
    try {
      await onUpload(picked);
    } finally {
      setUploading(false);
    }
  }

  const uploadEvents = {
    disabled: uploading,
    onClick: () => uploader.current?.click(),
    onDragOver: event => event.preventDefault(),
    onDrop: event => {
      event.preventDefault();
      void files([...event.dataTransfer.files]);
    },
  };

  function remove(itemId) {
    patch(work => dropReference(work, itemId, excluded));
  }

  function show(item) {
    const available = previewInputs(document, assets, items);
    onPreview({items: available, index: available.findIndex(part => part.referenceId === item.id)});
  }

  return <section className="panel reference-panel" aria-labelledby="references-title">
    <div className="panel-heading">
      <h2 id="references-title">
        {readonly ? <>参考图 <small>{items.length}</small></> :
          <button type="button" className="reference-browse" onClick={onBrowse} aria-haspopup="dialog" aria-label="打开参考图库">
            {heading}<ChevronRight size={17}/>
          </button>}
      </h2>
      {!compact && items.length > 0 && <button type="button" className="button fold-references" aria-expanded={!collapsed}
        aria-controls="reference-items" onClick={() => {setFoldedBefore(true); setCollapsed(value => !value);}}>
        {collapsed ? "展开" : "收起"}<ChevronDown size={16}/></button>}
      {!readonly && <div className="reference-sources" role="group" aria-label="添加参考图">
        {compact && <button type="button" className="button" aria-label={import.meta.env.VITE_LOCALAI_DESKTOP === "1" ? "从本地添加图片" : "从手机添加图片"} {...uploadEvents}>
          <Plus size={16}/>{uploading ? "保存中" : "本地"}</button>}
        <button type="button" className="button" aria-label="从图库添加" onClick={onLibrary}>
          <Images size={16}/>图库</button>
        {onCloud && <button type="button" className="button" aria-label="从资源添加" onClick={onCloud}>
          <FolderOpen size={17}/>资源</button>}
      </div>}
    </div>
    {!readonly && <ReferenceBulk used={used} total={items.length} onSetAll={onSetAll}/>}
    <div className="reference-list" id="reference-items" data-docked={compact && !readonly ? "" : undefined} data-foldable={foldedBefore ? "" : undefined}
      hidden={!compact && collapsed && items.length > 0}>
      <Strip {...(compact ? {className: "reference-strip", ref: strip} : {})}>
      {compact && items.map(item => {
        const asset = assets.get(item.assetId);
        const enabled = !excluded?.has(item.id);
        return <div key={item.id} ref={item.id === primaryId ? primaryThumb : null}
          className="reference-thumb" style={{"--photo-ratio": photoRatio(asset)}} data-reference-id={item.id} data-enabled={enabled}>
          <button type="button" className="reference-image" disabled={!asset} onClick={() => show(item)}
            aria-label={"预览 " + (asset?.name ?? "不可用的图片")}>
            {asset ? <img src={previewThumb(asset) || asset.url} alt={asset.name} loading="lazy" draggable={false}/> : "不可用"}</button>
          {!readonly && <Participation {...{item, asset, enabled, onToggle}}/>}
          {item.id === primaryId && <span className="reference-primary">主图</span>}
          <button type="button" className="reference-options" aria-expanded={expanded === item.id}
            aria-label={"参考图设置 " + (asset?.name ?? "")} onClick={() => setExpanded(expanded === item.id ? null : item.id)}>
            {item.maskId ? <Brush size={16}/> : <SlidersHorizontal size={16}/>}</button>
        </div>;
      })}
      </Strip>
      {!readonly && <>
        <input type="file" multiple accept="image/*,.heic,.heif,.tiff,.bmp" hidden ref={uploader}
          onChange={(event) => {const chosen = [...event.target.files]; event.target.value = ""; void files(chosen);}}/>
        {compact ? <button type="button" className="reference-album-button" aria-label="打开参考图库" aria-haspopup="dialog" onClick={onBrowse}>
          <Images size={21}/><span>参考图库</span>
        </button> : <button type="button" className="upload-zone" {...uploadEvents}>
          <Upload size={27}/><span>{uploading ? "正在保存…" : "上传参考图"}</span>
        </button>}
      </>}
      {items.filter(item => !compact || item.id === expanded).map((item) => {
        const asset = assets.get(item.assetId);
        const mask = assets.get(item.maskId);
        const name = asset?.name ?? "图片不可用";
        const primary = item.id === primaryId;
        const enabled = !excluded?.has(item.id);
        return <article className="reference-card" key={item.id} data-reference-id={item.id} style={{"--photo-ratio": photoRatio(asset)}} data-enabled={enabled}>
          <div className="reference-title"><Marquee title={name}>{name}</Marquee>
            {!readonly && !compact && <Participation {...{item, asset, enabled, onToggle}}/>}
            {readonly || !asset ? (primary ? <span className="main-marker">主图</span> : null) :
              <button type="button" className={primary ? "main-marker" : "button quiet"} aria-pressed={primary}
                title={primary ? "当前主图" : "设为主图"}
                disabled={!enabled} onClick={() => patch(work => withPrimary(work, item.id))}>{primary ? "主图" : "设为主图"}</button>}
            {!readonly && <button type="button" className="button quiet" aria-label={`移除参考图 ${name}`}
              onClick={() => remove(item.id)}><Trash2 size={14}/> 移除</button>}
          </div>
          {asset && <>
            <ReferenceImages asset={asset} mask={mask} mode={item.maskMode} onPreview={() => show(item)}/>
            <ReferenceFields {...{document, item, asset, mask, primary, readonly, patch, onPreview}}
              onEdit={(source, mode) => onEdit(source, mode, compact ? setExpanded : undefined)}/>
          </>}
        </article>;
      })}
    </div>
  </section>;
}
