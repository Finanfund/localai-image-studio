import { MaskWorker } from '@localai-mask/mask_editor_utils.js'

export async function featherMask(source, radius, guide, strength) {
  if (!radius) return source;
  const {width, height} = source;
  const context = source.getContext("2d");
  const alpha = new Uint8ClampedArray(width * height);
  const stripe = 64;
  let left = width, top = height, right = 0, bottom = 0;
  for (let y = 0; y < height; y += stripe) {
    const {data} = context.getImageData(0, y, width, Math.min(stripe, height - y));
    for (let i = 0; i < data.length / 4; i++) {
      const value = data[4 * i + 3];
      if (!value) continue;
      const x = i % width;
      const row = y + Math.floor(i / width);
      alpha[row * width + x] = value;
      left = Math.min(left, x);
      top = Math.min(top, row);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, row + 1);
    }
  }
  if (left >= right) return source;
  left = Math.max(0, left - 2);
  top = Math.max(0, top - 2);
  right = Math.min(width, right + 2);
  bottom = Math.min(height, bottom + 2);
  const w = right - left, h = bottom - top;
  const selection = w === width && h === height ? alpha : new Uint8ClampedArray(w * h);
  if (selection !== alpha) {
    for (let y = 0; y < h; y++) selection.set(alpha.subarray((top + y) * width + left, (top + y) * width + right), y * w);
  }
  const rgb = guide && strength ? readGuide(guide, left, top, w, h, stripe) : null;
  const worker = new MaskWorker();
  try {
    const transfer = rgb ? [selection.buffer, rgb.buffer] : [selection.buffer];
    const result = await worker.call({operation: "refine", alpha: selection, rgb, width: w, height: h, radius, strength}, transfer);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const output = canvas.getContext("2d");
    for (let y = 0; y < h; y += stripe) {
      const stencil = output.createImageData(w, Math.min(stripe, h - y));
      for (let i = 0; i < stencil.data.length / 4; i++) stencil.data[4 * i + 3] = result.alpha[y * w + i];
      output.putImageData(stencil, left, top + y);
    }
    return canvas;
  } finally {
    worker.close();
  }
}

function readGuide(guide, left, top, width, height, stripe) {
  const sample = document.createElement("canvas");
  sample.width = width;
  sample.height = stripe;
  const context = sample.getContext("2d", {willReadFrequently: true});
  const rgb = new Uint8Array(width * height * 3);
  try {
    for (let y = 0; y < height; y += stripe) {
      const rows = Math.min(stripe, height - y);
      context.clearRect(0, 0, width, rows);
      context.drawImage(guide, left, top + y, width, rows, 0, 0, width, rows);
      const {data} = context.getImageData(0, 0, width, rows);
      for (let i = 0; i < data.length / 4; i++) {
        const output = (y * width + i) * 3;
        rgb[output] = data[4 * i];
        rgb[output + 1] = data[4 * i + 1];
        rgb[output + 2] = data[4 * i + 2];
      }
    }
  } finally {
    sample.width = 0;
  }
  return rgb;
}
