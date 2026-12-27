import {isLive} from "./pendingSlots.js";

export function mapJobs(slots, project) {
  const running = [], queue = [];
  for (const job of slots?.values() ?? []) {
    if (!isLive(job) || job.project && job.project !== project) continue;
    (job.state === "queued" ? queue : running).push(job);
  }
  return {running, queue};
}

export function nextMapJob(list, previous) {
  const index = list.findIndex(job => job.id === previous);
  return list[index + 1] ?? list[0];
}

// A reroll may join a folded stack shared with several other jobs.
// Resolve by original output slot, never by the group's cover or array index.
export function jobEntry(entries, job) {
  const current = entries.get(job.id + ":" + (job.progress?.completed ?? 0));
  if (current) return current;
  let fallback;
  for (const entry of entries.values()) {
    if (entry.card.version !== job.id) continue;
    if (entry.card.pending) return entry;
    fallback = entry;
  }
  return fallback;
}
