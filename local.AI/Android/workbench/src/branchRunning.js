import {validBranchParent} from "./branchDraft.js";
import {isLive} from "./pendingSlots.js";

// The first published result gives a temporary job its permanent group key.
// A reroll may also join an older stack. The submission id stays stable.
export function publishedGroup(tree, id) {
  if (!id?.startsWith("running-")) return id;
  const job = id.slice("running-".length);
  return tree.nodes.find(n => n.cards?.some(card => card.version === job))?.id ?? id;
}

export function publishedPins(tree, pins) {
  let result = pins;
  for (const id of Object.keys(pins)) {
    const key = publishedGroup(tree,id);
    if (key === id) continue;
    if (result === pins) result = {...pins};
    if (!result[key] || (result[id].movedAt ?? 0) > (result[key].movedAt ?? 0))
      result[key] = result[id];
    delete result[id];
  }
  return result;
}

function belongsTo(job, project) {
  return !project || !job?.project || job.project === project;
}

export function pendingBranchSlots(board, queuePaused, project) {
  const slots = new Map();
  if (board.active && belongsTo(board.active,project)) slots.set(board.active.id, board.active);
  board.queued.forEach((job,index) => {
    if (belongsTo(job,project)) slots.set(job.id, {
      ...job, queuePosition:job.queuePosition ?? index,
      progress:{...job.progress, paused:queuePaused ?? job.progress?.paused},
    });
  });
  return slots;
}

// This key drives snapshot reads. Sampling steps, ETA, global pause and
// queue positions come directly from the board and require no snapshot.
export function pendingBranchKey(slots) {
  return JSON.stringify(Array.from(slots.values(), job =>
    [job.id,job.state,job.editToken ?? null,job.outputs?.length ?? 0]));
}

// Older hosts only return groups with saved images. Bridge the first slot
// with the submitted job, never the current (possibly edited) Home draft.
export function withRunningBranch(history, job) {
  if (!["running","stopping"].includes(job?.state)) return history;
  return withPendingBranches(history, [job]);
}

function pendingVersion(job) {
  const doc = job.document;
  // A board row has no document. Show it while the submitted snapshot loads,
  // even if resolving the job's reference media fails on the host.
  const inputs = doc?.groups?.flatMap(g => g.items) ?? [];
  const source = doc?.groups ? validBranchParent(doc) : job.parent;
  const parent = source && {version:source.version, index:source.index};
  return {
    id:job.id, created:job.created, state:job.state, progress:job.progress,
    title:job.progress?.queueName || job.title || doc?.prompts?.filter(m => m.enabled && m.text?.trim())
      .map(m => m.title?.trim() || "未命名模块").join("+") || job.name,
    requested:doc?.settings?.count ?? job.progress?.total ?? job.requested, outputs:job.outputs || [], parent:parent ?? null,
    groupKey:job.groupKey ?? "running-" + job.id, promptKey:job.promptKey ?? null,
    primaryAsset:inputs.find(i => i.id === doc.primary)?.assetId ?? job.primaryAsset,
    referenceCount:job.referenceCount ?? Math.max(0,inputs.length-1),
  };
}

// The index owns published groups and output slots. Reviews supply only
// jobs absent from that index, using the parent captured at submission.
export function withPendingBranches(history, reviews, slots = new Map(), project) {
  const existing = new Set(history.versions.map(version => version.id));
  const added = [];
  for (const job of [...reviews, ...slots.values()]) {
    if (!job?.id || existing.has(job.id) || !belongsTo(job,project)) continue;
    existing.add(job.id);
    if (!isLive(job)) continue;
    added.push(pendingVersion(job));
  }
  if (!added.length) return history;
  const versions = [...added, ...history.versions].sort((a,b) => b.created - a.created);
  return {...history, versions, latest:history.latest ?? versions[0].id};
}

export async function loadPendingBranches(history, jobIds, loadReview, signal, slots = new Map(), project) {
  signal?.throwIfAborted();
  const indexed = new Set(history.versions.map(version => version.id));
  const ids = [...new Set(jobIds)].filter(id => id && !indexed.has(id) && belongsTo(slots.get(id),project));
  const reviews = new Array(ids.length);
  const failures = new Array(ids.length);
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      signal?.throwIfAborted();
      const index = next++;
      const id = ids[index];
      try {
        reviews[index] = await loadReview(id, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.status !== 404) failures[index] = {id, error};
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(ids.length, 2)}, worker));
  signal?.throwIfAborted();
  const result = withPendingBranches(history, reviews, slots, project);
  const pendingErrors = failures.filter(Boolean);
  return pendingErrors.length ? {...result, pendingErrors} : result;
}
