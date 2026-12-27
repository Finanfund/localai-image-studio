import {useEffect, useRef, useState} from "react";
import {api, withRequestTimeout} from "./api";

const inbox = "/_android/share";
const checkpointPrefix = "local.AI.androidShare.";
const idPattern = /^[a-f0-9]{32}$/;
const android = /\bLocalAIAndroid\//.test(navigator.userAgent);

function checkpoint(batch, project) {
  const key = checkpointPrefix + batch.id;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (idPattern.test(saved?.project) && Number.isInteger(saved.next) && saved.next >= 0 && saved.next <= batch.files.length) {
      return saved;
    }
  } catch (_) {
    // An invalid or obsolete checkpoint can be rebuilt with the server receipts.
  }
  return {project, next: 0};
}

export default function AndroidShare({project, importFile, onImported, onError}) {
  const current = useRef({project, importFile, onImported, onError});
  current.current = {project, importFile, onImported, onError};
  const wake = useRef(null);
  const [status, setStatus] = useState(null);

  useEffect(() => {
    if (!android) return;
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    let busy = false;
    let retryAfter = 0;
    let hide;
    const deferred = new Map();

    async function receive() {
      if (signal.aborted || document.hidden || busy || Date.now() < retryAfter) return;
      busy = true;
      try {
        const {batches} = await withRequestTimeout(
          (request) => api(inbox, {signal: request, cache: "no-store"}), 10000, "读取手机暂存列表超时。", signal);
        const pending = new Set(batches.map(({id}) => id));
        for (const id of deferred.keys()) if (!pending.has(id)) deferred.delete(id);
        for (const batch of batches) {
          if (signal.aborted) return;
          if (!idPattern.test(batch.id) || !Array.isArray(batch.files) || !batch.files.length) continue;
          if (Date.now() < (deferred.get(batch.id)?.until ?? 0)) continue;
          const target = checkpoint(batch, current.current.project);
          if (!target.project) {
            setStatus({text: "相册照片已收到。打开或新建一个项目后会自动添加。"});
            break;
          }
          try {
            await importBatch(batch, target);
            deferred.delete(batch.id);
          } catch (error) {
            if (signal.aborted || error.status === 401) throw error;
            const message = error.status === 404 ? "原项目已不存在，照片仍保留在手机的导入暂存中。" : error.message;
            deferred.set(batch.id, {until: Date.now() + 15000, message});
            if (error.status === 409 && target.project === current.current.project) current.current.onError(error);
          }
        }
        if (deferred.size) {
          clearTimeout(hide);
          const {message} = deferred.values().next().value;
          setStatus({text: `${deferred.size} 批相册照片暂未导入。${message}`, failed: true});
        }
      } catch (error) {
        if (signal.aborted) return;
        retryAfter = Date.now() + 15000;
        setStatus({text: `相册导入暂未完成。${error.message}`, failed: true});
        if (error.status === 401 || error.status === 409) current.current.onError(error);
      } finally {
        busy = false;
      }
    }

    async function importBatch(batch, target) {
      const key = checkpointPrefix + batch.id;
      localStorage.setItem(key, JSON.stringify(target));
      clearTimeout(hide);
      while (target.next < batch.files.length) {
        const index = target.next;
        const meta = batch.files[index];
        const position = `${index + 1} / ${batch.files.length}`;
        setStatus({text: `正在读取相册照片 ${position}…`});
        const blob = await withRequestTimeout(async (request) => {
          const response = await fetch(`${inbox}/${batch.id}/${index}`, {signal: request, cache: "no-store"});
          if (!response.ok) throw new Error("手机上的分享文件暂时无法读取。");
          return response.blob();
        }, 30000, "读取手机上的照片超时。", signal);
        if (blob.size !== meta.size) throw new Error("手机上的分享文件大小不完整。");
        const file = new File([blob], meta.name, {type: meta.type || "application/octet-stream"});
        setStatus({text: `正在将照片 ${position} 导入项目…`});
        await current.current.importFile(target.project, batch.id, index, file, signal);
        target.next += 1;
        localStorage.setItem(key, JSON.stringify(target));
      }
      await withRequestTimeout(
        (request) => api(`${inbox}/${batch.id}/complete`, {method: "POST", signal: request}),
        10000, "确认相册导入超时。", signal);
      localStorage.removeItem(key);
      current.current.onImported(target.project);
      setStatus({text: `已从相册导入 ${batch.files.length} 张照片。`});
      hide = setTimeout(() => setStatus(null), 4500);
    }

    function resume() {
      retryAfter = 0;
      for (const entry of deferred.values()) entry.until = 0;
      void receive();
    }

    wake.current = resume;
    window.addEventListener("localai:androidshare", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    const interval = setInterval(receive, 2500);
    void receive();
    return () => {
      lifetime.abort();
      wake.current = null;
      window.removeEventListener("localai:androidshare", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
      clearInterval(interval);
      clearTimeout(hide);
    };
  }, []);

  useEffect(() => {if (project) wake.current?.();}, [project]);

  return status ? <div className="android-share-status" role="status">
    <span>{status.text}</span>
    {status.failed && <button className="button" onClick={() => wake.current?.()}>重试</button>}
  </div> : null;
}
