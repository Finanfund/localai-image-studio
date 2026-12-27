import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {ArrowLeft, ChevronRight, Ellipsis, GitFork, X} from "lucide-react";
import {api, importLibraryImage, projectPath, uid, withRequestTimeout} from "./api";
import {branchDocument, promptSource, validBranchParent} from "./branchDraft";
import {matchingParent} from "./branchInheritance";
import {previewThumb} from "./projectPreview.js";
import {branchPreviewItems, pruneBranchHistory} from "./branchPreview";
import {handoff} from "./branchHandoff";
import {useDialogLightDismiss} from "./workspaceNavigation";
import {loadPendingBranches, withPendingBranches} from "./branchRunning";
import {LiveSlots} from "./PendingTile";
import BranchMap from "./BranchMap";
import BranchManage, {canManageBranch} from "./BranchManage";
import "./branchWorkspace.css";

// LiveSlots publishes progress directly to the job strip and pending tiles.
// Keep Studio's changing handlers current without repainting every past group.
const StableBranchMap = React.memo(BranchMap);
function useMapAction(action) {
  const latest = useRef(action);
  useLayoutEffect(() => { latest.current = action; }, [action]);
  return useCallback((...args) => latest.current(...args), []);
}

function read(project, suffix, signal) {
  return withRequestTimeout(child => api(projectPath(project) + suffix, {signal:child, cache:"no-store"}),
    20000, "读取分支记录超时，请重试。", signal);
}

function PromptChoice({fork, busy, error, onChoose, onClose}) {
  const dialog = useRef(null);
  const dismiss = useDialogLightDismiss(dialog);
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} className="branch-choice" aria-label="新分支的提示词" {...dismiss}
    onCancel={e => {if (busy) e.preventDefault();}} onClose={onClose}>
    <div className="branch-bar">
      <img alt="新分支主图" src={previewThumb(fork.photo) || fork.photo.url}/>
      <strong>新分支的提示词</strong>
      <button type="button" disabled={busy} aria-label="取消新分支" onClick={onClose}><X size={20}/></button>
    </div>
    <button className="branch-source" type="button" disabled={busy} onClick={() => onChoose("parent")}>
      <span>{fork.card ? "继承父图" : "沿用首轮"}
        <small>{fork.card ? "沿用生成这张图时的模块和开关" : "沿用这张原图首次生成时的模块和开关"}</small>
      </span><ChevronRight size={18}/>
    </button>
    <button className="branch-source" type="button" disabled={busy} onClick={() => onChoose("latest")}>
      <span>全局最新<small>使用本项目最近一次提交的模块和开关</small></span><ChevronRight size={18}/>
    </button>
    {error && <p role="alert">{error}</p>}
  </dialog>;
}

export default function BranchWorkspace({record, settings, activity, pendingKey, reviewing, onInspect, onApply,
  previewing, onPreview, removedPhoto, beforeDelete, onChanged, onClose}) {
  const dialog = useRef(null);
  const live = useRef(null);
  const tools = useRef(null);
  const pending = useRef(false);
  const entered = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [previewSource, setPreviewSource] = useState(null);
  const [fork, setFork] = useState(null);
  const submissions = useRef(pendingKey);
  useLayoutEffect(() => { submissions.current = pendingKey; }, [pendingKey]);
  const [manage, setManage] = useState(null);
  const [history, setHistory] = useState(null);
  const [readFailure, setReadFailure] = useState("");
  const liveSlots = React.useContext(LiveSlots);
  const board = useRef(null);
  useLayoutEffect(() => { board.current = liveSlots; }, [liveSlots]);
  const [refresh, setRefresh] = useState(0);
  const project = record.id;
  const draft = record.document;
  const current = validBranchParent(draft);
  useLayoutEffect(() => {
    const lifetime = live.current = new AbortController();
    return () => lifetime.abort();
  }, []);

  // The shared history page needs the real workspace and system back stack.
  // Keep this map mounted so selection, manual zoom and expansion survive.
  const returned = useRef(false);
  useLayoutEffect(() => {
    if (reviewing) {
      returned.current = true;
      dialog.current.close();
    } else if (!dialog.current.open) dialog.current.showModal();
  }, [reviewing]);

  // A restored image may share a URL with an older deletion from another visit.
  const lastRemoval = useRef(removedPhoto);
  useLayoutEffect(() => {
    if (lastRemoval.current === removedPhoto) return;
    lastRemoval.current = removedPhoto;
    if (!removedPhoto?.url?.startsWith(projectPath(project) + "/versions/")) return;
    setHistory(old => pruneBranchHistory(old, removedPhoto));
    setRefresh(value => value + 1);
  }, [project, removedPhoto]);

  useLayoutEffect(() => {
    if (reviewing) return;
    const lifetime = new AbortController();
    const load = suffix => read(project, suffix, lifetime.signal);
    // Progress ticks update LiveSlots without restarting snapshot reads.
    const slots = board.current ?? new Map();
    const ids = JSON.parse(pendingKey).map(([id]) => id);
    if (ids.length) setHistory(old => withPendingBranches(old ?? {versions:[]}, [], slots, project));
    load("/branches").then(async result => {
      if (lifetime.signal.aborted) return;
      setReadFailure("");
      // Show the first index while older hosts resolve submitted parents.
      // Keep known parents during refresh so stacks don't jump to the root.
      setHistory(old => {
        const known = old?.versions.filter(version => slots.has(version.id) && !version.outputs.length) ?? [];
        return withPendingBranches(result, known, slots, project);
      });
      result = await loadPendingBranches(result, ids, id => load("/jobs/" + id + "/review"),
        lifetime.signal, slots, project);
      if (!lifetime.signal.aborted) setHistory(result);
    }).catch(error => {
      if (!lifetime.signal.aborted) setReadFailure(error?.message || "无法读取分支记录，请刷新重试。");
    });
    return () => lifetime.abort();
  }, [project, refresh, activity, pendingKey, reviewing]);

  const versions = history?.versions ?? [];
  function manageVersion(type, card) {
    const version = versions.find(v => v.id === card.version);
    if (busy || !canManageBranch(version)) return;
    setManage({type,project,version});
  }
  async function changed(type,id,name,tags) {
    setHistory(old => ({...old, versions:type === "delete"
      ? old.versions.filter(v => v.id !== id)
      : old.versions.map(v => v.id === id ? {...v,name,tags} : v)}));
    setRefresh(value => value+1);
    await onChanged(type,id);
  }
  const hasOriginal = v => !v.parent && !v.missingParent && record.assets.has(v.primaryAsset);
  const original = versions.findLast(v => v.outputs?.length && hasOriginal(v)) ??
    versions.findLast(v => v.state !== "queued" && hasOriginal(v)) ?? versions.findLast(hasOriginal);
  const rootPhoto = record.assets.get(original?.primaryAsset);
  const review = id => read(project, "/jobs/" + id + "/review", live.current.signal);

  useLayoutEffect(() => {
    if ((!history && !message && !readFailure) || entered.current || pending.current || !dialog.current?.open) return;
    entered.current = true;
    void handoff(dialog.current, true, settings.imageTransitions);
  }, [history, message, readFailure]);

  async function restore() {
    if (pending.current) return;
    pending.current = true;
    if (entered.current) await handoff(dialog.current, false, settings.imageTransitions);
    if (!live.current.signal.aborted) onClose(false);
  }

  async function run(action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      if (!live.current.signal.aborted) setMessage(error.message);
    } finally {
      pending.current = false;
      if (!live.current.signal.aborted) setBusy(false);
    }
  }

  async function install(next, assets) {
    if (live.current.signal.aborted) return;
    await onApply(next, assets);
    if (live.current.signal.aborted) return;
    window.scrollTo({top:0,behavior:"instant"});
    await new Promise(resolve => requestAnimationFrame(resolve));
    await handoff(dialog.current, false, settings.imageTransitions);
    if (!live.current.signal.aborted) onClose(true);
  }

  // Wait for the fullscreen viewer to unmount. Use the current workspace
  // history, but always fork from the exact card the user was viewing.
  useEffect(() => {
    if (!previewSource || previewing) return;
    setPreviewSource(null);
    chooseSource(previewSource);
  }, [previewing, previewSource]);

  function chooseSource(card) {
    if (pending.current || fork) return;
    if (!card && !rootPhoto) {void restore(); return;}
    const selected = {card, photo:card ? card.output : rootPhoto, parentVersion:card?.version ?? original.id};
    const {signal} = live.current;
    void run(async () => {
      const snapshot = await matchingParent(selected.parentVersion, latestVersion, review, signal);
      if (signal.aborted) return;
      if (!snapshot || submissions.current !== pendingKey) setFork(selected);
      else await start("parent", selected, snapshot);
    });
  }

  // Project-wide submitted history includes queued jobs with no output yet.
  async function latestVersion() {
    return (await read(project, "/branches", live.current.signal)).latest;
  }

  async function start(inherit, selected = fork, compared = null) {
    const {card, photo, parentVersion} = selected;
    const latest = inherit === "latest" ? await latestVersion() : null;
    const source = promptSource(inherit, parentVersion, latest);
    const snapshot = compared ?? await review(source);
    if (live.current.signal.aborted) return;
    let asset = photo;
    if (card) {
      const prior = versions.find(v => v.parent?.version === card.version && v.parent.index === card.index &&
        record.assets.has(v.primaryAsset));
      const same = current?.version === card.version && current.index === card.index;
      asset = record.assets.get(same ? current.assetId : prior?.primaryAsset);
      if (!asset) {
        const response = await importLibraryImage(project, {kind:"output", project,
          version:card.version, index:card.index});
        asset = response.asset;
      }
    }
    if (!asset) throw new Error("原图无法载入，请刷新分支图。");
    await install(branchDocument(draft, snapshot.document, asset, card, uid, inherit), [asset]);
  }

  const failure = message || readFailure || (history?.pendingErrors?.length ? "部分任务暂时无法读取，请刷新重试。" : "");
  const home = useMapAction(restore);
  const manageCard = useMapAction(manageVersion);
  const continueCard = useMapAction(chooseSource);
  const startAtRoot = useMapAction(() => chooseSource(null));
  const inspectCard = useMapAction((card, info) => run(() => onInspect(card.version, info, live.current.signal)));
  const previewCard = useMapAction((card, cards, select) => onPreview({branchProject:project,
    items:branchPreviewItems(cards, select), index:cards.indexOf(card), onBranch:setPreviewSource}));
  const header = useMemo(() => <>
    <div className="branch-bar">
      <button className="branch-home" type="button" disabled={busy} aria-label="恢复首页"
        onClick={home}><ArrowLeft size={18}/>首页</button>
      <strong>分支图</strong>
      <button type="button" className="branch-more" disabled={busy || !versions.length} aria-label="分支图选项和色卡"
        onClick={() => tools.current?.showModal()}><Ellipsis size={22}/></button>
    </div>
    {failure && !fork && <div className="branch-failure" role="alert"><span>{failure}</span>
      <button type="button" onClick={() => {setMessage(""); setRefresh(r => r + 1);}}>刷新</button></div>}
  </>, [home, busy, versions.length, failure, fork]);

  return <dialog className="branch-workspace" ref={dialog} aria-label="分支图"
    onCancel={e => {if (e.target === e.currentTarget) {e.preventDefault(); void restore();}}}>
    {!history && !failure && !entered.current ?
      <div className="branch-loading"><span role="status">正在读取分支…</span>
        <button type="button" onClick={restore}>取消</button></div> :
    <div className="branch-frame" data-gallery-detail-motion={!reviewing && returned.current ? "previous" : undefined}>
    {history && versions.length > 0 ?
      <StableBranchMap {...{header, project, versions, current, rootPhoto, busy, tools, previewing}}
        suspended={Boolean(reviewing || fork || manage)}
        onManage={manageCard} onRoot={startAtRoot} onSnapshot={inspectCard}
        onPreview={previewCard} onContinue={continueCard}/> :
      <>{header}<div className="branch-empty"><GitFork size={38}/>
        {!history ? (failure ? "未能载入分支图" : "正在读取分支…") :
          <><strong>从首页开始第一轮</strong><span>生成后，每组图片都会出现在这里。</span>
            <button type="button" className="primary-button" onClick={restore}>返回首页</button></>}
      </div></>}
    {busy && !fork && <span className="branch-loading" role="status">正在载入…</span>}
    </div>}
    {manage && <BranchManage action={manage} beforeDelete={beforeDelete} onChanged={changed}
      onClose={() => setManage(null)}/>}
    {fork && <PromptChoice {...{fork,busy}} error={message} onChoose={mode => run(() => start(mode))}
      onClose={() => {setFork(null);setMessage("");}}/>}
  </dialog>;
}
