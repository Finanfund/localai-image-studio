import {useEffect, useId, useRef, useState} from "react";
import {
  ArrowLeft, ArrowUpRight, ChevronDown, ChevronRight, Download, Folder,
  Image as ImageIcon, Maximize2, Pencil, SlidersHorizontal, Trash2, X,
} from "lucide-react";
import {api, projectPath} from "./api.js";
import "./gallery.css";

const clock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});

function Timestamp({value}) {
  if (!Number.isFinite(value)) return null;
  const date = new Date(value * 1000);
  return <time dateTime={date.toISOString()}>{clock.format(date)}</time>;
}

function ProjectCover({project}) {
  const cover = project.versions.find(version => version.outputs.length)?.outputs[0]
    ?? project.versions.find(version => version.inputs?.length)?.inputs[0];
  return <span className="lg-cover" aria-hidden="true">
    {cover ? <img src={cover.thumb || cover.url} alt="" loading="lazy"/> : <Folder size={21}/>}
  </span>;
}

function ProjectCounts({project, showTime = true}) {
  const count = project.versions.reduce((total, version) => total + version.outputs.length, 0);
  return <span className="lg-project-meta">
    <span>{project.versions.length} 个版本 · {count} 张输出</span>
    {showTime && Number.isFinite(project.updated) && <span>更新于 <Timestamp value={project.updated}/></span>}
  </span>;
}

function MediaStrip({items, label, onPreview, showDownloads = false}) {
  return <div className="lg-version-media" role="group" aria-label={`${label}图片`}>
    <p className="lg-media-label">{label} <small>{items.length} 张</small></p>
    {items.length ? <div className="lg-media-strip">
      {items.map((item, index) => <div className="lg-tile" key={item.url}>
        <button type="button" className="lg-picture" aria-label={`预览 ${item.name}`} title={item.name}
          onClick={() => onPreview({items, index})}>
          <img src={item.thumb || item.url} alt="" loading="lazy" draggable={false}/>
          <span className="lg-zoom" aria-hidden="true"><Maximize2 size={14}/></span>
        </button>
        {showDownloads && <a className="lg-download" aria-label={`下载 ${item.name}`} title="下载"
          href={item.downloadUrl || item.url} download={item.name}><Download size={15}/></a>}
      </div>)}
    </div> : <p className="lg-empty">暂无{label}图片</p>}
  </div>;
}

function Tags({tags}) {
  if (!tags.length) return null;
  return <ul className="lg-tags" aria-label="版本标签">
    {tags.map(tag => <li key={tag}>{tag}</li>)}
  </ul>;
}

function VersionEditor({version, onSave, onCancel}) {
  const [name, setName] = useState(version.name);
  const [tags, setTags] = useState(version.tags);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function addTag() {
    const tag = draft.trim();
    if (tag && !tags.includes(tag) && tags.length < 16) setTags([...tags, tag]);
    setDraft("");
  }

  async function submit(event) {
    event.preventDefault();
    const tag = draft.trim();
    const nextTags = tag && !tags.includes(tag) && tags.length < 16 ? [...tags, tag] : tags;
    setSaving(true);
    setError("");
    try {
      await onSave({name: name.trim(), tags: nextTags});
    } catch (failure) {
      setError(failure.message);
      setSaving(false);
    }
  }

  return <form className="lg-editor" onSubmit={submit} aria-label="编辑版本名称和标签">
    <label>版本名称<input autoFocus value={name} maxLength={80} placeholder="未命名版本"
      onChange={event => setName(event.target.value)} disabled={saving}/></label>
    <span>标签</span>
    {tags.length > 0 && <ul className="lg-tags" aria-label="已添加标签">
      {tags.map(tag => <li key={tag}>{tag}<button type="button" aria-label={`移除标签 ${tag}`}
        disabled={saving} onClick={() => setTags(tags.filter(value => value !== tag))}><X size={12}/></button></li>)}
    </ul>}
    <div className="lg-editor-row">
      <input aria-label="新标签" placeholder={tags.length >= 16 ? "已添加 16 个标签" : "输入新标签"}
        value={draft} maxLength={32} disabled={saving || tags.length >= 16}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && draft.trim()) {
            event.preventDefault();
            addTag();
          }
        }}/>
      <button type="button" disabled={saving || !draft.trim() || tags.length >= 16} onClick={addTag}>添加</button>
    </div>
    {error && <p className="lg-error" role="alert">{error}</p>}
    <div className="lg-editor-actions">
      <button type="button" disabled={saving} onClick={onCancel}>取消</button>
      <button type="submit" className="lg-accent-button" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
    </div>
  </form>;
}

function DeleteButton({label, name, onClick, disabled, iconOnly = false}) {
  return <button type="button" className="lg-icon-button lg-delete" aria-label={`${label} ${name}`}
    title={label} onClick={onClick} disabled={disabled}>
    <Trash2 size={15}/>{iconOnly ? null : <span>{label}</span>}
  </button>;
}

function VersionCard({project, version, onPreview, onReview, saveVersion, deleteItem, deleting}) {
  const [editing, setEditing] = useState(false);
  const name = version.name || "未命名版本";
  return <article className="lg-version">
    <header className="lg-version-header">
      <button type="button" className="lg-version-heading"
        aria-label={`查看参数（只读）：${name}`}
        onClick={() => onReview(project.id, version.id)}>
        <span className="lg-version-title">{name}</span>
        <Timestamp value={version.created}/>
        <span className="lg-review-label"><SlidersHorizontal size={15}/><span>参数（只读）</span></span>
      </button>
      <button type="button" className="lg-icon-button" title="编辑版本名称和标签" aria-label="编辑版本名称和标签"
        aria-expanded={editing} onClick={() => setEditing(!editing)}><Pencil size={15}/></button>
      <DeleteButton label="删除版本" name={name} disabled={deleting} iconOnly
        onClick={() => deleteItem(project, version)}/>
    </header>
    {editing ? <VersionEditor version={version} onCancel={() => setEditing(false)} onSave={async data => {
      await saveVersion(project.id, version.id, data);
      setEditing(false);
    }}/> : <div className="lg-version-tags"><Tags tags={version.tags}/></div>}
    {version.inputs?.length ? <MediaStrip items={version.inputs} label="输入" onPreview={onPreview}/> : null}
    <MediaStrip items={version.outputs} label="输出" onPreview={onPreview} showDownloads/>
  </article>;
}

function ProjectOverview({project, expanded, toggle, open, versionActions}) {
  const versionsId = useId();
  return <article className="lg-project">
    <header className="lg-project-header">
      <button type="button" className="lg-project-toggle" aria-expanded={expanded}
        aria-controls={versionsId} onClick={toggle}>
        <ChevronDown className="lg-project-caret" size={18}/>
        <ProjectCover project={project}/>
        <span className="lg-project-identity">
          <strong>{project.name}</strong>
          <ProjectCounts project={project}/>
        </span>
      </button>
      <button type="button" className="lg-open lg-accent-button" onClick={open} aria-label={`打开项目 ${project.name}`}>
        <ArrowUpRight size={17}/><span>打开项目</span>
      </button>
      <DeleteButton label="删除项目" name={project.name} disabled={versionActions.deleting}
        onClick={() => versionActions.deleteItem(project)}/>
    </header>
    <div id={versionsId} className="lg-project-versions" hidden={!expanded}>
      {project.versions.length > 0 ? <div className="lg-version-rail" role="group" aria-label="版本记录">
        {project.versions.map(version => <VersionCard key={version.id} project={project}
          version={version} {...versionActions}/>)}
      </div> : <p className="lg-empty">暂无已完成版本</p>}
    </div>
  </article>;
}

function ProjectDetail({projects, project, select, versionActions}) {
  return <div className="lg-detail">
    <nav className="lg-project-list" aria-label="项目列表">
      <h2>项目列表</h2>
      <div className="lg-project-links">
        {projects.map(item => <button type="button" key={item.id} aria-current={item.id === project.id ? "page" : undefined}
          onClick={() => select(item.id)}>
          <ProjectCover project={item}/>
          <span className="lg-project-identity"><strong>{item.name}</strong><ProjectCounts project={item} showTime={false}/></span>
          <ChevronRight size={16} className="lg-project-link-arrow"/>
        </button>)}
      </div>
    </nav>
    <div className="lg-detail-main" key={project.id}>
      <button type="button" className="lg-back" onClick={() => select(null)}><ArrowLeft size={16}/> 返回图库</button>
      <header className="lg-detail-heading">
        <div className="lg-project-identity"><h1>{project.name}</h1><ProjectCounts project={project}/></div>
        <DeleteButton label="删除项目" name={project.name} disabled={versionActions.deleting}
          onClick={() => versionActions.deleteItem(project)}/>
      </header>
      <section className="lg-history" aria-label="版本记录">
        <h2>版本记录 <small>最新在上</small></h2>
        {project.versions.length > 0 ? project.versions.map(version =>
          <VersionCard key={version.id} project={project} version={version} {...versionActions}/>)
          : <p className="lg-empty">暂无已完成版本</p>}
      </section>
    </div>
  </div>;
}

export default function Gallery({onPreview, onReview, beforeDelete, onDelete, selectedProject, onSelectProject}) {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [collapsed, setCollapsed] = useState({});
  const [localSelection, setLocalSelection] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const selection = selectedProject === undefined ? localSelection : selectedProject;
  const currentSelection = useRef(selection);
  const pick = onSelectProject || setLocalSelection;

  useEffect(() => { currentSelection.current = selection; }, [selection]);

  useEffect(() => {
    const request = new AbortController();
    api("/api/gallery", {signal: request.signal}).then(data => {
      if (request.signal.aborted) return;
      setProjects([...data.projects].sort((a, b) => b.updated - a.updated).map(project => ({
        ...project, versions: [...project.versions].sort((a, b) => b.created - a.created),
      })));
    }).catch(failure => {
      if (!request.signal.aborted) setError(failure.message);
    });
    return () => request.abort();
  }, [reload]);

  async function saveVersion(projectId, versionId, data) {
    const version = await api(projectPath(projectId) + "/versions/" + versionId, {method: "PATCH", body: data});
    setProjects(items => items.map(project => project.id === projectId ? {
      ...project, versions: project.versions.map(item => item.id === versionId ? {...item, ...version} : item),
    } : project));
  }

  async function deleteItem(project, version) {
    if (deleting) return;
    const message = version
      ? `删除版本「${version.name || "未命名版本"}」？该版本的输出图和仅由该版本使用的输入图将永久删除。`
      : `删除项目「${project.name}」？项目的全部输入图、输出图和版本记录将永久删除。`;
    if (!window.confirm(message)) return;

    setDeleting(true);
    try {
      await beforeDelete?.();
      const path = projectPath(project.id);
      const {cleanupPending} = await api(version ? `${path}/versions/${version.id}` : path, {method: "DELETE"});
      if (cleanupPending) window.alert("已从图库移除，剩余的文件清理会在服务重启时重试。");
    } catch (failure) {
      window.alert(`删除失败。${failure.message}`);
      return;
    } finally {
      setDeleting(false);
    }

    if (version) {
      setProjects(items => items.map(item => item.id === project.id
        ? {...item, versions: item.versions.filter(entry => entry.id !== version.id)} : item));
    } else {
      setProjects(items => items.filter(item => item.id !== project.id));
      if (currentSelection.current === project.id) pick(null);
    }
    onDelete?.(project.id, version?.id);
  }

  const selected = projects?.find(project => project.id === selection);
  const versionActions = {onPreview, onReview, saveVersion, deleteItem, deleting};
  return <main className="lai-gallery" aria-label="项目图库">
    {error ? <div className="lg-status">
      <p className="lg-error" role="alert">无法加载图库。{error}</p>
      <button type="button" onClick={() => {setError(""); setReload(current => current + 1);}}>重试</button>
    </div> : !projects ? <p className="lg-status" role="status">正在加载图库…</p>
      : selected ? <ProjectDetail projects={projects} project={selected} select={pick} versionActions={versionActions}/>
      : <div className="lg-overview">
        <h1>项目图库</h1>
        {projects.length ? projects.map(project => <ProjectOverview key={project.id} project={project}
          expanded={!collapsed[project.id]}
          toggle={() => setCollapsed(current => ({...current, [project.id]: !current[project.id]}))}
          open={() => pick(project.id)} versionActions={versionActions}/>) :
          <div className="lg-status"><ImageIcon size={24}/><p>暂无项目</p></div>}
      </div>}
  </main>;
}
