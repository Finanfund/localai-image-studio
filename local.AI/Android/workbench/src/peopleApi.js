// The APK intercepts this path before the transport. Never send a fallback
// request to the service or try to request photo access from this reader.
export async function readPeople(source, signal, revision) {
  if (source !== "phone" && source !== "cloud") throw new TypeError("未知照片来源。");
  if (signal?.aborted) throw signal.reason;
  if (import.meta.env?.VITE_LOCALAI_DESKTOP === "1" ||
      !/\bLocalAIAndroid\//.test(globalThis.navigator?.userAgent)) return {revision: "", items: {}};
  const response = await fetch("/_android/phone/people?source=" + source, {
    signal, cache: "no-store", mode: "same-origin", credentials: "same-origin", redirect: "error",
    headers: {"X-LocalAI-Android-Action": "phone-people",
      ...(/^[a-f0-9]{32}$/.test(revision) ? {"X-LocalAI-Phone-Revision":revision} : {})},
  });
  if (!response.ok) throw new Error("无法读取人物索引，请刷新相册。");
  if (response.status === 204 && revision) return null;
  const page = await response.json();
  if (signal?.aborted) throw signal.reason;
  if (typeof page?.revision !== "string" || !page.items || typeof page.items !== "object" ||
      Array.isArray(page.items)) throw new Error("人物索引格式错误。");
  return page;
}
