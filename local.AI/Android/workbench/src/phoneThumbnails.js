const limit = 3;
const delays = [400, 1500, 4000];
const phonePath = /^\/_android\/phone\/[a-f0-9]{32}\/thumb$/;
const wanted = ({image, signal}) => image.isConnected || (signal && !signal.aborted);

// Keep the original img and URL for the hot pool, pinch canvases and preview.
// Assigning src starts a WebView interception, even for a detached Image.
export function createPhoneThumbnails() {
  const jobs = new Map();
  // Identity only: never hold the grid's pool or its other images alive.
  const scopes = new WeakMap();
  let active = 0, scheduled = false, failures = 0, cooldown;

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(pump);
  }

  function pump() {
    scheduled = false;
    if (globalThis.document?.hidden) return clear();
    const visible = [], nearby = [];
    // Prune old windows even while every slot is busy during a long fling.
    for (const job of jobs.values()) {
      if (job.stop) continue;
      if (!wanted(job)) {
        clearTimeout(job.timer);
        jobs.delete(job.image);
      } else if (!job.timer) {
        const queue = job.image.fetchPriority === "high" ? visible : nearby;
        if (queue.length < limit) queue.push(job);
      }
    }
    if (cooldown) return;
    for (const job of visible.concat(nearby)) {
      if (active >= limit) break;
      start(job);
    }
  }

  function start(job) {
    const {image, path} = job;
    active++;
    job.stop = () => {
      image.removeEventListener("load", finish);
      image.removeEventListener("error", finish);
      job.stop = null;
      active--;
    };
    function finish(event) {
      job.stop();
      if (event.type === "load") {
        failures = 0;
        jobs.delete(image);
      } else {
        image.removeAttribute("src");
        // A restarting MediaProvider can fail a whole screen immediately.
        // Pause new rows briefly too, without blocking on one bad photo.
        if (++failures === limit) {
          failures = 0;
          cooldown = setTimeout(() => { cooldown = null; schedule(); }, delays[0]);
        }
        if (wanted(job) && job.attempt < delays.length) {
          job.timer = setTimeout(() => { job.timer = null; schedule(); }, delays[job.attempt++]);
        } else jobs.delete(image);
      }
      schedule();
    }
    image.addEventListener("load", finish);
    image.addEventListener("error", finish);
    image.src = path;
  }

  function claim(path, pool) {
    const scope = scopes.get(pool);
    if (!scope) return;
    // A fling can evict a still loading tile. Its native request already
    // owns a slot. Reattach that element instead of intercepting src again.
    for (const job of jobs.values()) {
      if (job.stop && job.scope === scope && job.path === path && !wanted(job)) return job.image;
    }
  }

  function prioritize(image, priority) {
    if (!image) return;
    image.fetchPriority = priority === "high" ? "high" : "low";
    if (!image.isConnected) return;
    const current = jobs.get(image);
    if (current) {
      // A pinch may have handed its detached Image to the grid.
      current.signal = null;
    } else if (image.dataset.phoneThumb && (!image.hasAttribute("src") ||
        (image.complete && !image.naturalWidth))) {
      enqueue(image, image.dataset.phoneThumb, priority);
    }
  }

  function enqueue(image, path, priority, signal, pool) {
    if (!phonePath.test(path)) return;
    const current = jobs.get(image);
    if (current) {
      image.fetchPriority = priority === "high" ? "high" : "low";
      if (signal || image.isConnected) current.signal = signal;
      return;
    }
    if (image.hasAttribute("src")) {
      if (!image.complete || image.naturalWidth || image.dataset.phoneThumb !== path) return;
      image.removeAttribute("src");
    }
    image.fetchPriority = priority === "high" ? "high" : "low";
    image.dataset.phoneThumb = path;
    if (pool && !scopes.has(pool)) scopes.set(pool, Symbol());
    jobs.set(image, {image, path, signal, scope: scopes.get(pool), attempt: 0});
    schedule();
  }

  function retry(root) {
    for (const image of root.querySelectorAll("img[data-phone-thumb]")) {
      enqueue(image, image.dataset.phoneThumb, image.fetchPriority);
    }
  }

  function clear() {
    clearTimeout(cooldown);
    cooldown = null;
    failures = 0;
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      if (!job.stop) continue;
      job.stop();
      if (!job.image.complete || !job.image.naturalWidth) job.image.removeAttribute("src");
    }
    jobs.clear();
  }

  return {enqueue, prioritize, claim, retry, clear};
}
