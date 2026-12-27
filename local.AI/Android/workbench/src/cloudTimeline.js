import {sortCloudPhotos} from "./cloudPhotos.js";

export const cloudModes = [["time", "时间"], ["camera", "相机"], ["all", "全部"]];
export const phoneModes = [["time", "时间"], ["camera", "设备"], ["place", "地点"], ["all", "全部"]];
export const timeLevels = [["auto", "自动"], ["year", "年"], ["month", "月"], ["day", "日"]];
export const cameraLabel = value => value || "未知相机";
export const timeLevel = columns => columns <= 3 ? "day" : columns <= 6 ? "month" : "year";
export const dateLabel = value => {
  if (!value) return "全部日期";
  if (value === "?") return "日期未知";
  const [year, month, day] = value.split("-");
  return year + "年" + (month ? Number(month) + "月" : "") + (day ? Number(day) + "日" : "");
};

export function cloudCollection(records, combine) {
  if (!combine || !records.some(item => item.duplicateOf)) return records;
  const primary = new Set(records.filter(item => !item.duplicateOf).map(item => item.id));
  return records.filter(item => !item.duplicateOf || !primary.has(item.duplicateOf));
}
const dateMatches = (item, period) => period === "?" ? !item.date : item.date.startsWith(period);
export function filterCloud(collection, cameras, period, places = []) {
  const models = new Set(cameras);
  const cities = new Set(places);
  const cameraCounts = new Map(), placeCounts = new Map(), periods = new Map(), items = [];
  function increment(map, value) { map.set(value, (map.get(value) || 0) + 1); }
  for (const item of collection) {
    const match = dateMatches(item, period);
    const model = !models.size || models.has(item.camera);
    const city = !cities.size || cities.has(item.place);
    if (match && city) increment(cameraCounts, item.camera);
    if (match && model && item.kind === "phone") increment(placeCounts, item.place);
    if (!model || !city) continue;
    increment(periods, "");
    if (item.date) {
      increment(periods, item.date.slice(0, 4));
      increment(periods, item.date.slice(0, 7));
      increment(periods, item.date);
    } else increment(periods, "?");
    if (match) items.push(item);
  }
  return {items, cameraCounts, placeCounts, periods};
}

export function cloudOrder(items, mode, sort) {
  const ordered = sortCloudPhotos(items, sort);
  if (mode === "all") return ordered;
  if (mode === "time") {
    // Keep every calendar day contiguous even across timezone changes.
    // Secondary order within the day is the original sorted capture order.
    const forward = sort === "oldest";
    return ordered.slice().sort((a,b) => {
      if (a.date === b.date) return 0;
      if (!a.date || !b.date) return a.date ? -1 : 1;
      return (a.date < b.date) === forward ? -1 : 1;
    });
  }
  const groups = new Map();
  const field = mode === "place" ? "place" : "camera";
  for (const item of ordered) {
    let group = groups.get(item[field]);
    if (!group) groups.set(item[field], group = []);
    group.push(item);
  }
  return Array.from(groups.values()).sort((a,b) =>
    (mode === "place" ? Number(!a[0].place) - Number(!b[0].place) : 0) ||
    b.length - a.length || a[0][field].localeCompare(b[0][field], "zh-CN")).flat();
}

// Build each level only once for a filtered collection. Pinching changes
// section breaks but never item indices, selection identities or preview order.
export function sectionProvider(items, mode, level) {
  if (mode === "all") return undefined;
  const cache = new Map();
  return columns => {
    const grouped = mode === "camera" || mode === "place";
    const unit = grouped ? mode : level === "auto" ? timeLevel(columns) : level;
    if (cache.has(unit)) return cache.get(unit);
    const sections = [];
    const length = unit === "year" ? 4 : unit === "month" ? 7 : 10;
    let last;
    for (let i = 0; i < items.length; i++) {
      const key = grouped ? items[i][unit] : items[i].date.slice(0,length);
      if (key !== last) {
        const title = unit === "place" ? key || "地点未知" : unit === "camera" ? cameraLabel(key) : dateLabel(key || "?");
        sections.push({start: i, title, count: 0});
        last = key;
      }
      sections[sections.length - 1].count++;
    }
    cache.set(unit, sections);
    return sections;
  };
}
