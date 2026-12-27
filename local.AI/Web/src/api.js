export async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  let body = options.body;
  if (body && !(body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(body);
  }
  const response = await fetch(path, {...options, headers, body, credentials: "same-origin"});
  const data = await response.json().catch((error) => {
    if (response.ok) throw error;
    return null;
  });
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败（${response.status}）`);
    error.status = response.status;
    error.service = data?.service;
    throw error;
  }
  return data;
}

export async function withRequestTimeout(run, milliseconds, message, parent) {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  if (parent?.aborted) cancel();
  parent?.addEventListener("abort", cancel, {once: true});
  const timer = setTimeout(() => controller.abort(new Error(message)), milliseconds);
  try {
    return await run(controller.signal);
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}

export const projectPath = (id) => `/api/projects/${id}`;
export function importLibraryImage(project, item) {
  const source = item.kind === "input" ? {assetId: item.assetId} : {version: item.version, index: item.index};
  return withRequestTimeout((signal) => api(projectPath(project) + "/library-import", {method: "POST", signal,
    body: {kind: item.kind, project: item.project, ...source}}), 90000, "等待服务器复制图片超时。");
}
export const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  (byte) => byte.toString(16).padStart(2, "0")).join("");

export function upload(project, files, kind = "image", signal, sourceAssetId) {
  const form = new FormData();
  form.append("kind", kind);
  for (const file of files) form.append("files", file, file.name);
  const source = sourceAssetId ? "?sourceAssetId=" + encodeURIComponent(sourceAssetId) : "";
  return api(projectPath(project) + "/assets" + source, {method: "POST", body: form, signal});
}

export function uploadAndroidShare(project, batch, index, file, revision, signal) {
  const body = new FormData();
  body.append("kind", "image");
  body.append("files", file, file.name);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const request = new XMLHttpRequest();
    let timer;
    const cancel = () => request.abort();
    function finish(callback, value) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      callback(value);
    }
    function watch(milliseconds, message) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(reject, new Error(message));
        request.abort();
      }, milliseconds);
    }
    const watchUpload = () => watch(30000, "照片上传已超时，请检查与服务器的连接。");
    request.upload.onprogress = watchUpload;
    request.upload.onload = () => watch(90000, "等待服务器处理照片超时。");
    request.onerror = () => finish(reject, new Error("无法连接到照片上传服务。"));
    request.onabort = () => finish(reject, signal?.reason || new Error("照片上传已中断。"));
    request.onload = () => {
      const data = request.response;
      if (request.status < 200 || request.status >= 300 || !data) {
        const error = new Error(data?.error || `照片上传失败（${request.status}）。`);
        error.status = request.status;
        finish(reject, error);
      } else {
        finish(resolve, data);
      }
    };
    request.open("POST", `${projectPath(project)}/android-shares/${batch}/${index}?revision=${revision}`);
    request.responseType = "json";
    signal?.addEventListener("abort", cancel, {once: true});
    watchUpload();
    request.send(body);
  });
}

export function referenceComments(document) {
  if (document.settings.condition && document.settings.includeComments) {
    const items = document.groups.flatMap((group) => group.items);
    items.sort((a, b) => Number(b.id === document.primary) - Number(a.id === document.primary));
    const comments = items.flatMap((item, index) => {
      const comment = item.comment.trim();
      if (!comment) return [];
      const marker = document.settings.model === "h3" ? `<Picture ${index + 1}>` : `<image${index + 1}>`;
      const primary = item.id === document.primary && comment !== "主图";
      return [`${marker}${primary ? "（主图）" : ""}：${comment}`];
    });
    return comments.length ? "参考图用途：\n" + comments.join("\n") : "";
  }
  return null;
}

export function mergedPrompt(document, comments = referenceComments(document)) {
  const lines = document.prompts.map(item => item.enabled ? item.text.trim() : "");
  if (comments) lines.splice(document.settings.referencePosition ?? lines.length, 0, comments);
  return lines.filter(Boolean).join("\n\n");
}
