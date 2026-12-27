// Keep the catalog as the authority. Never construct a photo, URL or cover
// from a key found only in the people index.
function validFace(row) {
  if (!Array.isArray(row) || row.length !== 6) return false;
  const [id, x1, y1, x2, y2, score] = row;
  return Number.isSafeInteger(id) && id > 0 && Number.isFinite(score) && score >= 0 && score <= 1 &&
    Number.isFinite(x1) && Number.isFinite(x2) && Number.isFinite(y1) && Number.isFinite(y2) &&
    x1 >= 0 && x1 < x2 && x2 <= 1 && y1 >= 0 && y1 < y2 && y2 <= 1;
}

export async function groupPeople(photos, index, signal) {
  if (typeof index?.revision !== "string" || !index.items || typeof index.items !== "object" ||
      Array.isArray(index.items)) throw new Error("人物索引格式无效。");
  const groups = new Map();
  let started = performance.now();
  for (let i = 0; i < photos.length; ++i) {
    if (i % 256 === 0) {
      if (performance.now() - started > 5) {
        await new Promise(resolve => setTimeout(resolve, 0));
        started = performance.now();
      }
      if (signal.aborted) throw signal.reason;
    }
    const photo = photos[i], faces = index.items[photo.id];
    if (!Array.isArray(faces)) continue;
    for (const face of faces) {
      if (!validFace(face)) continue;
      const [id, x1, y1, x2, y2, score] = face;
      let group = groups.get(id);
      if (!group) groups.set(id, group = {id, photos: [], quality: -Infinity, latest:0, first:Infinity});
      if (photo.created > 0) {
        group.latest = Math.max(group.latest, photo.created);
        group.first = Math.min(group.first, photo.created);
      }
      // A repeated detection in the same frame counts as one photograph.
      if (group.photos.at(-1) !== photo) group.photos.push(photo);
      const quality = score * Math.sqrt((x2 - x1) * (y2 - y1));
      if (quality > group.quality) Object.assign(group, {quality, cover: photo, face});
    }
  }
  const list = Array.from(groups.values()).sort((a, b) => b.photos.length - a.photos.length || a.id - b.id);
  return {revision: index.revision, partial: index.partial === true, groups, list};
}

export function orderPeople(list, sort) {
  if (sort !== "latest" && sort !== "first") return list;
  return list.slice().sort((a,b) => (sort === "latest" ? b.latest - a.latest : a.first - b.first)
    || b.photos.length - a.photos.length || a.id - b.id);
}

// The encoded thumbnail can differ from MediaStore's dimensions, e.g. EXIF
// rotation. Crop the actual oriented pixels and clamp to the photo edges.
export function avatarCrop([, x1, y1, x2, y2], width, height) {
  const span = Math.max((x2 - x1) * width, (y2 - y1) * height);
  const side = Math.min(width, height, Math.max(span * 1.8, Math.min(width, height) / 12));
  const offset = (center, extent) => -Math.max(0, Math.min(extent - side, center * extent - side / 2));
  const percent = px => px / side * 100 + "%";
  return {width: percent(width), height: percent(height),
    left: percent(offset((x1 + x2) / 2, width)), top: percent(offset((y1 + y2) / 2, height))};
}

export function peopleWindow(count, width, top, bottom) {
  const columns = Math.max(2, Math.floor(width / 108));
  const pitch = Math.min(144, width / columns) + 46;
  const height = Math.ceil(count / columns) * pitch;
  const start = Math.min(count, Math.max(0, Math.floor(top / pitch)) * columns);
  const end = Math.max(start, Math.min(count, Math.ceil(bottom / pitch) * columns));
  return {columns, pitch, height, start, end};
}

// Keep the first visible face at the same fractional row position when a
// tablet rotates or the split-screen divider changes the number of columns.
export function peopleAnchor(layout, top) {
  const line = Math.max(0, top / layout.pitch);
  return {index: Math.floor(line) * layout.columns, fraction: line - Math.floor(line)};
}

export function peopleOffset(anchor, layout, count) {
  if (!count || !anchor) return 0;
  const row = Math.floor(Math.min(count - 1, anchor.index) / layout.columns);
  return (row + anchor.fraction) * layout.pitch;
}
