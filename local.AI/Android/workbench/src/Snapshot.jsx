import React, {useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Check, ChevronDown, GitBranch, RotateCcw} from "lucide-react";
import {api, mergedPrompt, projectPath, referenceComments, withRequestTimeout} from "./api";
import {useDialogLightDismiss} from "./workspaceNavigation";
import PromptModules, {readColumns, sameModules} from "./PromptModules";
import Parameters, {weightPreferences} from "./Parameters";
import References from "./References";
import {outputDimensions} from "./imageDimensions";
import {imageLabel} from "./previewMetadata";
import {homeLayout} from "./homeLayout";
import Marquee from "./Marquee";

const dateTime = new Intl.DateTimeFormat("zh-CN", {year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"});
const titleFor = module => module.title || "未命名模块";

// Both editors use the same document format. The caller owns the save policy.
export function editPrompts(patch) {
  return (prompts, position, includeComments) => patch(doc => {
    const slot = position ?? doc.settings.referencePosition;
    const settings = {...doc.settings};
    if (slot != null) settings.referencePosition = Math.min(slot, prompts.length);
    if (includeComments !== undefined) settings.includeComments = includeComments;
    return {...doc, prompts, settings};
  });
}

function PromptSnapshot({doc, comments, prompt}) {
  const [columns] = useState(readColumns);
  const modules = [...doc.prompts];
  if (comments) modules.splice(doc.settings.referencePosition ?? modules.length, 0,
    {id: "reference-comments", title: "参考图说明", text: comments, enabled: doc.settings.includeComments});
  const [open, setOpen] = useState(() => new Set([modules.find(m => m.enabled)?.id ?? modules[0]?.id]));
  function toggle(id) {
    setOpen(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  return <section className="snapshot-prompts" aria-labelledby="prompts-title">
    <div className="panel-heading"><h2 id="prompts-title">提示词</h2>
      <span className="snapshot-legend">生成时启用</span></div>
    <div className="snapshot-chips" style={{"--columns": columns}} aria-label="提示词模块">
      {modules.map(m => <button type="button" key={m.id} data-enabled={m.enabled} aria-expanded={open.has(m.id)}
        aria-label={titleFor(m) + (m.enabled ? "，生成时启用" : "，生成时停用")} onClick={() => toggle(m.id)}>
        <Marquee lines={2}>{titleFor(m)}</Marquee>{open.has(m.id) && <i aria-hidden="true"><Check size={12} strokeWidth={3.5}/></i>}
      </button>)}
    </div>
    {modules.filter(m => open.has(m.id)).map(m => <section key={m.id} className="snapshot-text">
      <h3>{titleFor(m)}</h3><p>{m.text || "无内容"}</p>
    </section>)}
    <details className="snapshot-merged"><summary>合并后的提示词<ChevronDown size={17}/></summary><p>{prompt || "无内容"}</p></details>
  </section>;
}

function SeedAdjustment({base, seeds}) {
  if (!seeds?.length) return null;
  const changed = seeds.map((seed, i) => BigInt(seed) !== BigInt.asUintN(64, BigInt(base) + BigInt(i)));
  if (!changed.some(Boolean)) return null;
  return <details className="snapshot-seeds">
    <summary>已避开参考图 Seed · {changed.filter(Boolean).length} 张</summary>
    <ol>{seeds.map((seed, i) => <li key={i}>{seed}{changed[i] && <span>已替换</span>}</li>)}</ol>
  </details>;
}

function SettingsSnapshot({settings: s, main, variantSeeds}) {
  const [width, height] = outputDimensions(main, s);
  const model = s.model === "h3" ? "MiniMax H3" : s.model === "qwen-base" ? "Qwen 2.1 标准版" : "Qwen 2.1 Turbo";
  const rows = [
    ["模型", model + " · " + s.precision.toUpperCase()], ["起始 Seed", s.seed],
    ["生成张数", s.count + " 张"], ["处理分辨率", s.resolution ? s.resolution + " px" : "主图原尺寸"],
    ["目标输出", imageLabel(width, height) + (s.ratio === "follow" ? " · 跟随主图" : "")],
    ...(s.maskNoise ? [["灰色区域噪声", s.maskNoise.removed + "%"], ["保留区域噪声", s.maskNoise.kept + "%"]] :
      [["起始噪声", s.noise + "%"]]),
    ["参考图参与绘制", s.condition ? "开启" : "关闭"],
    ...weightPreferences(s).map(({label, source}) => [label + "权重", source === "ram" ? "优先 RAM" : "SSD 按需"]),
  ];
  return <section className="snapshot-params"><h2>生成参数</h2><dl>
    {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>
    <SeedAdjustment base={s.seed} seeds={variantSeeds}/>
  </section>;
}

function ReviewDialog({branch, project, onDismiss, onConfirm, busy, error}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  const [name, setName] = useState(() => Array.from(project).slice(0, 76).join("") + "（分支）");
  const [full, setFull] = useState(false);
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} aria-labelledby="snapshot-question" className="app-settings job-confirm snapshot-dialog"
    {...dismiss} onCancel={event => {if (busy) event.preventDefault();}} onClose={onDismiss}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!busy && (!branch || name.trim())) onConfirm({name: name.trim(), includeHistory: full});
    }}>
      <h2 id="snapshot-question">{branch ? "从此版本分支" : "放弃未应用的修改？"}</h2>
      {branch ? <>
        <label>新项目名称<input value={name} maxLength={80} onChange={e => setName(e.target.value)}/></label>
        <label className="toggle-row">包含全部历史<input type="checkbox" checked={full} onChange={e => setFull(e.target.checked)}/></label>
        <p>{full ? "同时复制原项目的历史版本、参考图库和输出图片。"
          : "只带入此版本的提示词、生成参数和参考图。"}</p>
      </> : <p>这项任务仍按上次提交的内容执行。</p>}
      {error && <span role="alert" className="error-text">{error}</span>}
      <div className="job-confirm-actions">
        <button type="button" className="button" disabled={busy} onClick={() => dialog.current.close()}>{branch ? "取消" : "继续编辑"}</button>
        <button type="submit" className={branch ? "primary-button" : "button confirm-stop"}
          disabled={busy || (branch && !name.trim())}>{busy ? "正在创建…" : branch ? "创建分支" : "放弃修改"}</button>
      </div>
    </form>
  </dialog>;
}

// Only one status request is in flight. The full snapshot is fetched again
// when the job starts or gains output, never for each sampling step.
function useTaskStatus(path, review, active, onRefresh) {
  const [notice, setNotice] = useState("");
  const [live, setLive] = useState(null);
  const token = review.editToken;
  const refresh = useEffectEvent(onRefresh);
  const state = review.state;
  const count = review.outputs?.length ?? 0;
  useEffect(() => {
    if (!active || !["queued", "running", "stopping"].includes(state) || (state === "queued" && notice)) return;
    const controller = new AbortController();
    let timer;
    const get = suffix => withRequestTimeout(signal => api(path + suffix, {signal, cache: "no-store"}),
      9000, "读取任务状态超时", controller.signal);
    async function check() {
      try {
        const status = await get("?status=1");
        if (controller.signal.aborted) return;
        if (status.state === "queued") {
          if (status.editToken !== token) setNotice("任务已在别处修改，请重新打开。");
        } else {
          setLive(status);
          const changed = status.state !== state || status.progress?.completed > count;
          if (changed) {
            const snapshot = ["cancelled", "error"].includes(status.state) && !count
              ? status : await get("");
            if (!controller.signal.aborted) refresh({...snapshot, editToken: null});
          }
          if (!["running", "stopping"].includes(status.state)) return;
        }
      } catch (issue) {
        if (controller.signal.aborted) return;
        if (issue.status === 404) { setNotice("任务已结束或已被移除。"); return; }
      }
      if (!controller.signal.aborted) timer = setTimeout(check, state === "queued" ? 2000 : 1500);
    }
    void check();
    return () => {clearTimeout(timer); controller.abort();};
  }, [path, token, state, count, active, notice]);
  return [live ?? review, notice, setNotice];
}

export default function Snapshot({review, project, assets, mainAsset, primaryItem, settings, back, active,
  onClose, onApplied, onRestore, onBranch, onPreview, onRefresh, progressPanel, children}) {
  const history = review.type === "version";
  const original = useRef(review.document).current;
  const [draft, setDoc] = useState(original);
  const [dialog, setDialog] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const page = useRef(null);
  const path = projectPath(review.project) + "/jobs/" + review.id + "/review";
  const [live, closed, setClosed] = useTaskStatus(path, review, active && !history && !busy, onRefresh);
  const queued = live.state === "queued";
  const editable = queued && !!review.editToken && !closed;
  const doc = editable ? draft : review.document;
  const dirty = draft !== original && (!sameModules(draft.prompts, original.prompts)
    || JSON.stringify(draft.settings) !== JSON.stringify(original.settings));
  const layout = homeLayout(settings.theme, settings.homeLayouts);
  const name = live.progress?.queueName || review.progress?.queueName ||
    doc.prompts.filter(m => m.enabled && m.text.trim()).map(titleFor).join("+");
  const title = history ? (review.name?.trim() || dateTime.format(review.created * 1000))
    : name || (queued ? "排队任务" : "生成任务");
  const submitted = dateTime.format(review.created * 1000);
  const stamp = history && !review.name?.trim() ? "" : " · " + (history ? submitted : submitted.slice(-8));
  const phase = !history && ({queued: "排队中", running: "生成中", stopping: "正在停止", complete: "已完成",
    cancelled: "已停止", error: "生成失败"})[live.state];
  const comments = useMemo(() => {
    if (!doc.settings.condition || (!doc.settings.includeComments && settings.singleImage &&
      doc.groups.every(group => group.items.every(item => item.id === doc.primary)))) return null;
    return referenceComments({...doc, settings: {...doc.settings, includeComments: true}});
  }, [doc.groups, doc.primary, doc.settings.condition, doc.settings.model, doc.settings.includeComments, settings.singleImage]);
  function dismiss() {
    if (busy) return;
    if (dirty && editable) {setError(""); setDialog("discard");}
    else onClose();
  }
  useImperativeHandle(back, () => dismiss);
  async function run(action, handler) {
    if (busy) return;
    setError("");
    setBusy(action);
    try {
      await handler();
    } catch (issue) {
      if (action === "apply" && [404, 409].includes(issue.status)) setClosed(issue.message);
      else setError(issue.message);
    } finally {
      setBusy("");
    }
  }
  function apply() {
    if (!editable || !dirty || closed) return;
    const invalid = page.current.querySelector('#parameters [aria-invalid="true"]');
    if (invalid) { invalid.focus(); return; }
    const seed = doc.settings.seed;
    if (!/^\d{1,20}$/.test(seed) || BigInt(seed) > 18446744073709551615n) {
      setError("Seed 应为 0 至 18446744073709551615 的整数。");
      page.current.querySelector('[aria-label="Seed"]').focus();
      return;
    }
    void run("apply", async () => {
      const saved = await withRequestTimeout(signal => api(path, {method: "PATCH", signal,
        body: {document: doc, editToken: review.editToken}}), 15000, "未能确认修改结果，请重新打开任务核对。");
      onApplied(saved);
    });
  }
  const warning = closed || (!dialog && error) || (queued && !editable && "工作台更新后即可编辑排队任务。")
    || (history && !review.fromBranch && !review.versionBranching && "工作台更新后即可从此版本分支。");
  return <>
    <header className="snapshot-heading">
      <div className="snapshot-title">
        <Marquee as="h1" lines={history ? 1 : 2}>{title}</Marquee>
        <Marquee>{(phase ? phase + " · " : "") + project +
          (review.fromBranch ? " · " + review.fromBranch.from + " → " + review.fromBranch.label : "") + stamp}</Marquee>
      </div>
      {editable && <button type="button" className="primary-button" disabled={!dirty || !!busy || !!closed} onClick={apply}>
        {busy === "apply" ? "应用中…" : "应用"}</button>}
      <button type="button" className="snapshot-collapse" aria-label="收起快照" disabled={!!busy} onClick={dismiss}><ChevronDown size={23}/></button>
      {warning && <div className="snapshot-warning" role="alert">{warning}</div>}
    </header>
    <main ref={page} className="studio-layout review snapshot-page" data-history={history} inert={!!busy}
      data-reference-shape={history ? undefined : layout.referenceSquare ? "square" : "original"}
      style={history ? undefined : {"--reference-height": Math.max(144, layout.referenceHeight ?? 0) + "px"}}>
      {!history && !queued && progressPanel(live)}
      {!editable && dirty && <details className="snapshot-unsaved">
        <summary>修改未应用 · 查看本次草稿</summary>
        {draft.prompts.map(module => <p key={module.id}><b>{titleFor(module)}</b><br/>{module.text}</p>)}
      </details>}
      <References document={doc} assets={assets} readonly compact
        primaryId={doc.primary} onPreview={onPreview}/>
      <div className="studio-center">
        {review.tags?.length > 0 && <div className="snapshot-tags">{review.tags.map(t => <span key={t}>#{t}</span>)}</div>}
        {editable ? <section className="panel prompt-panel" aria-labelledby="prompts-title">
          <PromptModules modules={doc.prompts} linked={settings.linkPrompts} onChange={editPrompts(setDoc)}
            referenceText={comments} includeComments={doc.settings.includeComments}
            referencePosition={doc.settings.referencePosition ?? doc.prompts.length}
            merged={mergedPrompt(doc, doc.settings.includeComments ? comments : null)}/>
        </section> : <PromptSnapshot doc={doc} comments={comments} prompt={review.prompt}/>}
        {children}
      </div>
      {editable ? <Parameters settings={doc.settings} main={mainAsset}
        masked={assets.has(primaryItem?.maskId)} embedded
        patch={changes => setDoc(prev => ({...prev, settings: {...prev.settings, ...changes}}))}>
        {!dirty && <SeedAdjustment base={doc.settings.seed} seeds={review.variantSeeds}/>}
      </Parameters>
        : <SettingsSnapshot settings={doc.settings} main={mainAsset}
          variantSeeds={queued && dirty ? null : review.variantSeeds}/>}
    </main>
    {history && <footer className="snapshot-actions">
      {review.fromBranch ?
        <button type="button" className="button" disabled={!!busy} onClick={dismiss}>返回分支图</button> :
        <button type="button" className="button" disabled={!!busy || !review.versionBranching}
          onClick={() => {setError(""); setDialog("branch");}}><GitBranch size={17}/>从此版本分支</button>}
      <button type="button" className="primary-button" disabled={!!busy} onClick={() => run("restore", onRestore)}>
        <RotateCcw size={17}/>{busy === "restore" ? "正在恢复…" : review.fromBranch ? "回首页修改本轮" : "恢复此版本"}</button>
    </footer>}
    {dialog && <ReviewDialog branch={dialog === "branch"} project={project} busy={!!busy} error={error}
      onDismiss={() => {setDialog(""); setError("");}}
      onConfirm={options => dialog === "discard" ? onClose() : run("branch", () => onBranch(options))}/>}
  </>;
}
