// Each frame contains a big-endian byte count and one WebP or JPEG. A zero slot
// means the batch did not contain this photo. Fall back to its normal URL.
export function unpackCloudThumbnails(buffer, count) {
  if (buffer.byteLength > 4 * 1024 * 1024) throw new Error("云盘缩略图包过大。");
  const view = new DataView(buffer);
  const slots = [];
  let offset = 0;
  for (let i = 0; i < count; ++i) {
    const length = view.getUint32(offset);
    offset += 4;
    if (length && (length < 12 || length > 256 * 1024 || offset + length > view.byteLength)) {
      throw new Error("缩略图格式无效。");
    }
    if (length) {
      const webp = view.getUint32(offset) === 0x52494646 && view.getUint32(offset + 8) === 0x57454250;
      const jpeg = (view.getUint32(offset) >>> 8) === 0xffd8ff && view.getUint16(offset + length - 2) === 0xffd9;
      if (!webp && !jpeg) throw new Error("缩略图格式无效。");
    }
    slots.push(length ? new Uint8Array(buffer, offset, length) : null);
    offset += length;
  }
  if (offset !== view.byteLength) throw new Error("缩略图数量不符。");
  return slots;
}

export async function readCloudBatch(ids, signal) {
  const native = !!window.localaiNativePreview?.postMessage && import.meta.env?.VITE_LOCALAI_DESKTOP !== "1";
  const url = native ? "/_android/cloud-thumbnails?ids=" + ids.join(",") : "/api/cloud/thumbs";
  const options = native ? {headers: {"X-LocalAI-Android-Action": "cloud-thumbnails"}} :
    {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({paths: ids.map(id => "/api/cloud/" + id + "/thumb")})};
  const reply = await fetch(url, {...options, credentials: "same-origin", cache: "no-store", signal});
  if (!reply.ok || reply.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") {
    const error = new Error("缩略图批量读取失败。");
    error.status = reply.status;
    throw error;
  }
  return unpackCloudThumbnails(await reply.arrayBuffer(), ids.length);
}

function display(image, bytes) {
  const direct = image.dataset.cloudThumb;
  if (!bytes) { image.src = direct; return; }
  const src = URL.createObjectURL(new Blob([bytes], {type: bytes[0] === 255 ? "image/jpeg" : "image/webp"}));
  function release(event) {
    URL.revokeObjectURL(src);
    image.removeEventListener("load", release);
    image.removeEventListener("error", release);
    if (event.type === "error") image.src = direct;
  }
  image.addEventListener("load", release);
  image.addEventListener("error", release);
  image.src = src;
}

// One queue per mounted cloud grid. Hundreds of independent WebView resource
// interceptions can stall a cold 8-column jump. Transfer only three batches
// at a time, skipping queued rows the user has already flicked past.
export function createCloudThumbnails(read = readCloudBatch, publish = display) {
  const pending = new Map();
  const active = new Set();
  let scheduled = false;
  function pump() {
    scheduled = false;
    if (active.size >= 3) return;
    const visible = [], nearby = [];
    for (const entry of pending.values()) {
      if (entry.sent) continue;
      let mounted = false;
      for (const [image, signal] of entry.images) {
        if (image.isConnected || (signal && !signal.aborted)) { mounted = true; break; }
      }
      if (!mounted) { pending.delete(entry.id); continue; }
      (entry.high ? visible : nearby).push(entry);
    }
    const work = visible.concat(nearby);
    for (let i = 0; i < work.length && active.size < 3; i += 32) {
      void load(work.slice(i, i + 32));
    }
  }
  function schedule() {
    if (!scheduled) { scheduled = true; queueMicrotask(pump); }
  }
  async function load(batch) {
    const controller = new AbortController();
    active.add(controller);
    for (const entry of batch) entry.sent = true;
    let result, offline = false;
    try { result = await read(batch.map(entry => entry.id), controller.signal); }
    catch (error) {
      // Don't fan a network outage out into up to 96 simultaneous GETs.
      // Mounted photos without a src are retried on reconnect or refresh.
      offline = error.unsent || error instanceof TypeError ||
        [401, 502, 503, 504].includes(error.status) || error.name === "TimeoutError";
      if (offline && !controller.signal.aborted && error.status !== 401 && !error.unsent &&
          batch.every(entry => !entry.retried)) {
        // Hold the queue slot during backoff. After a fling, drop the
        // outdated rows instead of retrying the entire previous screen.
        await new Promise(resolve => setTimeout(resolve, 1200));
        if (!controller.signal.aborted) {
          for (const entry of batch) {
            entry.retried = true;
            entry.sent = false;
          }
          active.delete(controller);
          schedule();
          return;
        }
      }
    }
    active.delete(controller);
    if (controller.signal.aborted) return;
    batch.forEach((entry, i) => {
      pending.delete(entry.id);
      if (offline) return;
      for (const image of entry.images.keys()) publish(image, result?.[i]);
    });
    schedule();
  }
  return {
    retry(root) {
      for (const image of root.querySelectorAll("img[data-cloud-thumb]")) {
        if (image.complete && !image.naturalWidth) this.enqueue(image, image.dataset.cloudThumb, image.fetchPriority);
      }
    },
    enqueue(image, path, priority, signal) {
      const id = /^\/api\/cloud\/([a-f0-9]{32})\/thumb$/.exec(path)?.[1];
      if (!id) return;
      image.dataset.cloudThumb = path;
      let entry = pending.get(id);
      if (!entry) {
        entry = {id, images: new Map()};
        pending.set(id, entry);
      }
      entry.images.set(image, signal);
      if (priority === "high") entry.high = true;
      schedule();
    },
    clear() {
      pending.clear();
      for (const controller of active) controller.abort();
      active.clear();
    },
  };
}
