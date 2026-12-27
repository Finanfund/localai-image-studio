const key = "local.AI.android.submitted.v1";

export function randomSeed() {
  return crypto.getRandomValues(new BigUint64Array(1))[0].toString();
}

export function submissionDocument(snapshot, randomize) {
  if (!randomize) return snapshot;
  return {...snapshot, settings: {...snapshot.settings, seed: randomSeed()}};
}

export function readSubmissions() {
  try {return JSON.parse(localStorage.getItem(key)) ?? {};} catch {return {};}
}

export function saveSubmission(previous, job, document, revision, selection) {
  const name = job.progress?.queueName ?? document.prompts.filter(m => m.enabled && m.text.trim())
    .map(m => m.title.trim() || "未命名模块").join("+");
  const summary = {revision, selection, name, count: document.settings.count};
  const next = Object.fromEntries([...Object.entries(previous), [job.id, summary]].slice(-64));
  try {localStorage.setItem(key, JSON.stringify(next));} catch { /* Live jobs still use the in-memory copy. */ }
  return next;
}

export function generationBoard(jobs, previous) {
  const queued = jobs.filter((job) => job.state === "queued");
  queued.sort((first, second) => (first.queuePosition ?? Infinity) - (second.queuePosition ?? Infinity)
    || first.created - second.created);
  // Completed jobs omit inputIds. Retain the live ids across the handoff
  // until the usage index catches up, but never retain a cancelled reservation.
  let latest = jobs.find((job) => !["queued", "running", "stopping"].includes(job.state)) ?? null;
  if (previous && latest?.outputs?.length && !latest.inputIds) {
    const prior = [previous.active, previous.latest, ...previous.queued].find(job => job?.id === latest.id);
    if (prior?.inputIds) latest = {...latest, inputIds: prior.inputIds};
  }
  return {
    active: jobs.find((job) => job.state === "running" || job.state === "stopping") ?? null,
    queued,
    latest,
  };
}

export function updateBoard(board, job) {
  const previous = [board.active, ...board.queued, board.latest].filter((entry) => entry && entry.id !== job.id);
  const next = generationBoard([...previous, job].sort((first, second) => second.created - first.created), board);
  if (job.state === "running" || job.state === "stopping") next.active = job;
  // An enqueue or stop response updates only one job. Keep known sibling order until the next poll.
  next.queued = board.queued.flatMap((entry) => entry.id === job.id
    ? (job.state === "queued" ? [job] : []) : [entry]);
  if (job.state === "queued" && !board.queued.some((entry) => entry.id === job.id)) next.queued.push(job);
  return next;
}
