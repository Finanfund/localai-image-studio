export const referenceSizes = [256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192];

export function equivalentResolution(width, height) {
  return Math.round(Math.sqrt(width * height));
}

function aligned(value) {
  const units = value / 32;
  const lower = Math.floor(units);
  // Match Python's round() at half steps.
  const rounded = units - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(units);
  return Math.max(32, rounded * 32);
}

export function referenceDimensions({width, height}, override, resolution) {
  const edge = override ?? (resolution || 512);
  if (!edge) return [aligned(width), aligned(height)];
  const ratio = width / height;
  return [aligned(Math.sqrt(edge ** 2 * ratio)), aligned(Math.sqrt(edge ** 2 / ratio))];
}

export function outputDimensions(main, {resolution, ratio}) {
  const {width, height} = main ?? {width: 1024, height: 1024};
  const [w, h] = ratio === "follow" ? [width, height] : ratio.split(":").map(Number);
  const edge = resolution || Math.sqrt(width * height);
  const aspect = Math.sqrt(w / h);
  return [aligned(edge * aspect), aligned(edge / aspect)];
}
