const models = new Map([
  ["h3", "MiniMax H3"],
  ["qwen-turbo", "Qwen 2.1 Turbo"],
  ["qwen-base", "Qwen 2.1 标准版"],
]);

// The model rounds each side independently to a multiple of 32. Prefer the
// nearest common aspect before falling back to a decimal for a custom crop.
const standards = [[1, 1], [5, 4], [4, 3], [3, 2], [16, 10], [16, 9], [2, 1], [21, 9]];

function aspectLabel(width, height) {
  const long = Math.max(width, height), short = Math.min(width, height);
  const pair = (a, b) => width >= height ? `${a}:${b}` : `${b}:${a}`;
  const ratio = long / short;
  let best, error = Infinity;
  for (const standard of standards) {
    const difference = Math.abs(ratio * standard[1] / standard[0] - 1);
    if (difference < error) {
      best = standard;
      error = difference;
    }
  }
  return error <= .02 ? pair(...best) : pair(Number(ratio.toFixed(2)), 1);
}

export function imageLabel(width, height) {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) return "";
  const edge = Math.round(Math.sqrt(width * height));
  return `${edge} px · ${aspectLabel(width, height)}`;
}

export function previewMetadata(item) {
  const {width, height, model} = item ?? {};
  const dimensions = imageLabel(width, height);
  if (item?.kind === "cloud" || item?.kind === "phone") return [item.date, item.camera, dimensions].filter(Boolean).join(" · ");
  return [dimensions, models.get(model)].filter(Boolean).join(" · ");
}
