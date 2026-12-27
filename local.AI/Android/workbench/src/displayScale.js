const original = [80,90,100,110,120];
const mobile = [80,90,100,110,120,130];

// Store the displayed percentage and its baseline together. A migrated 90%
// becomes 100% only once, so selecting the new 90% survives a restart.
export function readScale(saved, desktop) {
  const scale = saved?.scale;
  if (desktop) return original.includes(scale) ? scale : 100;
  if (saved?.scaleBase === 90) return Number.isInteger(scale) && scale >= 80 && scale <= 134 ? scale : 100;
  if (!original.includes(scale) || scale === 100 || scale === 90) return 100;
  return Math.round(scale / .9);
}

export function scaleOptions(scale, desktop) {
  if (desktop) return original;
  return mobile.includes(scale) ? mobile : [...mobile, scale].sort((a,b) => a-b);
}

export function scaleFactor(scale, desktop) {
  return (desktop ? scale : Math.round(scale * .9)) / 100;
}
