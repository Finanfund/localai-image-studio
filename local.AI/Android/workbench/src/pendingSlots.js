export const isLive = job => ["queued", "running", "stopping"].includes(job?.state);

// In the gallery, future batches precede the current batch. Never change
// the execution queue, even when the user has manually reordered it.
export function byUpcomingBatch(a, b) {
  return Number(b.state === "queued") - Number(a.state === "queued") || b.created - a.created;
}

// Progress-only changes must not invalidate a paginated album or its thumbnail pool.
export function slotKey(jobs, project, cards = false) {
  if (!jobs) return "";
  return jobs.filter(job => !project || job.project === project).map(job =>
    [job.id, job.state, job.progress?.total, cards ? "" : job.progress?.completed ?? 0].join(":")).join("|");
}

export function missingSlots(version) {
  if (!isLive(version) || version.state === "stopping") return [];
  const count = version.progress?.total ?? version.requested;
  if (!Number.isInteger(count) || count < 1 || count > 16) return [];
  const existing = new Set(version.outputs.map((output, i) => output.index ?? i));
  return Array.from({length: count}, (_, i) => count - 1 - i).filter(index => !existing.has(index));
}

const phases = {"正在加载模型": "加载中", "正在编码": "编码中", "正在解码": "解码中", "正在保存图片": "保存中",
  "准备模型": "准备中", "正在准备参考图和生成环境": "准备中", "正在采样": "采样中"};

export function slotStatus(index, job, fallback) {
  const state = job?.state ?? fallback;
  if (state === "queued") return {kind: "queued", text: job?.progress?.paused ? "已暂停" : "排队中"};
  if (state === "stopping") return {kind: "waiting", text: "停止中"};
  const {step, steps, completed, message} = job?.progress ?? {};
  if (Number.isInteger(completed)) {
    if (index > completed) return {kind: "waiting", text: "待生成"};
    if (index < completed) return {kind: "running", text: "载入中"};
  }
  if (Number.isFinite(step) && Number.isFinite(steps) && steps > 0) {
    const percent = Math.max(0, Math.min(100, Math.round(100 * step / steps)));
    return {kind: "running", text: "采样中", percent};
  }
  return {kind: "running", text: phases[message] ?? "生成中"};
}
