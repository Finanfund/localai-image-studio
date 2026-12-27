import {useLayoutEffect, useRef, useState} from "react";
import {api, projectPath} from "./api.js";
import {VersionEditor} from "./Gallery";
import {cancelSheet, closeSheet, useDialogLightDismiss} from "./workspaceNavigation";

export function canManageBranch(version) {
  return Boolean(version?.id && version.outputs?.length &&
    (version.state === "complete" || version.state === "cancelled"));
}

export default function BranchManage({action, beforeDelete, onClose, onChanged}) {
  const {project, version, type} = action;
  const modal = useRef(null);
  const dismiss = useDialogLightDismiss(modal);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const close = () => closeSheet(modal.current);
  useLayoutEffect(() => {
    modal.current.showModal();
  }, []);

  async function submit(data) {
    if (saving || !project || !canManageBranch(version)) return;
    const path = projectPath(project) + "/versions/" + version.id;
    setSaving(true);
    setError("");
    let result;
    try {
      if (type === "delete") {
        await beforeDelete?.();
        result = await api(path, {method: "DELETE"});
        if (result.archivePending || result.cleanupPending) window.alert("已从图库移除，剩余的文件清理会在服务重启时重试。");
      } else if (type === "rename") {
        result = await api(path, {method: "PATCH", body: data});
      } else {
        throw new Error("未知任务操作。");
      }
    } catch (failure) {
      setSaving(false);
      if (type === "rename") throw failure;
      setError(`移至回收站失败。${failure.message}`);
      return;
    }
    // A refresh failure must never invite a second destructive request.
    try {
      await onChanged(type, version.id, result.name, result.tags);
    } catch (failure) {
      window.alert(`操作已完成，刷新分支图失败。${failure.message}`);
    }
    close();
  }

  return <dialog ref={modal} className="lg-sheet" aria-label={type === "rename" ? "编辑名称和标签" : "删除任务"}
    {...dismiss} onCancel={event => saving ? event.preventDefault() : cancelSheet(event)} onClose={onClose}>
    <h2>{version.name?.trim() || version.title || "未命名任务"}</h2>
    {type === "rename" ? <VersionEditor version={version} onSave={submit} onCancel={close}/> :
      <div className="lg-editor">
        <p>将本轮生成任务及其全部 {version.outputs.length} 张输出图移至服务器回收站？子分支会保留。</p>
        {error && <p className="lg-error" role="alert">{error}</p>}
        <div className="lg-editor-actions">
          <button type="button" disabled={saving} onClick={close}>取消</button>
          <button type="button" className="lg-delete" disabled={saving} onClick={() => submit()}>
            {saving ? "正在移至回收站…" : "移至回收站"}
          </button>
        </div>
      </div>}
  </dialog>;
}
