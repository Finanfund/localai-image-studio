import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Keyboard, Upload, X} from "lucide-react";
import icon from "../../Android/app/src/main/res/drawable-nodpi/launcher_paper_mountain.png";
import {api, withRequestTimeout} from "@workbench/api";
import {useDialogLightDismiss} from "@workbench/workspaceNavigation";

export function Brand() {
  return <strong className="desk-brand"><img width="29" height="29" src={icon} alt=""/><span>LocalAI</span></strong>;
}

const help = [
  ["切换工作区", "Alt / ⌥ + 1 – 4"], ["调整标签顺序", "拖动或聚焦后 ⌥ / Alt + ← →"], ["项目列表", "Ctrl / ⌘ + K"],
  ["保存草稿", "Ctrl / ⌘ + S"], ["生成或加入队列", "Ctrl / ⌘ + Enter"],
  ["生成参数", "P"], ["查看队列", "Q"], ["切换图片", "←  →  或双指横滑"],
  ["对照提交时的主图", "按住空格"], ["打开大图", "F"], ["缩放大图", "滚轮、捏合或双击"],
  ["还原缩放", "0"], ["调整图库密度", "Ctrl / ⌘ + 滚轮"], ["返回或关闭", "Esc"],
  ["显示快捷键", "?"],
];

export function DesktopTools() {
  const modal = useRef(null);
  const dismiss = useDialogLightDismiss(modal);
  return <><button type="button" className="desk-icon desk-shortcuts" title="快捷键 (?)" aria-label="快捷键"
    onClick={() => modal.current.showModal()}><Keyboard size={21}/></button>
    <dialog ref={modal} {...dismiss} className="desk-dialog desk-help" aria-label="快捷键">
      <header><h2>快捷键</h2><button className="desk-icon" onClick={() => modal.current.close()} aria-label="关闭"><X/></button></header>
      <dl>{help.map(([name, keys]) => <div key={name}><dt>{name}</dt><dd><kbd>{keys}</kbd></dd></div>)}</dl>
      <p>将图片拖到首页或粘贴截图，即可添加参考图。右键点击提示词模块可打开菜单。</p>
    </dialog></>;
}

export const inField = target => !!target?.closest?.("input,textarea,select,[contenteditable=true],[role=textbox]");
export const blocked = event => event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]");

export function useWindowEvent(type, handle, enabled = true) {
  const latest = useRef(handle);
  useLayoutEffect(() => { latest.current = handle; });
  useEffect(() => {
    if (!enabled) return;
    const listener = event => latest.current(event);
    window.addEventListener(type, listener);
    return () => window.removeEventListener(type, listener);
  }, [type, enabled]);
}

export function DesktopSession({mode, tabOrder, switchTab, inReview, online, projectId, parameters,
  projectPicker, workspaceRunning, pageVisible, record, onError, onRefresh, onSave, busy, onUpload}) {
  const [drag, setDrag] = useState(false);
  const [pending, setPending] = useState(0);
  const [remote, setRemote] = useState(null);
  const home = workspaceRunning && mode === "project" && !inReview && !!projectId;
  const canImport = home && online && !busy;
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    const previous = previousMode.current;
    previousMode.current = mode;
    if (!workspaceRunning || previous === mode || inReview || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const page = document.querySelector('[data-workspace-page="' + mode + '"]');
    if (!page) return;
    // Leave the viewport opaque and move only horizontally. The fixed
    // generation dock is outside the page so it stays in place.
    const offset = tabOrder.indexOf(mode) > tabOrder.indexOf(previous) ? 1 : -1;
    const transition = page.animate(
      [{translate:offset * 18 + "px 0"}, {translate:"0px 0"}],
      {duration:215, easing:"cubic-bezier(.18,.82,.2,1)"});
    return () => transition.cancel();
  }, [mode, workspaceRunning, inReview, tabOrder]);
  useLayoutEffect(() => {
    const header = document.querySelector(".app-header");
    const observer = new ResizeObserver(() => {
      if (header.offsetHeight) document.documentElement.style.setProperty("--desktop-gallery-header", header.offsetHeight + "px");
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  // A draft-only PUT doesn't advance the gallery revision. Check lightweight
  // project metadata without replacing a live editor.
  useEffect(() => {
    if (!home || !pageVisible || !online) return;
    const lifetime = new AbortController();
    let timer;
    async function check() {
      try {
        const {projects} = await withRequestTimeout(signal => api("/api/projects", {signal, cache:"no-store"}),
          8000, "检查项目超时", lifetime.signal);
        if (lifetime.signal.aborted) return;
        setRemote(projects.find(item => item.id === projectId) ?? null);
      } catch { /* Service and status polls handle reconnection and login. */ }
      if (!lifetime.signal.aborted) timer = setTimeout(check, 10000);
    }
    timer = setTimeout(check, 1500);
    return () => {lifetime.abort(); clearTimeout(timer);};
  }, [projectId, home, online, pageVisible]);

  useWindowEvent("keydown", event => {
    if (blocked(event) || event.repeat) return;
    const key = event.key.toLowerCase();
    const modified = event.ctrlKey || event.metaKey;
    if (key === "escape" && !inField(event.target)) {
      if (!window.dispatchEvent(new CustomEvent("localai:back", {cancelable:true}))) event.preventDefault();
      return;
    }
    if (inReview) return;
    if (modified && !event.altKey) {
      if (key === "k" && !busy) {
        event.preventDefault();
        projectPicker.current.showModal();
      } else if (home && key === "s") {
        event.preventDefault();
        void onSave().catch(onError);
      } else if (home && key === "enter" && canImport && !pending) {
        // Never map repeated submit to stopping a running job.
        event.preventDefault();
        document.querySelector(".mobile-dock:not([hidden]) .primary-button:not(.generation-stop)")?.click();
      }
      return;
    }
    if (inField(event.target) || modified) return;
    if (event.altKey && /^Digit[1-4]$/.test(event.code)) {
      event.preventDefault();
      switchTab(tabOrder[Number(event.code.at(-1)) - 1]);
    } else if (event.altKey) return;
    else if (key === "?") document.querySelector(".desk-shortcuts")?.click();
    else if (home && key === "p") parameters.current?.showModal();
  }, workspaceRunning);

  async function addFiles(list) {
    const images = [...list].filter(file => file.type.startsWith("image/") || /\.(heic|heif|tiff?|bmp|png|jpe?g|webp|gif)$/i.test(file.name));
    if (!images.length) {onError(new Error("请选择图片文件。"));return;}
    setPending(n => n + images.length);
    try {await onUpload(images);} finally {setPending(n => n - images.length);}
  }
  useWindowEvent("dragover", event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const allowed = canImport && !document.querySelector("dialog[open]");
    event.dataTransfer.dropEffect = allowed ? "copy" : "none";
    setDrag(allowed);
  });
  useWindowEvent("dragleave", event => {if (!event.relatedTarget) setDrag(false);});
  useWindowEvent("drop", event => {
    setDrag(false);
    if (event.defaultPrevented || !event.dataTransfer.files.length) return;
    event.preventDefault();
    if (canImport && !document.querySelector("dialog[open]")) void addFiles(event.dataTransfer.files);
  });
  useWindowEvent("paste", event => {
    if (blocked(event) || !event.clipboardData?.files.length || (inField(event.target) && event.clipboardData.getData("text/plain"))) return;
    event.preventDefault();
    void addFiles(event.clipboardData.files);
  }, canImport);
  useWindowEvent("blur", () => setDrag(false));
  const draft = record.current;
  const changed = home && remote?.id === projectId && remote.revision > draft?.revision && !draft.saving;
  if (!home) return null;
  return <>
    {drag && <div className="desk-drop"><Upload size={34}/>松开以添加参考图</div>}
    {pending > 0 && <div className="desk-notice" role="status">正在导入 {pending} 张图片…</div>}
    {changed && !draft.dirty && <div role="status" className="desk-notice">
      其他设备已更新此项目
      <button type="button" className="button" disabled={busy || !online || !!draft.mediaUpdates.size}
        onClick={() => {if (!draft.dirty && !draft.saving && !draft.mediaUpdates.size) void onRefresh().catch(onError);}}>载入最新草稿</button>
    </div>}
  </>;
}
