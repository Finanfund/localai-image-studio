import {useEffect, useRef, useState} from "react";
import {Check, ChevronLeft, X, Copy, EyeOff, Pencil, Plus, Trash2} from "lucide-react";
import {useDialogLightDismiss, cancelSheet, closeSheet} from "./workspaceNavigation";
import "./AppProjects.css";

const desktop = import.meta.env.VITE_LOCALAI_DESKTOP === "1";
const key = desktop ? "local.AI.desktop.projectNames.v1" : "local.AI.android.projectNames.v1";

export function useProjectNames() {
  const [names, setNames] = useState(() => {
    try {return JSON.parse(localStorage.getItem(key)) ?? {};} catch {return {};}
  });
  function rename(id, name) {
    setNames((previous) => {
      const next = {...previous};
      if (name) next[id] = name;
      else delete next[id];
      try {localStorage.setItem(key, JSON.stringify(next));} catch { /* Keep the name for this session. */ }
      return next;
    });
  }
  return [names, rename];
}

function CopyOptions({title, pending, onCancel, onConfirm}) {
  const [includeHistory, setHistory] = useState(true);
  const [includeReferences, setReferences] = useState(true);

  return <form className="app-project-copy" onSubmit={(event) => {
    event.preventDefault();
    onConfirm({includeHistory, includeReferences});
  }}>
    <p>复制「{title}」</p>
    <label className="app-settings-row toggle-row">
      <span>项目历史记录</span>
      <input type="checkbox" role="switch" autoFocus checked={includeHistory} disabled={pending}
        onChange={(event) => setHistory(event.target.checked)}/>
    </label>
    <label className="app-settings-row toggle-row">
      <span>参考图库</span>
      <input type="checkbox" role="switch" checked={includeReferences} disabled={pending}
        onChange={(event) => setReferences(event.target.checked)}/>
    </label>
    <p className="muted" aria-live="polite">
      副本{!includeHistory && !includeReferences && "只"}保留提示词和生成参数。
      {includeHistory && "历史记录包含已生成的图片。"}
      {includeReferences && "参考图库包含蒙版。"}
      {includeHistory && !includeReferences && "副本中的历史版本无法恢复参考图和蒙版。"}
    </p>
    <div className="app-project-rename-actions">
      <button type="button" className="button" disabled={pending} onClick={onCancel}>取消</button>
      <button type="submit" className="primary-button" disabled={pending}>确认复制</button>
    </div>
  </form>;
}

function ProjectTitle({title, current, disabled, onChoose, onMenu}) {
  const timer = useRef(null);
  const start = useRef(null);
  const held = useRef(false);
  function cancelHold() {
    clearTimeout(timer.current);
  }
  useEffect(() => cancelHold, []);
  return <button type="button" className="button app-project-title" aria-current={current ? "true" : undefined}
    disabled={disabled} aria-haspopup={onMenu ? "dialog" : undefined}
    onPointerDown={event => {
      cancelHold();
      held.current = false;
      if (desktop || !onMenu || !event.isPrimary || event.button !== 0) return;
      const {clientX, clientY, currentTarget} = event;
      start.current = {clientX, clientY};
      currentTarget.setPointerCapture(event.pointerId);
      timer.current = setTimeout(() => {
        if (!currentTarget.closest("dialog")?.open || currentTarget.disabled) return;
        held.current = true;
        onMenu();
      }, 440);
    }}
    onPointerMove={event => {
      const origin = start.current;
      if (origin && Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY) > 10) cancelHold();
    }}
    onPointerUp={cancelHold} onLostPointerCapture={cancelHold} onPointerCancel={cancelHold}
    onContextMenu={event => {
      if (!onMenu) return;
      event.preventDefault();
      if (event.nativeEvent.pointerType !== "touch" && !held.current) {
        cancelHold();
        held.current = true;
        onMenu();
      }
    }}
    onClick={event => {if (!held.current || !event.detail) onChoose();}}>
    <span>{title}</span>{current && <Check size={16}/>}
  </button>;
}

export default function AppProjects({dialog, projects, selected, names, onChoose, onRename, onCreate, onCopy, onDelete, onHide, branchSettings}) {
  const menu = useRef(null);
  const dismissMenu = useDialogLightDismiss(menu);
  const [target, setTarget] = useState(null);
  const [editing, setEditing] = useState(null);
  const [name, setName] = useState("");
  const [confirming, setConfirming] = useState(null);
  const [copying, setCopying] = useState(null);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const dismiss = useDialogLightDismiss(dialog);

  async function changeProject(label, action) {
    if (pending) return;
    setPending(label);
    setError("");
    try {
      await action();
      dialog.current.close();
    } catch (issue) {
      setError(issue?.message || "项目操作失败，请重试。");
    } finally {
      setPending("");
    }
  }

  function cancelAction() {
    setEditing(null);
    setConfirming(null);
    setCopying(null);
    setError("");
  }

  return <><dialog {...dismiss} className="app-settings app-project-picker" ref={dialog} aria-labelledby="app-project-picker-title"
    onCancel={(event) => {
      if (pending || confirming || copying || editing) {
        event.preventDefault();
        if (!pending) cancelAction();
      } else cancelSheet(event);
    }}
    onClose={cancelAction}>
    <div className="app-project-picker-heading">
      <button type="button" className="page-back" aria-label={desktop && !copying && !confirming && !editing ? "关闭项目列表" : copying ? "返回项目列表" : "返回项目"} disabled={Boolean(pending)}
        onClick={() => copying || confirming || editing ? cancelAction() : closeSheet(dialog.current)}>{desktop && !copying && !confirming && !editing ? <X size={20}/> : <ChevronLeft size={24}/>}</button>
      <h2 id="app-project-picker-title">{copying ? "复制项目" : "项目列表"}</h2>
      {!copying && <div className="app-project-rename-actions">
        {onCreate && <button type="button" className="button" disabled={Boolean(pending)}
          onClick={() => {dialog.current.close(); onCreate();}}><Plus size={16}/>新建项目</button>}
      </div>}
    </div>
    {pending && <p role="status" className="muted">{pending}</p>}
    {error && <p role="alert">{error}</p>}
    {copying ? <CopyOptions title={copying.title} pending={Boolean(pending)} onCancel={cancelAction}
      onConfirm={(options) => void changeProject("正在复制项目…", () => onCopy(copying.id, copying.title, options))}/> : <>
    {!editing && !confirming && branchSettings}
    {projects.length === 0 && <p className="muted">暂无项目</p>}
    <ul>{projects.map((project) => {
      const title = names[project.id] ?? project.name;
      const openMenu = onHide && (() => {
        setTarget({id: project.id, title});
        menu.current.showModal();
      });
      return <li key={project.id}>
        {editing === project.id ? <form className="app-project-rename" onSubmit={(event) => {
          event.preventDefault();
          if (!name.trim()) return;
          onRename(project.id, name.trim() === project.name ? "" : name.trim());
          setEditing(null);
        }}>
          <label className="app-project-name-field">{desktop ? "此浏览器中的显示名称" : "App 显示名称"}
            <input autoFocus value={name} maxLength={80} required onChange={(event) => setName(event.target.value)}/>
          </label>
          <div className="app-project-rename-actions">
            <button type="button" className="button" onClick={() => setEditing(null)}>取消</button>
            <button type="submit" className="button" disabled={!name.trim()}>保存</button>
          </div>
        </form> : confirming === project.id ? <form className="app-project-rename" onSubmit={(event) => {
          event.preventDefault();
          void changeProject("正在将项目移入回收站…", () => onDelete(project.id));
        }}>
          <p>将「{title}」和它的历史版本移入服务器回收站？</p>
          <div className="app-project-rename-actions">
            <button type="button" className="button" autoFocus disabled={Boolean(pending)}
              onClick={() => {setConfirming(null); setError("");}}>取消</button>
            <button type="submit" className="button" disabled={Boolean(pending)}>移入回收站</button>
          </div>
        </form> : <div className="app-project-picker-row">
          <ProjectTitle title={title} current={selected === project.id} disabled={Boolean(pending)}
            onMenu={openMenu}
            onChoose={() => {dialog.current.close(); onChoose(project.id);}}/>
          <button type="button" className="icon-button" aria-label={`重命名 ${title}`} disabled={Boolean(pending)}
            onClick={() => {setConfirming(null); setEditing(project.id); setName(title);}}><Pencil size={15}/></button>
          {onCopy && <button type="button" className="icon-button" aria-label={`复制 ${title}`} disabled={Boolean(pending)}
            onClick={() => {cancelAction(); setCopying({id: project.id, title});}}><Copy size={15}/></button>}
          {desktop && openMenu && <button type="button" className="icon-button" aria-haspopup="dialog"
            aria-label={`隐藏 ${title}`} title="隐藏项目" disabled={Boolean(pending)} onClick={openMenu}><EyeOff size={15}/></button>}
          {onDelete && <button type="button" className="icon-button" aria-label={`将 ${title} 移入回收站`} disabled={Boolean(pending)}
            onClick={() => {setEditing(null); setConfirming(project.id); setError("");}}><Trash2 size={15}/></button>}
        </div>}
      </li>;
    })}</ul>
    </>}
  </dialog>
  <dialog ref={menu} {...dismissMenu} className="app-settings app-project-menu" aria-label="项目操作" onCancel={cancelSheet}>
    <strong>{target?.title}</strong>
    <p className="muted">隐藏后，项目和它的回收站会一起隐藏。可在设置的 Archive 中恢复显示。</p>
    <div className="app-project-rename-actions">
      <button type="button" className="button" autoFocus onClick={() => closeSheet(menu.current)}>取消</button>
      <button type="button" className="button" onClick={() => {
        menu.current.close();
        void changeProject("正在隐藏项目…", () => onHide(target.id));
      }}><EyeOff size={16}/>隐藏项目</button>
    </div>
  </dialog></>;
}
