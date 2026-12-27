function pixels(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

export function filmstripLayout(saved) {
  return {
    size: pixels(saved?.size, 28, 72, 38),
    gap: pixels(saved?.gap, 0, 24, 12),
    zoom: pixels(saved?.zoom, 100, 160, 110),
    stacked: saved?.stacked === true,
    bottom: pixels(saved?.bottom, 0, 120, null),
  };
}

// Drag coordinates stay linear even as the displayed stack compresses.
export function filmstripTiles(layout, position, width, count) {
  const {size, gap, zoom, stacked} = layout;
  const step = size + gap;
  const extra = zoom / 100 - 1;
  const clearance = Math.max(0, size * extra / 2 + 3 - gap);
  const selected = Math.round(position);
  const tiles = [];
  // Walk outwards only as far as the first fully clipped tile on each side.
  for (const direction of [-1, 1]) {
    const start = direction < 0 ? selected - 1 : selected;
    for (let at = start; at >= 0 && at < count; at += direction) {
      const distance = Math.abs(at - position);
      const near = Math.min(1, distance);
      const tail = distance - near;
      const compression = stacked ? .25 + .75 / (1 + .48 * tail) : 1;
      const offset = step * (near + tail * compression) + clearance * near;
      const diameter = size * (1 + extra * (1 - near));
      if (offset >= (width + diameter) / 2) break;
      const x = Math.sign(at - position) * offset;
      tiles.push({at, x, diameter, z: count - Math.abs(at - selected)});
    }
  }
  return tiles.sort((a, b) => a.at - b.at);
}
