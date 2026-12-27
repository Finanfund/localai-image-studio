const pad = value => String(value).padStart(2, "0");

export function compactTime(unixSeconds, now = new Date()) {
  if (!Number.isFinite(unixSeconds)) return "";
  const date = new Date(unixSeconds * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = pad(date.getHours()) + ":" + pad(date.getMinutes());
  if (date.toDateString() === now.toDateString()) return "今天 " + time;
  if (date.toDateString() === yesterday.toDateString()) return "昨天 " + time;
  const year = date.getFullYear() === now.getFullYear() ? "" : date.getFullYear() + "-";
  return year + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + time;
}

export function previewSequence({inputs = [], outputs = []}, alignment) {
  if (alignment === "left") return [...inputs, ...[...outputs].reverse()];
  if (alignment === "right") return [...outputs, ...[...inputs].reverse()];
  return [...inputs, ...outputs];
}

export function mergeProjectCards(previous, data, normalize) {
  const projects = data.projects.map(project => ({...project, versions: normalize(project.versions)}));
  if (!previous || !data.changed) return projects.sort((a, b) => b.updated - a.updated);
  if (!data.changed.length) return previous;
  const affected = new Set(data.changed);
  const updates = new Map(projects.map(project => [project.id, project]));
  // Keep the user's project order and all other card objects. A cancelled
  // job with no result is in changed but no longer in the gallery.
  return previous.map(project => {
    const patch = updates.get(project.id);
    if (!patch && !project.versions.some(v => affected.has(v.id))) return project;
    const versions = project.versions.filter(v => !affected.has(v.id));
    if (patch) versions.push(...patch.versions);
    const time = v => v.outputs[0]?.generatedAt ?? v.outputs[0]?.created ?? v.created;
    versions.sort((a, b) => time(b) - time(a));
    return {...(patch ?? project), versions};
  });
}

function aspect(width, height) {
  const ratio = width / height;
  return width > 0 && height > 0 && Number.isFinite(ratio) ? ratio : 0;
}

export function outputAspect({inputs = [], outputs = [], outputRatio}) {
  const output = outputs[0];
  const input = inputs[0];
  const [width, height] = String(outputRatio).split(":");
  return aspect(output?.width, output?.height) || aspect(width, height)
    || aspect(input?.width, input?.height) || 1;
}
