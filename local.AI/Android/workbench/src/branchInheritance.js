// A copied module may have a new id. Compare the editable contents in order,
// including disabled modules and all punctuation and whitespace.
export function sameModules(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, i) => typeof item?.enabled === "boolean" &&
    typeof item.title === "string" && typeof item.text === "string" &&
    item.enabled === b[i]?.enabled && item.title === b[i].title && item.text === b[i].text);
}

// Reuse the exact parent snapshot that was compared. A missing or unreadable
// alternative leaves the ordinary manual choice available, including retries.
export async function matchingParent(parent, readLatest, review, signal) {
  try {
    const latest = await readLatest();
    if (!parent || !latest || signal.aborted) return null;
    const [snapshot, other] = await Promise.all([
      review(parent), latest === parent ? null : review(latest),
    ]);
    if (signal.aborted || !snapshot?.document?.settings || !Array.isArray(snapshot.document.prompts)) return null;
    if (latest === parent) return snapshot;
    return sameModules(snapshot.document.prompts, other?.document?.prompts) ? snapshot : null;
  } catch {
    return null;
  }
}
