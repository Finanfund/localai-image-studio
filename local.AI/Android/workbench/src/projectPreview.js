// Keep the project URL as the identity for tracing, selection and downloads.
// Only the server can assert that the project pixels still match the import.
const aliasPath = /^(\/api\/projects\/([a-f0-9]{32})\/assets\/([a-f0-9]{32}))\/cloud\/[a-f0-9]{32}\/preview$/;

export function projectPreview(item) {
  if (typeof item?.previewUrl !== "string" || item.archived || (item.kind !== "image" && item.kind !== "input")) return null;
  const match = aliasPath.exec(item.previewUrl);
  if (!match || item.url !== match[1] + "/image") return null;
  if (item.project != null && item.project !== match[2]) return null;
  const id = item.kind === "image" ? item.id : item.assetId;
  if (id != null && id !== match[3]) return null;
  return item.previewUrl;
}

// Phone originals have a selection key only. The web viewer may load the
// generated preview and thumbnail, never the original or a supplied URL.
export function phonePreview(item) {
  if (item?.kind !== "phone" || typeof item.id !== "string" || !/^[a-f0-9]{32}$/.test(item.id)) return null;
  const base = `/_android/phone/${item.id}`;
  return item.url === base + "/image" && item.thumb === base + "/thumb" && item.previewUrl === base + "/preview"
    ? item.previewUrl : null;
}

export function previewThumb(item) {
  if (item?.kind === "phone") return phonePreview(item) ? item.thumb : null;
  const alias = projectPreview(item);
  return alias ? alias.replace(/\/preview$/, "/thumb") : item?.thumb;
}

export function previewImage(item) {
  if (item.kind === "phone") return phonePreview(item);
  return item.kind === "cloud" ? item.previewUrl || item.url : projectPreview(item) || item.url;
}

export function nativeUrls(item, quality) {
  if (item.kind === "phone") return [];
  const alias = projectPreview(item);
  if (alias) return [alias];
  return quality === "heic" && !item.archived ? [item.heicUrl, item.url].filter(Boolean) : [item.url];
}
