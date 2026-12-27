// Participation is a per-project phone preference. The saved workspace must
// retain every reference; only the immutable job snapshot is filtered.
const key = project => "local.AI.reference-selection.v1:" + project;

export function readExcluded(project, doc) {
  try {
    const saved = new Set(JSON.parse(localStorage.getItem(key(project)) || "[]"));
    return new Set(doc.groups.flatMap(group => group.items).map(item => item.id).filter(id => saved.has(id)));
  } catch {
    return new Set();
  }
}

export function saveExcluded(project, excluded) {
  try {
    if (excluded.size) localStorage.setItem(key(project), JSON.stringify([...excluded]));
    else localStorage.removeItem(key(project));
    return true;
  } catch { return false; }
}

export const selectionKey = excluded => excluded?.size ? [...excluded].sort().join(",") : "";

// Single-image mode is a temporary lens on this phone. Switching back must
// preserve the user's previous multi-selection, even after an app restart.
export function singleExclusions(doc, preferred) {
  const ids = new Set(doc.groups.flatMap(group => group.items.map(item => item.id)));
  ids.delete(ids.has(preferred) ? preferred : ids.has(doc.primary) ? doc.primary : ids.values().next().value);
  return ids;
}

// Follow the visible order across groups. Only wrap after the last image.
export function nextPrimary(doc, excluded) {
  const items = doc.groups.flatMap(group => group.items);
  const start = Math.max(0, items.findIndex(item => item.id === doc.primary));
  for (let i = 0; i < items.length; i++) {
    const id = items[(start + i) % items.length].id;
    if (!excluded.has(id)) return id;
  }
  return null;
}

export function withPrimary(doc, primary) {
  if (doc.primary === primary) return doc;
  const settings = doc.settings.maskNoise == null ? doc.settings : {...doc.settings, maskNoise: null};
  return {...doc, primary, settings};
}

export function forGeneration(doc, excluded, single = false) {
  if (single && doc?.settings.includeComments) doc = {...doc, settings: {...doc.settings, includeComments: false}};
  if (!doc || !excluded?.size) return doc;
  const groups = doc.groups.map(group => ({...group, items: group.items.filter(item => !excluded.has(item.id))}));
  return withPrimary({...doc, groups}, nextPrimary(doc, excluded));
}
