import {useEffect, useEffectEvent, useState} from "react";
import {api, withRequestTimeout} from "./api";
import {applyDeviceBatch, phonePhotos, readPhoneCatalog, transientMediaError} from "./phonePhotos.js";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";

const read = (path, headers, parent) => readPhoneCatalog(() => withRequestTimeout(signal =>
  api("/_android/phone/" + path, {headers: {"X-LocalAI-Android-Action": "phone-" + path, ...headers},
    signal, cache: "no-store", redirect: "error"}), 45000, "读取手机照片超时。", parent), parent);

// Only the permission button can bring up Android's prompt.
export function usePhoneAlbum(active, paused, onIndex) {
  const [catalog, setCatalog] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const refresh = () => setReload(n => n + 1);
  const previous = useEffectEvent(() => catalog);
  const publish = useEffectEvent(next => {
    setCatalog(next);
    onIndex(next);
  });
  useEffect(() => {
    const changed = () => {
      publish(null);
      refresh();
    };
    window.addEventListener("localai:photo-access", changed);
    return () => window.removeEventListener("localai:photo-access", changed);
  }, []);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const {signal} = controller;
    async function load() {
      setLoading(true);
      setError("");
      try {
        await afterWorkspaceSwipe(signal);
        const old = previous();
        const page = await read("index", old?.revision ? {"X-LocalAI-Phone-Revision": old.revision} : {}, signal);
        await afterWorkspaceSwipe(signal);
        if (signal.aborted) return;
        const next = phonePhotos(page, old);
        if (next !== old) publish(next);
      } catch (issue) {
        if (!signal.aborted) {
          if (!transientMediaError(issue) || previous()?.access !== "full") publish(null);
          setError(issue.message || "无法读取手机照片。");
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [active, reload]);

  useEffect(() => {
    if (!active || paused || loading || error || !catalog?.remaining) return;
    const controller = new AbortController();
    const {signal} = controller;
    // Publish in groups, so recognizing each file doesn't move the grid.
    // Advance the cursor only when those labels reach the visible list.
    async function identify() {
      let offset = catalog.offset;
      const changes = new Map();
      const started = performance.now();
      try {
        do {
          await afterWorkspaceSwipe(signal);
          if (signal.aborted) return;
          const page = await read("cameras", {"X-LocalAI-Phone-Revision": catalog.revision,
            "X-LocalAI-Phone-Offset": String(offset)}, signal);
          if (signal.aborted) return;
          if (page.revision !== catalog.revision || !Number.isSafeInteger(page.nextOffset) ||
              page.nextOffset <= offset) throw new Error("设备列表已变化。");
          offset = page.nextOffset;
          for (const [id, camera] of Object.entries(page.cameras)) changes.set(id, camera);
          if (page.remaining === 0) break;
        } while (performance.now() - started < (catalog.offset ? 4000 : 800));
        await afterWorkspaceSwipe(signal);
        if (!signal.aborted) setCatalog(applyDeviceBatch(catalog, changes, offset));
      } catch {
        if (!signal.aborted) setError("设备识别已暂停，照片仍可浏览。");
      }
    }
    const timer = setTimeout(identify, catalog.offset ? 90 : 500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, paused, loading, catalog, error]);

  async function authorize(settings = false) {
    try {
      await api("/_android/phone/access", {method: "POST", cache: "no-store", redirect: "error",
        headers: {"X-LocalAI-Android-Action": settings ? "phone-settings" : "phone-access"}});
    } catch { setError("无法打开照片权限，请检查系统设置。"); }
  }
  return {catalog, loading, error, refresh, authorize};
}
