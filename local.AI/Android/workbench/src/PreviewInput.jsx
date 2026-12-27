import {previewImage} from "./projectPreview.js";
import {useLayoutEffect, useRef} from "react";
import {ChevronLeft, SlidersHorizontal} from "lucide-react";
import {Participation, ReferenceFields} from "./References";
import {withPrimary} from "./referenceSelection";
import {imageLabel} from "./previewMetadata";
import "./preview-input.css";

export function WebInputTools({reference, onAction, asset}) {
  const {index, enabled, primary} = reference;
  return <div className="preview-input-tools">
    <button type="button" className="preview-participation" onClick={() => onAction("toggleReference", index)}
      aria-label={asset.name + " 参与生成"} role="switch" aria-checked={enabled}>
      参与生成<span className="reference-switch" aria-hidden="true" aria-checked={enabled}><span/></span>
    </button>
    {primary && <span className="preview-primary">主图</span>}
    <button type="button" className="button input-options" aria-label="输入设置" aria-haspopup="dialog"
      onClick={() => onAction("referenceSettings", index)}><SlidersHorizontal size={16}/>输入设置</button>
  </div>;
}

export function WebGenerationTools({generation, ready, onGenerate}) {
  return <div className="preview-generation">
    <button type="button" className="lai-media-button lai-media-primary"
      disabled={!ready || !generation.enabled} onClick={onGenerate}>{generation.label}</button>
  </div>;
}

export function InputSettings({item, controls, onClose}) {
  const dialog = useRef(null);
  const {document: draft, assets, excluded, primaryId, patch, onToggle, onEdit} = controls;
  const asset = assets.get(item.assetId);
  const primary = item.id === primaryId;
  const enabled = !excluded.has(item.id);
  useLayoutEffect(() => {
    const modal = dialog.current;
    modal.showModal();
    return () => modal.close();
  }, []);
  const done = () => dialog.current.close();
  return <dialog className="preview-input-dialog" aria-labelledby="input-settings-title" ref={dialog} onClose={onClose}>
    <header>
      <button type="button" className="page-back input-done" aria-label="返回图片预览" onClick={done}><ChevronLeft/></button>
      <h2 id="input-settings-title">输入设置</h2>
    </header>
    <button type="button" className="preview-input-photo" aria-label="返回图片预览" onClick={done}>
      <img src={previewImage(asset)} alt="" draggable="false"/>
    </button>
    <section className="preview-input-sheet">
      <div className="preview-input-body">
        <div className="input-identity">
          <span>{imageLabel(asset.width, asset.height) || "参考图"}</span>
          <button type="button" disabled={!enabled} className="button input-primary" aria-pressed={primary}
            onClick={() => patch(work => withPrimary(work, item.id))}>{primary ? "当前主图" : "设为主图"}</button>
        </div>
        <div className="input-participation">
          <span>参与生成</span>
          <Participation {...{item, asset, enabled, onToggle}}/>
        </div>
        <ReferenceFields document={draft} mask={assets.get(item.maskId)}
          {...{item, asset, primary, patch, onEdit}}/>
      </div>
    </section>
  </dialog>;
}
