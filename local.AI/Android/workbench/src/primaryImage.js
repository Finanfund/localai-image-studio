import {previewThumb} from "./projectPreview.js";
import {api, withRequestTimeout} from "./api";

const liveInput = /^\/api\/projects\/([a-f0-9]{32})\/assets\/([a-f0-9]{32})\/image$/;
const archiveImage = /^\/api\/recycle-bin\/[a-f0-9]{32}\/media\/\d+\/image$/;
export function inputTrace(item) {
  if (!item || item.kind === "mask") return null;
  const match = liveInput.exec(item.url);
  if (match) return {project: match[1], assetId: match[2], thumb: previewThumb(item)};
  if (item.archived && item.kind === "input" && /^[a-f0-9]{32}$/.test(item.assetId) &&
      /^[a-f0-9]{32}$/.test(item.project)) {
    return {project: item.project, assetId: item.assetId, thumb: item.thumb, archive: item.archiveOutputs || []};
  }
  return null;
}

// The draft may have changed by the time a result is viewed.
export function outputReview(item) {
  if (item?.archived && item.kind === "output" && archiveImage.test(item.url)) return item.url;
  const match = /^\/api\/projects\/([a-f0-9]{32})\/versions\/([a-f0-9]{32})\/outputs\/\d+$/.exec(item?.url);
  return match ? `/api/projects/${match[1]}/jobs/${match[2]}/review` : null;
}

// A submitted job's primary never follows later changes to the draft. The
// native viewer can share a resolution across its slots. The browser fallback
// keeps results only as long as the original output object is alive.
const resolved = new WeakMap();

export async function resolvePrimary(item, signal, cache) {
  const path = outputReview(item);
  if (!path) return null;
  const direct = liveInput.exec(item.primaryUrl);
  if (direct && direct[2] === item.primaryAsset && direct[1] === (item.archived ? item.project : path.split("/")[3])) {
    const base = item.primaryUrl.slice(0, -6);
    const asset = {kind: "image", url: item.primaryUrl, thumb: base + "/thumb", heicUrl: base + "/heic"};
    if (!item.archived && item.primaryPreviewUrl) asset.previewUrl = item.primaryPreviewUrl;
    if (!item.archived) cache?.set(path, asset);
    return asset;
  }
  if (item.archived) return archiveImage.test(item.primaryUrl) ? {url: item.primaryUrl} : null;
  if (item.primaryKnown === true) {
    cache?.set(path, null);
    return null;
  }
  if (cache?.has(path)) return cache.get(path);
  if (resolved.has(item)) {
    cache?.set(path, resolved.get(item));
    return resolved.get(item);
  }
  const record = await withRequestTimeout(child => api(path, {signal: child}),
    12000, "读取输入主图超时", signal);
  if (!record?.document) throw new Error("缺少提交记录。");
  const asset = reviewPrimary(record, path);
  if (!signal?.aborted) {
    cache?.set(path, asset);
    resolved.set(item, asset);
  }
  return asset;
}

function reviewPrimary(record, path) {
  const doc = record.document;
  if (!doc?.primary) return null;
  const source = doc.groups.flatMap(group => group.items).find(image => image.id === doc.primary);
  if (!source || !/^[a-f0-9]{32}$/.test(source.assetId)) return null;
  const asset = record.assets.find(entry => entry.id === source.assetId);
  const base = path.split("/jobs/")[0] + "/assets/" + source.assetId;
  if (asset?.kind !== "image" || asset.url !== base + "/image") return null;
  return {kind: "image", url: asset.url, previewUrl: asset.previewUrl, thumb: base + "/thumb", heicUrl: asset.heicUrl === base + "/heic" ? asset.heicUrl : null};
}
