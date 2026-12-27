import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from "react";
import {createRoot} from "react-dom/client";
import {iconHints} from "./iconHints";
import Marquee from "./Marquee";
import {imageLabel} from "./previewMetadata";
import {previewThumb} from "./projectPreview.js";
import {flushSync} from "react-dom";
import {ChevronUp, Folder, GitFork, SlidersHorizontal, WifiOff, ChevronDown, ChevronLeft, ChevronRight, Images, LockKeyhole, Plus, Rows3, Columns3, Settings as SettingsIcon} from "lucide-react";
import {BranchMode} from "./BranchMode";
import {homePinch, replayDocument, setBranchMode, validBranchParent} from "./branchDraft";
import {themeFor} from "./themes";
import {homeLayout, layoutAttributes, photoRatio} from "./homeLayout";
import {api, importCloudImage, importLibraryImage, mergedPrompt, projectPath, referenceComments, uid, uploadReference, uploadAndroidShare, withRequestTimeout} from "./api";
import AndroidShare from "./AndroidShare";
import AppSettings, {useAppSettings} from "./AppSettings";
import AppProjects, {useProjectNames} from "./AppProjects";
import {ServiceWelcome, useServiceControl} from "./ServiceControl";
import {generationBoard, readSubmissions, saveSubmission, submissionDocument, updateBoard} from "./generation";
import {newestOutputs} from "./albumGroups";
import QueueList from "./QueueList";
import useWorkspaceSwipe, {afterWorkspaceSwipe} from "./useWorkspaceSwipe";
import WorkspaceTabs, {readTabOrder} from "./WorkspaceTabs";
import useContentEdge from "./useContentEdge";
import {useDialogLightDismiss, useWorkspaceBack, closeSheet, cancelSheet} from "./workspaceNavigation";
import References, {appendReferences, previewInputs, dropReference} from "./References";
import DeletePhoto, {archivedPhoto, recyclePhoto} from "./DeletePhoto";
import {forGeneration, nextPrimary, readExcluded, saveExcluded, selectionKey, singleExclusions, withPrimary} from "./referenceSelection";
import ReferenceAlbum from "./ReferenceAlbum";
import {useReferenceOrder} from "./useReferenceOrder";
import {readAlbum, rememberAlbum} from "./albumMemory";
import FastScroll from "./FastScroll";
import Parameters, {GenerationButton} from "./Parameters";
import PromptModules, {clearPromptHistory} from "./PromptModules";
import {createPromptBindings, readPromptLock, referenceAsset, savePromptLock} from "./promptBinding";
import Snapshot, {editPrompts} from "./Snapshot";
import {usePreviewPage} from "./usePreviewPage";
import MediaEditor from "./MediaEditor";
import AndroidMediaPreview from "./AndroidMediaPreview";
import {TraceDeletion} from "./TraceGallery";
import Gallery from "./Gallery";
import {LiveSlots} from "./PendingTile";
import MediaLibrary from "./MediaLibrary";
import CloudDrive, {ResourceSource} from "./CloudDrive";
import {phoneOriginal} from "./phonePhotos";
import "./style.css";
import "./app.css";
import "./studio-theme.css";
import "./mobile.css";
import "./blue-surfaces.css";
import "./blue-home.css";
import "./referenceSelection.css";
import "./compactHeader.css";
import "./Snapshot.css";
import "./tablet.css";
import BranchWorkspace from "./BranchWorkspace";
import {pendingBranchKey, pendingBranchSlots} from "./branchRunning";
import {Brand, DesktopHome, DesktopTools, DesktopSession, DesktopHomeProvider, DesktopAccess} from "./desktopBridge";

const desktop = import.meta.env.VITE_LOCALAI_DESKTOP === "1";
const ProjectHome = desktop ? DesktopHome : function TouchHome({references, status, prompts}) {
  return <><div className="studio-center">{references}{status}</div>{prompts}</>;
};

const projectKey = "local.AI.active";
const DraftReferences = React.memo(References);
const DraftPrompts = React.memo(PromptModules);
const WaitingJobs = React.memo(QueueList);

const timestamp = (value) => new Date(value * 1000).toLocaleString("zh-CN", {hour12: false});

function Login({dialog, onLogin}) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const form = useRef(null);
  async function submit(event) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      const password = new FormData(event.currentTarget).get("password");
      await withRequestTimeout((signal) => api("/api/login", {method: "POST", signal, body: {password}}),
        8000, "等待服务器登录超时。");
      dialog.current.close();
      onLogin();
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }
  return <dialog ref={dialog} className="app-settings app-login" aria-labelledby="login-title"
    onCancel={(event) => {if (pending) event.preventDefault();}}
    onClose={() => {form.current.reset(); setError("");}}>
    <form ref={form} onSubmit={submit}>
      <div className="login-icon" aria-hidden="true"><LockKeyhole size={22}/></div>
      <h2 id="login-title">登录 LocalAI</h2>
      <label htmlFor="password">访问密码</label>
      <input autoFocus id="password" name="password" type="password" autoComplete="current-password" required/>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="app-login-actions">
        <button type="button" className="button" disabled={pending} onClick={() => dialog.current.close()}>取消</button>
        <button className="primary-button" disabled={pending}>{pending ? "登录中…" : "登录"}</button>
      </div>
    </form>
  </dialog>;
}

function ConnectionStatus({connected, signedIn, onRetry, onLogin, openSettings}) {
  if (connected && signedIn) return null;
  if (signedIn) return <div className="workspace-connection" role="status">
    <span>{connected === null ? "正在重连…" : "工作台已离线，编辑暂未同步"}</span>
    <button type="button" className="button" disabled={connected === null} onClick={onRetry}>重试</button>
  </div>;
  if (desktop) return <DesktopAccess {...{connected, onRetry, onLogin}}/>;
  const checking = connected === null;
  const Icon = connected ? LockKeyhole : checking ? Images : WifiOff;
  return <main className="workspace-connection welcome">
    <div className="welcome-icon"><Icon size={30}/></div>
    <h1>LocalAI</h1>
    <p role="status">{checking ? "正在连接工作台…" : connected ? "工作台已连接，请登录" : "暂时无法连接工作台"}</p>
    {!checking && <button type="button" className="primary-button" onClick={connected ? onLogin : onRetry}>
      {connected ? "登录" : "重新连接"}</button>}
    <button className="button quiet" type="button" onClick={openSettings}>连接设置</button>
  </main>;
}

function watchVisibility(notify) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

const isVisible = () => !document.hidden;

function HostStatus({enabled, retry, onLogout, refreshService, compact, galleryView, onJobs, onLibraryRevision, onGalleryRevision, onProjectsRevision}) {
  const [data, setData] = useState(null);
  const lastRead = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    const lifetime = new AbortController();
    let waiting;
    async function poll() {
      let delay = 5000;
      try {
        const path = "/api/status" + (galleryView ? "?gallery=" + galleryView : "");
        const next = await withRequestTimeout((signal) => api(path, {signal}),
          8000, "连接超时", lifetime.signal);
        await afterWorkspaceSwipe(lifetime.signal);
        if (!lifetime.signal.aborted) {
          setData(next);
          lastRead.current = {time: performance.now(), galleryView};
          onLibraryRevision(next.libraryRevision ?? null);
          onGalleryRevision(next.galleryRevision ?? null);
          onProjectsRevision(next.projectsRevision ?? null);
          if (galleryView) {
            if (next.galleryJobs?.some(job => !job.progress?.paused)) delay = 1600;
            onJobs(previous => JSON.stringify(previous) === JSON.stringify(next.galleryJobs) ? previous : next.galleryJobs);
          }
        }
      } catch (issue) {
        if (lifetime.signal.aborted) return;
        setData(null);
        if (issue.status === 401) onLogout();
        else void refreshService();
      }
      if (!lifetime.signal.aborted) waiting = setTimeout(poll, delay);
    }
    const previous = lastRead.current;
    if (previous && previous.galleryView !== galleryView) {
      // Entering another tab is not a new polling cycle. Coalesce rapid
      // reversals before requesting the other status projection.
      waiting = setTimeout(poll, Math.max(120, 420 - (performance.now() - previous.time)));
    } else if (previous && performance.now() - previous.time < 700) {
      waiting = setTimeout(poll, 700 - (performance.now() - previous.time));
    } else void poll();
    return () => {lifetime.abort(); clearTimeout(waiting);};
  }, [enabled, retry, onLogout, refreshService, onJobs, onLibraryRevision, galleryView]);
  const temperature = (value) => value != null ? `${value} °C` : "—";
  const memory = (value, total) => value == null ? "—" : total == null ? `${value} GiB` : `${value} / ${total} GiB`;
  return <div className="host-status">
    {compact ? <>
    <span>CPU <strong>{temperature(data?.cpu)}</strong></span>
    <span>GPU <strong>{temperature(data?.gpu)}</strong></span>
    <span title={memory(data?.ram, data?.ramTotal)}>RAM <strong>{data?.ram == null ? "—" : Math.round(data.ram) + "G"}</strong></span>
    <span title={memory(data?.vram, data?.vramTotal)}>VRAM <strong>{data?.vram == null ? "—" : +Number(data.vram).toFixed(1) + "G"}</strong></span>
    </> : <>
    <span className="host-label"><i className={data ? "online" : ""}/> Host</span>
    <span title={data?.cpuSource ?? "CPU 传感器"}>CPU <strong>{temperature(data?.cpu)}</strong></span>
    <span>GPU <strong>{temperature(data?.gpu)}</strong></span>
    <span className="memory-status">可用 RAM <strong>{memory(data?.ram, data?.ramTotal)}</strong></span>
    <span className="memory-status">可用 VRAM <strong>{memory(data?.vram, data?.vramTotal)}</strong></span>
    </>}
  </div>;
}

function StopJobDialog({target, available, onDismiss, onConfirm}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  const queued = target.state === "queued";
  return <dialog ref={dialog} className="app-settings job-confirm" {...dismiss} onClose={onDismiss}
    aria-labelledby="job-confirm-title" aria-describedby="job-confirm-description">
    <h2 id="job-confirm-title">{!available ? "任务状态已变化" : queued ? "取消这项排队任务？" : "停止当前生成？"}</h2>
    <p id="job-confirm-description">{!available ? "没有发出停止请求，请查看最新进度。" : queued ?
      `将移除第 ${target.position} 项${target.name ? "「" + target.name + "」" : ""}，其他任务顺序不变。` :
      "已生成的图片会保留，本次剩余图片将停止生成。"}</p>
    <div className="job-confirm-actions">
      <button type="button" className="button" onClick={() => dialog.current.close()}>
        {!available ? "知道了" : queued ? "保留任务" : "继续生成"}
      </button>
      {available && <button type="button" className="button confirm-stop" onClick={() => {
        if (!dialog.current.open) return;
        dialog.current.close();
        onConfirm(target);
      }}>{queued ? "确认取消" : "确认停止"}</button>}
    </div>
  </dialog>;
}

function durationText(value) {
  const seconds = Math.max(0, Math.floor(value));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map(n => String(n).padStart(2, "0")).join(":");
}

function JobTimes({progress, ticking}) {
  // One clock, anchored to worker time. A lost connection or hidden page
  // suspends all three displays together. Older servers report a single ETA.
  const {elapsedSeconds, sampleEtaSeconds, taskEtaSeconds, etaScope, etaSeconds} = progress;
  const sample = sampleEtaSeconds ?? (etaScope === "sample" ? etaSeconds : null);
  const task = taskEtaSeconds ?? (etaScope !== "sample" ? etaSeconds : null);
  const elapsed = Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0 ? elapsedSeconds : null;
  const [tick, setTick] = useState(null);
  useEffect(() => {
    if (!ticking || elapsed === null) return;
    const received = performance.now();
    let timer;
    const lifetime = new AbortController();
    async function update() {
      await afterWorkspaceSwipe(lifetime.signal);
      if (lifetime.signal.aborted) return;
      const age = (performance.now() - received) / 1000;
      setTick({elapsed, age});
      timer = setTimeout(update, Math.ceil((1 - (elapsed + age) % 1) * 1000));
    }
    timer = setTimeout(update, Math.ceil((1 - elapsed % 1) * 1000));
    return () => {lifetime.abort();clearTimeout(timer);};
  }, [elapsed, ticking]);
  const age = ticking && tick?.elapsed === elapsed ? tick.age : 0;
  const countdown = value => !Number.isFinite(value) ? "—" :
    value > age ? durationText(Math.ceil(value - age)) : "超出预估";
  return <div className="job-times" aria-live="off">
    <span>已运行<b>{elapsed === null ? "—" : durationText(elapsed + age)}</b></span>
    <span>采样剩余<b>{countdown(sample)}</b></span>
    <span>任务剩余<b>{countdown(task)}</b></span>
  </div>;
}

function TaskPhotos({job, assets, onPreview, alignment}) {
  const inputs = (job.inputIds ?? []).map(id => assets.get(id)).filter(Boolean);
  const outputs = newestOutputs(job.outputs).reverse();
  if (!inputs.length && !outputs.length) return null;
  const items = [...inputs, ...outputs];
  const stack = inputs.length > 1 && outputs.length > 0;
  const right = alignment === "right";
  return <div className="task-photos" aria-label="本次任务图片" dir={right ? "rtl" : "ltr"}>
    {items.map((item, index) => {
      const input = index < inputs.length;
      if (stack && input && index > 0) return null;
      const start = index === 0 || index === inputs.length;
      const label = input ? "输入" : "输出";
      return <button key={item.url} type="button" className="task-photo" data-input={input}
        style={{"--photo-ratio": photoRatio(item)}}
        aria-label={`预览本次${label} ${index + 1 - (input ? 0 : inputs.length)}`}
        onClick={() => onPreview(right ? {items: items.slice().reverse(), index: items.length - 1 - index} : {items, index})}>
        <img src={previewThumb(item)} alt="" loading="lazy" decoding="async" draggable={false}/>
        {start && <span>{stack && input ? `输入 +${inputs.length - 1}` : label}</span>}
      </button>;
    })}
  </div>;
}

function JobStatus({job, queue = [], queueState, onPause, submissions, assets, onPreview, alignment, busy, onStop, onOpen, onReorder, onPromptAction, readonly = false, ticking}) {
  const running = job?.state === "running";
  const pending = running || job?.state === "queued" || job?.state === "stopping";
  const progress = job?.progress;
  const sampling = progress?.steps > 0;
  const taskName = progress?.queueName || submissions?.[job?.id]?.name || "生成任务";
  const showQueue = queue.length || (queueState && (pending || queueState.queuedCount || queueState.queuePaused || queueState.queueUpdating));
  const finished = !readonly && job?.state === "complete" && job.outputs.length > 0 && !queue.length;
  if (!finished && !pending && !showQueue && !progress?.weightFallback && job?.state !== "error" && job?.state !== "cancelled") return null;
  return <section className="panel task-status" aria-label="生成进度">
    {finished && <button className="task-finished" type="button" onClick={() => onPreview({items: newestOutputs(job.outputs), index: 0})}>
      <span>已完成 {job.outputs.length} 张{Number.isFinite(progress?.elapsedSeconds) && " · " + durationText(progress.elapsedSeconds)}</span>
      <span>查看结果<ChevronRight size={16}/></span>
    </button>}
    {pending && (readonly || job.state !== "queued") && <div className="job-progress">
      {running && !readonly && <button type="button" className="job-open" aria-label={`查看任务详情 ${taskName}`}
        onClick={() => onOpen(job.id)}>
        <Marquee as="strong" title={taskName}>{taskName}</Marquee>
        <ChevronRight aria-hidden="true" size={18}/>
      </button>}
      <div className="job-status" data-running={running} role="status"><span className="job-indicator" aria-hidden="true"/>
        <span className="job-stage">{progress?.message || "等待生成"}{sampling ? ` · ${progress.step}/${progress.steps} 步` : ""}
          {progress?.total > 1 && <small>已完成 {progress.completed ?? 0}/{progress.total} 张</small>}</span>
        {running && !readonly && <button type="button" className="button job-stop-button" disabled={busy}
          onClick={() => onStop(job)}>停止</button>}
        {running && <JobTimes key={job.id} progress={progress ?? {}} ticking={ticking}/>}
      </div>
      {sampling && <progress aria-label="采样进度" value={progress.step} max={progress.steps}/>}
      {assets && <TaskPhotos key={job.id} job={job} assets={assets} alignment={alignment} onPreview={onPreview}/>}
    </div>}
    {job?.state === "error" && <p className="job-status error-text" role="alert">{progress.message}</p>}
    {job?.state === "cancelled" && <p className="job-status" role="status">{progress.message}</p>}
    {progress?.weightFallback && <p className="job-status weight-fallback" role="status">{progress.weightFallback}</p>}
    {Boolean(showQueue) && <WaitingJobs {...{queue, queueState, onPause, submissions, assets, busy, onStop, onOpen, onReorder, onPromptAction}}/>}
  </section>;
}

function Results({job, files, onPreview, readonly}) {
  const ready = job?.state === "complete";
  const pending = ["running", "queued", "stopping"].includes(job?.state);
  const seconds = job?.progress?.elapsedSeconds;
  return <section className="panel result-panel" id="results" aria-labelledby="results-title">
    <div className="panel-heading"><h2 id="results-title"><Images size={19}/>生成结果 {files.length > 0 && <small>{files.length}</small>}</h2>
      {!pending && Number.isFinite(seconds) && seconds >= 0 && <span className="job-time">用时 {durationText(seconds)}</span>}
      {ready && job.created && <span className="muted result-time">{timestamp(job.created)}</span>}</div>
    {files.length ? <div className="result-grid">
      {files.map((item, index) => <figure key={item.url} style={{"--photo-ratio": photoRatio(item)}}>
        <button type="button" className="result-image" aria-label={`预览输出 ${index + 1}`}
          onClick={() => onPreview({items: files, index})}><img src={previewThumb(item) || item.url} alt={item.name}
            style={item.width && item.height ? {"--source-ratio": item.width + " / " + item.height} : undefined} loading="lazy"/>
        </button>
        <figcaption><span>{imageLabel(item.width, item.height)}</span></figcaption>
      </figure>)}
    </div> : !pending && !readonly && job?.state !== "cancelled" && <div className="empty-outputs"><Images size={28}/>
      <span>生成后的图片会显示在这里</span></div>}
  </section>;
}

// The server serializes fields in its own order when validating a project.
function documentKey(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

function useDraft(onError, setSaveState, online, singleImage) {
  const active = useRef(null);
  const timer = useRef(0);
  const [view, setView] = useState(null);
  const canSave = useRef(online);
  canSave.current = online;

  function refresh(record) {
    if (active.current === record) setView({...record});
  }

  useLayoutEffect(() => {
    const record = active.current;
    if (!record || record.single === singleImage) return;
    record.single = singleImage;
    record.excluded = singleImage
      ? singleExclusions(record.document, nextPrimary(record.document, record.excluded))
      : readExcluded(record.id, record.document);
    refresh(record);
  }, [singleImage]);

  useLayoutEffect(() => {
    if (!online || !view?.single || !view.promptLocked) return;
    view.bindings.reload();
    return view.bindings.cancel;
  }, [online, view?.token, view?.single, view?.promptLocked]);

  function togglePromptLock(token) {
    const record = active.current;
    if (!record?.single || record.token !== token) return;
    record.promptLocked = !record.promptLocked;
    if (!savePromptLock(record.id, record.promptLocked)) onError(new Error("无法保存提示词绑定开关，本次设置仅在当前页面有效。"));
    refresh(record);
  }

  function reloadBindings(project) {
    const record = active.current;
    if (record?.id === project && record.single && record.promptLocked && canSave.current) record.bindings.reload();
  }

  function flush() {
    clearTimeout(timer.current);
    const record = active.current;
    if (!record) return Promise.resolve();
    if (record.saving) return record.saving;
    record.saving = (async () => {
      while (record.dirty) {
        if (record.conflict) throw record.conflict;
        if (!canSave.current) throw new Error("工作台不可用，修改暂未同步。");
        const snapshot = record.document;
        record.dirty = false;
        setSaveState("保存中");
        try {
          const path = projectPath(record.id);
          let result;
          try {
            result = await withRequestTimeout((signal) => api(path, {method: "PUT",
              body: {document: snapshot, revision: record.revision}, signal}), 15000, "等待服务器保存项目超时。");
          } catch (issue) {
            if (issue.unsent || (issue.status && issue.status < 500)) throw issue;
            // Lost reply: only a matching server snapshot can confirm this save.
            record.unconfirmed = snapshot;
            const saved = await withRequestTimeout((signal) => api(path, {signal, cache: "no-store"}),
              15000, "未能确认保存结果，修改已保留在当前页面。");
            if (saved.revision !== record.revision + 1 || documentKey(saved.document) !== documentKey(snapshot)) {
              throw new Error("未能确认保存结果，修改已保留在当前页面。");
            }
            result = saved;
          }
          record.unconfirmed = null;
          record.revision = result.revision;

          refresh(record);
          setSaveState("已保存");
        } catch (error) {
          record.dirty = true;
          if (error.status === 409) record.conflict = error;

          setSaveState("尚未保存");
          throw error;
        }
      }
    })().finally(() => {record.saving = null;});
    return record.saving;
  }

  function restoreSelection(record, previousAsset) {
    const {document, token} = record;
    const asset = referenceAsset(document, nextPrimary(document, record.excluded));
    if (previousAsset === asset) return;
    record.bindings.select(asset, document.prompts, prompts => {
      // A later manual edit takes precedence over a pending history read.
      if (record !== active.current || !record.single || !record.promptLocked ||
          record.document.prompts !== document.prompts) return;
      record.boundPrompts = prompts;
      patch(doc => ({...doc, prompts}), token);
    });
  }

  function patch(update, token = active.current?.token, replace = false) {
    const record = active.current;
    if (!record || record.token !== token) return;
    let document = update(record.document);
    if (document === record.document) return;
    const referencesChanged = document.groups !== record.document.groups || document.primary !== record.document.primary;
    const binding = !replace && referencesChanged && record.single && record.promptLocked;
    const previousAsset = binding && referenceAsset(record.document, nextPrimary(record.document, record.excluded));
    if (referencesChanged) {
      if (record.single) {
        const previous = document.primary === record.document.primary && nextPrimary(record.document, record.excluded);
        record.excluded = singleExclusions(document, previous || document.primary);
      } else if (record.excluded.size) {
        const present = new Set(document.groups.flatMap(group => group.items.map(item => item.id)));
        if ([...record.excluded].some(id => !present.has(id))) {
          record.excluded = new Set([...record.excluded].filter(id => present.has(id)));
          saveExcluded(record.id, record.excluded);
        }
      }
    }
    if (record.excluded.has(document.primary)) {
      const enabled = nextPrimary(document, record.excluded);
      // The server requires a primary in a non-empty draft, even when this
      // phone has paused every image. Such a draft cannot be submitted.
      if (enabled) document = withPrimary(document, enabled);
    }
    if (document.branch?.enabled && document.branch.parent && !validBranchParent(document)) {
      document = {...document, branch: {...document.branch, parent: null}};
    }
    record.document = document;
    record.dirty = true;

    refresh(record);
    setSaveState("待保存");
    clearTimeout(timer.current);
    if (canSave.current && !record.conflict) timer.current = setTimeout(() => {void flush().catch(onError);}, 500);

    if (binding) restoreSelection(record, previousAsset);
  }

  function setAllReferences(enabled, token) {
    const record = active.current;
    if (!record || record.token !== token || record.single) return;
    const excluded = enabled ? new Set() : new Set(record.document.groups.flatMap(group => group.items.map(item => item.id)));
    const primary = nextPrimary(record.document, record.excluded);
    record.excluded = excluded;
    if (!saveExcluded(record.id, excluded)) onError(new Error("无法保存图片开关，本次选择仅在当前页面有效。"));
    if (enabled && primary && primary !== record.document.primary) patch(doc => withPrimary(doc, primary), token);
    else refresh(record);
  }

  function toggleReference(id, token) {
    const record = active.current;
    if (!record || record.token !== token) return;
    if (record.single) {
      // Native Switch toggles before notifying us. Publish the authoritative
      // selection even when a tap on the only active item leaves it unchanged.
      if (id === record.document.primary) {
        const previous = record.promptLocked && referenceAsset(record.document, nextPrimary(record.document, record.excluded));
        record.excluded = singleExclusions(record.document, id);
        refresh(record);
        if (record.promptLocked) restoreSelection(record, previous);
      } else patch(doc => withPrimary(doc, id), token);
      return;
    }
    // A shared photo may have become primary while the server still holds a
    // disabled placeholder. Re-enabling a photo must not displace it.
    const currentPrimary = nextPrimary(record.document, record.excluded);
    const excluded = new Set(record.excluded);
    if (excluded.has(id)) excluded.delete(id);
    else excluded.add(id);
    record.excluded = excluded;
    if (!saveExcluded(record.id, excluded)) onError(new Error("无法保存图片开关，本次选择仅在当前页面有效。"));
    const primary = currentPrimary && !excluded.has(currentPrimary)
      ? currentPrimary : nextPrimary(record.document, excluded);
    if (primary && primary !== record.document.primary) patch(doc => withPrimary(doc, primary), token);
    else refresh(record);
  }

  function start(record) {
    clearTimeout(timer.current);
    active.current = record ? {...record, token: Symbol(), dirty: false, mediaUpdates: new Set(), railPosition: {},
      promptLocked: readPromptLock(record.id),
      bindings: createPromptBindings(parent => withRequestTimeout(signal =>
        api(projectPath(record.id) + "/prompt-bindings", {signal, cache: "no-store"}),
        12000, "读取图片的提示词绑定超时。", parent), onError),
      single: singleImage, excluded: singleImage ? singleExclusions(record.document) : readExcluded(record.id, record.document),
      assets: new Map(record.assets.map((asset) => [asset.id, asset]))} : null;
    setView(active.current);
    setSaveState(record ? "已保存" : "");
  }

  function addAssets(project, assets) {
    const record = active.current;
    if (!record || record.id !== project) return false;
    record.assets = new Map([...record.assets, ...assets.map((asset) => [asset.id, asset])]);
    refresh(record);
    return true;
  }

  async function updateMedia(token, update) {
    const record = active.current;
    if (!record || record.token !== token) return;
    const pending = update(record);
    record.mediaUpdates.add(pending);
    try {
      return await pending;
    } finally {
      record.mediaUpdates.delete(pending);
    }
  }

  async function finish() {
    const record = active.current;
    if (!record) return;
    do {
      await Promise.allSettled(record.mediaUpdates);
      const pending = record.bindings.pending();
      if (pending) await pending;
      if (active.current !== record) return;
      await flush();
    } while (active.current === record && (record.mediaUpdates.size || record.dirty || record.saving || record.bindings.pending()));
  }

  async function importSharedPhoto(project, batch, index, file, signal) {
    const getProject = () => withRequestTimeout(
      (request) => api(projectPath(project), {signal: request}), 15000, "读取项目超时。", signal);
    const submit = (revision) => uploadAndroidShare(project, batch, index, file, revision, signal);
    const record = active.current;
    if (record?.id === project) await flush();
    if (record?.id !== project || active.current !== record) {
      const saved = await getProject();
      await submit(saved.revision);
      return;
    }

    record.saving = (async () => {
      let result;
      try {
        result = await submit(record.revision);
      } catch (error) {
        if (error.status !== 409 || record.dirty) throw error;
        // The upload may have committed before the connection dropped.
        const saved = await getProject();
        if (record.dirty || active.current !== record) throw error;
        record.document = saved.document;
        record.revision = saved.revision;
        addAssets(project, saved.assets);
        result = await submit(record.revision);
      }
      record.revision = result.revision;
      if (result.asset) addAssets(project, [result.asset]);
      if (result.group && !record.document.groups.some((group) => group.id === result.group.id)) {
        const next = {...record.document, groups: [...record.document.groups, result.group],
          primary: record.document.primary ?? result.group.items[0].id};
        if (record.single) {
          const id = result.group.items.at(-1).id;
          patch(() => withPrimary(next, id), record.token);
        } else record.document = next;
      }
      refresh(record);
    })().finally(() => {record.saving = null;});
    try {
      await record.saving;
    } finally {
      if (record === active.current && record.dirty) void flush().catch(onError);
    }
  }

  useEffect(() => {
    function confirm(event) {
      if (active.current?.dirty || active.current?.saving || (desktop && active.current?.mediaUpdates.size)) event.preventDefault();
    }
    window.addEventListener("beforeunload", confirm);
    return () => {clearTimeout(timer.current); window.removeEventListener("beforeunload", confirm);};
  }, []);

  return {view, active, flush, finish, patch, start, addAssets, updateMedia, importSharedPhoto, toggleReference, setAllReferences,
    togglePromptLock, reloadBindings};
}

function Studio({signedIn, connected, visible: pageVisible, retry, onLogout, service, prepareStop, settings, openSettings, onRetry, openLogin, restored}) {
  const [mode, setMode] = useState("project");
  const [tabOrder, setTabOrder] = useState(readTabOrder);
  const [libraryRemoval, setLibraryRemoval] = useState(null);
  // The Android release uses the output timeline. Preserve the classic
  // overview and its layout switch for the separate desktop workspace.
  const [timeline, setTimeline] = useState(() => !desktop || readAlbum("history").timeline === true);
  const [detailMotion, setDetailMotion] = useState(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [albumOpen, setAlbumOpen] = useState(false);
  const [swipe, setSwipe] = useState(null);
  const tabPositions = useRef({project: 0, gallery: 0, projectGallery: 0, cloud: 0});
  const cloudDrive = useRef(null);
  const [resourceSource, setResourceSource] = useState("cloud");
  const [projects, setProjects] = useState([]);
  const [projectNames, renameProject] = useProjectNames();
  const [saveState, setSaveState] = useState("");
  const [board, setBoard] = useState(() => generationBoard([]));
  const [queueState, setQueueState] = useState(null);
  const changingQueue = useRef(false);
  const [galleryJobs, setGalleryJobs] = useState(null);
  const [libraryRevision, setLibraryRevision] = useState(null);
  const [galleryRevision, setGalleryRevision] = useState(null);
  const [projectsRevision, setProjectsRevision] = useState(null);
  const indexRef = useRef(null);
  const liveSlots = useMemo(() => new Map(galleryJobs?.map(job => [job.id, job])), [galleryJobs]);
  const [submissions, setSubmissions] = useState(readSubmissions);
  const [preview, setPreview] = useState(null);
  const [removedPhoto, setRemovedPhoto] = useState(null);
  const [edit, setEdit] = useState(null);
  const [openingProject, setOpeningProject] = useState(false);
  const [branchSupport, setBranchSupport] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const homePage = useRef(null);
  const branchOrigin = useRef(0);
  const [review, setReview] = useState(null);
  const [restoring, setRestoring] = useState(false);
  const [galleryProject, setGalleryProject] = useState(() => readAlbum("history").project || null);
  useEffect(() => {
    rememberAlbum("history", {timeline, project: galleryProject});
  }, [timeline, galleryProject]);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopTarget, setStopTarget] = useState(null);
  const projectDialog = useRef(null);
  const parameters = useRef(null);
  const dismissParameters = useDialogLightDismiss(parameters);
  const resultsFirst = desktop || themeFor(settings.theme).layout === "results";
  const dismissNewProject = useDialogLightDismiss(projectDialog);
  const projectPicker = useRef(null);
  const appHeader = useRef(null);
  useLayoutEffect(() => iconHints(appHeader.current), []);
  const projectsLoaded = useRef(false);
  const switchRevision = useRef(0);
  const jobRevision = useRef(0);
  const reviewRevision = useRef(0);
  const reviewScroll = useRef(0);
  const reviewBack = useRef(null);
  const galleryScroll = useRef(new Map());
  const galleryCache = useRef(null);
  const pendingScroll = useRef(null);
  const workspaceBody = useRef(null);
  const boardRead = useRef(null);
  // Toggling HTML inert on an entire retained album invalidates inherited
  // styles for every descendant. Off-screen touch pages already have no
  // hit area. Enable native focus exclusion before keyboard traversal.
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  useEffect(() => {
    function keyboard(event) {
      if (event.key === "Tab" && !keyboardNavigation) flushSync(() => setKeyboardNavigation(true));
    }
    function pointer(event) {
      if (keyboardNavigation && event.pointerType === "touch") setKeyboardNavigation(false);
    }
    document.addEventListener("keydown", keyboard, true);
    document.addEventListener("pointerdown", pointer, true);
    return () => {
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("pointerdown", pointer, true);
    };
  }, [keyboardNavigation]);
  const suspendedEditor = useRef(null);
  const shareWrites = useRef(0);
  const workspaceRunning = signedIn && ["running", "legacy"].includes(service.status?.state);
  useContentEdge(workspaceRunning);
  const online = workspaceRunning && connected === true;
  const refreshService = service.refresh;
  const report = (issue) => {
    if (issue.status === 401) onLogout();
    else {
      if (issue.status === 503) void refreshService();
      setError(issue.message);
    }
  };
  const work = useDraft(report, setSaveState, online, resultsFirst && settings.singleImage);
  const projectId = work.view?.id;
  const draftToken = work.view?.token;
  const patchDraft = (update) => work.patch(update, draftToken);
  const branching = Boolean(work.view?.branchEditing && work.view.document.branch?.enabled);
  const canOpenBranches = online && branching && mode === "project" && !review && !preview &&
    !edit && !openingProject && !branchOpen && !restoring && !busy;
  function openBranches() {
    if (!canOpenBranches || document.querySelector("dialog[open]")) return;
    branchOrigin.current = window.scrollY;
    setSwipe(null);
    setDetailMotion(null);
    setBranchOpen(true);
  }
  useEffect(() => {
    if (canOpenBranches && homePage.current) return homePinch(homePage.current, openBranches);
  }, [canOpenBranches, draftToken]);
  function closeBranches(changed) {
    setBranchOpen(false);
    const top = changed ? 0 : branchOrigin.current;
    requestAnimationFrame(() => {
      if (work.active.current?.token !== draftToken) return;
      window.scrollTo({top, behavior:"instant"});
      if (changed && homePage.current) {
        for (const pane of homePage.current.querySelectorAll("[data-touch-home] > :is(.studio-center,.prompt-panel)"))
          pane.scrollTop = 0;
      }
    });
  }

  async function installBranch(next, assets) {
    const record = work.active.current;
    if (!record || record.token !== draftToken || !record.document.branch?.enabled)
      throw new Error("当前项目已切换，请重新打开分支图。");
    await work.finish();
    if (record !== work.active.current || record.document !== work.view.document)
      throw new Error("草稿已变化，请重新选择。");
    record.bindings.cancel();
    work.addAssets(record.id, assets);
    // A chosen historical snapshot owns the prompt switches, including in
    // single-image mode. Do not replay the automatic per-image binding here.
    clearPromptHistory(record.id);
    record.railPosition = {};
    record.excluded = record.single ? singleExclusions(next) : new Set();
    saveExcluded(record.id, new Set());
    work.patch(() => next, draftToken, true);
    await work.flush();
  }

  useEffect(() => {
    if (["error", "cancelled"].includes(board.latest?.state) && !board.latest.outputs?.length &&
        work.active.current?.bindings.invalidate(board.latest.id)) {
      work.reloadBindings(projectId);
    }
  }, [board.latest?.id, board.latest?.state]);

  useLayoutEffect(() => {
    if (pendingScroll.current === null) return;
    window.scrollTo({top: pendingScroll.current, left: 0, behavior: "instant"});
    pendingScroll.current = null;
  }, [mode, galleryProject, timeline, review, swipe]);

  function navigate(next, direction = null, originScroll) {
    if (restoring) return;
    if (next === mode) {
      if (review) closeReview();
      return;
    }
    reviewRevision.current += 1;
    tabPositions.current[mode] = review ? reviewScroll.current : originScroll ?? window.scrollY;
    pendingScroll.current = tabPositions.current[next];
    const forward = tabOrder.indexOf(next) > tabOrder.indexOf(mode);
    setSwipe(direction === "settled" ? null : {direction: direction ?? (forward ? "next" : "previous")});
    setDetailMotion(null);
    setMode(next);
    setReview(null);
  }
  const swipeTab = useWorkspaceSwipe(mode, navigate,
    !workspaceRunning || Boolean(branchOpen || review || preview || edit || libraryOpen || openingProject || restoring),
    tabPositions, tabOrder);
  const switchTab = desktop ? next => navigate(next, "settled") : swipeTab;
  useWorkspaceBack(() => {
    if (!workspaceRunning) return false;
    reviewRevision.current += 1;
    if (review) {
      if (!restoring) reviewBack.current?.();
      return true;
    }
    if (mode === "project") return false;
    if (mode === "cloud" && cloudDrive.current?.back()) return true;
    switchTab("project");
    return true;
  });

  useLayoutEffect(() => {
    prepareStop.current = async () => {
      if (shareWrites.current || work.active.current?.mediaUpdates.size) {
        throw new Error("有照片正在上传，请等待导入完成后再停止。");
      }
      if (edit || creating || busy || openingProject || restoring) {
        throw new Error("请先完成当前工作台操作，再停止服务。");
      }
      if (/\bLocalAIAndroid\//.test(navigator.userAgent)) {
        const {batches} = await withRequestTimeout((signal) => api("/_android/share", {signal, cache: "no-store"}),
          8000, "无法确认相册导入状态，请稍后重试。");
        if (batches.length) throw new Error("手机上还有照片等待导入。请先完成导入，再停止服务。");
      }
      try {
        await work.finish();
      } catch (issue) {
        report(issue);
        throw new Error(issue.status === 409 ? "当前项目的修改有冲突。请先在工作台处理冲突，再停止服务。" :
          "当前项目的修改尚未保存，请处理保存提示后再停止服务。");
      }
    };
  });

  useLayoutEffect(() => {
    if (workspaceRunning) {
      const editor = suspendedEditor.current;
      if (editor?.isConnected && !editor.open) editor.showModal();
      suspendedEditor.current = null;
      return;
    }
    galleryCache.current = null;
    setResourceSource("cloud");
    tabPositions.current = {project: 0, gallery: 0, projectGallery: 0, cloud: 0};
    setGalleryJobs(null);
    indexRef.current = null;
    setLibraryRevision(null);
    setGalleryRevision(null);
    setProjectsRevision(null);
    setQueueState(null);
    galleryScroll.current.clear();
    for (const dialog of workspaceBody.current.querySelectorAll("dialog[open]")) {
      if (dialog.classList.contains("lai-editor")) suspendedEditor.current = dialog;
      dialog.close();
    }
    setPreview(null);
    setLibraryOpen(false);
    setAlbumOpen(false);
    setBranchOpen(false);
  }, [workspaceRunning]);

  const returnToImage = usePreviewPage(review?.nativeSession, "snapshotReady",
    () => reviewBack.current?.(), finishReview);
  function closeReview() {
    if (returnToImage.current && review.returnPreview?.items === review.parentPreview?.items) {
      returnToImage.current();
    } else finishReview();
  }
  function finishReview() {
    reviewRevision.current += 1;
    pendingScroll.current = reviewScroll.current;
    // Native filmstrip navigation updates the dialog itself. Preserve the
    // original React index to avoid sending another open command on return.
    if (review?.returnPreview) setPreview(review.returnPreview.items === review.parentPreview?.items
      ? review.parentPreview : review.returnPreview);
    setReview(null);
    // The map animates back in its own surface. Clear the Home animation
    // between visits so the next detail transition actually restarts.
    setDetailMotion(review?.parentPreview || review?.fromBranch ? null : "previous");
  }

  function toggleGalleryLayout(target) {
    reviewRevision.current += 1;
    const active = target ?? galleryProject ?? projectId;
    const view = active || "timeline";
    galleryScroll.current.set(timeline ? view : "list", window.scrollY);
    pendingScroll.current = galleryScroll.current.get(timeline ? "list" : view) ?? 0;
    setSwipe(null);
    setDetailMotion(null);
    setTimeline(!timeline);
    if (!timeline) setGalleryProject(active);
  }

  function selectGalleryProject(next) {
    if (next === galleryProject) return;
    reviewRevision.current += 1;
    if (timeline) {
      galleryScroll.current.set(galleryProject ?? projectId ?? "timeline", window.scrollY);
      pendingScroll.current = galleryScroll.current.get(next) ?? 0;
    }
    setGalleryProject(next);
  }

  async function open(project, {skipCurrentSave = false} = {}) {
    const revision = ++switchRevision.current;
    if (!skipCurrentSave && work.active.current?.id === project) {
      setOpeningProject(false);
      return;
    }
    reviewRevision.current += 1;
    setOpeningProject(true);
    setBranchOpen(false);
    setPreview(null);
    setEdit(null);
    setLibraryOpen(false);
    setAlbumOpen(false);
    setSwipe(null);
    try {
      if (!skipCurrentSave) await work.finish();
      if (revision !== switchRevision.current) return;
      const record = await withRequestTimeout((signal) => api(projectPath(project), {signal}), 15000, "读取项目超时。");
      if (revision !== switchRevision.current) return;
      if (record.id !== project) throw new Error("服务器返回了另一个项目，请重试。");
      jobRevision.current += 1;
      setBoard(generationBoard([]));
      setError("");
      tabPositions.current.project = 0;
      work.start(record);
      setReview(null);
      setDetailMotion(null);
      localStorage.setItem(projectKey, project);
    } catch (issue) {
      if (revision === switchRevision.current) throw issue;
    } finally {
      if (revision === switchRevision.current) setOpeningProject(false);
    }
  }

  useEffect(() => {
    if (restored) {
      galleryCache.current = null;
      indexRef.current = null;
      setRemovedPhoto(null);
      setLibraryRemoval(null);
      projectsLoaded.current = false;
    }
  }, [restored]);

  useEffect(() => {
    if (!workspaceRunning) projectsLoaded.current = false;
    if (!online || (projectsLoaded.current && (!projectsRevision || projectsRevision === projectsLoaded.current))) return;
    let mounted = true;
    const lifetime = new AbortController();
    api("/api/projects", {signal: lifetime.signal}).then(async ({projects, projectsRevision: received, branchEditing}) => {
      if (!mounted) return;
      setBranchSupport(branchEditing === true);
      projectsLoaded.current = received ?? projectsRevision ?? true;
      setProjects(projects);
      const id = localStorage.getItem(projectKey);
      if (projects.length && !work.active.current) await open(projects.some((project) => project.id === id) ? id : projects[0].id);
    }).catch((issue) => {
      if (mounted) {
        projectsLoaded.current = false;
        report(issue);
      }
    });
    return () => {mounted = false; lifetime.abort();};
  }, [workspaceRunning, online, retry, restored, projectsRevision]);

  useEffect(() => {
    const record = work.active.current;
    if (online && record?.dirty && record.unconfirmed !== record.document) void work.flush().catch(report);
  }, [online]);

  // Only suspend reads. Draft saving, uploads and server-side jobs keep running.
  const monitorHost = online && pageVisible && !preview && !edit;
  const branchSlots = useMemo(() => branchOpen ? pendingBranchSlots(board,queueState?.queuePaused,projectId) : null,
    [branchOpen,board,queueState?.queuePaused,projectId]);
  const hasPendingJob = Boolean(board.active || board.queued.length);
  const galleryVisible = monitorHost && (mode === "gallery" || mode === "projectGallery") && !review && !libraryOpen;
  // New hosts publish changed cards separately. The step poll needs no image lists.
  const galleryView = libraryOpen || mode === "gallery" ? "album" : mode === "projectGallery" ? (galleryRevision ? "album" : "project") : desktop ? "album" : "";
  const albumJobs = libraryRevision ? null : galleryJobs;
  const albumActive = libraryRevision ? null : board.active;
  const albumLive = useMemo(() => ({enabled: galleryVisible && mode === "gallery",
    jobs: albumJobs, active: albumActive, projectId, removed: libraryRemoval, revision: libraryRevision, indexRef}),
    [galleryVisible, mode, albumJobs, albumActive, projectId, libraryRemoval, libraryRevision]);
  const monitorJobs = (monitorHost || (online && pageVisible && preview?.draftToken && hasPendingJob))
    && !review && (mode === "project" || (galleryJobs == null && hasPendingJob));
  // Another device can submit before this project has any live slots.
  const pollDelay = branchOpen ? 1200 : galleryVisible || libraryOpen ? 3500 :
    board.active || (hasPendingJob && !queueState?.queuePaused) ? 1200 : desktop ? 3000 : 6000;
  // Recheck alignment as soon as the existing autosave commits, even while
  // paused. Do not schedule requests for individual keystrokes.
  const queueRevision = board.queued.length ? work.view?.revision : null;
  useEffect(() => {
    if (!projectId || !monitorJobs) return;
    const lifetime = new AbortController();
    let waiting;
    async function poll() {
      const revision = jobRevision.current;
      try {
        const {jobs, queuePaused, queuedCount, queueUpdating} = await withRequestTimeout((signal) => api(projectPath(projectId) + "/jobs?board=1", {signal, cache: "no-store"}),
          12000, "等待任务进度超时。", lifetime.signal);
        await afterWorkspaceSwipe(lifetime.signal);
        if (!lifetime.signal.aborted && revision === jobRevision.current && work.active.current?.id === projectId) {
          boardRead.current = {projectId, time: performance.now(), revision, queueRevision};
          if (!changingQueue.current) setQueueState(previous => {
            if (typeof queuePaused !== "boolean") return null;
            return previous?.queuePaused === queuePaused && previous.queuedCount === queuedCount &&
              previous.queueUpdating === queueUpdating ? previous : {queuePaused, queuedCount, queueUpdating};
          });
          setBoard(previous => {
            const next = generationBoard(jobs, previous);
            const queued = JSON.stringify(previous.queued) === JSON.stringify(next.queued) ? previous.queued : next.queued;
            if (queued === previous.queued && JSON.stringify(previous.active) === JSON.stringify(next.active)
                && JSON.stringify(previous.latest) === JSON.stringify(next.latest)) return previous;
            return {...next, queued};
          });
        }
      } catch (issue) {
        if (lifetime.signal.aborted) return;
        if (issue.status === 401) onLogout();
        if (issue.status === 503) void refreshService();
      }
      if (!lifetime.signal.aborted) waiting = setTimeout(poll, pollDelay);
    }
    const previous = boardRead.current;
    if (!branchOpen && previous?.projectId === projectId && previous.revision === jobRevision.current &&
        (queueRevision == null || previous.queueRevision === queueRevision)) {
      waiting = setTimeout(poll, Math.max(120, Math.min(pollDelay, 1200) - (performance.now() - previous.time)));
    } else void poll();
    return () => {lifetime.abort(); clearTimeout(waiting);};
  }, [projectId, monitorJobs, pollDelay, queueRevision, branchOpen, onLogout, refreshService]);

  const readOnlyAssets = useMemo(() => review ? new Map(review.assets.map((item) => [item.id, item])) : null, [review]);

  async function create(event) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const name = values.get("name");
    const branchMode = values.get("branchMode");
    setCreating(true);
    try {
      await work.flush();
      const project = await api("/api/projects", {method: "POST", body: {name}});
      setProjects((previous) => [project, ...previous]);
      await open(project.id);
      projectDialog.current.close();
      if (branchMode === "branch" && work.active.current?.id === project.id &&
          work.active.current.branchEditing) {
        work.patch(doc => setBranchMode(doc, branchMode));
        await work.flush();
      }
    } catch (issue) {
      report(issue);
    } finally {
      setCreating(false);
    }
  }

  function appendImages(images) {
    patchDraft(doc => {
      const next = appendReferences(doc, images);
      return work.active.current?.single ? withPrimary(next, next.groups.at(-1).items.at(-1).id) : next;
    });
  }

  async function uploadFiles(picked) {
    if (service.stopping()) {
      setError("工作台正在准备停止，请启动后重新选择照片。");
      return;
    }
    setError("");
    try {
      await work.updateMedia(draftToken, async ({id}) => {
        const {assets, error} = await uploadReference(id, picked);
        if (assets.length && work.addAssets(id, assets)) appendImages(assets);
        if (error) throw error;
      });
    } catch (issue) {
      report(issue);
    }
  }

  async function importSharedPhoto(...args) {
    if (service.stopping()) throw new Error("工作台正在准备停止，照片将保留在手机的导入暂存中。");
    shareWrites.current += 1;
    try {
      await work.importSharedPhoto(...args);
    } finally {
      shareWrites.current -= 1;
    }
  }

  async function addLibraryItems(items, onProgress, shouldStop) {
    if (service.stopping() || !draftToken || work.active.current?.token !== draftToken) {
      throw new Error("工作台或项目已切换，请重新选择图片。");
    }
    return work.updateMedia(draftToken, async record => {
      const {id} = record;
      await work.flush();
      // Commit large cloud selections in order, without waiting for every
      // JPEG in the album to finish processing before saving the first ones.
      const assets = [];
      let added = 0, error = null;
      async function commitImages() {
        if (!assets.length) return;
        if (record !== work.active.current || !work.addAssets(id, assets)) throw new Error("项目已切换，请重新选择图片。");
        appendImages(assets);
        added += assets.length;
        assets.length = 0;
        try { await work.flush(); }
        catch (issue) { error = "已加入草稿，尚未同步。" + issue.message; }
      }
      for (const item of items) {
        if (shouldStop?.()) { error = "已停止添加。"; break; }
        if (record !== work.active.current) throw new Error("项目已切换，请重新选择图片。");
        try {
          // Existing inputs in this project can be referenced directly.
          const existing = item.kind === "input" && item.project === id && record.assets.get(item.assetId);
          let asset = existing;
          if (item.kind === "phone") {
            // Send just this selected original through the regular upload flow.
            const file = await withRequestTimeout(signal => phoneOriginal(item, signal),
              30000, "读取手机照片超时，请重试。");
            if (record !== work.active.current) throw new Error("项目已切换，请重新选择图片。");
            asset = (await uploadReference(id, [file])).assets[0];
          } else if (!asset) {
            asset = (item.kind === "cloud"
              ? await importCloudImage(record, item) : await importLibraryImage(id, item)).asset;
          }
          if (!asset?.id) throw new Error("没有收到有效的参考图。");
          assets.push(asset);
          onProgress(added + assets.length);
        } catch (issue) {
          error = issue.message;
          break;
        }
        if ((item.kind === "cloud" || item.kind === "phone") && assets.length >= 8) {
          await commitImages();
          if (error) break;
        }
      }
      await commitImages();
      return {added, error};
    });
  }

  async function saveEditor({image, mask}) {
    await work.updateMedia(draftToken, async (record) => {
      const asset = record.assets.get(edit.item.assetId);
      let imageAsset = asset;
      let maskId = edit.item.maskId;
      const existing = asset.name.replace(/\.[^.]+$/, "");
      if (image) {
        const response = await uploadReference(record.id, [new File([image], existing + "-编辑.png", {type: "image/png"})],
          "image", asset.id);
        imageAsset = response.assets[0];
        work.addAssets(record.id, response.assets);
      }
      if (mask) {
        const response = await uploadReference(record.id, [new File([mask], existing + "-蒙版.png", {type: "image/png"})], "mask");
        maskId = response.assets[0].id;
        work.addAssets(record.id, response.assets);
      }
      const doc = record.document;
      const source = doc.groups.flatMap(group => group.items).find(item => item.id === edit.item.id);
      if (record !== work.active.current || !source || source.assetId !== asset.id || source.maskId !== edit.item.maskId) {
        throw new Error("参考图已变化，请重新打开编辑器。");
      }
      // Masks are independent assets. Keep the immutable source pixels when
      // only a mask changed, and address both variants by their reference IDs.
      const primary = record.single || source.id === doc.primary;
      const copy = {...source, id: uid(), assetId: imageAsset.id, maskId,
        maskMode: !source.maskId && maskId && !primary ? "keep" : source.maskMode};
      const groups = doc.groups.map(group => {
        const at = group.items.indexOf(source);
        return at < 0 ? group : {...group, items: [...group.items.slice(0, at + 1), copy, ...group.items.slice(at + 1)]};
      });
      const next = {...doc, groups, primary: primary ? copy.id : doc.primary};
      // Move participation to the variant without doubling the input count.
      // A disabled multi-mode reference and its copy both remain disabled.
      const multi = record.single ? readExcluded(record.id, doc) : new Set(record.excluded);
      if (multi.has(source.id)) multi.add(copy.id);
      multi.add(source.id);
      if (!saveExcluded(record.id, multi)) report(new Error("未能保存图片开关，请在重新打开项目时核对。"));
      if (!record.single) record.excluded = multi;
      patchDraft(() => primary && source.id !== doc.primary ? withPrimary({...doc, groups}, copy.id) : next);
      setPreview(old => {
        if (!old || old.draftToken !== draftToken) return old;
        const i = old.items.findIndex(item => item.referenceId === source.id);
        if (i < 0) return old;
        const added = {...imageAsset, referenceId: copy.id};
        return {...old, index: i + 1, items: [...old.items.slice(0, i + 1), added, ...old.items.slice(i + 1)]};
      });
      edit.onSaved?.(copy.id);
      setEdit((current) => current === edit ? null : current);
      // Once inserted, retries must only flush the draft, never create a second copy.
      await work.flush().catch(report);
    });
  }

  const job = board.active ?? board.latest;
  const pending = board.active ?? board.queued[0];
  const submitted = pending && submissions[pending.id];
  const draftChanged = Boolean(pending && (!submitted || submitted.revision !== work.view?.revision
    || (submitted.selection ?? "") !== selectionKey(work.view?.excluded)
    || work.active.current?.dirty || saveState === "保存中"));

  function showJob(project, updated) {
    if (work.active.current?.id !== project) return;
    jobRevision.current += 1;
    setBoard((previous) => updateBoard(previous, updated));
  }

  function requestStop(job) {
    if (!job || busy || !projectId || stopTarget) return;
    setStopTarget({project: projectId, id: job.id, state: job.state, name: job.progress?.queueName ?? submissions[job.id]?.name,
      position: board.queued.findIndex(entry => entry.id === job.id) + 1});
  }

  // A queued job may start while the confirmation is open. Never reuse a
  // confirmation for a different state, project, or occupant of a queue slot.
  const canStopTarget = stopTarget && stopTarget.project === projectId && !busy &&
    (stopTarget.state === "queued" ? board.queued[stopTarget.position - 1]?.id === stopTarget.id :
      board.active?.id === stopTarget.id && board.active.state === "running");

  async function stopJob({id}) {
    if (!canStopTarget || id !== stopTarget.id) return;
    setBusy(true);
    setError("");
    jobRevision.current += 1;
    try {
      const updated = await api(`${projectPath(projectId)}/jobs/${id}/stop`, {method: "POST"});
      showJob(projectId, updated);
    } catch (issue) {
      report(issue);
    } finally {
      setBusy(false);
    }
  }

  async function generate() {
    const record = work.active.current;
    if (!record || busy || record.document.settings.model === "qwen-base") return;
    const invalid = document.querySelector("#parameters [aria-invalid=true]");
    if (invalid) {
      if (preview || albumOpen) {setError("请返回参数面板，修正无效参数后再生成。"); return;}
      if (parameters.current && !parameters.current.open) parameters.current.showModal();
      invalid.focus();
      return;
    }
    setBusy(true);
    setError("");
    jobRevision.current += 1;
    try {
      const endpoint = projectPath(record.id) + "/jobs";
      do {
        const pending = record.bindings.pending();
        if (pending) await pending;
        if (record !== work.active.current) return;
        await work.flush();
      } while (record === work.active.current && record.bindings.pending());
      if (record !== work.active.current) return;
      const singleImage = record.single;
      const snapshot = submissionDocument(forGeneration(record.document, record.excluded, singleImage), settings.randomSeed);
      if (!snapshot.primary) throw new Error("请先启用至少一张参考图。");
      if (snapshot.settings.model === "qwen-base") return;
      const revision = settings.randomSeed ? null : record.revision;
      const selection = selectionKey(record.excluded);
      const updated = await api(endpoint, {method: "POST", body: {document: snapshot, singleImage}});
      record.bindings.accept(updated, snapshot, singleImage);
      const paging = document.documentElement.hasAttribute("data-paging");
      await afterWorkspaceSwipe();
      setSubmissions((previous) => saveSubmission(previous, updated, snapshot, revision, selection));
      showJob(record.id, updated);
      if (!paging && !preview && !albumOpen) {
        requestAnimationFrame(() => {
          const status = document.querySelector('[data-workspace-page="project"]:not([hidden]) .studio-layout:not(.review) .task-status');
          if (record === work.active.current && status?.offsetHeight && !document.querySelector("dialog[open]")) {
            status.scrollIntoView({behavior: "smooth", block: "nearest"});
          }
        });
      }
    } catch (issue) {
      report(issue);
    } finally {
      setBusy(false);
    }
  }

  async function openReview(project, id, type = "version", returnPreview = null, signal, nativeSession, fromBranch) {
    const revision = ++reviewRevision.current;
    const load = kind => withRequestTimeout(child => api(projectPath(project) +
      (kind === "queue" ? `/jobs/${id}/review` : `/versions/${id}`), {signal: child}),
      15000, "读取生成参数超时。", signal);
    try {
      let snapshot;
      try { snapshot = await load(type); }
      catch (issue) {
        // A partial output already has a job snapshot before it gets a saved version.
        if ((!returnPreview && !fromBranch) || issue.status !== 404 || signal?.aborted) throw issue;
        type = "queue";
        snapshot = await load(type);
      }
      if ((returnPreview || fromBranch) && type === "queue" && !signal?.aborted &&
          (snapshot.state === "complete" || snapshot.state === "cancelled" && snapshot.outputs.length)) {
        // The worker may have published the version while the image was open.
        snapshot = await load("version");
        type = "version";
      }
      await afterWorkspaceSwipe(signal);
      if (revision !== reviewRevision.current || signal?.aborted) return;
      reviewScroll.current = window.scrollY;
      pendingScroll.current = 0;
      setSwipe(null);
      setDetailMotion(returnPreview ? null : "next");
      if (returnPreview) setPreview(null);
      setReview({...snapshot, project, type, returnPreview, parentPreview: returnPreview ? preview : null, nativeSession, fromBranch});
    } catch (issue) {
      if (revision === reviewRevision.current && !signal?.aborted) {
        if (fromBranch) throw issue;
        if (returnPreview) window.alert("无法打开生成快照。" + issue.message);
        else report(issue);
      }
    }
  }

  function applyJobEdit(saved) {
    // Job-only edits have no matching project revision. Never make the dock
    // treat the unrelated project draft as an identical submission.
    const {document, id, state, created, progress, outputs, tags, name, queuePosition, inputIds} = saved;
    setSubmissions(previous => saveSubmission(previous, saved, document, null, null));
    work.reloadBindings(review.project);
    showJob(review.project, {id, state, created, progress, outputs, tags, name, queuePosition, inputIds});
    closeReview();
  }

  async function openVersionProject(branch) {
    if (review?.type !== "version" || restoring) return;
    if (review.fromBranch) {
      const source = review.document;
      const inputs = source.groups.flatMap(group => group.items);
      if (inputs.some(i => !readOnlyAssets.has(i.assetId) || (i.maskId && !readOnlyAssets.has(i.maskId))))
        throw new Error("这轮的参考图或蒙版已移除，无法完整恢复。");
      if (work.view.single && inputs.length > 1)
        throw new Error("请先在设置关闭单图模式，再恢复多图快照。");
      await installBranch(replayDocument(work.view.document, source), review.assets);
      reviewRevision.current += 1;
      pendingScroll.current = 0;
      setBranchOpen(false);
      setReview(null);
      setDetailMotion("previous");
      return;
    }
    const {project, id} = review;
    setRestoring(true);
    setError("");
    try {
      await work.finish();
      let target = project;
      if (branch) {
        const copied = await api(projectPath(project) + "/copy", {
          method: "POST", body: {...branch, fromVersion: id},
        });
        target = copied.id;
        galleryCache.current = null;
        setProjects(previous => [copied, ...previous]);
      } else {
        const record = work.active.current?.id === project ? work.active.current :
          await withRequestTimeout(signal => api(projectPath(project), {signal}), 15000, "读取项目超时。");
        await withRequestTimeout(signal => api(`${projectPath(project)}/versions/${id}/restore`, {
          method: "POST", body: {revision: record.revision}, signal}), 15000, "恢复项目超时。");
        clearPromptHistory(project);
        saveExcluded(project, new Set());
      }
      await open(target, {skipCurrentSave: true});
      tabPositions.current[mode] = reviewScroll.current;
      pendingScroll.current = 0;
      setMode("project");
      setSwipe({direction: "previous", dragOffset: 0});
    } finally {
      setRestoring(false);
    }
  }

  async function copyProject(project, displayedName, options) {
    await work.finish();
    const source = projects.find(({id}) => id === project);
    const record = work.active.current;
    const name = displayedName && displayedName !== source?.name ? `${Array.from(displayedName).slice(0, 76).join("")}（副本）` : undefined;
    const copied = await api(`${projectPath(project)}/copy`, {method: "POST", body: {
      name, ...options, revision: record?.id === project ? record.revision : undefined,
    }});
    setProjects((previous) => [copied, ...previous]);
    await open(copied.id);
    window.scrollTo(0, 0);
  }

  async function deleteProject(project) {
    await work.finish();
    await api(projectPath(project), {method: "DELETE"});
    if (galleryProject === project) setGalleryProject(null);
    await refreshAfterDelete(project);
  }

  async function hideProject(project) {
    await work.finish();
    const result = await api(projectPath(project) + "/visibility", {method: "POST", body: {hidden: true}});
    if (!result.hidden) throw new Error("请刷新项目列表后重试。");
    const remaining = projects.filter(entry => entry.id !== project);
    setProjects(remaining);
    if (galleryProject === project) setGalleryProject(null);
    // Discard rendered pages and any in-flight reads rather than leaving
    // hidden cards in a swipe destination until its next refresh.
    galleryCache.current = null;
    indexRef.current = null;
    setLibraryRemoval({project});
    if (work.active.current?.id !== project) return;
    jobRevision.current += 1;
    setBoard(generationBoard([]));
    work.start(null);
    localStorage.removeItem(projectKey);
    if (remaining.length) await open(remaining[0].id, {skipCurrentSave: true});
  }

  async function pauseQueue(paused) {
    if (changingQueue.current || !queueState || busy) return;
    changingQueue.current = true;
    jobRevision.current += 1;
    try {
      const state = await withRequestTimeout(signal => api("/api/queue", {
        method: "PUT", body: {paused}, signal,
      }), 10000, "未确认队列状态，正在重新同步。");
      if (state.queuePaused !== paused) throw new Error("未确认队列状态，正在重新同步。");
      setQueueState(state);
    } finally {
      jobRevision.current += 1;
      changingQueue.current = false;
    }
  }

  async function changeQueue(suffix, method, body, timeoutMessage) {
    if (!projectId || busy) return;
    const record = work.active.current;
    const path = projectPath(projectId) + "/jobs";
    const update = (jobs) => {
      if (work.active.current !== record) return;
      jobRevision.current += 1;
      setBoard(previous => generationBoard(jobs, previous));
    };
    setBusy(true);
    jobRevision.current += 1;
    try {
      const {jobs} = await withRequestTimeout((signal) => api(path + suffix, {method, body, signal}),
        10000, timeoutMessage);
      update(jobs);
    } catch (issue) {
      if (issue.status === 409 || issue.status === 404 || !issue.status) {
        const {jobs} = await withRequestTimeout((signal) => api(path + "?board=1", {signal}), 8000, "刷新队列超时。");
        update(jobs);
      }
      if (issue.status === 401) report(issue);
      throw issue;
    } finally {
      setBusy(false);
    }
  }

  function reorderQueue(before, order) {
    return changeQueue("/reorder?board=1", "POST", {before, order}, "调整队列顺序超时。");
  }

  async function changeQueuePrompts({id, editToken, promptAction, promptRevision}) {
    const record = work.active.current;
    if (!record || busy || !board.queued.some(job => job.id === id && job.editToken === editToken)) return;
    const body = {promptAction, editToken};
    if (promptAction === "align") {
      if (record.revision < promptRevision) throw new Error("项目已在别处更新，请重新打开项目后核对提示词。");
      await work.flush();
      if (work.active.current !== record) return;
      body.revision = record.revision;
    }
    await changeQueue("/" + id + "/review", "PATCH", body, "未能确认提示词操作结果，请核对队列。");
    work.reloadBindings(record.id);
  }

  async function refreshAfterDelete(deletedProject, deletedVersion) {
    setLibraryRemoval({project: deletedProject, version: deletedVersion});
    if (!deletedVersion) {
      clearPromptHistory(deletedProject);
      saveExcluded(deletedProject, new Set());
      savePromptLock(deletedProject, false);
    } else work.reloadBindings(deletedProject);
    galleryCache.current = null;
    try {
      if (deletedVersion) {
        if (work.active.current?.id === deletedProject) {
          jobRevision.current += 1;
          setBoard((current) => current.latest?.id === deletedVersion ? {...current, latest: null} : current);
        }
        return;
      }
      const {projects: remaining} = await api("/api/projects");
      setProjects(remaining);
      renameProject(deletedProject, "");
      if (work.active.current?.id !== deletedProject) return;
      if (remaining.length) await open(remaining[0].id, {skipCurrentSave: true});
      else {
        jobRevision.current += 1;
        setBoard(generationBoard([]));
        work.start(null);
        localStorage.removeItem(projectKey);
      }
    } catch (issue) {
      report(issue);
    }
  }

  const inReview = Boolean(review);
  const setAll = inReview || work.view?.single ? undefined : enabled => work.setAllReferences(enabled, draftToken);
  const visible = inReview ? {document: review.document, assets: readOnlyAssets} : openingProject ? null : work.view;
  const current = visible?.document;
  const currentAssets = visible?.assets;
  const editingHome = !desktop && workspaceRunning && mode === "project" && !inReview && !!current;
  useLayoutEffect(() => {
    if (!editingHome) return;
    const workspace = workspaceBody.current;
    // The status can wrap to a second row. offsetTop includes the optional
    // connection notice and uses the same unzoomed layout units as the editor.
    const measure = () => workspace.style.setProperty("--home-top", workspace.offsetTop + "px");
    const observer = new ResizeObserver(measure);
    observer.observe(appHeader.current);
    const notice = workspace.previousElementSibling;
    if (notice?.matches(".workspace-connection")) observer.observe(notice);
    measure();
    return () => {
      observer.disconnect();
      workspace.style.removeProperty("--home-top");
    };
  }, [editingHome, connected]);
  const referenceOrder = useReferenceOrder({projectId, groups: work.view?.document.groups, assets: work.view?.assets,
    board, enabled: monitorHost && mode === "project" && !inReview && !openingProject,
    revision: libraryRevision, removal: libraryRemoval, removedPhoto});
  const excluded = inReview ? null : work.view?.excluded;
  const single = !inReview && work.view?.single;
  const participating = useMemo(() => forGeneration(current, excluded, single), [current, excluded, single]);
  const comments = useMemo(() => !single && participating?.settings.condition ? referenceComments({
    ...participating, settings: {...participating.settings, includeComments: true},
  }) : null, [participating?.groups, participating?.primary, participating?.settings, single]);
  const primaryItem = participating?.groups.flatMap(({items}) => items).find(({id}) => id === participating.primary);
  const mainAsset = currentAssets?.get(primaryItem?.assetId);
  const editAsset = edit ? work.view?.assets.get(edit.item.assetId) : null;
  const projectName = projectNames[projectId] ?? projects.find(({id}) => id === projectId)?.name;
  const patchSettings = (changes) => patchDraft((record) => ({...record, settings: {...record.settings, ...changes}}));
  const tooMany = participating?.settings.condition && participating.groups.reduce((n, group) => n + group.items.length, 0) > 16;
  const progress = pending?.progress;
  const generation = {onGenerate: generate, onStop: () => requestStop(pending), busy, pendingState: pending?.state,
    queuePaused: queueState?.queuePaused || queueState?.queueUpdating,
    statusText: error || (pending ? (progress?.message || "排队中") +
      (progress?.steps ? ` · ${progress.step}/${progress.steps} 步` : "") +
      (board.queued.length ? ` · 排队 ${board.queued.length}` : "") :
      job?.state === "complete" ? `已生成 ${job.outputs?.length ?? 0} 张` : job?.progress?.message || ""),
    inputHint: tooMany ? "单次最多启用 16 张" : primaryItem ? "" : current?.groups.some(group => group.items.length) ? "请启用参考图" : "请添加参考图",
    changed: draftChanged || settings.randomSeed, modelUnavailable: current?.settings.model === "qwen-base"};
  const parametersPanel = current && !review && <Parameters settings={current.settings} main={mainAsset}
    masked={currentAssets.has(primaryItem?.maskId)} patch={patchSettings}
    generation={generation} onDone={() => closeSheet(parameters.current)}/>;
  const summary = current && [
    generation.modelUnavailable ? "请选择模型" : current.settings.model === "h3" ? "MiniMax H3" : "Qwen 2.1 Turbo",
    current.settings.resolution ? current.settings.resolution + " px" : "主图原尺寸",
    current.settings.count > 1 && current.settings.count + " 张",
  ].filter(Boolean).join(" · ");
  const outputs = (inReview ? review : job)?.outputs;
  const outputItems = useMemo(() => newestOutputs(outputs ?? []), [outputs]);
  const editablePreview = preview?.draftToken && preview.draftToken === draftToken && !inReview && current;
  const deleting = preview?.items[preview.deletingIndex];
  function canDeletePhoto(item) {
    if (preview?.branchProject) {
      return preview.branchProject === projectId && !!item?.branchCard && archivedPhoto(item) &&
        item.url === `${projectPath(projectId)}/versions/${item.previewVersionId}/outputs/${item.index}`;
    }
    return item?.referenceId ? Boolean(editablePreview) : archivedPhoto(item);
  }
  async function removeSavedPhoto(item) {
    await work.finish();
    await recyclePhoto(item);
    jobRevision.current += 1;
    galleryCache.current = null;
    setRemovedPhoto(item);
    const strip = record => record?.outputs?.some(output => output.url === item.url)
      ? {...record, outputs: record.outputs.filter(output => output.url !== item.url)} : record;
    setBoard(board => ({...board, active: strip(board.active), latest: strip(board.latest)}));
    setReview(record => {
      const updated = strip(record);
      const from = updated?.returnPreview;
      if (!from || !from.items.some(other => other.url === item.url)) return updated;
      const items = from.items.filter(other => other.url !== item.url);
      const selected = items.indexOf(from.items[from.index]);
      return {...updated, returnPreview: items.length ? {...from, items,
        index: selected >= 0 ? selected : Math.min(from.index, items.length - 1)} : null};
    });
  }
  async function deletePhoto(index = preview.deletingIndex) {
    const item = preview.items[index];
    if (!item || !canDeletePhoto(item)) throw new Error("图片已变化，请重新打开预览。");
    if (item.referenceId) {
      const record = work.active.current;
      if (record?.token !== draftToken || !record.document.groups.some(group =>
        group.items.some(ref => ref.id === item.referenceId && ref.assetId === item.id))) {
        throw new Error("参考图已变化，请重新打开预览。");
      }
      patchDraft(doc => dropReference(doc, item.referenceId, record.excluded));
      // Keep the normal autosave retry flow if the connection drops.
      void work.flush().catch(report);
    } else {
      await removeSavedPhoto(item);
      // Native swipes don't update the React index. Keep the map's stack face
      // aligned with the same surviving neighbour as the filmstrip.
      if (preview.branchProject) (preview.items[index + 1] ?? preview.items[index - 1])?.revealBranch();
    }
    setPreview(old => {
      if (old?.items[index] !== item) return old;
      let next = 0;
      const items = old.items.filter((other, i) => {
        const keep = item.referenceId ? i !== index : other.url !== item.url;
        if (keep && i < index) next++;
        return keep;
      });
      return items.length ? {...old, items, index: Math.min(next, items.length - 1), deletingIndex: null} : null;
    });
    return true;
  }
  const inputControls = editablePreview ? {
    document: current, assets: currentAssets, excluded, primaryId: participating.primary, patch: patchDraft, generation,
    onToggle: id => work.toggleReference(id, draftToken), onEdit: (item, mode, onSaved) => setEdit({item, mode, onSaved}),
  } : null;
  const layoutAction = timeline ? "切换为项目纵排" : "切换为输出纵排";
  function previewReferences(selection) {
    setPreview({...selection, draftToken: inReview ? null : draftToken,
      items: settings.unified ? [...selection.items, ...outputItems] : selection.items});
  }
  function previewOutputs(selection) {
    if (!settings.unified) {setPreview(selection); return;}
    const inputs = selection.inputs ?? previewInputs(current, currentAssets, inReview ? undefined : referenceOrder.items);
    setPreview({...selection, items: [...inputs, ...selection.items], index: inputs.length + selection.index,
      draftToken: inReview ? null : draftToken});
  }

  // A sampling step should change the progress row only. Event handlers
  // read the latest committed board, but never act on a different draft.
  const actions = useRef(null);
  useLayoutEffect(() => {
    actions.current = {draftToken, patchDraft, previewReferences, uploadFiles, setAll, requestStop, pauseQueue,
      togglePromptLock: () => work.togglePromptLock(draftToken),
      openCloud: () => {cloudDrive.current?.pick(); switchTab("cloud");},
      addLibraryItems, cloudDone: () => {if (mode === "cloud") switchTab("project");},
      reorderQueue, changeQueuePrompts, toggle: id => work.toggleReference(id, draftToken), openJob: id => openReview(projectId, id, "queue")};
  });
  const editor = useMemo(() => {
    const action = name => (...args) => {
      if (actions.current?.draftToken === draftToken) return actions.current[name]?.(...args);
    };
    const patch = action("patchDraft");
    return {patch, prompts: editPrompts(patch), upload: action("uploadFiles"), toggle: action("toggle"),
      togglePromptLock: action("togglePromptLock"),
      preview: action("previewReferences"), setAll: action("setAll"), stop: action("requestStop"),
      pause: action("pauseQueue"), reorder: action("reorderQueue"), promptAction: action("changeQueuePrompts"), open: action("openJob"),
      browse: () => setAlbumOpen(true), library: () => setLibraryOpen(true),
      cloud: action("openCloud"), addCloud: action("addLibraryItems"), cloudDone: action("cloudDone"),
      edit: (item, mode, onSaved) => setEdit({item, mode, onSaved})};
  }, [draftToken]);
  const merged = useMemo(() => current && !inReview
    ? mergedPrompt(participating, current.settings.includeComments ? comments : null) : "",
    [current, inReview, participating, comments]);

  function mediaViewer(viewer, child) {
    if (!workspaceRunning || !viewer || viewer.cloud) return null;
    const suspended = !child && !!review;
    return <TraceDeletion.Provider key={child ? "nested" : "parent"} value={viewer.branchProject ? null : removeSavedPhoto}>
      <AndroidMediaPreview items={viewer.items} index={viewer.index} suspended={suspended} scrollLongText={settings.scrollLongText} animate={settings.imageTransitions} quality={settings.previewQuality}
      onBranch={viewer.branchProject && viewer.branchProject === projectId ? (item, index) => {
        if (viewer.items[index] !== item || !item?.branchCard || viewer.deletingIndex != null) return;
        item.revealBranch();
        setPreview(null);
        viewer.onBranch(item.branchCard);
      } : undefined}
      onSnapshot={!child && !albumOpen && !viewer.branchProject ? (project, version, index, signal, session) => {
        if (suspended) return;
        const live = viewer.items[index]?.running || liveSlots.has(version) || board.active?.id === version;
        return openReview(project, version, live ? "queue" : "version", {...viewer, index}, signal, session);
      } : undefined}
      onTracePruned={(previous, items, index) => setPreview(old => old?.items === previous ? {...old, items, index} : old)}
      controls={suspended ? null : inputControls} referenceGray={settings.referenceGray} filmstrip={settings.filmstrip}
      filmstripLayout={settings.filmstripLayout} compareLayout={settings.compareLayout} longPressCompare={settings.longPressCompare}
      compareHaptics={settings.longPressCompare && settings.compareHaptics ? settings.hapticStrength : 0}
      showPreviewArrows={settings.showPreviewArrows}
      canDelete={canDeletePhoto} deletingIndex={viewer.deletingIndex} onConfirmDelete={deletePhoto}
      onDelete={index => setPreview(old => old?.items[index] && old.deletingIndex == null ? {...old, deletingIndex: index} : old)}
      haptics={settings.filmstrip && settings.filmstripHaptics ? settings.hapticStrength : 0}
      onIndex={(index) => setPreview((old) => old && {...old, index})} onClose={() => {if (!suspended) setPreview(null);}}/>
    </TraceDeletion.Provider>;
  }

  return <>
    <header ref={appHeader} className="app-header" hidden={!!review && workspaceRunning}>
      {desktop && <Brand/>}
      {workspaceRunning ? <WorkspaceTabs mode={mode} order={tabOrder} disabled={restoring}
        onIntent={desktop && online ? id => {
          if (id === "gallery") void indexRef.current?.load(libraryRevision);
        } : undefined}
        onOrder={setTabOrder} onSelect={id => id === "project" && canOpenBranches ? openBranches() : switchTab(id)}/> : !desktop && <strong className="welcome-brand">LocalAI</strong>}
      {workspaceRunning && <div className="header-context">
      <div className="project-switch" data-tab-part="project" hidden={mode !== "project"}>
        <button type="button" className="button project-list-button" data-icon-hint={projectName || "打开项目列表"} aria-label="打开项目列表"
          disabled={!signedIn} data-branch={branching ? "" : undefined}
          onClick={() => projectPicker.current.showModal()}>{branching && !desktop ? <GitFork size={19}/> : <Folder size={19}/>}<Marquee title={projectName}>{projectName || "选择项目"}</Marquee><ChevronDown size={15}/></button>
        {desktop && branching && <button type="button" className="desk-icon" data-icon-hint="" aria-label="打开分支图"
          title="打开分支图" disabled={!canOpenBranches} onClick={openBranches}><GitFork size={19}/></button>}
        <span className="save-state" data-saved={saveState === "已保存"} role="status">{saveState}</span>
      </div>
      {desktop && !inReview && <div className="gallery-layout-switch"
        data-tab-part="projectGallery" hidden={mode !== "projectGallery"}>
        <button type="button" className="button" title={layoutAction} aria-label={layoutAction} onClick={() => toggleGalleryLayout()}>
          {timeline ? <Rows3 size={18}/> : <Columns3 size={18}/>}
          <span>{timeline ? "输出纵排" : "项目纵排"}</span>
        </button>
      </div>}
      {!inReview && <ResourceSource source={resourceSource} visible={mode === "cloud"}
        onSwitch={source => cloudDrive.current?.switchSource(source)}/>}
      </div>}
      {workspaceRunning && <HostStatus enabled={monitorHost && !review} compact={resultsFirst} galleryView={galleryView} onJobs={setGalleryJobs} onLibraryRevision={setLibraryRevision}
        onGalleryRevision={setGalleryRevision} onProjectsRevision={setProjectsRevision}
        {...{retry, onLogout, refreshService}}/>}
      {desktop && workspaceRunning && <DesktopTools/>}
      <button type="button" className="icon-button settings-button" data-icon-hint="" title="设置" aria-label="设置"
        onClick={openSettings}><SettingsIcon size={20}/></button>
    </header>
    {signedIn && !workspaceRunning ? <ServiceWelcome {...{service, onRetry, openSettings}}
      retainedDraft={Boolean(work.active.current?.dirty || work.active.current?.saving || edit)}/> :
      <ConnectionStatus {...{connected, signedIn, onRetry, openSettings}} onLogin={openLogin}/>}
    <div ref={workspaceBody} className="android-workspace" hidden={!workspaceRunning}>
    {desktop && <DesktopSession {...{mode, tabOrder, switchTab, inReview, online, projectId, parameters,
      projectPicker, workspaceRunning, pageVisible}} record={work.active} onError={report}
      onRefresh={() => open(projectId, {skipCurrentSave: true})} onSave={work.finish}
      busy={Boolean(busy || edit || openingProject || restoring)} onUpload={editor.upload}/>}
    {online && <AndroidShare project={openingProject ? null : projectId} importFile={importSharedPhoto} onError={report}
      onImported={(target) => {if (!openingProject && !review && target === work.active.current?.id) navigate("project");}}/>}
    {error && <div className="app-error" role="alert"><span>{error}</span>
      {projectId && error.includes("另一台设备") && <button className="button" onClick={() => {
        if (window.confirm("重新载入会舍弃这台设备尚未保存的修改。")) {
          void open(projectId, {skipCurrentSave: true}).catch(report);
        }
      }}>重新载入</button>}
      <button type="button" className="button" onClick={() => setError("")}>知道了</button>
    </div>}
    <LiveSlots.Provider value={liveSlots}>
    {workspaceRunning && <div hidden={inReview || mode !== "gallery"}
      aria-hidden={inReview || mode !== "gallery"} inert={keyboardNavigation && (inReview || mode !== "gallery")} data-workspace-page="gallery"
      data-workspace-swipe={mode === "gallery" && !inReview && !detailMotion ? swipe?.direction : undefined}>
      <div className="gallery-view-content" key={restored?.archiveId}>
        <MediaLibrary committed={mode === "gallery"} onPreview={setPreview} projectNames={projectNames} projects={projects} removedPhoto={removedPhoto}
          live={albumLive}
          continuous={settings.gallery}/>
      </div>
    </div>}
    {workspaceRunning && <div hidden={inReview || mode !== "projectGallery"}
      aria-hidden={inReview || mode !== "projectGallery"} inert={keyboardNavigation && (inReview || mode !== "projectGallery")} data-workspace-page="projectGallery"
      data-workspace-swipe={mode === "projectGallery" && !inReview && !detailMotion ? swipe?.direction : undefined}
      data-gallery-detail-motion={mode === "projectGallery" && !inReview && detailMotion === "previous" ? "previous" : null}>
      <div className="gallery-view-content" key={restored?.archiveId}>
        <Gallery committed={mode === "projectGallery"} cache={galleryCache} timeline={timeline} selectedProject={galleryProject} onSelectProject={selectGalleryProject} removedPhoto={removedPhoto}
          live={{enabled: galleryVisible && mode === "projectGallery", jobs: galleryJobs, projectId, removed: libraryRemoval, revision: galleryRevision}}
          alignment={settings.taskAlignment} onLayout={desktop ? toggleGalleryLayout : undefined}
          layouts={settings.projectLayouts} onProjectRename={renameProject}
          onPreview={setPreview} onReview={openReview} beforeDelete={work.finish} onDelete={refreshAfterDelete}
          projectNames={projectNames} continuous={settings.gallery}/>
      </div>
    </div>}
    {workspaceRunning && <div hidden={inReview || mode !== "cloud"}
      aria-hidden={inReview || mode !== "cloud"} inert={keyboardNavigation && (inReview || mode !== "cloud")} data-workspace-page="cloud"
      data-workspace-swipe={mode === "cloud" && !inReview && !detailMotion ? swipe?.direction : undefined}>
      <CloudDrive ref={cloudDrive} active={mode === "cloud" && !inReview} online={online && pageVisible}
        source={resourceSource} onSource={setResourceSource} visible={pageVisible}
        draftToken={draftToken} projectName={projectName || "当前项目"} settings={settings}
        preview={preview?.cloud ? preview : null} onPreview={setPreview} onSelect={editor.addCloud} onDone={editor.cloudDone}/>
    </div>}
    <div ref={homePage} hidden={mode !== "project" && !inReview} aria-hidden={mode !== "project" && !inReview} inert={keyboardNavigation && mode !== "project" && !inReview}
      data-workspace-page={inReview ? undefined : "project"} data-android-back-target={inReview ? "" : undefined}
      data-workspace-swipe={mode === "project" && !inReview && !detailMotion ? swipe?.direction : undefined}
      data-gallery-detail-motion={detailMotion}>
    {review && <Snapshot key={review.id} {...{review, settings, mainAsset, primaryItem}} assets={currentAssets}
      project={projectNames[review.project] ?? review.projectName} active={monitorHost} back={reviewBack}
      onClose={closeReview} onApplied={applyJobEdit} onRestore={() => openVersionProject()} onBranch={openVersionProject}
      onPreview={previewReferences} onRefresh={snapshot => setReview(previous => {
        if (previous?.id !== snapshot.id || previous.project !== review.project) return previous;
        if (previous.fromBranch && (snapshot.state === "complete" ||
            (snapshot.state === "cancelled" && snapshot.outputs?.length))) {
          return {...previous, ...snapshot, type:"version", editToken:null};
        }
        return {...previous, ...snapshot};
      })}
      progressPanel={job => <JobStatus job={job} readonly ticking={monitorHost}/>}>
      {review.outputs?.length > 0 && <Results job={review} files={outputItems} readonly onPreview={previewOutputs}/>}
    </Snapshot>}
    {signedIn && !current && mode === "project" && <main className="empty-project" role="status">
      <Folder size={32}/>{openingProject || !connected ? "正在打开项目…" : "还没有打开的项目"}
      {connected && !openingProject && <button className="button" onClick={() => projectDialog.current.showModal()}><Plus size={18}/>新建项目</button>}
    </main>}
    {current && !review && <main key={projectId} data-project-entry="" data-touch-home={desktop ? undefined : ""}
      {...layoutAttributes(homeLayout(settings.theme, settings.homeLayouts))} className="studio-layout">
      <ProjectHome references={<DraftReferences document={current} assets={currentAssets} patch={editor.patch} compact={resultsFirst}
          orderedItems={referenceOrder.items} manual={referenceOrder.order.field === "manual"}
          railPosition={work.view.railPosition}
          excluded={excluded} primaryId={participating.primary} onToggle={editor.toggle}
          onSetAll={setAll ? editor.setAll : undefined} onBrowse={editor.browse}
          onUpload={editor.upload} onLibrary={editor.library} onCloud={editor.cloud} onEdit={editor.edit} onPreview={editor.preview}/>}
        status={<JobStatus job={board.active ?? board.queued[0] ?? job} queue={board.queued} submissions={submissions}
          assets={currentAssets} onPreview={setPreview} alignment={settings.taskAlignment} ticking={monitorJobs && mode === "project"}
          queueState={queueState} onPause={editor.pause} busy={busy} onStop={editor.stop}
          onOpen={editor.open} onReorder={editor.reorder} onPromptAction={editor.promptAction}/>}
        prompts={<section className="panel prompt-panel" aria-labelledby="prompts-title">
        <DraftPrompts projectId={projectId} modules={current.prompts} linked={settings.linkPrompts}
          boundSelection={current.prompts === work.view.boundPrompts}
          promptLocked={work.view.promptLocked} onTogglePromptLock={single ? editor.togglePromptLock : undefined}
          referenceText={comments} includeComments={current.settings.includeComments}
          referencePosition={current.settings.referencePosition ?? current.prompts.length}
          onChange={editor.prompts} merged={merged}/>
      </section>}
        {...(desktop && {board, queueState, mainAsset, current, currentAssets, projectId, projects, projectNames,
          jobs: galleryJobs, onPreview: previewOutputs, onInput: previewReferences, onSwitch: id => open(id).catch(report),
          onLibrary: editor.library, active: mode === "project" && workspaceRunning, online, position: work.view.railPosition,
          focused: preview?.fromStage ? preview.items[preview.index]?.url : null,
          ordered: referenceOrder.items, onOpen: id => openReview(projectId, id, board.active?.id === id ? "queue" : "version")})}/>
      <dialog className="parameter-sheet" ref={parameters} onCancel={cancelSheet} {...dismissParameters}
        aria-labelledby="parameters-title">{parametersPanel}</dialog>
    </main>}
    </div>
    {current && !inReview && <div className="mobile-dock" data-tab-part="project" hidden={mode !== "project"}>
      <button className="parameter-trigger" type="button" title={desktop ? summary : undefined} aria-haspopup="dialog" onClick={() => parameters.current?.showModal()}>
        <SlidersHorizontal size={19}/><b>参数</b><span>{resultsFirst ? summary.replace(" px", "\u00a0px") : summary}</span><ChevronUp size={18}/>
      </button>
      <GenerationButton {...generation}/>
    </div>}
    {workspaceRunning && mode !== "project" && !(desktop && mode === "gallery") && !inReview && !preview && <FastScroll key={mode}/>}
    {workspaceRunning && branching && branchOpen && (!inReview || review.fromBranch) && current &&
      <LiveSlots.Provider value={branchSlots}>
        <BranchWorkspace key={projectId} record={work.view} settings={settings} reviewing={inReview}
          previewing={preview?.branchProject === projectId} onPreview={setPreview} removedPhoto={removedPhoto}
          pendingKey={pendingBranchKey(branchSlots)}
          beforeDelete={work.finish}
          onChanged={(action,id) => {
            galleryCache.current = null;
            if (action === "delete") return refreshAfterDelete(projectId,id);
          }}
          activity={[board.latest?.id, board.latest?.state, board.latest?.outputs?.length].join("/")}
          onInspect={(id, info, signal) => openReview(projectId, id, "version", null, signal, null, info)}
          onApply={installBranch} onClose={closeBranches}/>
      </LiveSlots.Provider>}
    {workspaceRunning && current && !inReview && albumOpen && <ReferenceAlbum patch={patchDraft}
      referenceOrder={referenceOrder}
      projectId={projectId} previewing={!!preview} draft={current} assets={currentAssets} excluded={excluded} primaryId={participating.primary} generation={generation}
      outputs={outputItems} onOutput={previewOutputs} onSetAll={setAll}
      onToggle={id => work.toggleReference(id, draftToken)} onPreview={previewReferences} onClose={() => setAlbumOpen(false)}
      onClear={() => patchDraft(doc => withPrimary({...doc, groups: [{...doc.groups[0], items: []}]}, null))}/>}
    {workspaceRunning && libraryOpen && <MediaLibrary picker destination={projectId} projects={projects} removedPhoto={removedPhoto} previewSettings={settings} onSelect={addLibraryItems} onClose={() => setLibraryOpen(false)}
      live={{enabled: monitorHost, jobs: galleryJobs, active: board.active, projectId, removed: libraryRemoval, revision: libraryRevision, indexRef}}
      projectNames={projectNames} continuous={settings.gallery}/>}
    </LiveSlots.Provider>
    {mediaViewer(inReview ? review.parentPreview : preview, false)}
    {inReview && mediaViewer(preview, true)}
    {workspaceRunning && deleting && <DeletePhoto item={deleting} reference={!!deleting.referenceId}
      onDismiss={() => setPreview(old => old && {...old, deletingIndex: null})} onConfirm={deletePhoto}/>}
    {editAsset && <MediaEditor mobileBack formatSize={imageLabel} asset={editAsset} url={editAsset.url}
      maskUrl={work.view.assets.get(edit.item.maskId)?.url} mode={edit.mode === "mask" ? "mask" : "crop"}
      maskLoupeMode={settings.maskLoupeMode}
      initialRotation={edit.mode === "rotate" ? 1 : 0} onSave={saveEditor} onClose={() => setEdit(null)}/>}
    <AppProjects dialog={projectPicker} projects={projects} selected={projectId} names={projectNames}
      branchSettings={work.view?.branchEditing && <div className="branch-settings">
        <BranchMode config={work.view.document.branch} disabled={!online || busy || openingProject}
          onChange={value => patchDraft(doc => setBranchMode(doc, value))}/>
        {branching && <p>再次点「首页」或双指捏合查看分支。每次新开分支时选择提示词来源。</p>}
      </div>}
      onHide={online ? hideProject : undefined}
      onCreate={online ? () => projectDialog.current.showModal() : undefined}
      onChoose={(project) => void open(project).catch(report)} onRename={renameProject} onCopy={copyProject} onDelete={deleteProject}/>
    {stopTarget && <StopJobDialog target={stopTarget} available={canStopTarget}
      onDismiss={() => setStopTarget(null)} onConfirm={stopJob}/>}
    <dialog className="new-project" ref={projectDialog} {...dismissNewProject} onClose={() => projectDialog.current.querySelector("form")?.reset()}>
      <form onSubmit={create}>
        <h2>新建项目</h2>
        <input aria-label="项目名称" name="name" maxLength={80} required placeholder="项目名称"/>
        {branchSupport && <BranchMode name="branchMode" disabled={creating}/>}
        <div><button type="button" className="button" onClick={() => projectDialog.current.close()}>取消</button>
          <button type="submit" className="primary-button" disabled={creating}>创建项目</button></div>
      </form>
    </dialog>
    </div>
  </>;
}

function App() {
  const visible = useSyncExternalStore(watchVisibility, isVisible);
  const [settings, setSettings] = useAppSettings();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSession, setSettingsSession] = useState(0);
  const [restored, setRestored] = useState(null);
  const [signedIn, setSignedIn] = useState(false);
  const [connected, setConnected] = useState(null);
  const [retry, setRetry] = useState(0);
  const settingsDialog = useRef(null);
  const loginDialog = useRef(null);
  const prepareStop = useRef(null);
  const onLogout = useCallback(() => {clearPromptHistory();setSignedIn(false);}, []);
  const service = useServiceControl(signedIn, connected, setConnected, onLogout);
  const refreshService = service.refresh;

  function retryServer() {
    setConnected(null);
    setRetry((value) => value + 1);
    if (signedIn) void refreshService();
  }

  useEffect(() => {
    if (signedIn || !visible) return;
    const lifetime = new AbortController();
    let waiting;
    async function pollSession() {
      try {
        const data = await withRequestTimeout((signal) => api("/api/session", {signal}),
          8000, "连接超时", lifetime.signal);
        if (lifetime.signal.aborted) return;
        setConnected(true);
        if (data.signedIn) {
          loginDialog.current?.close();
          setSignedIn(true);
          return;
        }
      } catch {
        if (lifetime.signal.aborted) return;
        setConnected(false);
      }
      waiting = setTimeout(pollSession, 5000);
    }
    void pollSession();
    return () => {lifetime.abort(); clearTimeout(waiting);};
  }, [retry, signedIn, visible]);

  const serviceState = service.status?.state;
  const refreshRunningStatus = visible && settingsOpen && signedIn && serviceState === "running" && !service.phase;
  useEffect(() => {
    if (!refreshRunningStatus) return;
    const timer = setInterval(() => {if (!document.hidden) void refreshService();}, 5000);
    return () => clearInterval(timer);
  }, [refreshRunningStatus, refreshService]);

  return <>
    <Studio visible={visible && !settingsOpen} {...{signedIn, connected, retry, settings, service, prepareStop, onLogout, restored}} openSettings={() => {
        if (settingsDialog.current.open) return;
        settingsDialog.current.showModal();
        settingsDialog.current.querySelector("form").scrollTop = 0;
        setSettingsSession((session) => session + 1);
        setSettingsOpen(true);
        if (signedIn) void refreshService();
      }}
      onRetry={retryServer} openLogin={desktop ? () => {setConnected(true);setSignedIn(true);} : () => loginDialog.current.showModal()}/>
    <AppSettings dialog={settingsDialog} settings={settings} onChange={setSettings} connected={connected}
      onLogout={desktop && signedIn ? async () => {
        if (serviceState === "running" || serviceState === "legacy") await prepareStop.current?.();
        await withRequestTimeout(signal => api("/api/logout", {method: "POST", signal}), 8000, "退出登录超时");
        settingsDialog.current.close();
        onLogout();
        window.location.reload();
      } : undefined}
      onRestored={result => setRestored({...result, archiveId: Date.now()})}
      open={settingsOpen} session={settingsSession} onClose={() => {
        if (!settingsDialog.current.open) setSettingsOpen(false);
      }} service={signedIn ? service : null}
      onStop={async () => {
        if (prepareStop.current && await service.request("stop", prepareStop.current)) closeSheet(settingsDialog.current);
      }} serverAvailable={signedIn && connected === true && ["legacy", "running"].includes(serviceState)}/>
    {!desktop && <Login dialog={loginDialog} onLogin={() => {setConnected(true); setSignedIn(true);}}/>}
  </>;
}

document.title = "LocalAI";
createRoot(document.getElementById("root")).render(desktop ? <DesktopHomeProvider><App/></DesktopHomeProvider> : <App/>);
