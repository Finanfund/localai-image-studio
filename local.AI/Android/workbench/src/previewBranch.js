import {outputReview} from "./primaryImage.js";

export function branchEnabled(item) {
  return Boolean(item?.branchCard && !item.archived && item.kind !== "input" && !item.referenceId && outputReview(item));
}

// The native filmstrip moves independently of React. Wait for a fresh
// displayed event after a deletion compacts the album.
export function branchReply(index, displayed, album, deleting) {
  if (!Number.isInteger(index) || index !== displayed || deleting != null) return;
  const item = album[index];
  if (branchEnabled(item)) return item;
}
