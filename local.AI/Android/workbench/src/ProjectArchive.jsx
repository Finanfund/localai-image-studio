import {useRef, useState} from "react";
import {Archive, ChevronLeft, ChevronRight, RefreshCw} from "lucide-react";
import {api, projectPath, withRequestTimeout} from "./api";
import {cancelSheet, closeSheet, useDialogLightDismiss} from "./workspaceNavigation";
import {useProjectNames} from "./AppProjects";

export default function ProjectArchive({serverAvailable, onRestored}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  const [names] = useProjectNames();
  const [projects, setProjects] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function load(restoreId) {
    if (busy || !serverAvailable) return;
    setBusy(restoreId ? "正在恢复显示…" : "正在读取隐藏项目…");
    setError("");
    try {
      if (restoreId) {
        await withRequestTimeout(signal => api(projectPath(restoreId) + "/visibility", {
          method: "POST", signal, body: {hidden: false},
        }), 15000, "恢复显示超时，请刷新列表。");
        setProjects(previous => previous.filter(project => project.id !== restoreId));
        onRestored?.({ok: true, project: restoreId});
      }
      const result = await withRequestTimeout(signal => api("/api/archive", {signal}), 15000, "读取隐藏项目超时。");
      if (!Array.isArray(result.projects)) throw new Error("工作台暂不支持 Archive。");
      setProjects(result.projects);
    } catch (issue) {
      setError(issue.message || "项目操作失败，请刷新列表。");
    } finally {
      setBusy("");
    }
  }

  return <>
    <button type="button" className="theme-choice" aria-haspopup="dialog" disabled={!serverAvailable}
      onClick={() => {dialog.current.showModal(); void load();}}>
      <Archive size={18}/><span>Archive</span><ChevronRight size={17}/>
    </button>
    <dialog ref={dialog} {...dismiss} className="app-settings recycle-bin hidden-projects" aria-labelledby="project-archive-title"
      onClose={() => setProjects(null)}
      onCancel={event => busy ? event.preventDefault() : cancelSheet(event)}>
      <header>
        <button type="button" className="page-back" aria-label="返回设置" disabled={!!busy}
          onClick={() => closeSheet(dialog.current)}><ChevronLeft/></button>
        <h2 id="project-archive-title">Archive</h2>
        <button type="button" className="page-back" aria-label="刷新" disabled={!!busy || !serverAvailable}
          onClick={() => load()}><RefreshCw size={18}/></button>
      </header>
      {busy && <p role="status" className="muted">{busy}</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
      {!serverAvailable && <p role="status" className="muted">请先连接工作台。</p>}
      {!busy && projects?.length === 0 && <p className="archive-empty">暂无隐藏项目</p>}
      {projects?.length > 0 && <ul aria-label="隐藏项目">{projects.map(({id, name}) =>
        <li key={id}>
          <div className="archive-description"><strong>{names[id] ?? name}</strong>
            {names[id] && <small>{name}</small>}
          </div>
          <button type="button" className="button" disabled={!!busy || !serverAvailable}
            onClick={() => load(id)}>恢复显示</button>
        </li>)}</ul>}
    </dialog>
  </>;
}
