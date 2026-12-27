import React, {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {createRoot} from "react-dom/client";
import {ChevronLeft, Download, Images, LockKeyhole, LogOut, Plus} from "lucide-react";
import {api, importLibraryImage, mergedPrompt, projectPath, upload, uploadAndroidShare, withRequestTimeout} from "./api";
import AndroidShare from "./AndroidShare";
import References, {appendToGroup} from "./References";
import Parameters, {GenerationButton} from "./Parameters";
import PromptModules from "./PromptModules";
import MediaEditor from "./MediaEditor";
import MediaPreview from "./MediaPreview";
import Gallery from "./Gallery";
import MediaLibrary from "./MediaLibrary";
import "./style.css";
import "./studio-theme.css";

const projectKey = "local.AI.active";
const timestamp = (value) => new Date(value * 1000).toLocaleString("zh-CN", {hour12: false});

function Login({onLogin}) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  async function submit(event) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      const password = new FormData(event.currentTarget).get("password");
      await api("/api/login", {method: "POST", body: {password}});
      onLogin();
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }
  return <main className="login-page"><form className="login-card" onSubmit={submit}>
    <div className="login-icon"><LockKeyhole size={25}/></div>
    <h1>local.AI</h1>
    <label htmlFor="password">访问密码</label>
    <input autoFocus id="password" name="password" type="password" autoComplete="current-password" required/>
    {error && <p className="error-text" role="alert">{error}</p>}
    <button className="primary-button" disabled={pending}>{pending ? "登录中…" : "登录"}</button>
  </form></main>;
}

function HostStatus({data, unloading, onUnload}) {
  const temperature = (value) => value != null ? `${value} °C` : "—";
  const memory = (value, total) => value != null ? `${value} / ${total} GiB` : "—";
  return <div className="host-status" aria-label="Host 实时资源">
    <div className="host-readings">
      <span className="host-label"><i className={data ? "online" : ""}/> Host</span>
      <span title={data?.cpuSource ?? "CPU 传感器"}>CPU <strong>{temperature(data?.cpu)}</strong></span>
      <span>GPU <strong>{temperature(data?.gpu)}</strong></span>
      <span className="memory-status">可用 RAM <strong>{memory(data?.ram, data?.ramTotal)}</strong></span>
      <span className="memory-status">可用 VRAM <strong>{memory(data?.vram, data?.vramTotal)}</strong></span>
    </div>
    {(data?.modelCache?.loaded || unloading) && <button type="button" className="button host-unload"
      title={data?.modelCache?.busy ? "队列空闲后可卸载" : "释放 Local AI 模型占用的 RAM 和显存"}
      onClick={onUnload} disabled={unloading || data?.modelCache?.busy}>
      {unloading ? "正在卸载…" : "卸载已加载模型"}
    </button>}
  </div>;
}

function Results({job, onPreview, readonly = false}) {
  const files = job?.outputs ?? [];
  const ready = job?.state === "complete";
  const running = job?.state === "running";
  const pending = running || job?.state === "queued" || job?.state === "stopping";
  const progress = job?.progress;
  const sampling = progress?.steps > 0;
  const eta = progress?.etaSeconds;
  const seconds = Math.ceil(eta);
  const duration = seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  const remaining = eta > 0 ? `${progress.etaScope === "sample" ? "采样预计剩余" : "预计剩余"} ${duration}`
    : eta === 0 ? "已超出预估，仍在处理" : "预计时间待定";
  return <section className="panel result-panel" id="results" aria-labelledby="results-title">
    <div className="panel-heading"><h2 id="results-title">生成结果 <small>{files.length}</small></h2>
      {ready && job.created && <span className="muted result-time">{timestamp(job.created)}</span>}</div>
    {pending && <div className="job-progress">
      <div className="job-status" role="status"><span className="spinner" aria-hidden="true"/>
        <span>{progress.message}{sampling ? ` · ${progress.step} / ${progress.steps} 步` : ""}</span>
        {progress.total > 1 && <span className="muted">已完成 {progress.completed ?? 0} / {progress.total} 张</span>}
        {running && <span className="job-eta muted">{remaining}</span>}
      </div>
      {sampling && <progress aria-label="采样进度" value={progress.step} max={progress.steps}/>}
    </div>}
    {job?.state === "error" && <p className="job-status error-text" role="alert">{progress.message}</p>}
    {job?.state === "cancelled" && <p className="job-status" role="status">{progress.message}</p>}
    {progress?.weightFallback && <p className="job-status weight-fallback" role="status">{progress.weightFallback}</p>}
    {files.length ? <div className="result-grid">
      {files.map((item, index) => <figure key={item.url}>
        <button type="button" className="result-image" aria-label={`预览输出 ${index + 1}`}
          onClick={() => onPreview({items: files, index})}><img src={item.thumb || item.url} alt={item.name} loading="lazy"/></button>
        <figcaption><span>{item.width}×{item.height}</span>
          <a className="icon-button" aria-label={`下载输出 ${index + 1}`} href={item.downloadUrl} download>
            <Download size={16}/></a></figcaption>
      </figure>)}
    </div> : !pending && !readonly && job?.state !== "cancelled" && <div className="empty-outputs"><Images size={28}/>
      <span>生成后的图片会显示在这里</span></div>}
  </section>;
}

function useDraft(onError, setSaveState) {
  const active = useRef(null);
  const timer = useRef(0);
  const [view, setView] = useState(null);

  function refresh(record) {
    if (active.current === record) setView({...record});
  }

  function flush() {
    clearTimeout(timer.current);
    const record = active.current;
    if (!record) return Promise.resolve();
    if (record.saving) return record.saving;
    record.saving = (async () => {
      while (record.dirty) {
        const snapshot = record.document;
        record.dirty = false;
        setSaveState("保存中");
        try {
          const result = await api(projectPath(record.id), {method: "PUT",
            body: {document: snapshot, revision: record.revision}});
          record.revision = result.revision;
          setSaveState("已保存");
        } catch (error) {
          record.dirty = true;
          setSaveState("尚未保存");
          throw error;
        }
      }
    })().finally(() => {record.saving = null;});
    return record.saving;
  }

  function patch(update, token = active.current?.token) {
    const record = active.current;
    if (!record || record.token !== token) return;
    const document = update(record.document);
    if (document === record.document) return;
    record.document = document;
    record.dirty = true;
    refresh(record);
    setSaveState("待保存");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {void flush().catch(onError);}, 500);
  }

  function start(record) {
    clearTimeout(timer.current);
    active.current = record ? {...record, token: Symbol(), dirty: false,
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

  async function importSharedPhoto(project, batch, index, file, signal) {
    const record = active.current;
    if (record?.id === project) await flush();
    if (record?.id !== project || active.current !== record) {
      const saved = await api(projectPath(project), {signal});
      await uploadAndroidShare(project, batch, index, file, saved.revision, signal);
      return;
    }

    record.saving = uploadAndroidShare(project, batch, index, file, record.revision, signal).then((result) => {
      record.revision = result.revision;
      if (result.asset) addAssets(project, [result.asset]);
      if (result.group && !record.document.groups.some((group) => group.id === result.group.id)) {
        record.document = {...record.document, groups: [...record.document.groups, result.group],
          primary: record.document.primary ?? result.group.items[0].id};
      }
      refresh(record);
    }).finally(() => {record.saving = null;});
    try {
      await record.saving;
    } finally {
      if (record === active.current && record.dirty) void flush().catch(onError);
    }
  }

  useEffect(() => {
    function confirm(event) {
      if (active.current?.dirty || active.current?.saving) event.preventDefault();
    }
    window.addEventListener("beforeunload", confirm);
    return () => {clearTimeout(timer.current); window.removeEventListener("beforeunload", confirm);};
  }, []);

  return {view, active, flush, patch, start, addAssets, importSharedPhoto};
}

function Studio({available, serviceNotice, onServiceUnavailable, onLogout}) {
  const [mode, setMode] = useState("project");
  const [galleryView, setGalleryView] = useState("projects");
  const [libraryGroup, setLibraryGroup] = useState(null);
  const [projects, setProjects] = useState([]);
  const [telemetry, setTelemetry] = useState(null);
  const [unloading, setUnloading] = useState(false);
  const [saveState, setSaveState] = useState("");
  const [job, setJob] = useState(null);
  const [preview, setPreview] = useState(null);
  const [edit, setEdit] = useState(null);
  const [review, setReview] = useState(null);
  const [galleryProject, setGalleryProject] = useState(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const projectDialog = useRef(null);
  const switchRevision = useRef(0);
  const jobRevision = useRef(0);
  const cacheRevision = useRef(0);
  const initialized = useRef(false);
  const report = (issue) => {
    if (issue.status === 401) onLogout();
    else if (issue.status === 503 && issue.service) onServiceUnavailable(issue);
    else setError(issue.message);
  };
  const work = useDraft(report, setSaveState);
  const projectId = work.view?.id;

  async function unloadModel() {
    setUnloading(true);
    setError("");
    try {
      const modelCache = await withRequestTimeout((signal) => api("/api/model-cache/unload", {
        method: "POST", signal}), 15000, "等待卸载模型超时。");
      cacheRevision.current += 1;
      setTelemetry((current) => ({...current, modelCache}));
    } catch (issue) {
      report(issue);
    } finally {
      setUnloading(false);
    }
  }

  async function open(project, discard = false, signal) {
    const revision = ++switchRevision.current;
    if (!discard) await work.flush();
    const record = await api(projectPath(project), {signal});
    if (signal?.aborted || revision !== switchRevision.current) return;
    jobRevision.current += 1;
    setJob(null);
    setError("");
    work.start(record);
    localStorage.setItem(projectKey, project);
  }

  useEffect(() => {
    if (!available) return;
    if (initialized.current) {
      void work.flush().catch(report);
      return;
    }
    const controller = new AbortController();
    const {signal} = controller;
    api("/api/projects", {signal}).then(async ({projects}) => {
      if (signal.aborted) return;
      setProjects(projects);
      const id = localStorage.getItem(projectKey);
      if (projects.length) await open(projects.some((project) => project.id === id) ? id : projects[0].id, false, signal);
      if (!signal.aborted) initialized.current = true;
    }).catch((issue) => {if (!signal.aborted) report(issue);});
    return () => controller.abort();
  }, [available]);

  useEffect(() => {
    if (!available) {
      setTelemetry(null);
      return;
    }
    let stopped = false;
    let waiting;
    async function poll() {
      const revision = cacheRevision.current;
      try {
        const data = await api("/api/status");
        if (!stopped && revision === cacheRevision.current) setTelemetry(data);
      } catch (issue) {
        if (!stopped && (issue.status === 401 || (issue.status === 503 && issue.service))) report(issue);
        if (!stopped) setTelemetry(null);
      }
      if (!stopped) waiting = setTimeout(poll, 2000);
    }
    void poll();
    return () => {stopped = true; clearTimeout(waiting);};
  }, [available]);

  useEffect(() => {
    if (!projectId || !available) return;
    let stopped = false;
    let waiting;
    async function poll() {
      const revision = jobRevision.current;
      let delay = 1800;
      try {
        const {jobs: [latest]} = await api(projectPath(projectId) + "/jobs?latest=1");
        if (!stopped && revision === jobRevision.current) setJob(latest ?? null);
        if (["running", "stopping", "queued"].includes(latest?.state)) delay = 800;
      } catch (issue) {
        if (!stopped && (issue.status === 401 || (issue.status === 503 && issue.service))) report(issue);
      }
      if (!stopped) waiting = setTimeout(poll, delay);
    }
    void poll();
    return () => {stopped = true; clearTimeout(waiting);};
  }, [available, projectId]);

  const readOnlyAssets = useMemo(() => review ? new Map(review.assets.map((item) => [item.id, item])) : null, [review]);

  async function create(event) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get("name");
    setCreating(true);
    try {
      await work.flush();
      const project = await api("/api/projects", {method: "POST", body: {name}});
      setProjects((previous) => [project, ...previous]);
      await open(project.id);
      projectDialog.current.close();
    } catch (issue) {
      report(issue);
    } finally {
      setCreating(false);
    }
  }

  async function uploadFiles(picked) {
    if (!projectId) return [];
    setError("");
    try {
      const {assets} = await upload(projectId, picked);
      return work.addAssets(projectId, assets) ? assets : [];
    } catch (issue) {
      report(issue);
      return [];
    }
  }

  async function addLibraryItem(item) {
    const record = work.active.current;
    const group = record?.document.groups.find(({id}) => id === libraryGroup);
    if (!group || group.items.length >= 32) throw new Error("请选择还能添加图片的参考组。");
    await work.flush();
    const {asset} = await importLibraryImage(record.id, item);
    if (work.active.current !== record) throw new Error("当前 Project 已切换，请重新选择图片。");
    work.addAssets(record.id, [asset]);
    work.patch((document) => appendToGroup(document, libraryGroup, [asset]));
    await work.flush();
  }

  async function saveEditor({image, mask}) {
    const record = work.active.current;
    const asset = record.assets.get(edit.item.assetId);
    let imageAsset = asset;
    let maskId = edit.item.maskId;
    const existing = asset.name.replace(/\.[^.]+$/, "");
    if (image) {
      const response = await upload(record.id, [new File([image], existing + "-编辑.png", {type: "image/png"})],
        "image", undefined, asset.id);
      imageAsset = response.assets[0];
      work.addAssets(record.id, response.assets);
    }
    if (mask) {
      const response = await upload(record.id, [new File([mask], existing + "-蒙版.png", {type: "image/png"})], "mask");
      maskId = response.assets[0].id;
      work.addAssets(record.id, response.assets);
    }
    const itemId = edit.item.id;
    work.patch((current) => ({...current, groups: current.groups.map((group) => ({...group,
      items: group.items.map((item) => item.id === itemId ? {...item, assetId: imageAsset.id, maskId,
        maskMode: !item.maskId && itemId !== current.primary ? "keep" : item.maskMode} : item)}))}));
    await work.flush();
    setEdit(null);
  }

  const generationActive = job?.state === "queued" || job?.state === "running";
  const generationStopping = job?.state === "stopping";

  async function generateOrStop() {
    const record = work.active.current;
    if (!record || busy || generationStopping) return;
    if (!generationActive && record.document.settings.model === "qwen-base") return;
    setBusy(true);
    setError("");
    jobRevision.current += 1;
    try {
      const endpoint = projectPath(record.id) + "/jobs";
      let updated;
      if (generationActive) {
        updated = await api(`${endpoint}/${job.id}/stop`, {method: "POST"});
      } else {
        await work.flush();
        updated = await api(endpoint, {method: "POST", body: {document: record.document}});
      }
      if (work.active.current?.id === record.id) {
        jobRevision.current += 1;
        setJob(updated);
        if (!generationActive && window.matchMedia("(max-width: 880px)").matches) {
          document.getElementById("results")?.scrollIntoView({behavior: "smooth"});
        }
      }
    } catch (issue) {
      report(issue);
    } finally {
      setBusy(false);
    }
  }

  async function openReview(project, id) {
    try {
      setReview(await api(projectPath(project) + "/versions/" + id));
      window.scrollTo(0, 0);
    } catch (issue) {
      report(issue);
    }
  }

  async function refreshAfterDelete(deletedProject, deletedVersion) {
    try {
      if (deletedVersion) {
        if (work.active.current?.id === deletedProject) {
          jobRevision.current += 1;
          setJob((current) => current?.id === deletedVersion ? null : current);
        }
        return;
      }
      const {projects: remaining} = await api("/api/projects");
      setProjects(remaining);
      if (work.active.current?.id !== deletedProject) return;
      if (remaining.length) await open(remaining[0].id, true);
      else {
        jobRevision.current += 1;
        setJob(null);
        work.start(null);
        localStorage.removeItem(projectKey);
      }
    } catch (issue) {
      report(issue);
    }
  }

  const readOnly = mode === "gallery" && Boolean(review);
  const visible = readOnly ? {document: review.document, assets: readOnlyAssets} : work.view;
  const current = visible?.document;
  const currentAssets = visible?.assets;
  const primaryItem = current?.groups.flatMap(({items}) => items).find(({id}) => id === current.primary);
  const mainAsset = currentAssets?.get(primaryItem?.assetId);
  const editAsset = edit ? work.view?.assets.get(edit.item.assetId) : null;
  const patchSettings = (changes) => work.patch((record) => ({...record, settings: {...record.settings, ...changes}}));
  const generation = {onAction: generateOrStop, busy, active: available && generationActive,
    stopping: available && generationStopping, modelUnavailable: !available || current?.settings.model === "qwen-base"};

  return <>
    <header className="app-header">
      <nav className="mode-switch" aria-label="工作区视图">
        <button aria-pressed={mode === "project"} onClick={() => {setMode("project");setReview(null);}}>Project</button>
        <button aria-pressed={mode === "gallery"} onClick={() => {setMode("gallery");setReview(null);}}>Gallery</button>
      </nav>
      {mode === "project" && <div className="project-switch">
        <label htmlFor="project-select">项目</label>
        <select id="project-select" value={projectId ?? ""} disabled={!projectId}
          onChange={(event) => {void open(event.target.value).catch(report);}}>
          {!projectId && <option value="">{projects.length ? "正在加载" : "暂无项目"}</option>}
          {projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}
        </select>
        <button className="button project-new" aria-label="新建项目" onClick={() => projectDialog.current.showModal()}><Plus size={15}/><span>新建</span></button>
        <span className="save-state" role="status">{saveState}</span>
      </div>}
      <HostStatus data={telemetry} unloading={unloading} onUnload={unloadModel}/>
      <button className="icon-button logout" title="退出登录" aria-label="退出登录" onClick={async () => {
        try {await work.flush(); await api("/api/logout", {method: "POST"}); onLogout();} catch (issue) {report(issue);}
      }}><LogOut size={16}/></button>
    </header>
    {serviceNotice && <div className="app-error">{serviceNotice}</div>}
    <AndroidShare project={projectId} importFile={work.importSharedPhoto} onError={report}
      onImported={(target) => {if (target === work.active.current?.id) {setReview(null); setMode("project");}}}/>
    {error && <div className="app-error" role="alert"><span>{error}</span>
      {projectId && error.includes("另一台设备") && <button className="button" onClick={() => {
        if (window.confirm("重新载入会舍弃这台设备尚未保存的修改。")) void open(projectId, true).catch(report);
      }}>重新载入</button>}
      <button className="icon-button" aria-label="关闭提示" onClick={() => setError("")}>×</button>
    </div>}
    {mode === "gallery" && !review && <>
      <nav className="gallery-view-switch" aria-label="Gallery 视图">
        <button type="button" className="button" aria-pressed={galleryView === "projects"}
          onClick={() => setGalleryView("projects")}>项目</button>
        <button type="button" className="button" aria-pressed={galleryView === "media"}
          onClick={() => setGalleryView("media")}>总览图库</button>
      </nav>
      {galleryView === "media" ? <MediaLibrary onPreview={setPreview}/> :
        <Gallery selectedProject={galleryProject} onSelectProject={setGalleryProject}
          onPreview={setPreview} onReview={openReview} beforeDelete={work.flush} onDelete={refreshAfterDelete}/>}
    </>}
    {readOnly && <div className="review-heading">
      <button className="button" onClick={() => setReview(null)}><ChevronLeft size={16}/> 返回图库</button>
      <div><h1>{review.name || timestamp(review.created)}</h1>
        <span className="muted">{review.projectName} · {timestamp(review.created)}</span></div>
      <span className="readonly-tag">只读</span>
      {review.tags.map((tag) => <span className="readonly-tag" key={tag}>{tag}</span>)}
    </div>}
    {current && (mode === "project" || readOnly) && <main className={`studio-layout${readOnly ? " review" : ""}`}>
      <References key={readOnly ? review.id : projectId} document={current} assets={currentAssets} patch={work.patch} readonly={readOnly}
        onUpload={uploadFiles} onLibrary={setLibraryGroup} onEdit={(item, mode) => setEdit({item, mode})} onPreview={setPreview}/>
      <div className="studio-center">
        <section className="panel prompt-panel" aria-labelledby="prompts-title">
          <div className="panel-heading"><h2 id="prompts-title">提示词</h2></div>
          {readOnly ? <div className="review-prompts">
            <div className={current.dual ? "review-module-grid dual" : "review-module-grid"}>
              {current.prompts.map((module) => <div className="review-module" key={module.id}>
                <div><strong>{module.title}</strong><span>{module.enabled ? "已启用" : "已停用"}</span></div>
                <textarea aria-label={module.title} value={module.text} readOnly/>
              </div>)}
            </div>
            <details open><summary>合并后的提示词</summary><pre>{review.prompt}</pre></details>
          </div> : <PromptModules key={projectId} modules={current.prompts} dual={current.dual}
            onChange={(change) => work.patch((doc) => {
              const prompts = typeof change === "function" ? change(doc.prompts) : change;
              return prompts === doc.prompts ? doc : {...doc, prompts};
            }, work.view?.token)}
            onDual={(dual) => work.patch((doc) => ({...doc, dual}))} merged={mergedPrompt(current)}/>}
        </section>
        <Results job={readOnly ? review : job} readonly={readOnly} onPreview={setPreview}/>
      </div>
      <Parameters settings={current.settings} main={mainAsset} masked={currentAssets.has(primaryItem?.maskId)} readonly={readOnly}
        patch={patchSettings} generation={generation}/>
      {!readOnly && <div className="mobile-dock"><GenerationButton {...generation}/></div>}
    </main>}
    {libraryGroup && <MediaLibrary picker onPreview={setPreview} onSelect={addLibraryItem} onClose={() => setLibraryGroup(null)}/>}
    {preview && <MediaPreview items={preview.items} index={preview.index}
      onIndex={(index) => setPreview((old) => old && {...old, index})} onClose={() => setPreview(null)}/>}
    {editAsset && <MediaEditor asset={editAsset} url={editAsset.url}
      maskUrl={work.view.assets.get(edit.item.maskId)?.url} mode={edit.mode === "mask" ? "mask" : "crop"}
      initialRotation={edit.mode === "rotate" ? 1 : 0} onSave={saveEditor} onClose={() => setEdit(null)}/>}
    <dialog className="new-project" ref={projectDialog}>
      <form onSubmit={create}>
        <h2>新建项目</h2>
        <input aria-label="项目名称" name="name" maxLength={80} required placeholder="项目名称"/>
        <div><button type="button" className="button" onClick={() => projectDialog.current.close()}>取消</button>
          <button type="submit" className="primary-button" disabled={creating}>创建项目</button></div>
      </form>
    </dialog>
  </>;
}

function Workspace({onLogout}) {
  const [service, setService] = useState();
  const [opened, setOpened] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const available = service === null || service?.state === "running";
  const canStart = service?.token && !service.busy && ["off", "error"].includes(service.state);

  function onServiceUnavailable(issue) {
    const state = typeof issue.service === "string" ? issue.service : issue.service.state;
    setService(state === "running" ? undefined : {state, step: issue.message});
  }

  useEffect(() => {
    if (available || starting) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      let delay = 2000;
      try {
        const data = await withRequestTimeout((signal) => api("/api/service", {signal}),
          5000, "等待工作台状态超时。", controller.signal);
        if (controller.signal.aborted) return;
        setService(data);
        setConnectionError("");
        if (data.state === "running") {
          setOpened(true);
          setStartError("");
          return;
        }
        if (data.state === "starting" || data.state === "stopping") delay = 700;
      } catch (issue) {
        if (controller.signal.aborted) return;
        if (issue.status === 401) return onLogout();
        if (issue.status === 404) {
          setService(null);
          setOpened(true);
          return;
        }
        setConnectionError(issue.message);
      }
      timer = setTimeout(poll, delay);
    }
    void poll();
    return () => {controller.abort(); clearTimeout(timer);};
  }, [available, starting, onLogout]);

  async function startWorkspace() {
    if (!canStart || starting) return;
    setStarting(true);
    setStartError("");
    try {
      const status = await withRequestTimeout((signal) => api("/api/service", {method: "POST", signal,
        headers: {"X-LocalAI-Control": service.token}, body: {action: "start"}}), 12000, "启动请求超时。");
      if (status.state !== "running") setService(status);
    } catch (issue) {
      if (issue.status === 401) onLogout();
      else setStartError(issue.message);
    } finally {
      setStarting(false);
    }
  }

  async function logout() {
    try {
      await api("/api/logout", {method: "POST"});
      onLogout();
    } catch (issue) {
      if (issue.status === 401) onLogout();
      else setStartError(issue.message);
    }
  }

  const notice = !available && <>
    <span role="status">{starting ? "正在发送启动请求…" : service?.step || "正在检查工作台状态…"}</span>
    {(startError || connectionError) && <span role="alert">{startError || connectionError}</span>}
    {canStart && <button className="primary-button" type="button" onClick={startWorkspace} disabled={starting}>启动工作台</button>}
  </>;

  if (opened) return <Studio available={available} serviceNotice={notice}
    onServiceUnavailable={onServiceUnavailable} onLogout={onLogout}/>;
  return <main className="login-page"><section className="login-card" aria-label="工作台状态">
    <h1>local.AI</h1>
    {notice}
    <button className="button" type="button" onClick={logout}>退出登录</button>
  </section></main>;
}

function App() {
  const [session, setSession] = useState(null);
  const onLogout = useCallback(() => setSession(false), []);
  useEffect(() => {api("/api/session").then((data) => setSession(data.signedIn)).catch(() => setSession(false));}, []);
  if (session === null) return <main className="loading-page" role="status">正在连接 local.AI…</main>;
  return session ? <Workspace onLogout={onLogout}/> : <Login onLogin={() => setSession(true)}/>;
}

createRoot(document.getElementById("root")).render(<App/>);
