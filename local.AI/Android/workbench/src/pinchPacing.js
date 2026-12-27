// Measure in adjacent layout stops, independently of the display refresh rate.
export function pacePinch(current, target, elapsedMs, durationMs) {
  if (!durationMs) return target;
  const step = Math.max(0,elapsedMs) / durationMs;
  return current + Math.max(-step,Math.min(step,target - current));
}
