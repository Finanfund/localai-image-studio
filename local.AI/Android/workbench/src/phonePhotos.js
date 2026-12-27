import {phonePreview} from "./projectPreview.js";

const invalid = () => new Error("手机照片目录已变化，请刷新。");
const device = model => model == null ? "正在识别" : model.trim() || "未知设备";

// Only retry idempotent reads from the native bridge, never an upload,
// a stale revision, or a request that has lost its photo permission.
export const transientMediaError = issue => issue?.status === 503 || issue instanceof TypeError;
export async function readPhoneCatalog(run, signal, delays = [600, 1800]) {
  for (let attempt = 0; ; ++attempt) {
    if (signal.aborted) throw signal.reason;
    try { return await run(); }
    catch (issue) {
      if (signal.aborted || !transientMediaError(issue) || attempt >= delays.length) throw issue;
    }
    await new Promise(resolve => {
      const timer = setTimeout(finish, delays[attempt]);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, {once: true});
    });
  }
}

function localDay(seconds) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

export function phonePhotos(page, previous) {
  if (page?.access === "none") return {access: "none", items: [], remaining: 0};
  if (!["limited", "full"].includes(page?.access) || typeof page.revision !== "string" || !page.revision) throw invalid();
  if (page.unchanged) {
    if (previous?.revision === page.revision && previous.access === page.access) return previous;
    throw invalid();
  }
  if (!Array.isArray(page.items)) throw invalid();
  let remaining = 0;
  const items = page.items.map(({id, name, created, width, height, size, camera, place}, phoneIndex) => {
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) || typeof name !== "string" ||
        !Number.isFinite(created) || !Number.isSafeInteger(size) || size <= 0 ||
        (camera != null && typeof camera !== "string")) throw invalid();
    if (camera == null) remaining++;
    const base = "/_android/phone/" + id;
    return {kind: "phone", id, phoneIndex, name, created, width: width || 0, height: height || 0, size,
      date: localDay(created), camera: device(camera), place: typeof place === "string" ? place : "",
      url: base + "/image", thumb: base + "/thumb", previewUrl: base + "/preview"};
  });
  // Device labels change, but dates, IDs, sizes and the base order never do.
  // Keep stable rows for the time grid throughout the initial EXIF scan.
  return {access: page.access, revision: page.revision, items, timeline: items, remaining, offset: 0,
    modelMatches: page.modelMatches || 0, placeMatches: page.placeMatches || 0};
}

// The offset belongs to the immutable list of unknown models at index time.
// Only publish complete chunks. A cancelled or stale reply can be retried.
export function applyDeviceBatch(catalog, changes, offset) {
  if (offset !== catalog.offset + changes.size || changes.size > catalog.remaining) throw invalid();
  let matched = 0;
  const items = catalog.items.map(item => {
    if (!changes.has(item.id)) return item;
    matched++;
    return {...item, camera: device(changes.get(item.id))};
  });
  if (matched !== changes.size) throw invalid();
  return {...catalog, items, offset, remaining: catalog.remaining - changes.size};
}

export async function phoneOriginal(item, signal) {
  if (!phonePreview(item)) throw invalid();
  const response = await fetch(item.url, {signal, cache: "no-store", credentials: "same-origin", redirect: "error",
    headers: {"X-LocalAI-Android-Action": "phone-original"}});
  if (response.status === 413) throw new Error("照片太大，无法添加到项目。");
  if (!response.ok) throw new Error("无法读取原图，请检查照片权限或刷新手机目录。");
  const blob = await response.blob();
  if (!blob.type.startsWith("image/") || blob.size !== item.size) throw invalid();
  return new File([blob], item.name, {type: blob.type});
}
