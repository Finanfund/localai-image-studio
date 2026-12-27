import {useEffect, useMemo, useState} from "react";
import {readAlbum, rememberAlbum} from "./albumMemory";
import {api, projectPath, withRequestTimeout} from "./api";
import {liveReferenceTimes, nextReferenceOrder, orderedReferences} from "./referenceOrder";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";

const manual = {field: "manual", descending: false};
const empty = Object.freeze({});

// The editor owns both views. Closing the album must not drop the ordering
// or run a second query for the same project and history revision.
export function useReferenceOrder({projectId, groups, assets, board, enabled, revision, removal, removedPhoto}) {
  const scope = "reference-order:" + projectId;
  const saved = useMemo(() => {
    const value = readAlbum(scope);
    return ["added", "used"].includes(value.field) ? value : manual;
  }, [scope]);
  const [selection, setSelection] = useState(null);
  const order = selection?.scope === scope ? selection.order : saved;
  const [history, setHistory] = useState(null);
  const [failure, setFailure] = useState(null);
  const byUse = order.field === "used";
  const finished = board.latest?.outputs?.length ? board.latest.id : null;
  const token = useMemo(() => ({projectId, revision, finished}), [projectId, revision, finished, removal, removedPhoto]);
  const failed = failure === token;
  const lastUsed = history?.token.projectId === projectId ? history?.lastUsed : null;
  const hasItems = groups?.some(group => group.items.length);
  useEffect(() => {
    if (!projectId || !enabled || !hasItems || !byUse || failed || history?.token === token) return;
    const controller = new AbortController();
    withRequestTimeout(signal => api(projectPath(projectId) + "/reference-times", {signal}),
      15000, "读取使用记录超时。", controller.signal).then(async result => {
      if (!result?.lastUsed) throw new Error("缺少使用记录");
      await afterWorkspaceSwipe(controller.signal);
      if (!controller.signal.aborted) setHistory({token, lastUsed: result.lastUsed});
    }).catch(() => {
      if (!controller.signal.aborted) setFailure(token);
    });
    return () => controller.abort();
  }, [projectId, enabled, hasItems, byUse, failed, history, token]);

  // The board also changes on every sampling step. Only material changes to
  // asset timestamps should rebuild the strip, album layout and preview order.
  const liveKey = useMemo(() => byUse ? JSON.stringify(liveReferenceTimes(board)) : "", [byUse, board]);
  const items = useMemo(() => orderedReferences(groups?.flatMap(group => group.items) ?? [], order,
    lastUsed ?? empty, assets, liveKey ? JSON.parse(liveKey) : null), [groups, assets, order, lastUsed, liveKey]);
  function changeOrder(field) {
    if (field === "manual" && order.field === field) return;
    const next = nextReferenceOrder(order, field);
    rememberAlbum(scope, next);
    setSelection({scope, order: next});
    setFailure(null);
  }
  return {order, items, changeOrder, failed, retry: () => setFailure(null), loading: hasItems && !lastUsed};
}
