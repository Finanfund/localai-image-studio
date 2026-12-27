export const maxHapticLevel = 9;

export function savedHapticLevel(saved) {
  const value = saved?.hapticStrength;
  if (Number.isInteger(value) && value >= 1 && value <= maxHapticLevel) return value;
  // Keep the working keyboard and heavy-click presets for existing installations.
  if (saved?.hapticLevel === 2) return 9;
  if (saved?.hapticLevel === 3) return 8;
  return saved?.hapticLevel === 1 ? 1 : 6;
}

export function filmstripTick(level) {
  if (!Number.isInteger(level) || level < 1 || level > maxHapticLevel) return;
  window.localaiNativePreview?.postMessage(JSON.stringify({action: "filmstripTick", level}));
}
