const storageKey = "localai.branch.shortcuts.v1";
const styleKey = "localai.branch.toolbar-style.v1";
const positionKey = "localai.branch.selection-position.v1";
const photoActionsKey = "localai.branch.photo-actions.v1";
const defaults = ["tidy", "expand", "collapse"];

export function readShortcuts(available) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) return [...new Set(saved.filter(id => available.includes(id)))];
  } catch {
    // Some WebViews disable storage.
  }
  return defaults;
}

export function toggleShortcut(pins, id) {
  const next = pins.includes(id) ? pins.filter(key => key !== id) : [...pins, id];
  return saveShortcuts(next);
}

export function reorderShortcut(pins, from, to) {
  const source = pins.indexOf(from);
  const target = pins.indexOf(to);
  if (source < 0 || target < 0 || source === target) return pins;
  const next = pins.slice();
  next.splice(source, 1);
  next.splice(target, 0, from);
  return saveShortcuts(next);
}

function saveShortcuts(next) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Keep the current selection usable for this mount.
  }
  return next;
}

export function readToolbarStyle() {
  try {
    return localStorage.getItem(styleKey) === "bubble" ? "bubble" : "bar";
  } catch {
    return "bar";
  }
}

export function saveToolbarStyle(style) {
  try {localStorage.setItem(styleKey, style);} catch { /* Session only. */ }
  return style;
}

export function readSelectionPosition() {
  try {
    return localStorage.getItem(positionKey) === "above" ? "above" : "inline";
  } catch {
    return "inline";
  }
}

export function saveSelectionPosition(position) {
  try {localStorage.setItem(positionKey, position);} catch { /* Session only. */ }
  return position;
}

export function readPhotoActions() {
  try {
    const saved = JSON.parse(localStorage.getItem(photoActionsKey));
    return {preview:saved?.preview === true, snapshot:saved?.snapshot === true};
  } catch {
    return {preview:false, snapshot:false};
  }
}

export function savePhotoActions(actions) {
  try {localStorage.setItem(photoActionsKey, JSON.stringify(actions));} catch { /* Session only. */ }
  return actions;
}

const zoomPreferences = {
  zoomStep: {min:5, max:100, step:5, fallback:25},
  zoomDistance: {min:60, max:360, step:10, fallback:160},
};

function zoomValue(name, value) {
  const {min, max, step, fallback} = zoomPreferences[name];
  return Number.isInteger(value) && value >= min && value <= max && value % step === 0 ? value : fallback;
}

export function readZoomPreference(name) {
  try {
    return zoomValue(name, Number(localStorage.getItem(storageKey + "." + name)));
  } catch {
    return zoomPreferences[name].fallback;
  }
}

export function saveZoomPreference(name, value) {
  const next = zoomValue(name, value);
  try {localStorage.setItem(storageKey + "." + name, String(next));} catch { /* Session only. */ }
  return next;
}
