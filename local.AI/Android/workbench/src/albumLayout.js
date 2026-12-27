const aspect = item => item?.width > 0 && item.height > 0 ? item.width / item.height : 1;

// Use the space available inside the picker, including the user's UI zoom.
export function albumColumns(width, manual) {
  return manual ?? (width < 600 ? 2 : Math.min(8, Math.round(width / 185)));
}

export const headingHeight = 44;

// Two adjacent originals share a baseline. Knowing their dimensions up front
// keeps the scrollbar stable even while the thumbnail requests are in flight.
export function albumLayout(items, columns, width, sections = []) {
  const tiles = [];
  const headings = [];
  if (!width) return {tiles, headings, height: 0};
  const gap = columns > 4 ? 2 : 4;
  const side = (width - gap * (columns - 1)) / columns;
  let top = 0;
  for (let index = 0; index < items.length;) {
    const section = sections[headings.length];
    if (section?.start === index) {
      headings.push({...section, top});
      top += headingHeight;
    }
    const end = sections[headings.length]?.start ?? items.length;
    // Submitted inputs share rows at the current density, even if the
    // combination crossed a page boundary. Outputs always start a new row.
    const {kind, groupStart, groupKey} = items[index];
    const inputRow = kind === "input" && (groupKey || groupStart);
    let count = 1;
    while (count < columns && index + count < end) {
      const next = items[index + count];
      if (next.groupStart) break;
      if (inputRow ? !groupKey || next.groupKey !== groupKey || next.kind !== "input"
        : next.kind === "input" && next.groupKey) break;
      count++;
    }
    let height = side;
    if (columns === 2) {
      const a = aspect(items[index]);
      const b = aspect(items[index + 1]);
      const available = width - gap;
      const left = count > 1 ? Math.max(.22, Math.min(.78, a / (a + b))) * available : side;
      height = Math.min(width * 1.35, left / a, count > 1 ? (available - left) / b : Infinity);
      // Keep extremely wide panoramas tappable; object-fit:contain preserves the full frame.
      height = Math.max(48, height);
      tiles.push({top, left: 0, width: left, height});
      if (count > 1) tiles.push({top, left: left + gap, width: available - left, height});
    } else {
      for (let col = 0; col < count; col++) {
        tiles.push({top, left: col * (side + gap), width: side, height});
      }
    }
    index += count;
    top += height + gap;
  }
  const height = Math.max(0, top - gap);
  for (let i = 0; i < headings.length; i++) {
    headings[i].height = (headings[i + 1]?.top ?? height) - headings[i].top;
  }
  return {tiles, headings, height};
}

export function firstTile(tiles, y) {
  let low = 0, high = tiles.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const tile = tiles[mid];
    if (tile.top + tile.height < y) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Keep the same fraction of the leading photo just below the sticky tools.
export function resizedAlbumTop(before, after, top, inset = 0) {
  if (top <= 1 || !before.length) return top;
  const index = Math.min(before.length - 1, firstTile(before, top + inset));
  const tile = before[index];
  const target = after[index];
  if (!target) return top;
  const fraction = Math.max(0, (top + inset - tile.top) / tile.height);
  return target.top + target.height * fraction - inset;
}
