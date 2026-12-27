// The Android staging step preserves Web/src/api.js as sharedApi.js.
import * as shared from "./sharedApi";
export {mergedPrompt, projectPath, uid, withRequestTimeout, referenceComments} from "./sharedApi";

function retryDelay(signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(wake, 500);
    function wake() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    }
    signal?.addEventListener("abort", wake, {once: true});
    if (signal?.aborted) wake();
  });
}

// A disconnected cable can fail a read mid-request. Retry a transient
// failure once. Writes require explicit idempotency, as in importCloudImage.
export function api(path, options = {}) {
  const send = () => shared.api(path, options);
  if (path.startsWith("/_android/") || options.method && options.method !== "GET") return send();
  return readWithRetry(options.signal, send);
}

export async function readWithRetry(signal, send) {
  try {
    return await send();
  } catch (error) {
    if (signal?.aborted || !(error instanceof TypeError ||
        ([502, 503, 504].includes(error.status) && !error.service))) throw error;
    await retryDelay(signal);
    return send();
  }
}

export const {upload, uploadAndroidShare, importLibraryImage} = shared;

// Each request commits atomically. Bound the time and memory per request, not per selection.
export async function uploadReference(project, files, kind, sourceAssetId) {
  const assets = [];
  while (assets.length < files.length) {
    const start = assets.length;
    let end = start + 1;
    let bytes = files[start].size;
    while (end < files.length && end - start < 8 && bytes + files[end].size <= 24 * 1024 * 1024) {
      bytes += files[end++].size;
    }
    try {
      const batch = files.slice(start, end);
      const result = await shared.withRequestTimeout((signal) => upload(project, batch, kind, signal, sourceAssetId),
        90000, "等待服务器处理图片超时。");
      if (result.assets?.length !== batch.length) throw new Error("服务器返回的图片数量不完整。");
      assets.push(...result.assets);
    } catch (cause) {
      if (!assets.length) throw cause;
      const error = new Error(`已添加前 ${start} 张图片，请从第 ${start + 1} 张起重新选择。 ${cause.message}`, {cause});
      error.status = cause.status;
      return {assets, error};
    }
  }
  return {assets};
}

export async function importCloudImage(record, item) {
  // Reuse the same key until the server confirms this import.
  const attempts = record.cloudImports ??= new Map();
  const importId = attempts.get(item.id) ?? shared.uid();
  attempts.set(item.id, importId);
  const path = shared.projectPath(record.id) + "/cloud-import";
  const send = () => shared.withRequestTimeout(signal => api(path, {method: "POST", signal,
    body: {id: item.id, importId}}), 90000, "等待电脑导入照片超时，请重试。");
  let result;
  try { result = await send(); }
  catch (error) {
    if (!(error instanceof TypeError || ([502, 503, 504].includes(error.status) && !error.service))) throw error;
    await retryDelay();
    result = await send();
  }
  if (result?.asset?.id) attempts.delete(item.id);
  return result;
}
