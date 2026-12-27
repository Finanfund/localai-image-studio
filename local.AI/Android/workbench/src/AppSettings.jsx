import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {api, withRequestTimeout} from "./api";
import {useDialogLightDismiss, cancelSheet, closeSheet} from "./workspaceNavigation";
import {ServiceSettings} from "./ServiceControl";
import RecycleBin from "./RecycleBin";
import ProjectArchive from "./ProjectArchive";
import HomeLayoutSettings from "./HomeLayoutSettings";
import {DesktopHomeSettings} from "./desktopBridge";
import ProjectLayoutSettings from "./ProjectLayoutSettings";
import {projectLayouts} from "./projectLayouts";
import GridPinchSettings from "./GridPinchSettings.jsx";
import FilmstripSettings from "./FilmstripSettings";
import CompareSettings from "./CompareSettings";
import {compareLayout} from "./compareLayout";
import {filmstripLayout} from "./filmstripLayout";
import {readScale, scaleOptions, scaleFactor} from "./displayScale.js";
import {setMarqueePreference} from "./marqueeMotion.js";
import {AlignLeft, AlignRight, ChevronLeft, X} from "lucide-react";
import {themes, themeFor} from "./themes";
import ThemePicker from "./ThemePicker";
import {filmstripTick, maxHapticLevel, savedHapticLevel} from "./filmstripHaptics";
import "./motion.css";
import "./settingsGroups.css";

const desktop = import.meta.env.VITE_LOCALAI_DESKTOP === "1";
const retentionChoices = [["forever", "始终保留（默认）"], [300, "5 分钟"], [900, "15 分钟"],
  [1800, "30 分钟"], [3600, "1 小时"], [86400, "1 天"]];
const key = desktop ? "local.AI.desktop.settings.v1" : "local.AI.android.settings.v1";
function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    return {theme: themeFor(saved?.theme).id, scale: readScale(saved,desktop),
      homeLayouts: saved?.homeLayouts && typeof saved.homeLayouts === "object" ? saved.homeLayouts : {},
      projectLayouts: desktop ? undefined : projectLayouts(saved?.projectLayouts),
      referenceGray: Number.isInteger(saved?.referenceGray) ? Math.max(0, Math.min(100, saved.referenceGray)) : 85,
      unified: saved?.unified !== false, gallery: saved?.gallery !== false, taskAlignment: saved?.taskAlignment === "right" ? "right" : "left", singleImage: saved?.singleImage === true,
      randomSeed: saved?.randomSeed === true,
      imageTransitions: saved?.imageTransitions !== false, longPressCompare: saved?.longPressCompare === true,
      compareHaptics: saved?.compareHaptics !== false,
      scrollLongText: saved?.scrollLongText !== false,
      showPreviewArrows: desktop ? saved?.showPreviewArrows !== false : saved?.showPreviewArrows === true,
      linkPrompts: saved?.linkPrompts !== false,
      filmstrip: saved?.filmstrip !== false, filmstripHaptics: saved?.filmstripHaptics !== false,
      filmstripLayout: filmstripLayout(saved?.filmstripLayout),
      compareLayout: compareLayout(saved?.compareLayout),
      hapticStrength: savedHapticLevel(saved),
      maskLoupeMode: saved?.maskLoupeMode === "fixed" ? "fixed" : "follow",
      previewQuality: !desktop && saved?.previewQuality === "heic" ? "heic" : "original"};
  } catch {
    return {theme: themes[0].id, scale: 100, unified: true, gallery: true, taskAlignment: "left", singleImage: false, imageTransitions: true, referenceGray: 85, filmstripLayout: filmstripLayout(), compareLayout: compareLayout(),
      projectLayouts: desktop ? undefined : projectLayouts(),
      scrollLongText: true,
      randomSeed: false, filmstrip: true, filmstripHaptics: true, compareHaptics: true, longPressCompare: false, showPreviewArrows: desktop, hapticStrength: savedHapticLevel(), linkPrompts: true, maskLoupeMode: "follow", previewQuality: "original"};
  }
}

export function useAppSettings() {
  const [settings, setSettings] = useState(readSettings);
  useLayoutEffect(() => {
    setMarqueePreference(settings.scrollLongText);
  }, [settings.scrollLongText, settings.scale]);
  useLayoutEffect(() => {
    if (desktop) return;
    window.localaiNativePreview?.postMessage(JSON.stringify({action: "theme", theme: "tide", palette: settings.theme}));
  }, [settings.theme]);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--app-scale", scaleFactor(settings.scale,desktop));
    document.documentElement.style.setProperty("--reference-gray", settings.referenceGray / 100);
    document.documentElement.dataset.theme = "tide";
    document.documentElement.dataset.palette = settings.theme;
    try {localStorage.setItem(key, JSON.stringify(desktop ? settings : {...settings,scaleBase:90}));} catch { /* Retain preferences until this session closes. */ }
  }, [settings]);
  return [settings, (changes) => setSettings((current) => ({...current, ...changes}))];
}

function ModelRetention({open, available, waitingForService}) {
  const [seconds, setSeconds] = useState(undefined);
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !available || saving) return;
    const lifetime = new AbortController();
    withRequestTimeout((signal) => api("/api/model-cache", {signal}), 8000, "读取模型保留时间超时。", lifetime.signal)
      .then((data) => {
        if (lifetime.signal.aborted) return;
        setSeconds(data.retentionSeconds);
        setReadError("");
      })
      .catch((issue) => {if (!lifetime.signal.aborted) setReadError(issue.message);});
    return () => lifetime.abort();
  }, [open, available, saving]);

  async function save(choice) {
    setSaving(true);
    setError("");
    try {
      const data = await withRequestTimeout((signal) => api("/api/model-cache", {method: "PUT", signal,
        body: {retentionSeconds: choice === "forever" ? null : Number(choice)}}), 8000, "保存模型保留时间超时。");
      setSeconds(data.retentionSeconds);
    } catch (issue) {
      setError(issue.message);
    } finally {
      setSaving(false);
    }
  }

  const selected = seconds === undefined ? "" : seconds ?? "forever";
  return <>
    <label className="app-settings-row">
      <span>模型保留时间</span>
      <select value={available ? selected : ""} disabled={!available || seconds === undefined || saving}
        onChange={(event) => void save(event.target.value)}>
        {(!available || seconds === undefined) && <option value="">{!available ?
          (waitingForService ? "工作台启动后可设置" : "连接并登录后可设置") : readError ? "读取失败" : "正在读取…"}</option>}
        {retentionChoices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    {(error || readError) && <p className="error-text" role="alert">{error || readError}</p>}
  </>;
}

const gibibyte = 1024 ** 3;

function cacheLimitText(bytes) {
  // Keep user-entered decimals short while round-tripping the exact byte limit.
  for (let digits = 0; digits <= 10; digits++) {
    const value = (bytes / gibibyte).toFixed(digits);
    if (Math.round(Number(value) * gibibyte) === bytes) return value;
  }
  return String(bytes / gibibyte);
}

function validateCacheStatus(data) {
  if (!Number.isSafeInteger(data?.bytes) || data.bytes < 0 ||
      !Number.isSafeInteger(data.limitBytes) || data.limitBytes < 0) throw new Error("缓存信息无效。");
  return data;
}

function cacheHeaders(action, cloud) {
  const headers = {"X-LocalAI-Android-Action": action};
  if (cloud) headers["X-LocalAI-Android-Cache"] = "cloud";
  return headers;
}

function ImageCache({open, cloud = false}) {
  const name = cloud ? "云盘缓存" : "生图缓存";
  const inputId = cloud ? "cloud-cache-limit" : "cache-limit";
  const hintId = inputId + "-hint";
  const statusRequest = useRef(null);
  const [status, setStatus] = useState(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || pending) return;
    const lifetime = new AbortController();
    statusRequest.current = lifetime;
    setStatus(null);
    setError("");
    setMessage("");
    withRequestTimeout((signal) => api("/_android/preview-cache", {signal,
      headers: cacheHeaders("preview-cache-status", cloud)}), 30000, `读取${name}超时。`, lifetime.signal)
      .then((data) => {
        if (lifetime.signal.aborted) return;
        setStatus(validateCacheStatus(data));
        setDraft(cacheLimitText(data.limitBytes));
      })
      .catch((issue) => {if (!lifetime.signal.aborted) setError(issue.message);});
    return () => lifetime.abort();
  }, [open, cloud]);

  const value = draft.trim().replace(",", ".");
  const limitBytes = Math.round(Number(value) * gibibyte);
  const valid = /^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number.isSafeInteger(limitBytes) &&
    (limitBytes > 0 || !/[1-9]/.test(value));
  const disabled = !!pending || !status;
  const canApply = !disabled && valid && limitBytes !== status.limitBytes;
  function edit(text) {
    setDraft(text);
    setMessage("");
    setError("");
  }

  async function update(action) {
    const resize = action === "resize";
    if (pending || (resize && !canApply)) return;
    statusRequest.current?.abort();
    setPending(action);
    setMessage("");
    setError("");
    try {
      const headers = cacheHeaders(resize ? "preview-cache-resize" : "preview-cache-clear", cloud);
      if (resize) headers["X-LocalAI-Android-Limit-Bytes"] = String(limitBytes);
      const data = await withRequestTimeout((signal) => api("/_android/preview-cache", {method: "POST", signal,
        headers}), 60000, `${name}操作超时，请重新打开设置确认。`);
      setStatus(validateCacheStatus(data));
      if (resize || !status) setDraft(cacheLimitText(data.limitBytes));
      setMessage(name + (resize ? "上限已保存。" : "已清理。"));
    } catch (issue) {
      setError(issue.message);
    } finally {
      setPending("");
    }
  }

  const bytes = status?.bytes;
  const size = !status ? (error ? "读取失败" : "读取中…") : bytes >= gibibyte
    ? `${(bytes / gibibyte).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return <div className="image-cache" role="group" aria-label={name}>
    <div className="app-settings-row">
      <span>{name} · {size}
        {status && <small className="single-image-note">当前上限 {status.limitBytes === 0 ? "不限" :
          cacheLimitText(status.limitBytes) + " GiB"}</small>}</span>
      <button type="button" className="button" disabled={!!pending} onClick={() => void update("clear")}>
        {pending === "clear" ? "清理中…" : "清理" + name}</button>
    </div>
    <p className="muted cache-note">{cloud ? "云盘缩略图和大图预览保存在本机。清理缓存不会删除云盘文件。" :
      "项目和图库的缩略图与大图预览保存在本机。清理缓存不会删除项目原图。"}</p>
    <div className="cache-limit">
      <label htmlFor={inputId}>上限（GiB）</label>
      <input id={inputId} type="text" inputMode="decimal" value={draft} disabled={disabled}
        aria-label={name + "上限（GiB）"} aria-describedby={hintId} aria-invalid={!!status && !valid}
        onChange={event => edit(event.target.value)}
        onKeyDown={event => {if (event.key === "Enter") {event.preventDefault(); void update("resize");}}}/>
      <button type="button" className="button" aria-label={"应用" + name + "上限"} disabled={!canApply} onClick={() => void update("resize")}>
        {pending === "resize" ? "应用中…" : "应用"}</button>
    </div>
    <div className="cache-presets" role="group" aria-label={name + "上限预设"}>
      {[1, 5, 10, 0].map(choice => <button type="button" className="button" key={choice}
        disabled={disabled} aria-pressed={valid && limitBytes === choice * gibibyte}
        onClick={() => edit(String(choice))}>{choice ? choice + " GiB" : "不限"}</button>)}
    </div>
    <p id={hintId} className="muted cache-note">输入 0 表示不限，默认 1 GiB。系统仍可清理缓存。</p>
    {status && !valid && <p className="error-text" role="alert">请输入 0 或有效的正数，可用小数。</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {message && <p className="muted" role="status">{message}</p>}
  </div>;
}

function HapticLevel({level, onChange}) {
  return <div className="haptic-level">
    <div><label htmlFor="haptic-level">触感强度</label>
      <button type="button" className="button" onClick={() => filmstripTick(level)}>试振</button>
    </div>
    <input id="haptic-level" type="range" min="1" max={maxHapticLevel} step="1" value={level}
      aria-valuetext={level + " 档，共 " + maxHapticLevel + " 档"} onChange={event => {
        const value = event.target.valueAsNumber;
        onChange({hapticStrength: value});
        filmstripTick(value);
      }}/>
    <div className="haptic-marks" aria-hidden="true">
      <span>轻</span><span data-active="true">{level} / {maxHapticLevel}</span><span>强</span>
    </div>
  </div>;
}

function SettingsGroup({title, status, children}) {
  return <section className="settings-group" aria-label={title}>
    <h3>{title}{status && <span role="status">{status}</span>}</h3>
    {children}
  </section>;
}

export default function AppSettings({dialog, settings, onChange, connected, open, session, onClose, serverAvailable, service, onStop, onRestored, onLogout}) {
  const dismiss = useDialogLightDismiss(dialog);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  async function logout() {
    setLoggingOut(true);
    setLogoutError("");
    try {
      await onLogout();
    } catch (issue) {
      setLogoutError(issue?.message || "退出登录失败，请重试。");
    } finally {
      setLoggingOut(false);
    }
  }
  const controlBusy = loggingOut || Boolean(service?.phase);
  const waitingForService = ["off", "starting", "stopping", "error"].includes(service?.status?.state);
  return <><dialog ref={dialog} className="app-settings settings-page" aria-labelledby="app-settings-title" onClose={onClose}
    onCancel={(event) => {if (controlBusy) event.preventDefault(); else cancelSheet(event);}} {...dismiss}>
    <header>
      <button type="button" className="page-back" disabled={controlBusy} aria-label={desktop ? "关闭设置" : "返回"} onClick={() => closeSheet(dialog.current)}>{desktop ? <X/> : <ChevronLeft/>}</button>
      <h2 id="app-settings-title">设置</h2>
      {desktop && onLogout && <button type="button" className="button desktop-logout" disabled={controlBusy}
        onClick={logout}>{loggingOut ? "正在退出…" : "退出登录"}</button>}
    </header>
    <form method="dialog" onSubmit={event => {event.preventDefault(); if (!controlBusy) closeSheet(dialog.current);}}>
      <div className="settings-column">
      {!desktop && <SettingsGroup title="工作台连接" status={connected === false ? "离线" : connected ? "已连接" : "连接中"}>
        <p className="muted">请通过 USB 连接电脑，启动工作台并设置 ADB 反向端口转发。连接后使用电脑端的访问密码登录。</p>
      </SettingsGroup>}
      {logoutError && <p role="alert" className="error-text">{logoutError}</p>}
      <SettingsGroup title="工作台与模型">
        {service && <ServiceSettings key={session} open={open} service={service} onStop={onStop}/>}
        <ModelRetention open={open} available={serverAvailable} waitingForService={waitingForService}/>
      </SettingsGroup>
      <SettingsGroup title="外观与布局">
        <ThemePicker {...{open, settings, onChange}}/>
        {!desktop && open && <HomeLayoutSettings {...{settings, onChange}}/>}
        {!desktop && open && <ProjectLayoutSettings settings={settings} onChange={onChange}/>}
        <div className="app-settings-row task-alignment-row">
          <span>长文字显示</span>
          <div className="task-alignment-control" role="group" aria-label="长文字显示">
            <button type="button" aria-pressed={settings.scrollLongText !== false} onClick={() => onChange({scrollLongText:true})}>滚动</button>
            <button type="button" aria-pressed={settings.scrollLongText === false} onClick={() => onChange({scrollLongText:false})}>省略号</button>
          </div>
        </div>
        <label className="app-settings-row">
          <span>界面缩放</span>
          <select value={settings.scale} onChange={(event) => onChange({scale: Number(event.target.value)})}>
            {scaleOptions(settings.scale,desktop).map((scale) => <option key={scale} value={scale}>{scale}%</option>)}
          </select>
        </label>
        {open && <GridPinchSettings/>}
      </SettingsGroup>
      <SettingsGroup title="生成与编辑">
        <label className="app-settings-row toggle-row">
          <span>每次新任务随机 Seed<small className="single-image-note">仅提交时随机，保留项目中的 Seed</small></span>
          <input type="checkbox" role="switch" checked={settings.randomSeed}
            onChange={event => onChange({randomSeed: event.target.checked})}/>
        </label>
        <label className="app-settings-row toggle-row">
          <span>单张模式<small className="single-image-note">只用一张参考图，新导入的自动选中</small></span>
          <input type="checkbox" role="switch" checked={settings.singleImage}
            onChange={event => onChange({singleImage: event.target.checked})}/>
        </label>
        <label className="app-settings-row toggle-row">
          <span>提示词模块显示与启用联动</span>
          <input type="checkbox" role="switch" checked={settings.linkPrompts}
            onChange={(event) => onChange({linkPrompts: event.target.checked})}/>
        </label>
        <label className="app-settings-row">
          <span>蒙版放大预览</span>
          <select value={settings.maskLoupeMode} onChange={(event) => onChange({maskLoupeMode: event.target.value})}>
            <option value="follow">{desktop ? "跟随指针" : "跟随触点"}</option>
            <option value="fixed">固定预览框</option>
          </select>
        </label>
      </SettingsGroup>
      </div>
      <div className="settings-column">
      {desktop && open && <DesktopHomeSettings settings={settings} onChange={onChange}/>}
      <SettingsGroup title="图片预览">
        {!desktop && <label className="app-settings-row">
          <span>图片预览质量</span>
          <select value={settings.previewQuality || "original"} onChange={(event) => onChange({previewQuality: event.target.value})}>
            <option value="original">原图（PNG / JPEG）</option>
            <option value="heic">HEIC 副本（同分辨率）</option>
          </select>
        </label>}
        <label className="app-settings-row toggle-row">
          <span>统一预览参考图和结果</span>
          <input type="checkbox" role="switch" checked={settings.unified} onChange={(event) => onChange({unified: event.target.checked})}/>
        </label>
        <label className="app-settings-row toggle-row">
          <span>图库按显示顺序连续预览</span>
          <input type="checkbox" role="switch" checked={settings.gallery} onChange={(event) => onChange({gallery: event.target.checked})}/>
        </label>
        <div className="app-settings-row task-alignment-row">
          <span id="task-alignment-label">单排任务对齐</span>
          <div className="task-alignment-control" role="group" aria-labelledby="task-alignment-label">
            <button type="button" aria-pressed={settings.taskAlignment !== "right"} onClick={() => onChange({taskAlignment: "left"})}>
              <AlignLeft size={16} aria-hidden="true"/>左对齐
            </button>
            <button type="button" aria-pressed={settings.taskAlignment === "right"} onClick={() => onChange({taskAlignment: "right"})}>
              <AlignRight size={16} aria-hidden="true"/>右对齐
            </button>
          </div>
        </div>
        {open && <CompareSettings settings={settings} onChange={onChange}/>}
        {!desktop && <label className="app-settings-row toggle-row">
          <span>长按查看参考图<small className="single-image-note">长按生成图查看当时的主图，松手恢复</small></span>
          <input type="checkbox" role="switch" checked={settings.longPressCompare}
            onChange={event => onChange({longPressCompare: event.target.checked})}/>
        </label>}
        <label className="app-settings-row toggle-row">
          <span>显示预览左右箭头</span>
          <input type="checkbox" role="switch" checked={settings.showPreviewArrows}
            onChange={event => onChange({showPreviewArrows: event.target.checked})}/>
        </label>
        <label className="app-settings-row toggle-row">
          <span>显示预览胶片条</span>
          <input type="checkbox" role="switch" checked={settings.filmstrip}
            onChange={event => onChange({filmstrip: event.target.checked})}/>
        </label>
        {open && <FilmstripSettings value={settings.filmstripLayout} onChange={onChange}/>}
        <label className="app-settings-row toggle-row">
          <span>预览上一张和下一张时播放动画</span>
          <input type="checkbox" role="switch" checked={settings.imageTransitions}
            onChange={(event) => onChange({imageTransitions: event.target.checked})}/>
        </label>
      </SettingsGroup>
      {!desktop && <SettingsGroup title="触感反馈">
        <label className="app-settings-row toggle-row">
          <span>长按对照触感<small className="single-image-note">显示参考图和松手恢复时各振一下</small></span>
          <input type="checkbox" role="switch" disabled={!settings.longPressCompare}
            checked={settings.longPressCompare && settings.compareHaptics}
            onChange={event => onChange({compareHaptics: event.target.checked})}/>
        </label>
        <label className="app-settings-row toggle-row">
          <span>胶片滑动触感</span>
          <input type="checkbox" role="switch" disabled={!settings.filmstrip}
            checked={settings.filmstrip && settings.filmstripHaptics}
            onChange={event => onChange({filmstripHaptics: event.target.checked})}/>
        </label>
        {(settings.filmstrip && settings.filmstripHaptics || settings.longPressCompare && settings.compareHaptics) &&
          <HapticLevel level={settings.hapticStrength} onChange={onChange}/>}
      </SettingsGroup>}
      <SettingsGroup title="存储与回收站">
        {open && <ProjectArchive key={"archive-" + session} serverAvailable={serverAvailable} onRestored={onRestored}/>}
        {open && <RecycleBin key={"bin-" + session} settings={settings} serverAvailable={serverAvailable} onRestored={onRestored}/>}
        {!desktop && <>
          <ImageCache open={open}/>
          <ImageCache open={open} cloud/>
        </>}
      </SettingsGroup>
      </div>
    </form>
  </dialog></>;
}
