// A submitted input can belong to several combinations. Pagination and zoom
// track its occurrence, while picking still identifies the original by URL.
export const groupedInputKey = item => item.kind === "input" && item.groupKey
  ? item.groupKey + ":" + item.assetId : null;
export const albumItemKey = item => item.kind === "output" && item.version && item.index != null && !item.archived
  ? item.project + ":" + item.version + ":" + item.index
  : groupedInputKey(item) || item.referenceId || item.id || item.url;

export function appendPhotos(current, images, identify = item => item.url) {
  const seen = new Set(current.map(identify));
  const result = current.slice();
  for (const image of images) {
    const key = identify(image);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(image);
  }
  return result;
}

const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
const generated = item => item.generatedAt ?? item.created ?? 0;
const newestFirst = (a, b) => generated(b) - generated(a) ||
  compare(a.version ?? "", b.version ?? "") || (b.index ?? 0) - (a.index ?? 0);

// Jobs expose generatedAt, while library and archive photos use created.
// Legacy jobs without either time or slot arrive in generation order.
export function newestOutputs(outputs = []) {
  return outputs.slice().reverse().sort(newestFirst);
}

export function galleryVersions(versions) {
  const latest = version => version.outputs[0]?.generatedAt ?? version.outputs[0]?.created ?? version.created;
  return versions.map(version => ({...version, outputs: newestOutputs(version.outputs)}))
    .sort((a, b) => latest(b) - latest(a));
}

const inputKey = (project, id) => project + ":" + id;

export function joinAlbumPages(first, rest, grouped, next) {
  const merged = appendPhotos(first, rest, albumItemKey);
  if (!grouped || !first.length || !rest.length) return merged;
  // A previous page may have ended on a solo input. Only after the next
  // page arrives can we tell if it owns outputs or has since been reused.
  const shared = new Set();
  for (const item of merged) {
    if (item.groupStart && item.inputIds?.length > 1) {
      for (const id of item.inputIds) shared.add(inputKey(item.project, id));
    }
  }
  if (!shared.size) return merged;
  return merged.filter((item, i) => item.kind !== "input" || !shared.has(item.groupKey) ||
    item.groupKey === merged[i + 1]?.groupKey || (next && i === merged.length - 1));
}

export function albumSort(kind, value) {
  if (kind === "grouped") return value === "first" ? "first" : "latest";
  return value === "asc" ? "asc" : "desc";
}

// Repeated polls with the same pending slots must not refetch the album.
export function groupRefreshKey(recent, running, project) {
  const selected = project ? recent.filter(item => item.project === project) : recent;
  return JSON.stringify([running, selected.map(item => [item.version, item.index, !!item.pending])]);
}

// Mirror the server's timeline cursor, including equal dates and pinned slots.
function compareTime(a, b, ascending) {
  const direction = ascending ? 1 : -1;
  if (!!a.running !== !!b.running) return a.running ? direction : -direction;
  // Future slots precede the sampling slot in a newest-first album.
  if (!!a.pending !== !!b.pending) return a.pending ? direction : -direction;
  return direction * (a.created - b.created || compare(a.kind, b.kind) ||
    compare(a.project, b.project) || compare(a.assetId ?? a.version, b.assetId ?? b.version)) ||
    direction * ((a.index ?? 0) - (b.index ?? 0));
}

export function mergeRecentOutputs({items, project, sort, next}, recent, running) {
  const page = project ? recent.filter(item => item.project === project) : recent;
  const slots = new Map(page.map(item => [albumItemKey(item), item]));
  const remaining = [];
  let changed = false;
  for (const item of items) {
    const key = albumItemKey(item);
    const photo = slots.get(key);
    slots.delete(key);
    if (!item.running && !item.pending) {
      remaining.push(item);
    } else if (photo) {
      // Keep the same slot and grid key when a pending tile becomes a photo.
      const update = !!photo.pending !== !!item.pending || !!photo.running !== !!item.running ||
        photo.created !== item.created || photo.width !== item.width || photo.height !== item.height;
      remaining.push(update ? {...photo, groupStart: item.groupStart} : item);
      changed ||= update;
    } else if (running && !running.includes(item.version)) {
      if (!item.pending) remaining.push({...item, running: false});
      changed = true;
    } else remaining.push(item);
  }
  const ascending = sort === "asc";
  const byTime = (a, b) => compareTime(a, b, ascending);
  const boundary = ascending ? items.at(-1) : items.find(item => !item.running);
  // Never append the newest photos beyond a gap in an ascending timeline.
  const added = [...slots.values()].filter(item => ascending
    ? !next || (boundary && byTime(item, boundary) <= 0)
    : !boundary || byTime(item, boundary) <= 0);
  if (!changed && !added.length) return items;
  return remaining.concat(added).sort(byTime);
}

export function orderArchivePhotos(photos) {
  // Keep inputs in their original positions in the mixed recycle album.
  const outputs = photos.filter(image => image.kind === "output").sort(newestFirst);
  let index = 0;
  return photos.map(image => image.kind === "output" ? outputs[index++] : image);
}

export function groupArchivePhotos(photos) {
  // Only match input previews already present in the selected archive scope.
  // A live primary URL is for comparison and never adds a photo to the bin.
  const inputs = new Map(), groups = new Map(), used = new Set();
  photos.forEach(image => {
    if (image.kind === "input") inputs.set(inputKey(image.project, image.assetId), image);
  });
  photos.forEach((image, i) => {
    if (image.kind === "input") return;
    const ids = image.inputIds ?? (image.primaryAsset ? [image.primaryAsset] : []);
    const key = ids.length ? image.groupKey || inputKey(image.project, ids.join(":"))
      : image.version ? image.project + ":version:" + image.version : "photo:" + i;
    if (!groups.has(key)) {
      const group = {latest: 0, inputs: [], outputs: []};
      for (const id of new Set(ids)) {
        const source = inputs.get(inputKey(image.project, id));
        if (!source) continue;
        group.inputs.push(source);
        used.add(source);
      }
      groups.set(key, group);
    }
    const group = groups.get(key);
    group.latest = Math.max(group.latest, generated(image));
    group.outputs.push(image);
  });
  photos.forEach(image => {
    if (image.kind === "input" && !used.has(image)) {
      groups.set("solo:" + image.project + ":" + image.assetId, {latest: image.created ?? 0, inputs: [image], outputs: []});
    }
  });
  const ordered = [];
  for (const [groupKey, group] of [...groups].sort((a, b) => b[1].latest - a[1].latest)) {
    const start = ordered.length;
    for (const image of group.inputs) ordered.push({...image, groupKey, groupStart: ordered.length === start});
    for (const image of group.outputs.sort(newestFirst)) ordered.push({...image, groupKey, groupStart: ordered.length === start});
  }
  return ordered;
}
