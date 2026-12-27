import {AlbumZoom, desktopAlbum} from "./desktopAlbum";
import Marquee from "./Marquee";
import {previewThumb} from "./projectPreview.js";
import {createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from "react";
import {
  ChevronDown, Ellipsis, Folder, Rows3, Columns3,
  Image as ImageIcon, Minus, Pencil, SlidersHorizontal, Trash2,
} from "lucide-react";
import {api, projectPath} from "./api.js";
import {galleryVersions, newestOutputs} from "./albumGroups";
import PendingTile from "./PendingTile";
import {byUpcomingBatch, isLive, missingSlots, slotKey} from "./pendingSlots";
import {useProjectPinch} from "./useProjectPinch";
import {useCardWindow} from "./useCardWindow";
import {projectLayouts, projectLayoutStyle, projectMode} from "./projectLayouts";
import {cardDetails, ProjectCardHeader} from "./ProjectCardHeader";
import {albumPreview} from "./albumIndex";
import {compactTime, previewSequence, outputAspect, mergeProjectCards} from "./projectRow";
import {photoRatio} from "./homeLayout";
import {cancelSheet, closeSheet, useDialogLightDismiss} from "./workspaceNavigation";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import "./gallery.css";
import "./projectGallery.css";

const clock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});

function versionTitle(version) {
  return version.name?.trim() || (Number.isFinite(version.created) ? clock.format(version.created * 1000) : "");
}

function Timestamp({value}) {
  if (!Number.isFinite(value)) return null;
  return <time dateTime={new Date(value * 1000).toISOString()} aria-label={clock.format(value * 1000)}>
    {compactTime(value)}
  </time>;
}

function ProjectCover({project}) {
  const cover = project.versions.find(version => version.outputs.length)?.outputs[0]
    ?? project.versions.find(version => version.inputs?.length)?.inputs[0];
  return <span className="lg-cover" aria-hidden="true">
    {cover ? <img src={previewThumb(cover) || cover.url} alt="" loading="lazy"/> : <Folder size={21}/>}
  </span>;
}

function ProjectCounts({project}) {
  const count = project.versions.reduce((total, version) => total + version.outputs.length, 0);
  return <span className="lg-project-meta">
    <span>{project.versions.length} 个任务 · {count} 张输出</span>
  </span>;
}

function stripGeometry(items = [], slots = [], expected = 1) {
  const count = slots.length + items.length;
  const extent = items.reduce((sum, item) => sum + photoRatio(item), slots.length * expected);
  return {items, slots, expected, count, extent};
}

function MediaStrip({strip, label, version, onPreview, output = false}) {
  const {items, slots, expected, count, extent} = strip;
  if (!count) return null;
  // The large view fits a short row as a whole. Longer rows scroll horizontally.
  // Compact rows reverse only the output sequence, without remounting images.
  const geometry = (ratio, i) => ({"--ratio": ratio, "--sequence": output ? count - i : 0});
  return <div className="lg-version-media" role="group" aria-label={`${label}图片`} data-kind={output ? "out" : "in"}>
    <div className="lg-media-strip" data-gallery-rail={version.id + label}
      style={{"--extent": extent || 1, "--gaps": 4 * (count - 1) + "px"}}>
      {slots.map((index, i) => <div className="lg-tile" key={index} style={geometry(expected, i)}>
        <PendingTile version={version.id} index={index} job={version}/>
      </div>)}
      {items.map((item, index) => <div className="lg-tile" key={item.index ?? item.url}
        style={geometry(photoRatio(item), index + slots.length)}>
        <button type="button" className="lg-picture" aria-label={`预览${label} ${item.name}`} title={item.name}
          onClick={() => onPreview(item)}>
          <img src={previewThumb(item) || item.url} alt="" loading="lazy" decoding="async" draggable={false}/>
        </button>
      </div>)}
    </div>
  </div>;
}

function Tags({tags}) {
  if (!tags.length) return null;
  return <ul className="lg-tags" aria-label="版本标签">
    {tags.map(tag => <li key={tag}>{tag}</li>)}
  </ul>;
}

export function VersionEditor({version, onSave, onCancel}) {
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
    <label>版本名称<input autoFocus value={name} maxLength={80} placeholder={desktopAlbum ? "留空显示生成时间" : "留空显示模块组合名"}
      onChange={event => setName(event.target.value)} disabled={saving}/></label>
    <span>标签</span>
    {tags.length > 0 && <ul className="lg-tags" aria-label="已添加标签">
      {tags.map(tag => <li key={tag}>{tag}<button type="button" aria-label={`移除标签 ${tag}`}
        disabled={saving} onClick={() => setTags(tags.filter(value => value !== tag))}><Minus size={15}/></button></li>)}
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

function MoreButton({label, onClick}) {
  return <button type="button" className="lg-more" onClick={onClick} aria-label={label} aria-haspopup="dialog">
    <Ellipsis size={21} aria-hidden="true"/>
  </button>;
}

function ProjectNameEditor({project, onSave, onCancel}) {
  const [name, setName] = useState(project.name);
  return <form className="lg-editor" onSubmit={event => {
    event.preventDefault();
    if (name.trim()) onSave(name.trim());
  }}>
    <label>App 显示名称<input autoFocus required value={name} maxLength={80}
      onChange={event => setName(event.target.value)}/></label>
    <div className="lg-editor-actions">
      <button type="button" onClick={onCancel}>取消</button>
      <button type="submit" className="lg-accent-button" disabled={!name.trim()}>保存</button>
    </div>
  </form>;
}

const detailLabels = {time: "生成时间", name: "生成名称", status: "状态", count: "输出张数"};

function GallerySheet({project, version, timeline, onLayout, onClose, saveVersion, deleteItem, deleting,
  edit, fields, onReview, onRename}) {
  const modal = useRef(null);
  const dismiss = useDialogLightDismiss(modal);
  const [editing, setEditing] = useState(Boolean(edit));
  const action = useRef(null);
  const close = next => {
    action.current = next;
    closeSheet(modal.current);
  };
  useLayoutEffect(() => {
    const node = modal.current;
    node.showModal();
    return () => node.close();
  }, []);
  const details = version && !desktopAlbum && cardDetails(version);
  const live = isLive(version);
  const more = key => desktopAlbum || fields[key] === "more";
  const title = version ? version.name?.trim() || version.taskName || versionTitle(version) : project.name;
  return <dialog ref={modal} className="lg-sheet" aria-label={version ? "任务操作" : "项目操作"}
    {...dismiss} onCancel={cancelSheet} onClose={() => {onClose(); action.current?.();}}>
    <h2>{details && !editing ? "任务操作" : title}</h2>
    {!desktopAlbum && !version ? <ProjectNameEditor project={project} onCancel={() => close()}
      onSave={name => {onRename(name); close();}}/> :
    editing ? <VersionEditor version={version} onCancel={() => close()} onSave={async data => {
      await saveVersion(project.id, version.id, data);
      close();
    }}/> : <>
      {details && Object.keys(detailLabels).filter(more).map(key =>
        <p className="lg-detail-row" key={key}><span>{detailLabels[key]}</span>{details[key]}</p>)}
      {details && more("snapshot") && <button className="lg-action" type="button"
        onClick={() => close(() => onReview(project.id, version.id, live ? "queue" : "version"))}>
        <SlidersHorizontal size={18}/>{live ? "查看任务详情" : "查看生成快照"}</button>}
      {version && more("edit") && <button className="lg-action" type="button" disabled={live} onClick={() => setEditing(true)}>
        <Pencil size={18}/>编辑名称和标签</button>}
      {desktopAlbum && !version && <button className="lg-action" type="button" onClick={() => close(() => onLayout(project.id))}>
          {timeline ? <Columns3 size={18}/> : <Rows3 size={18}/>}{timeline ? "返回项目纵排" : "查看此项目的输出纵排"}
        </button>}
      {more("delete") && <button type="button" className="lg-action lg-delete" disabled={deleting || live || (!version && project.generating)}
        onClick={() => close(() => deleteItem(project, version))}>
        <Trash2 size={18}/>{version ? "将版本移至回收站" : "将项目移至回收站"}
      </button>}
      <button type="button" className="lg-action lg-cancel" onClick={() => close()}>取消</button>
    </>}
  </dialog>;
}

function reservedStrip({items, slots, count, extent, expected}, kind) {
  if (!count) return null;
  if (!desktopAlbum) return <div className="lg-media-strip" data-kind={kind}/>;
  const narrowest = items.reduce((min, item) => Math.min(min, photoRatio(item)), slots.length ? expected : Infinity);
  return <div className="lg-media-strip" style={{"--extent": extent, "--ratio": narrowest, "--gaps": 4 * (count - 1) + "px"}}/>;
}

// Only mounted headers subscribe to field changes. Pinching a long history
// should resize the spacer cards in CSS without re-rendering their contents.
const CardOptions = createContext(null);

function MobileHeader({projectId, version, onMenu, onReview}) {
  const {fields, deleting, remove} = useContext(CardOptions);
  const versionId = version.id;
  return <ProjectCardHeader {...{version, fields, deleting}}
    onMore={() => onMenu({projectId, versionId})} onEdit={() => onMenu({projectId, versionId, edit: true})}
    onDelete={() => remove(projectId, versionId)}
    onReview={() => onReview(projectId, versionId, isLive(version) ? "queue" : "version")}/>;
}

const VersionCard = memo(function VersionCard({projectId, version, previewVersion, onReview, onMenu, pool, initial, railOffsets}) {
  const node = useRef(null);
  const [active, setActive] = useState(initial);
  useLayoutEffect(() => {
    const card = node.current;
    pool.set(card, setActive);
    return () => pool.delete(card);
  }, [pool]);
  useLayoutEffect(() => {
    if (!active || !railOffsets().size) return;
    for (const strip of node.current.querySelectorAll("[data-gallery-rail]")) {
      const left = railOffsets().get(strip.dataset.galleryRail);
      if (left) strip.scrollLeft = left;
    }
  }, [active, railOffsets]);
  const live = isLive(version);
  const count = version.outputs.length;
  const inputs = stripGeometry(version.inputs ?? []);
  const outputs = stripGeometry(version.outputs, missingSlots(version), outputAspect(version));
  const rowCount = inputs.count + outputs.count;
  const geometry = {"--row-extent": inputs.extent + outputs.extent || 1, "--row-gaps": 4 * Math.max(0, rowCount - 1) + "px"};
  if (!active) return <article className="lg-version" data-version-id={version.id} ref={node} data-spacer="" aria-hidden="true">
    <Tags tags={version.tags}/>
    <div className="lg-photos" style={geometry}>{reservedStrip(inputs, "in")}{reservedStrip(outputs, "out")}</div>
  </article>;
  const total = version.progress?.total ?? version.requested;
  const name = version.name?.trim() || version.progress?.queueName || version.taskName;
  const status = version.state === "queued" ? (version.progress?.paused ? "已暂停" : "排队中")
    : version.state === "stopping" ? "正在停止" : live ? "生成中" : version.state === "cancelled" ? "已停止" : "已完成";
  const preview = item => previewVersion(version, item);
  return <article className="lg-version" ref={node} data-version-id={version.id} data-state={version.state}>
    {!desktopAlbum ? <MobileHeader {...{projectId, version, onMenu, onReview}}/> : <header className="lg-version-header">
      <button type="button" className="lg-version-heading"
        aria-label={`查看生成快照 ${compactTime(version.created)} ${name || ""}`}
        onClick={() => onReview(projectId, version.id, live ? "queue" : "version")}>
        <span className="lg-version-info">
          <span className="lg-title-line"><Timestamp value={version.created}/>
            {name && <Marquee className="lg-version-title">{name}</Marquee>}
          </span>
          <span className="lg-version-progress">{status} · {count}{total ? "/" + total : " 张"}</span>
        </span>
        <SlidersHorizontal className="lg-review-label" size={17} aria-hidden="true"/>
      </button>
      {!live && <MoreButton label={`任务操作 ${name || versionTitle(version)}`} onClick={() => onMenu({projectId, versionId: version.id})}/>}
    </header>}
    <Tags tags={version.tags}/>
    <div className="lg-photos" data-gallery-rail={version.id} style={geometry}>
      {inputs.count > 0 && <MediaStrip strip={inputs} version={version} label="输入" onPreview={preview}/>}
      <MediaStrip strip={outputs} version={version} output label="输出" onPreview={preview}/>
    </div>
  </article>;
});

const ProjectOverview = memo(function ProjectOverview({project, expanded, versionActions}) {
  const versionsId = useId();
  return <article className="lg-project">
    <header className="lg-project-header">
      <button type="button" className="lg-project-toggle" aria-expanded={expanded}
        aria-controls={versionsId} onClick={() => versionActions.toggle(project.id)}>
        <ChevronDown className="lg-project-caret" size={18}/>
        <ProjectCover project={project}/>
        <span className="lg-project-identity">
          <Marquee as="strong">{project.name}</Marquee>
          <ProjectCounts project={project}/>
        </span>
      </button>
      <MoreButton label={`项目操作 ${project.name}`} onClick={() => versionActions.onMenu({projectId: project.id})}/>
    </header>
    <div id={versionsId} className="lg-project-expansion" data-expanded={expanded} inert={!expanded}>
      <div className="lg-project-expansion-clip">
        <div className="lg-project-versions">
          {project.versions.length > 0 ? <div className="lg-version-rail" data-gallery-rail={project.id} role="group" aria-label="版本记录">
            {project.versions.map((version, i) => <VersionCard key={version.id} projectId={project.id} initial={expanded && i < 3}
              version={version} {...versionActions}/>)}
          </div> : <p className="lg-empty">暂无已完成版本</p>}
        </div>
      </div>
    </div>
  </article>;
});

const ProjectTimeline = memo(function ProjectTimeline({projects, project, versionActions, zoom, deleting}) {
  const navigation = useRef(null);
  useLayoutEffect(() => {
    const nav = navigation.current;
    const header = document.querySelector(".app-header");
    const rail = nav.firstElementChild;
    function align() {
      nav.style.top = (header?.offsetHeight ?? 0) + "px";
      const chip = rail.querySelector("[aria-current]");
      if (!chip || !rail.clientWidth) return;
      // Avoid scrollIntoView, which can also reset the page's vertical offset.
      const left = chip.offsetLeft, right = left + chip.offsetWidth;
      if (left < rail.scrollLeft) rail.scrollLeft = left;
      else if (right > rail.scrollLeft + rail.clientWidth) rail.scrollLeft = right - rail.clientWidth;
    }
    align();
    const observer = new ResizeObserver(align);
    if (header) observer.observe(header);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [project.id, project.name, projects.length]);
  return <div className="lg-timeline">
    <nav ref={navigation} className="lg-project-list" aria-label="选择项目">
      <div className="lg-project-links">
        {projects.map(item => <button type="button" key={item.id} aria-current={item.id === project.id ? "true" : undefined}
          onClick={() => {if (item.id !== project.id) versionActions.pick(item.id);}}>
          <ProjectCover project={item}/>
          <Marquee as="strong">{item.name}</Marquee>
        </button>)}
      </div>
      {zoom}
      {desktopAlbum ? <MoreButton label={`项目操作 ${project.name}`} onClick={() => versionActions.onMenu({projectId: project.id})}/> :
        <div className="lg-project-actions">
          <button type="button" aria-label={`编辑项目名称 ${project.name}`} aria-haspopup="dialog"
            onClick={() => versionActions.onMenu({projectId: project.id})}><Pencil size={18}/></button>
          <button type="button" className="lg-delete" aria-label={`将项目移至回收站 ${project.name}`}
            disabled={deleting || project.generating} onClick={() => versionActions.remove(project.id)}><Trash2 size={18}/></button>
        </div>}
    </nav>
    <div className="lg-detail-main" key={project.id}>
      <section className="lg-history" aria-label="版本记录">
        {project.versions.length > 0 ? project.versions.map((version, i) =>
          <VersionCard key={version.id} projectId={project.id} version={version} initial={i < 12} {...versionActions}/>)
          : <p className="lg-empty">暂无已完成版本</p>}
      </section>
    </div>
  </div>;
});

export default function Gallery({cache, onPreview, onReview, beforeDelete, onDelete, selectedProject, onSelectProject,
  timeline: requestedTimeline = false, committed = true, projectNames, continuous, live, removedPhoto, alignment = "left",
  onLayout, layouts, onProjectRename}) {
  const timeline = !desktopAlbum || requestedTimeline;
  const modes = useMemo(() => !desktopAlbum && projectLayouts(layouts), [layouts]);
  const layoutStyle = useMemo(() => desktopAlbum ? undefined : projectLayoutStyle(modes), [modes]);
  const [projects, setProjects] = useState(() => cache?.current?.projects ?? null);
  const loaded = useRef(cache?.current ?? {});
  const reading = useRef(null);
  useEffect(() => () => reading.current?.abort(), []);
  useLayoutEffect(() => {
    // A hidden project or deleted photo must not return in an older reply.
    reading.current?.abort();
    reading.current = null;
  }, [removedPhoto, live?.removed]);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const ownerId = live?.projectId;
  const revision = live?.revision;
  const removal = live?.removed;
  const enabled = committed && live?.enabled !== false;
  // PendingTile consumes sampler progress directly. Rebuild task cards only
  // on membership/metadata changes, never on each host poll.
  const jobs = revision ? null : live?.jobs;
  const paused = live?.jobs?.some(job => job.progress?.paused) ?? false;
  // Only a new submission, edit or terminal state needs new version metadata.
  // Individual steps update PendingTile through context, never the entire history.
  const cardsKey = slotKey(jobs, null, true);
  const [collapsed, setCollapsed] = useState({});
  const [localSelection, setLocalSelection] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [menu, setMenu] = useState(null);
  const selection = selectedProject === undefined ? localSelection : selectedProject;
  const currentSelection = useRef(selection);
  const anchor = useRef(null);
  useLayoutEffect(() => {
    const kept = anchor.current;
    anchor.current = null;
    if (!kept?.node.isConnected || !committed) return;
    const box = kept.node.getBoundingClientRect();
    if (box.width && Math.abs(box.top - kept.top) > .5) {
      window.scrollBy({top: box.top - kept.top, behavior: "instant"});
    }
    if (kept.rail?.isConnected && Math.abs(box.left - kept.left) > 1) {
      kept.rail.scrollLeft += (box.left - kept.left) / (parseFloat(getComputedStyle(document.documentElement).zoom) || 1);
    }
  }, [projects, committed]);
  function pick(next) {
    if (next === selection) return;
    (onSelectProject || setLocalSelection)(next);
  }

  useEffect(() => { currentSelection.current = selection; }, [selection]);
  useEffect(() => {
    if (cache && projects && !error) cache.current = {...loaded.current, projects};
  }, [cache, projects, error]);

  useLayoutEffect(() => {
    if (!removal && !removedPhoto) return;
    setProjects(current => current?.filter(p => p.id !== removal?.project || removal.version)
      .map(p => {
        if (p.id !== removal?.project && !removedPhoto) return p;
        const versions = p.versions.filter(v => v.id !== removal?.version);
        return {...p, versions: !removedPhoto ? versions : versions.map(v =>
          v.outputs.some(item => item.url === removedPhoto.url)
            ? {...v, outputs: v.outputs.filter(item => item.url !== removedPhoto.url)} : v)};
      }) ?? null);
  }, [removal, removedPhoto]);

  useEffect(() => {
    if (!enabled) return;
    const last = loaded.current;
    if (last.revision && last.reload === reload && (!revision || last.revision === revision || last.checked === revision)) return;
    const pending = reading.current;
    // Leaving a tab must not discard an in-flight read of the same cards.
    if (pending?.revision === revision && pending?.reload === reload && pending?.cardsKey === cardsKey) return;
    pending?.abort();
    const request = new AbortController();
    reading.current = {revision, reload, cardsKey, abort: () => request.abort()};
    const since = last.revision ? "&since=" + encodeURIComponent(last.revision) : "";
    api("/api/gallery?pending=1" + since, {signal: request.signal}).then(async data => {
      await afterWorkspaceSwipe(request.signal);
      if (request.signal.aborted) return;
      loaded.current = {revision: data.galleryRevision, checked: revision, reload};
      setError("");
      if (since && data.changed?.length !== 0 && window.scrollY > 18) {
        const node = document.elementFromPoint(innerWidth * .25, innerHeight * .48)?.closest(".lg-version");
        if (node && gallery.current?.contains(node)) {
          const rail = node.closest("[data-density='0'] .lg-version-rail");
          const {top, left} = node.getBoundingClientRect();
          anchor.current = {node, rail, top, left};
        }
      }
      setProjects(previous => mergeProjectCards(previous, data, galleryVersions));
    }).catch(failure => {
      if (!request.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!request.signal.aborted) reading.current = null;
    });
  }, [enabled, reload, removedPhoto, removal, revision, cardsKey]);

  async function saveVersion(projectId, versionId, data) {
    const version = await api(projectPath(projectId) + "/versions/" + versionId, {method: "PATCH", body: data});
    setProjects(items => items.map(project => project.id === projectId ? {
      ...project, versions: project.versions.map(item => item.id === versionId
        ? {...item, ...version, outputs: newestOutputs(version.outputs)} : item),
    } : project));
  }

  async function deleteItem(project, version) {
    if (deleting || isLive(version) || (!version && project.generating)) return;
    const message = version
      ? `将版本「${versionTitle(version)}」移至服务器回收站？`
      : `将项目「${project.name}」及其版本记录移至服务器回收站？`;
    if (!window.confirm(message)) return;

    setDeleting(true);
    try {
      await beforeDelete?.();
      const path = projectPath(project.id);
      const {cleanupPending} = await api(version ? `${path}/versions/${version.id}` : path, {method: "DELETE"});
      if (cleanupPending) window.alert("已从图库移除，剩余的文件清理会在服务重启时重试。");
    } catch (failure) {
      window.alert(`移至回收站失败。${failure.message}`);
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

  const visibleProjects = useMemo(() => {
    const updates = new Map(jobs?.map(job => [job.id, job]));
    return projects?.map(project => {
      const name = projectNames[project.id] ?? project.name;
      if (!project.versions.some(isLive)) return name === project.name ? project : {...project, name};
      const liveVersions = [], saved = [];
      for (const version of project.versions) {
        if (!isLive(version)) {saved.push(version); continue;}
        const next = updates.get(version.id);
        // An album-only poll does not contain image descriptors. Do not
        // replace a newer gallery response with a stale progress snapshot.
        if (next?.outputs && next.outputs.length >= version.outputs.length &&
            !(version.state === "running" && next.state === "queued")) {
          liveVersions.push({...version, ...next, progress: {...version.progress, ...next.progress},
            outputs: newestOutputs(next.outputs)});
        } else if (version.state === "queued" && Boolean(version.progress?.paused) !== paused) {
          liveVersions.push({...version, progress: {...version.progress, paused}});
        } else liveVersions.push(version);
      }
      liveVersions.sort(byUpcomingBatch);
      return {...project, name, generating: !!liveVersions.length,
        versions: liveVersions.concat(saved)};
    });
  }, [projects, projectNames, jobs, paused]);
  const selected = timeline && visibleProjects?.length ? (
    visibleProjects.find(project => project.id === selection)
    ?? visibleProjects.find(project => project.id === ownerId)
    ?? visibleProjects[0]
  ) : null;
  const gallery = useRef(null);
  const railPositions = useRef({list: new Map(), timeline: new Map()});
  const layout = timeline ? "timeline" : "list";
  const [density, resize] = useProjectPinch(gallery, committed, layout);
  const zoom = useMemo(() => desktopAlbum && <AlbumZoom level={density} min={0} max={3}
    label={["双排", "单排", "紧凑", "双栏"][density]} onChange={resize}/>, [density, resize]);
  const currentProject = selected?.id;
  const pool = useCardWindow(gallery, visibleProjects, layout, currentProject, collapsed);
  useLayoutEffect(() => {
    const offsets = railPositions.current[layout];
    if (!offsets.size) return;
    for (const rail of gallery.current.querySelectorAll("[data-gallery-rail]")) {
      const offset = offsets.get(rail.dataset.galleryRail);
      if (offset) rail.scrollLeft = offset;
    }
  }, [layout, currentProject]);
  function rememberRail(event) {
    const id = event.target.dataset.galleryRail;
    if (id) railPositions.current[layout].set(id, event.target.scrollLeft);
  }
  function previewVersion(source, target) {
    const previewItems = (version, images) => images.map(item => {
      const photo = {...item, previewVersionId: version.id};
      if (!version.primaryKnown || item.index == null) return photo;
      return {...photo, primaryKnown: true, primaryAsset: version.primaryAsset, primaryUrl: version.primaryUrl,
        primaryPreviewUrl: version.primaryPreviewUrl};
    });
    const order = density === 0 ? "stacked" : alignment;
    if (!continuous) {
      const images = source.inputs?.includes(target) ? source.inputs : source.outputs;
      const items = previewSequence(images === source.inputs ? {inputs: images, outputs: []} : {outputs: images}, order);
      onPreview({items: previewItems(source, items), index: items.indexOf(target)});
      return;
    }
    const displayed = selected ? [selected] : visibleProjects.filter(project => !collapsed[project.id]);
    const items = [];
    let index = -1;
    for (const project of displayed) {
      for (const version of project.versions) {
        const row = previewSequence(version, order);
        if (version.id === source.id) index = items.length + row.indexOf(target);
        items.push(...previewItems(version, row));
      }
    }
    if (index >= 0) onPreview(albumPreview(items, index, true, !!window.localaiNativePreview?.addEventListener));
  }
  // Existing history never needs to render again just for a sampling tick.
  const handlers = useRef(null);
  function remove(projectId, versionId) {
    const project = visibleProjects?.find(item => item.id === projectId);
    if (!project) return;
    const version = versionId && project.versions.find(item => item.id === versionId);
    if (versionId && !version) return;
    return deleteItem(project, version);
  }
  handlers.current = {previewVersion, onReview, pick, layout, remove};
  const versionActions = useMemo(() => ({onMenu: setMenu, pool,
    railOffsets: () => railPositions.current[handlers.current.layout],
    toggle: id => setCollapsed(current => ({...current, [id]: !current[id]})),
    pick: id => handlers.current.pick(id),
    remove: (...args) => handlers.current.remove(...args),
    previewVersion: (...args) => handlers.current.previewVersion(...args),
    onReview: (...args) => handlers.current.onReview(...args),
  }), [pool]);
  const fields = modes && modes[projectMode(density)].fields;
  const options = useMemo(() => ({fields, deleting, remove: versionActions.remove}), [fields, deleting, versionActions]);
  const menuProject = menu && visibleProjects?.find(project => project.id === menu.projectId);
  const menuVersion = menu?.versionId && menuProject?.versions.find(version => version.id === menu.versionId);
  return <main className="lai-gallery" data-gallery-layout={layout} data-density={density} data-align={alignment}
    data-project-layouts={desktopAlbum ? undefined : ""} style={layoutStyle}
    ref={gallery} onScrollCapture={rememberRail}
    aria-label={timeline ? "项目 · 输出纵排" : "项目 · 项目纵排"}>
    {menuProject && (!menu.versionId || menuVersion) && <GallerySheet project={menuProject} version={menuVersion}
      {...{timeline, onLayout, saveVersion, deleting, fields, onReview}} edit={menu.edit}
      deleteItem={(project, version) => versionActions.remove(project.id, version?.id)}
      onRename={name => onProjectRename(menuProject.id, projects.find(p => p.id === menuProject.id)?.name === name ? "" : name)}
      onClose={() => setMenu(null)}/>}
    {error ? <div className="lg-status">
      <p className="lg-error" role="alert">无法加载图库。{error}</p>
      <button type="button" onClick={() => {setError(""); setReload(current => current + 1);}}>重试</button>
    </div> : !projects ? <p className="lg-status" role="status">正在加载图库…</p>
      : selected ? <CardOptions.Provider value={options}>
          <ProjectTimeline zoom={zoom} projects={visibleProjects} project={selected} versionActions={versionActions} deleting={deleting}/>
        </CardOptions.Provider>
      : <div className="lg-overview">
        {desktopAlbum && <div className="desktop-project-tools">{zoom}</div>}
        {visibleProjects.length ? visibleProjects.map(project => <ProjectOverview key={project.id} project={project}
          expanded={!collapsed[project.id]}
          versionActions={versionActions}/>) :
          <div className="lg-status"><ImageIcon size={24}/><p>暂无项目</p></div>}
      </div>}
  </main>;
}
