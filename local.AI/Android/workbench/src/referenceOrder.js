export function nextReferenceOrder(current, field) {
  return {field, descending: field !== "manual" && current.field === field && !current.descending};
}

// A pending job borrows its submission time. Never write that time back to
// history: removing just one job must uncover the next most recent use.
export function liveReferenceTimes({active, queued, latest}) {
  const times = Object.create(null);
  for (const job of [active, ...queued, latest]) {
    if (!job?.inputIds?.length) continue;
    const live = ["queued", "running", "stopping"].includes(job.state);
    if (!live && !job.outputs?.length) continue;
    let time = job.created;
    for (const output of job.outputs ?? []) {
      if (Number.isFinite(output.generatedAt)) time = Math.max(time, output.generatedAt);
    }
    if (!Number.isFinite(time)) continue;
    for (const id of job.inputIds) times[id] = Math.max(times[id] ?? -Infinity, time);
  }
  return times;
}

// Sort occurrences, never the submitted groups. A mask may share its asset
// with several other references. Stable ties retain their manual order.
export function orderedReferences(items, {field, descending}, lastUsed, assets, live) {
  if (field === "manual" || (field === "used" && !lastUsed)) return items;
  const sign = descending ? -1 : 1;
  return items.map(item => {
    const id = item.assetId ?? item.id;
    const time = field === "used" ? Math.max(lastUsed[id] ?? -Infinity, live?.[id] ?? -Infinity)
      : Date.parse(assets?.get(id)?.created ?? item.created);
    return {item, rank: Number.isFinite(time) ? sign * time : Infinity};
  }).sort((a, b) => a.rank - b.rank).map(entry => entry.item);
}
