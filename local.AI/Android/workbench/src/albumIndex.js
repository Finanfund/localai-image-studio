const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
const assetKey = (project, asset) => project + ":" + asset;
const indexKey = item => item.kind === "input"
  ? "input:" + assetKey(item.project, item.assetId)
  : "output:" + item.project + ":" + item.version + ":" + item.index;
const rank = item => item.pending ? 2 : item.running ? 1 : 0;

// Same V3 tuple as /api/library?kind=all&pending=1&queued=1&sort=desc.
function byTime(a, b) {
  return rank(b) - rank(a) || b.created - a.created || compare(b.kind, a.kind) ||
    compare(b.project, a.project) || compare(b.assetId ?? b.version, a.assetId ?? a.version) ||
    (b.index ?? 0) - (a.index ?? 0);
}

export function mergeAlbumIndex(previous, page) {
  if (Array.isArray(page.items)) return page.items;
  if (previous.items && page.unchanged && page.revision === previous.revision) return previous.items;
  if (!previous.items || page.baseRevision !== previous.revision ||
      !Array.isArray(page.changes) || !Array.isArray(page.removed)) {
    throw new Error("图库索引版本不一致，请重试。");
  }
  const {changes, removed} = page;
  if (!changes.length && !removed.length) return previous.items;
  // Both streams are sorted. A completed slot replaces its placeholder even
  // if its time or rank changed. Keep all untouched objects by reference.
  const replaced = new Set(removed);
  for (const item of changes) replaced.add(indexKey(item));
  // Keys are kind:project:assetId or kind:project:version:slot. Avoid
  // constructing a long composite string for every untouched photo.
  const affected = new Set();
  for (const key of replaced) affected.add(key.split(":")[2]);
  const items = [];
  let next = 0;
  for (const item of previous.items) {
    if (affected.has(item.assetId ?? item.version) && replaced.has(indexKey(item))) continue;
    while (next < changes.length && byTime(changes[next], item) < 0) items.push(changes[next++]);
    items.push(item);
  }
  while (next < changes.length) items.push(changes[next++]);
  return items;
}

// Owned by the authenticated workspace. A picker and a gallery can share
// an in-flight read, even if one of them closes before it completes.
export function createAlbumIndex(read) {
  const listeners = new Set();
  let snapshot = {items: null, revision: null};
  let pending, checked, lastRemoval, lastPhoto;
  function publish(next) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  async function load(revision) {
    if (pending || snapshot.paged ||
        (snapshot.items && (!revision || revision === snapshot.revision || revision === checked))) return;
    const controller = pending = new AbortController();
    if (snapshot.error) publish({...snapshot, error: ""});
    try {
      const page = await read(snapshot.revision, controller.signal);
      if (controller.signal.aborted) return;
      const items = mergeAlbumIndex(snapshot, page);
      checked = revision;
      publish({items, revision: page.revision});
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.status === 404 || error.status === 405) publish({paged: true});
      else publish({...snapshot, error: error.message || "请稍后重试。"});
    } finally {
      if (pending === controller) pending = null;
    }
  }
  function remove(removed, photo) {
    const deletion = removed !== lastRemoval && removed;
    const url = photo !== lastPhoto && photo?.url;
    lastRemoval = removed;
    lastPhoto = photo;
    if (!deletion && !url) return;
    // A response started before the deletion must not resurrect the item.
    pending?.abort();
    pending = null;
    if (!snapshot.items) return;
    const items = snapshot.items.filter(item => !(url && item.url === url) &&
      !(deletion && item.project === deletion.project && (!deletion.version || item.version === deletion.version)));
    if (items.length !== snapshot.items.length) publish({...snapshot, items});
  }
  return {
    load, remove,
    getSnapshot: () => snapshot,
    subscribe(listener) {listeners.add(listener); return () => listeners.delete(listener);},
  };
}

const outputTime = item => item.pending ? item.submitted : item.created;
const byOutput = (a, b) => Number(!!b.pending) - Number(!!a.pending) ||
  outputTime(b) - outputTime(a) || compare(a.version, b.version) || b.index - a.index;

function groupedPhotos(items, latest) {
  const inputs = new Map(), activeText = new Set(), groups = new Map(), used = new Set();
  for (const item of items) {
    if (item.kind === "input") inputs.set(assetKey(item.project, item.assetId), item);
    else if (latest && item.pending && !item.inputIds.length) activeText.add(item.version);
  }
  const choose = latest ? Math.max : Math.min;
  for (const item of items) {
    if (item.kind === "input") continue;
    // A text-only submission with slots left has its own active group.
    // Its partial results must move with it, ahead of unmatched history.
    const key = activeText.has(item.version) ? item.project + ":job:" + item.version : item.groupKey;
    let group = groups.get(key);
    if (!group) {
      group = {key, inputs: [], outputs: []};
      for (const id of item.inputIds) {
        const input = inputs.get(assetKey(item.project, id));
        if (!input) continue;
        used.add(input);
        group.inputs.push({...input, groupKey: key, groupOrder: item.groupOrder, inputIds: item.inputIds});
      }
      groups.set(key, group);
    }
    if (item.pending) group.pending = choose(group.pending ?? item.submitted, item.submitted);
    else group.generated = choose(group.generated ?? item.created, item.created);
    group.outputs.push(item.groupKey === key ? item : {...item, groupKey: key});
  }
  for (const [key, item] of inputs) {
    if (used.has(item)) continue;
    const input = {...item, groupKey: key, groupOrder: item.assetId, inputIds: [item.assetId]};
    groups.set(key, {key, inputs: [input], outputs: [], generated: item.created});
  }
  const active = group => latest && group.pending != null;
  const time = group => active(group) ? group.pending : group.generated ?? group.pending;
  const ordered = [...groups.values()].sort((a, b) =>
    Number(a.key === "unmatched") - Number(b.key === "unmatched") ||
    Number(active(b)) - Number(active(a)) || time(b) - time(a) || compare(b.key, a.key));
  const photos = [];
  for (const group of ordered) {
    const start = photos.length;
    for (const input of group.inputs) photos.push(input);
    for (const output of group.outputs.sort(byOutput)) photos.push(output);
    photos[start] = {...photos[start], groupStart: true};
  }
  return photos;
}

// A change outside the selected project/type should not rebuild its layout.
export function albumView(kind, project, sort, projects) {
  const visible = new Set(projects.map(item => item.id));
  let previous, result;
  return items => {
    const selected = items.filter(item => visible.has(item.project) && (!project || item.project === project) &&
      (kind === "all" || kind === "grouped" || item.kind === kind));
    if (previous?.length === selected.length && selected.every((item, i) => previous[i] === item)) return result;
    previous = selected;
    result = kind === "grouped" ? groupedPhotos(selected, sort === "latest")
      : sort === "asc" ? selected.slice().reverse() : selected;
    return result;
  };
}

export function albumPreview(items, index, continuous, native) {
  if (!continuous) return {items: [items[index]], index: 0};
  // NativePreviewBridge bounds both the number of items and the serialized
  // message (2 MiB). Keep the selected occurrence, including repeated inputs.
  const limit = native ? 1536 : items.length;
  const available = items.filter(item => !item.pending);
  // A submitted input may be reused by several task cards, even by identity.
  let selected = index;
  for (let i = 0; i < index; i++) if (items[i].pending) selected--;
  if (available.length <= limit) return {items: available, index: selected};
  const start = Math.min(available.length - limit, Math.max(0, selected - limit / 2));
  return {items: available.slice(start, start + limit), index: selected - start};
}
