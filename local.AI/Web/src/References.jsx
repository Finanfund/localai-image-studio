import React, {useRef, useState} from "react";
import {Brush, ChevronDown, Crop, FolderOpen, Plus, RotateCw, Trash2, Upload} from "lucide-react";
import {uid} from "./api";
import ReferenceImages from "./MaskPreview";
import {ReferenceResolution} from "./ResolutionSummary";
import {referenceSizes} from "./imageDimensions";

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

export function appendToGroup(work, groupId, records) {
  const items = records.map(reference);
  return {...work, primary: work.primary ?? items[0]?.id ?? null,
    groups: work.groups.map((group) => group.id === groupId ? {...group, items: [...group.items, ...items]} : group)};
}

export default function References({document, assets, patch, onUpload, onLibrary, onEdit, onPreview, readonly = false}) {
  const [uploading, setUploading] = useState(null);
  const uploaders = useRef({});
  const all = document.groups.flatMap((group) => group.items);
  const hasMaskNoise = document.settings.maskNoise != null;
  const changeGroup = (id, fn) => patch((work) => ({...work,
    groups: work.groups.map((group) => group.id === id ? fn(group) : group)}));

  async function files(groupId, picked) {
    if (!picked.length || uploading) return;
    setUploading(groupId);
    try {
      const records = await onUpload(picked);
      if (records?.length) patch((work) => appendToGroup(work, groupId, records));
    } finally {
      setUploading(null);
    }
  }

  function remove(groupId, itemId) {
    patch((work) => {
      const groups = work.groups.map((group) => group.id === groupId ?
        {...group, items: group.items.filter((item) => item.id !== itemId)} : group);
      return {...work, groups, primary: work.primary === itemId ?
        groups.find((group) => group.items.length)?.items[0].id ?? null : work.primary};
    });
  }

  function show(item) {
    const items = all.map((part) => assets.get(part.assetId)).filter(Boolean);
    const index = all.indexOf(item);
    onPreview({items, index});
  }

  return <section className="panel reference-panel" aria-labelledby="references-title">
    <div className="panel-heading">
      <h2 id="references-title">参考图 <small>{all.length}</small></h2>
      {!readonly && <button type="button" className="button" onClick={() => patch((work) => ({
        ...work, groups: [...work.groups, {id: uid(), title: `参考组 ${work.groups.length + 1}`, items: []}],
      }))}><Plus size={15}/> 分组</button>}
    </div>
    <div className="reference-groups">
      {document.groups.map((group) => <details className="ref-group" key={group.id} open>
        <summary><ChevronDown size={14}/><FolderOpen size={15}/><span>{group.title}</span><small>{group.items.length} 张</small></summary>
        {!readonly && <div className="group-tools">
          <input aria-label="分组名称" maxLength={80} value={group.title} onChange={(event) =>
            changeGroup(group.id, (current) => ({...current, title: event.target.value}))}/>
          <button className="icon-button" title="从图库添加" aria-label="从图库添加"
            onClick={() => onLibrary(group.id)}><FolderOpen size={16}/></button>
          {document.groups.length > 1 && group.items.length === 0 && <button className="icon-button" title="移除空组" aria-label="移除空组"
            onClick={() => patch((work) => ({...work, groups: work.groups.filter(({id}) => id !== group.id)}))}><Trash2 size={15}/></button>}
        </div>}
        {group.items.map((item) => {
          const asset = assets.get(item.assetId);
          const mask = assets.get(item.maskId);
          if (!asset) return null;
          const primary = item.id === document.primary;
          const keepOrRemove = item.maskMode === "keep" || item.maskMode === "remove";
          const baseSource = item.baseSource ?? (keepOrRemove && !hasMaskNoise ? "mask" : "original");
          const referenceSource = item.referenceSource
            ?? (keepOrRemove || (primary && item.maskMode === "edit" && hasMaskNoise) ? "mask" : "original");
          const edit = (changes) => changeGroup(group.id, (current) =>
            ({...current, items: current.items.map((part) => part.id === item.id ? {...part, ...changes} : part)}));
          return <article className="reference-card" key={item.id}>
            <div className="reference-title"><span title={asset.name}>{asset.name}</span>
              {readonly ? (primary ? <span className="main-marker">主图</span> : null) :
                <button className={primary ? "main-marker" : "button quiet"} aria-pressed={primary}
                  title={primary ? "当前主图" : "设为主图"}
                  onClick={() => patch((work) => ({...work, primary: item.id}))}>{primary ? "主图" : "设为主图"}</button>}
            </div>
            <ReferenceImages asset={asset} mask={mask} mode={item.maskMode} onPreview={() => show(item)}/>
            <div className="reference-fields">
              <div className="reference-controls">
                <select aria-label="参考图处理分辨率" title={`原图 ${asset.width} × ${asset.height}`} disabled={readonly}
                  value={item.resolution === null ? "" : item.resolution}
                  onChange={(event) => edit({resolution: event.target.value === "" ? null : Number(event.target.value)})}>
                  <option value="">跟随设置</option><option value="0">原图 · {asset.width}×{asset.height}</option>
                  {referenceSizes.map((size) => <option key={size} value={size}>{size} px</option>)}
                  {item.resolution > 0 && !referenceSizes.includes(item.resolution) &&
                    <option value={item.resolution}>{item.resolution} px</option>}
                </select>
                {!readonly && <>
                  <button className="icon-button" aria-label="裁剪" title="裁剪" onClick={() => onEdit(item, "crop")}><Crop size={16}/></button>
                  <button className="icon-button" aria-label="旋转" title="旋转" onClick={() => onEdit(item, "rotate")}><RotateCw size={16}/></button>
                  <button className={`icon-button${mask ? " selected" : ""}`} aria-label="蒙版" title="蒙版" onClick={() => onEdit(item, "mask")}><Brush size={16}/></button>
                </>}
              </div>
              <ReferenceResolution {...{asset, item, settings: document.settings, primary}}/>
              <input aria-label="图片备注" placeholder="用途备注" maxLength={1500} readOnly={readonly}
                value={item.comment} onChange={(event) => edit({comment: event.target.value})}/>
              {mask && primary && <SourceSelect label="起始底图" value={baseSource} readonly={readonly}
                onChange={(value) => edit({baseSource: value})}/>}
              {mask && <SourceSelect label="参考图来源" value={referenceSource} readonly={readonly}
                onChange={(value) => edit({referenceSource: value})}/>}
              {(mask || !readonly) && <div className="reference-extras">
                {mask && <select aria-label="蒙版用途" value={item.maskMode} disabled={readonly}
                  onChange={(event) => edit({maskMode: event.target.value})}>
                  <option value="edit">局部修改</option><option value="keep">保留蒙版区域</option><option value="remove">排除蒙版区域</option>
                </select>}
                {readonly && mask && <button className="button quiet" onClick={() =>
                  onPreview({items: [mask], index: 0})}>查看蒙版</button>}
                {!readonly && <>
                  {document.groups.length > 1 && <select aria-label="移动到参考组" value="" onChange={(event) => {
                    const target = event.target.value;
                    if (target) patch((work) => ({...work, groups: work.groups.map((part) => part.id === target ?
                      {...part, items: [...part.items, item]} : part.id === group.id ?
                        {...part, items: part.items.filter(({id}) => id !== item.id)} : part)}));
                  }}><option value="">移动到组</option>{document.groups.filter(({id}) => id !== group.id).map((part) =>
                    <option key={part.id} value={part.id}>{part.title}</option>)}</select>}
                  {mask && <button className="button quiet"
                    onClick={() => edit({maskId: null, baseSource: undefined, referenceSource: undefined})}>清除蒙版</button>}
                  <button className="icon-button subtle" aria-label="从参考组移除图片" title="从参考组移除图片"
                    onClick={() => remove(group.id, item.id)}><Trash2 size={15}/></button>
                </>}
              </div>}
            </div>
          </article>;
        })}
        {!readonly && <>
          <input type="file" multiple accept="image/*,.heic,.heif,.tiff,.bmp" hidden ref={(node) => {uploaders.current[group.id] = node;}}
            onChange={(event) => {const chosen = [...event.target.files]; event.target.value = ""; void files(group.id, chosen);}}/>
          <button className="upload-zone" disabled={Boolean(uploading)} onClick={() => uploaders.current[group.id]?.click()}
            onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
              event.preventDefault(); void files(group.id, [...event.dataTransfer.files]);
            }}><Upload size={20}/><span>{uploading === group.id ? "正在保存图片…" : "上传参考图"}</span>
            {!group.items.length && <small>可拖入或一次选择多张</small>}</button>
        </>}
      </details>)}
    </div>
  </section>;
}
