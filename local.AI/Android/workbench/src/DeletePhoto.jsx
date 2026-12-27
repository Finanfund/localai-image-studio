import {useLayoutEffect, useRef, useState} from "react";
import {api, withRequestTimeout} from "./api";

const imageUrl = /^\/api\/projects\/[a-f0-9]{32}\/(?:assets\/[a-f0-9]{32}\/image|versions\/[a-f0-9]{32}\/outputs\/\d+)$/;
export function archivedPhoto(item) {
  return !!item?.deleteUrl && item.deleteUrl === item.url && imageUrl.test(item.url);
}

export async function recyclePhoto(item) {
  if (!archivedPhoto(item)) throw new Error("这张图片当前不可删除。");
  const reply = await withRequestTimeout(signal => api(item.url, {method: "DELETE", signal}),
    30000, "等待服务器超时，请返回图库核对删除结果。");
  if (!reply.ok) throw new Error("删除结果还未确认，请返回图库核对。");
  if (/\bLocalAIAndroid\//.test(navigator.userAgent)) {
    void api("/_android/preview-cache", {method: "POST", headers: {
      "X-LocalAI-Android-Action": "preview-cache-evict", "X-LocalAI-Android-Path": item.url,
    }}).catch(() => { /* Server already committed. The normal cache eviction policy still applies. */ });
  }
}

export default function DeletePhoto({item, reference, onConfirm, onDismiss}) {
  const modal = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const dialog = modal.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await onConfirm(); }
    catch (issue) { setError(issue.message); setBusy(false); }
  }
  return <dialog className="app-settings job-confirm delete-photo" ref={modal}
    aria-labelledby="delete-photo-title" onCancel={event => {event.preventDefault(); if (!busy) onDismiss();}}>
    <h2 id="delete-photo-title">{reference ? "移除这张参考图？" : "将这张图片移入回收站？"}</h2>
    <p>{reference ? "只从当前项目移除，图库原图和已提交的任务会保留。" :
      item.url.includes("/outputs/") ? "只删除这一张生成图，保留其余图片和生成记录。可在设置中恢复。" :
      "可在设置中恢复。仍有项目或历史版本使用的图片不能删除。"}</p>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="job-confirm-actions">
      <button type="button" className="button" disabled={busy} onClick={onDismiss}>取消</button>
      <button type="button" className="button confirm-stop" disabled={busy} onClick={confirm}>
        {busy ? "正在处理…" : reference ? "确认移除" : "移入回收站"}
      </button>
    </div>
  </dialog>;
}
