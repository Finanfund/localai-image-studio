import {useCallback, useEffect, useRef, useState} from "react";
import {CircleAlert, Power, WifiOff} from "lucide-react";
import {api, withRequestTimeout} from "./api";

const endpoint = "/api/service";
const serviceStates = new Set(["off", "starting", "running", "stopping", "error"]);
const labels = {off: "工作台待机", starting: "正在启动工作台", running: "工作台运行中",
  stopping: "正在停止工作台", error: "工作台出现问题", legacy: "工作台运行中"};
const transitions = new Set(["starting", "stopping"]);

function readStatus(status) {
  if (!serviceStates.has(status?.state) || typeof status.step !== "string" ||
      typeof status.busy !== "boolean" || typeof status.canStop !== "boolean" ||
      typeof status.token !== "string" || !status.token) {
    throw new Error("服务器返回的工作台状态无效。");
  }
  return status;
}

async function getStatus(signal) {
  try {
    return readStatus(await api(endpoint, {signal, cache: "no-store"}));
  } catch (issue) {
    if (issue.status === 404) return {state: "legacy"};
    throw issue;
  }
}

function canRequest(status, action) {
  if (!status || status.busy) return false;
  if (action === "unload") return status.state === "running" || status.state === "legacy";
  return action === "start" ? status.state === "off" || status.state === "error" :
    status.state === "running" && status.canStop;
}

async function modelCache(signal, unload = false) {
  const data = await api(unload ? "/api/model-cache/unload" : "/api/model-cache",
    {method: unload ? "POST" : "GET", signal, cache: "no-store"});
  if (typeof data?.loaded !== "boolean" || typeof data.busy !== "boolean") {
    throw new Error("服务器返回的模型状态无效。");
  }
  return data;
}

export function useServiceControl(signedIn, connected, setConnected, onLogout) {
  const session = useRef(null);
  const command = useRef(null);
  const [status, setStatus] = useState(null);
  const [phase, setPhase] = useState("");
  const [error, setError] = useState("");
  const transitioning = transitions.has(status?.state);
  const standby = status?.state === "off" || status?.state === "error";

  const refresh = useCallback((owner = null) => {
    const active = session.current;
    if (!active || (command.current && command.current !== owner)) return;
    if (active.request) return active.request;
    const {signal} = active.lifetime;
    active.request = withRequestTimeout(getStatus, 8000, "等待服务器状态超时。", signal)
      .then((value) => {
        if (signal.aborted) return;
        setStatus(value);
        setConnected(true);
        return value;
      })
      .catch((issue) => {
        if (signal.aborted) return;
        if (issue.status === 401) onLogout();
        else setConnected(false);
      })
      .finally(() => {active.request = null;});
    return active.request;
  }, [onLogout, setConnected]);

  useEffect(() => {
    if (!signedIn) {
      setStatus(null);
      setPhase("");
      setError("");
      return;
    }
    const lifetime = new AbortController();
    session.current = {lifetime, request: null};
    function onResume() {
      if (!document.hidden) void refresh();
    }
    window.addEventListener("online", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("pageshow", onResume);
    document.addEventListener("visibilitychange", onResume);
    void refresh();
    return () => {
      lifetime.abort();
      session.current = null;
      command.current = null;
      window.removeEventListener("online", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("pageshow", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [signedIn, refresh]);

  useEffect(() => {
    if (!signedIn || phase || (connected !== false && !transitioning && !standby)) return;
    const delay = connected === false ? 5000 : transitioning ? 1200 : 20000;
    const timer = setInterval(() => {if (!document.hidden) void refresh();}, delay);
    return () => clearInterval(timer);
  }, [signedIn, phase, connected, transitioning, standby, refresh]);

  async function request(action, prepare) {
    const active = session.current;
    if (!active || connected !== true || command.current || !canRequest(status, action)) return false;
    const owner = {action};
    const stopping = action === "stop";
    const unloading = action === "unload";
    const {signal} = active.lifetime;
    command.current = owner;
    setPhase(unloading ? "正在检查工作台状态…" : stopping ? "正在保存当前修改…" : "正在提交启动请求…");
    setError("");
    try {
      if (prepare) await prepare();
      if (signal.aborted) return false;
      // Wait for any read started before the tap, then validate the current state and token.
      await active.request;
      const fresh = await refresh(owner);
      if (signal.aborted) return false;
      if (!fresh) throw new Error("暂时无法连接服务器，请检查连接后重试。");
      if (!canRequest(fresh, action)) throw new Error(stopping ? "工作台当前无法停止，请查看状态。" : "工作台状态已变化，请查看状态。");
      if (unloading) {
        setPhase("正在释放模型占用的内存和显存…");
        const cache = await withRequestTimeout((s) => modelCache(s, true), 15000,
          "等待移除模型超时，请查看最新模型状态。", signal);
        if (cache.loaded) throw new Error("模型仍在使用，请稍后重试。");
        return !signal.aborted;
      }
      if (stopping) setPhase("正在提交停止请求…");
      try {
        const value = readStatus(await withRequestTimeout((requestSignal) => api(endpoint, {
          method: "POST", signal: requestSignal, body: {action}, headers: {"X-LocalAI-Control": fresh.token},
        }), 8000, "等待服务器响应超时。", signal));
        if (signal.aborted) return false;
        setStatus(value);
        return true;
      } catch (issue) {
        if (signal.aborted) return false;
        if (issue.status === 401) {onLogout(); return false;}
        // Reconcile a lost reply by reading status. Never resend a command automatically.
        setPhase(`正在确认${stopping ? "停止" : "启动"}状态…`);
        const actual = await refresh(owner);
        if (signal.aborted) return false;
        if (issue.status === 409 || issue.status === 403) throw issue;
        if (stopping ? ["stopping", "off"].includes(actual?.state) : ["starting", "running"].includes(actual?.state)) return true;
        throw new Error(`未能确认${stopping ? "停止" : "启动"}请求，请查看工作台状态。`);
      }
    } catch (issue) {
      if (!signal.aborted) {
        if (issue.status === 401) onLogout();
        else setError(issue.message);
        if (issue.status === 503) void refresh(owner);
      }
      return false;
    } finally {
      if (command.current === owner) {
        command.current = null;
        setPhase("");
      }
    }
  }

  return {status, connected, phase, error, transitioning, refresh, request,
    stopping: () => command.current?.action === "stop"};
}

export function ServiceWelcome({service, retainedDraft, onRetry, openSettings}) {
  const {status, connected, phase, error, transitioning} = service;
  const offline = connected === false;
  const checking = connected === null || (!status && !offline);
  const waiting = checking || Boolean(phase) || (transitioning && !offline);
  const title = offline ? "暂时无法连接主机" : checking ? "正在检查工作台" : labels[status?.state];
  const details = offline ? "恢复连接后可查看工作台状态。" : phase ||
    (checking ? "正在获取主机上的服务状态。" : status?.state === "off" ? "主机已连接，启动后即可打开项目和图库。" : status?.step);
  const Icon = offline ? WifiOff : status?.state === "error" ? CircleAlert : Power;
  return <main className="service-welcome" aria-labelledby="service-title" data-state={offline ? "offline" : status?.state}>
    <section className="service-card">
      <div className="service-symbol" aria-hidden="true"><Icon size={31} strokeWidth={1.8}/></div>
      <div role="status" aria-live="polite">
        <h1 id="service-title">{title}</h1>
        <p>{waiting && <span className="spinner" aria-hidden="true"/>}{details}</p>
      </div>
      {retainedDraft && <p className="service-draft">此设备上的编辑已保留，工作台可用后可继续处理。</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {offline ? <button type="button" className="primary-button" onClick={onRetry}>重新连接</button> :
        canRequest(status, "start") && <button type="button" className="primary-button"
          disabled={connected !== true || waiting} onClick={() => void service.request("start")}>
          {status.state === "error" ? "重试启动" : "启动工作台"}</button>}
      <div className="service-actions">
        {!waiting && !offline && <button type="button" className="button quiet"
          onClick={() => void service.refresh()}>刷新状态</button>}
        <button type="button" className="button quiet" onClick={openSettings}>连接设置</button>
      </div>
    </section>
  </main>;
}

export function ServiceSettings({service, onStop, open}) {
  const [confirming, setConfirming] = useState("");
  const [cache, setCache] = useState(null);
  const [cacheError, setCacheError] = useState("");
  const {status, connected, phase, error, refresh} = service;
  const running = status?.state === "running" || status?.state === "legacy";
  useEffect(() => {
    if (!open || !running || connected !== true || phase) return;
    const lifetime = new AbortController();
    let timer;
    async function read() {
      try {
        if (!document.hidden) {
          const data = await withRequestTimeout(modelCache, 8000, "读取模型状态超时。", lifetime.signal);
          if (lifetime.signal.aborted) return;
          setCache(data);
          setCacheError("");
        }
      } catch (issue) {
        if (lifetime.signal.aborted) return;
        setCache(null);
        setCacheError(issue.message);
        if (issue.status === 401 || issue.status === 503) void refresh();
      }
      timer = setTimeout(read, 5000);
    }
    void read();
    return () => {lifetime.abort(); clearTimeout(timer);};
  }, [open, running, connected, phase, refresh]);
  if (!status) return null;
  const canStop = connected === true && canRequest(status, "stop");
  const canUnload = connected === true && canRequest(status, "unload") && cache?.loaded && !cache.busy && !phase;
  const components = { main: "主模型", encoder: "编码器", vae: "VAE" };
  const ramBytes = cache?.ramWeightBytes;
  const showWeights = connected === true && !cacheError && cache?.loaded === true &&
    Number.isFinite(ramBytes) && ramBytes >= 0;
  const placement = (inRam) => Object.entries(components)
    .filter(([key]) => cache.ramComponents.includes(key) === inRam)
    .map(([, label]) => label).join("、");
  const step = status.state === "running" && status.busy ? "有任务正在运行、排队或保存。" : status.step;
  async function unload() {
    if (await service.request("unload")) setCache({loaded: false, busy: false});
    setConfirming("");
  }
  return <section className="service-setting" aria-labelledby="service-setting-title">
    <div className="app-settings-row">
      <h3 id="service-setting-title"><Power size={17} aria-hidden="true"/> 工作台服务</h3>
      {status.state === "running" && !confirming && <button type="button" className="button service-stop"
        disabled={!canStop || Boolean(phase)} onClick={() => setConfirming("stop")}>停止工作台</button>}
    </div>
    <p className="muted" role="status">{phase && <span className="spinner" aria-hidden="true"/>}
      {phase || (connected === false ? "暂时无法连接主机" : step || labels[status.state])}</p>
    {error && <p className="error-text" role="alert">{error}</p>}
    {running && confirming !== "stop" && <div className="service-confirm">
      <div className="app-settings-row">
        <p className="muted" role="status">{connected !== true ? "模型状态未知" : cacheError ? "读取失败" :
          !cache ? "正在读取…" : cache.busy ? "生成队列忙" : cache.loaded ? "模型已加载" : "未加载模型"}</p>
        {!confirming && <button type="button" className="button" disabled={!canUnload}
          onClick={() => setConfirming("unload")}>从 RAM 中移除模型</button>}
      </div>
      {showWeights && <p className="muted">
        RAM 权重合计 {(ramBytes / 1024 ** 3).toFixed(2)} GiB
        {ramBytes === 0 ? " · SSD 模式" : Array.isArray(cache.ramComponents) && placement(true) && <>
          <br/>RAM · {placement(true)}
          {placement(false) && <><br/>SSD · {placement(false)}</>}
        </>}
      </p>}
      {cacheError && <p className="error-text" role="alert">{cacheError}</p>}
      {confirming === "unload" && <>
        <p>释放模型占用的内存和显存，工作台保持运行。下次生成时会重新加载模型。</p>
        <div className="service-actions">
          <button className="button" type="button" disabled={Boolean(phase)} onClick={() => setConfirming("")}>取消</button>
          <button className="button" type="button" disabled={!canUnload} onClick={() => void unload()}>确认移除</button>
        </div>
      </>}
    </div>}
    {confirming === "stop" && status.state === "running" && <div className="service-confirm">
      <p>先保存此设备的项目修改，再停止工作台。之后可以在待机页重新启动。</p>
      <div className="service-actions">
        <button className="button" type="button" disabled={Boolean(phase)} onClick={() => setConfirming("")}>取消</button>
        <button className="button service-stop" type="button" disabled={!canStop || Boolean(phase)}
          onClick={() => void onStop()}>确认停止</button>
      </div>
    </div>}
  </section>;
}
