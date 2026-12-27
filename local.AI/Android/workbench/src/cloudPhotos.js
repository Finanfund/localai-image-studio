export const cloudSorts = [
  ["newest", "时间降序"], ["oldest", "时间升序"],
  ["name", "名称升序"], ["nameDesc", "名称降序"],
  ["largest", "大小降序"], ["smallest", "大小升序"],
];

export function cloudPhotos(page, previous) {
  if (page?.unchanged && previous?.items && previous.revision === page.revision) return previous;
  if (!Array.isArray(page?.items) || typeof page.revision !== "string") throw new Error("云盘索引无效，请刷新。");
  const items = page.items.map(({id, name, created, width, height, size, date, camera, duplicateOf}) => {
    if (!/^[0-9a-f]{32}$/.test(id) || typeof name !== "string" || !Number.isFinite(created) ||
        ![width, height, size].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error("云盘照片信息不完整，请刷新。");
    }
    // Derive all paths from the index key. Names are for display only.
    const base = "/api/cloud/" + id;
    // Keep the calendar date captured by the camera, independent of the
    // phone's current timezone. Only older servers lack a date field.
    if (date === undefined && created > 0) {
      const d = new Date(created * 1000);
      date = [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
    }
    return {kind: "cloud", id, name, created, width, height, size,
      date: /^\d{4}-\d\d-\d\d$/.test(date) ? date : "",
      camera: typeof camera === "string" ? camera.trim() : "",
      duplicateOf: /^[0-9a-f]{32}$/.test(duplicateOf) && duplicateOf !== id ? duplicateOf : "",
      url: base + "/image", downloadUrl: base + "/image", thumb: base + "/thumb", previewUrl: base + "/preview"};
  });
  return {revision: page.revision, items};
}

export function sortCloudPhotos(items, sort) {
  // The local index already supplies descending capture time with stable ties.
  if (sort === "oldest") return items.slice().reverse();
  if (sort === "name" || sort === "nameDesc") {
    const collator = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"});
    const sign = sort === "name" ? 1 : -1;
    return items.slice().sort((a, b) => sign * collator.compare(a.name, b.name));
  }
  if (sort === "largest" || sort === "smallest") {
    const sign = sort === "largest" ? -1 : 1;
    return items.slice().sort((a, b) => sign * (a.size - b.size));
  }
  return items;
}

export function cloudPreview(items, index, continuous, native) {
  if (!continuous) return {cloud: true, items: [items[index]], index: 0};
  // Cloud items use the compact ID-only native format. No need to filter
  // pending generation slots or copy thousands of objects on each tap.
  const limit = 4096;
  if (!native || items.length <= limit) return {cloud: true, items, index};
  const start = Math.max(0, Math.min(items.length - limit, index - limit / 2));
  return {cloud: true, items: items.slice(start, start + limit), index: index - start};
}
