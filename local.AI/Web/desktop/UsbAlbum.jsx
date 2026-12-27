import {useEffect, useRef, useState} from "react";
import {Smartphone, Unplug, Usb, Wifi} from "lucide-react";
import {api, uid, withRequestTimeout} from "@workbench/api";
import {phonePhotos} from "@workbench/phonePhotos";

// Only a UI hint. The controller checks the actual sockets and session on every read.
export const usbAvailable = location.protocol === "http:" && ["127.0.0.1", "localhost"].includes(location.hostname);
const base = "/_android/phone/";
const none = {items: [], access:"none"};
const options = key => ({cache:"no-store", redirect:"error", headers:{"X-LocalAI-Phone":key}});

// Never enumerate a device on initial load or simply by opening the phone tab.
// The transient key belongs to one page. Old tabs cannot release a newer one.
export function usePhoneAlbum(active, paused, onIndex) {
  const [catalog, setCatalog] = useState(none);
  const [loading, setLoading] = useState(false);
  const [count, setCount] = useState(0);
  const [source, setSource] = useState("mtp");
  const [error, setError] = useState("");
  const lease = useRef(null);
  const request = useRef(null);
  const callback = useRef(onIndex);
  callback.current = onIndex;
  function clear() {
    const key = lease.current;
    lease.current = null;
    request.current?.abort();
    request.current = null;
    if (key) void fetch(base + "disconnect", {...options(key), method:"POST", keepalive:true}).catch(() => {});
  }
  function disconnect(message = "") {
    clear();
    setCatalog(none);
    setError(message);
    setLoading(false);
    callback.current(null);
  }
  useEffect(() => {
    const hide = () => disconnect();
    window.addEventListener("pagehide", hide);
    return () => {window.removeEventListener("pagehide", hide);clear();};
  }, []);
  useEffect(() => {
    if (!active || paused || !lease.current || (!loading && catalog === none)) return;
    const key = lease.current;
    const life = new AbortController();
    async function check() {
      try {
        const result = await withRequestTimeout(signal => api(base + "status", {...options(key), signal}), 5000,
          "连接超时", life.signal);
        if (lease.current !== key || life.signal.aborted) return;
        if (loading) setCount(result.count || 0);
        else if (!result.connected) disconnect("连接已结束，请重新连接。");
      } catch {
        if (!loading && !life.signal.aborted && key === lease.current) disconnect("连接已断开，请检查工作台和手机连接。");
      }
    }
    if (!loading) void check();
    const timer = setInterval(check, loading ? 2000 : 20000);
    return () => {clearInterval(timer);life.abort();};
  }, [active, paused, loading, catalog]);
  async function connect(transport) {
    if (!usbAvailable || request.current) return;
    setSource(transport);
    const controller = request.current = new AbortController();
    const key = lease.current ??= uid();
    setCount(0);
    setError("");
    setLoading(true);
    try {
      const settings = options(key);
      settings.headers["X-LocalAI-Source"] = transport;
      const page = await withRequestTimeout(signal => api(base + "access", {...settings, method:"POST", signal}),
        305000, "读取手机目录超时，请检查手机是否已解锁。", controller.signal);
      if (request.current !== controller) return;
      const next = phonePhotos(page);
      setCatalog(next);
      callback.current(next);
    } catch (issue) {
      if (request.current === controller) disconnect(issue.message || "无法读取手机目录。");
    } finally {
      if (request.current === controller) {request.current = null; setLoading(false);}
    }
  }
  return {catalog, loading, count, error, source, connect, refresh: () => connect(source), disconnect};
}

export function UsbControls({local, onDisconnect}) {
  function stop() {onDisconnect(); local.disconnect();}
  const adb = local.source === "adb";
  const ConnectionIcon = adb ? Wifi : Usb;
  const reading = local.count ? "已读取 " + local.count.toLocaleString() + " 张照片…" : "正在读取相机目录…";
  if (local.catalog.access === "full") return <div className="usb-connected">
    <ConnectionIcon size={16}/> {local.loading ? reading : (adb ? "ADB" : "USB") + " · DCIM/Camera"}
    <button className="button" onClick={stop}><Unplug size={15}/>断开</button>
  </div>;
  return <section className="usb-connect" aria-label="连接手机相册">
    <Smartphone size={38} strokeWidth={1.6}/>
    <h2>连接手机相册</h2>
    {local.loading ? <><span role="status">{adb ? "ADB" : "USB"} · {reading}</span>
      <button type="button" className="button" onClick={stop}>取消连接</button></> : <>
      <div className="phone-methods">
        <button type="button" onClick={() => local.connect("mtp")}><Usb size={21}/>
          <span><strong>USB 文件传输</strong><small>接上数据线，解锁后选择「文件传输」即可。</small></span>
        </button>
        <button type="button" onClick={() => local.connect("adb")}><Wifi size={21}/>
          <span><strong>ADB 调试连接</strong><small>使用已连接到这台电脑的无线或有线调试设备。</small></span>
        </button>
      </div>
      {local.error && <p role="alert" className="error-text">{local.error}</p>}
    </>}
    <p>只读取 DCIM/Camera 中的照片。预览留在本机，添加为参考图后，登录同一工作台的设备也能看到这张图。</p>
  </section>;
}
