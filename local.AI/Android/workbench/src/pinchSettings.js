const key = "localai.grid.pinch-duration-ms.v1";
export const defaultPinchDuration = 200;

// Retain the choice for subsequent gestures when this WebView blocks storage.
let sessionDuration;

function duration(value) {
  return Number.isInteger(value) && value >= 0 && value <= 400 ? value : defaultPinchDuration;
}

export function readPinchDuration(storage) {
  if (storage == null && sessionDuration != null) return sessionDuration;
  try {
    const saved = (storage ?? globalThis.localStorage).getItem(key);
    return saved == null || !saved.trim() ? defaultPinchDuration : duration(Number(saved));
  } catch {
    return defaultPinchDuration;
  }
}

export function savePinchDuration(value, storage) {
  const next = duration(value);
  try {
    (storage ?? globalThis.localStorage).setItem(key, String(next));
    if (storage == null) sessionDuration = undefined;
  } catch {
    if (storage == null) sessionDuration = next;
  }
  return next;
}
