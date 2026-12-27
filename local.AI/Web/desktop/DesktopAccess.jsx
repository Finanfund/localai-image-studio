import {useEffect, useRef, useState} from "react";
import {ArrowRight, Eye, EyeOff, LockKeyhole, Monitor, RefreshCw, WifiOff} from "lucide-react";
import {api, withRequestTimeout} from "@workbench/api";
import mountain from "../../Android/app/src/main/res/drawable-nodpi/launcher_paper_mountain.png";

const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
const tls = location.protocol === "https:";

export function DesktopAccess({connected, onRetry, onLogin}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [revealed, setRevealed] = useState(false);
  const input = useRef(null);
  const attempt = useRef(null);
  const allowed = tls || local;
  useEffect(() => () => attempt.current?.abort(), []);
  useEffect(() => {
    if (connected && !document.querySelector("dialog[open]")) input.current?.focus({preventScroll:true});
  }, [connected]);
  async function submit(event) {
    event.preventDefault();
    if (!connected || !allowed || attempt.current) return;
    const owner = attempt.current = new AbortController();
    const password = input.current.value;
    setPending(true);
    setRevealed(false);
    setError("");
    try {
      await withRequestTimeout(async signal => {
        await api("/api/login", {method:"POST", signal, redirect:"error", body:{password}});
        // A successful password check can still leave Safari without a cookie.
        const session = await api("/api/session", {signal, redirect:"error", cache:"no-store"});
        if (!session.signedIn) throw new Error("未能保存登录状态。请允许此网站使用 Cookie 后重试。");
      }, 15000, "登录超时，请确认能连接工作台后重试。", owner.signal);
      if (!owner.signal.aborted) onLogin();
    } catch (issue) {
      if (owner.signal.aborted) return;
      setError(issue instanceof TypeError ? "无法连接工作台，请检查网络后重试。" : issue.message);
      input.current?.select();
    } finally {
      if (attempt.current === owner) attempt.current = null;
      if (!owner.signal.aborted) setPending(false);
    }
  }
  const Icon = connected === false ? WifiOff : tls ? LockKeyhole : Monitor;
  return <main className="desk-access" aria-labelledby="access-title">
    <section>
      <img src={mountain} className="access-landscape" alt=""/>
      <div className="access-body">
        <div className="access-host" data-online={connected === true && allowed}>
          <Icon size={15}/>
          <span>{tls ? "HTTPS" : local ? "本机" : "HTTP"}</span>
          <span>{location.host}</span>
        </div>
        <h1 id="access-title">{!allowed ? "请使用 HTTPS" : connected === null ? "正在连接工作台…" :
          connected ? "登录工作台" : "暂时无法连接"}</h1>
        {!allowed ? <p>请在本机打开工作台的回环地址。</p> :
          connected === false ? <>
            <p role="status">请确认本机工作台正在运行。</p>
            <button type="button" className="primary-button" onClick={onRetry}><RefreshCw size={17}/>重新连接</button>
          </> : connected ? <form onSubmit={submit} aria-busy={pending}>
            <label htmlFor="desktop-password">访问密码</label>
            <div className="access-password">
              <input id="desktop-password" name="password" ref={input} type={revealed ? "text" : "password"}
                autoComplete="current-password" spellCheck={false} autoCapitalize="none" readOnly={pending}
                required onChange={() => error && setError("")}/>
              <button type="button" className="desk-icon" disabled={pending} title={revealed ? "隐藏密码" : "显示密码"}
                aria-label={revealed ? "隐藏密码" : "显示密码"} onClick={() => setRevealed(old => !old)}>
                {revealed ? <EyeOff/> : <Eye/>}
              </button>
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
            <button type="submit" className="primary-button" disabled={pending}>{pending ? "登录中…" : "登录"}<ArrowRight size={17}/></button>
          </form> : null}
      </div>
    </section>
  </main>;
}
