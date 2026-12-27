// The lock is a phone preference. Job history belongs to this project on the
// server. Neither the preference nor the lookup table is part of the draft.
const lockKey = project => "local.AI.prompt-binding.v1:" + project;

export function readPromptLock(project) {
  try { return localStorage.getItem(lockKey(project)) === "1"; }
  catch { return false; }
}

export function savePromptLock(project, locked) {
  try {
    if (locked) localStorage.setItem(lockKey(project), "1");
    else localStorage.removeItem(lockKey(project));
    return true;
  } catch { return false; }
}

export function referenceAsset(document, primary = document.primary) {
  for (const group of document.groups) {
    const item = group.items.find(item => item.id === primary);
    if (item) return item.assetId;
  }
  return null;
}

export function boundModules(prompts, binding) {
  if (!Array.isArray(binding?.modules) || !Array.isArray(binding.enabled)) return prompts;
  const known = new Set(binding.modules);
  const enabled = new Set(binding.enabled);
  let changed = false;
  const next = prompts.map(module => {
    const value = enabled.has(module.id);
    if (!known.has(module.id) || module.enabled === value) return module;
    changed = true;
    return {...module, enabled: value};
  });
  return changed ? next : prompts;
}

// One instance per open draft. A slow initial read may finish after several
// switches, a manual edit, or even a new accepted generation.
export function createPromptBindings(read, report) {
  let entries = new Map();
  let request = null;
  let waiting = null;

  function reload() {
    request?.controller.abort();
    const current = {controller: new AbortController(), accepted: new Map()};
    request = current;
    current.done = read(current.controller.signal).then(({bindings}) => {
      if (request !== current) return;
      entries = new Map(Object.entries(bindings ?? {}));
      for (const [asset, binding] of current.accepted) entries.set(asset, binding);
    }).catch(issue => {
      // Older workspaces don't have an index. Keep in-session submissions.
      if (request === current && issue.status !== 404) report(issue);
    }).finally(() => {
      if (request !== current) return;
      request = null;
      const apply = waiting;
      waiting = null;
      apply?.();
    });
    return current.done;
  }

  function cancel() {
    request?.controller.abort();
    request = waiting = null;
  }

  function select(asset, prompts, write) {
    waiting = null;
    if (!asset) return;
    const apply = () => {
      const next = boundModules(prompts, entries.get(asset));
      if (next !== prompts) write(next);
    };
    if (request) waiting = apply;
    else apply();
  }

  function accept(job, snapshot, single) {
    if (!single || (!["queued", "running", "complete"].includes(job.state) && !job.outputs?.length)) return;
    // The service omits a primary ignored by a full-noise generation.
    const asset = referenceAsset(snapshot);
    if (!asset || job.inputIds?.length !== 1 || job.inputIds[0] !== asset) return;
    const binding = {jobId: job.id, created: job.created, modules: snapshot.prompts.map(item => item.id),
      enabled: snapshot.prompts.filter(item => item.enabled).map(item => item.id)};
    entries.set(asset, binding);
    request?.accepted.set(asset, binding);
  }

  function invalidate(jobId) {
    for (const [asset, binding] of entries) {
      if (binding.jobId !== jobId) continue;
      entries.delete(asset);
      return true;
    }
    return false;
  }

  return {reload, cancel, select, accept, invalidate, pending: () => waiting && request?.done};
}
