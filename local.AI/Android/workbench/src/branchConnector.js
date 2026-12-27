// Keep near-aligned arrows centered. For a skewed link, slide the tip
// toward the photo, leaving the 12px marker clear of rounded corners.
function landing(start, origin, size, gap) {
  const center = origin + size / 2;
  const offset = start - center;
  const room = Math.max(0, size / 2 - 16);
  const shift = Math.max(0, Math.abs(offset) - Math.max(0, gap) / 2);
  return center + Math.sign(offset) * Math.min(room, shift);
}

// The origin belongs to the photo, never to the child or its approach side.
// A panel can pass its absolute photo box or a card relative to its parent.
export function sourceAnchor(parent, source) {
  return {
    x:parent.x + (source?.x ?? 0) + (source ?? parent).w / 2,
    y:parent.y + (source?.y ?? 0) + (source ?? parent).h,
  };
}

export function connector(parent, child, source) {
  const edge = {from:parent.id, to:child.id, cardKey:source?.key ?? null};
  const {x,y} = sourceAnchor(parent, source);
  const cx = x, cy = y - (source ?? parent).h / 2;
  const right = child.x + child.w / 2 >= cx;
  const down = child.y + child.h / 2 >= cy;
  const startX = right ? parent.x + parent.w : parent.x;
  const startY = down ? parent.y + parent.h : parent.y;
  const endX = right ? child.x : child.x + child.w;
  const endY = down ? child.y : child.y + child.h;
  // Prefer the wider clear corridor. During overlap the least negative
  // gap keeps the crossing short, even with a very wide or tall panel.
  const gapX = (endX - startX) * (right ? 1 : -1);
  const gapY = (endY - startY) * (down ? 1 : -1);
  const vertical = gapY >= gapX;
  const tx = vertical ? landing(x, child.x, child.w, gapY) : endX;
  const ty = vertical ? endY : landing(y, child.y, child.h, gapX);
  // Bezier handles stay inside the span. A short final normal gives the
  // marker its direction without a long S bend in narrow gaps.
  const dx = tx - x, dy = ty - y;
  const firstX = x + dx / (vertical ? 3 : 4);
  const firstY = y + dy / (vertical ? 4 : 3);
  const lastX = vertical ? tx : tx - dx / 4;
  const lastY = vertical ? ty - dy / 4 : ty;
  return {...edge, incomingSide:vertical ? (down ? "top" : "bottom") : (right ? "left" : "right"),
    path:`M${x} ${y} C${firstX} ${firstY} ${lastX} ${lastY} ${tx} ${ty}`};
}
