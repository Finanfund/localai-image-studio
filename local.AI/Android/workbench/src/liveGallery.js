import {useEffect, useEffectEvent, useRef} from "react";
import {api, withRequestTimeout} from "./api";
import {afterWorkspaceSwipe} from "./useWorkspaceSwipe";

// Refresh when a job starts, gains an image, stops or finishes. If
// another project owns the single worker, discover that output across projects
// without polling every project's job history.
export function useRecentOutputs(live, onPage, projectView = false) {
  const {enabled, hostBusy, active, hasRunning} = live ?? {};
  const key = active?.id;
  const state = active?.state;
  const count = active?.outputs.length ?? 0;
  const verifyPending = !key && !hostBusy && !!hasRunning;
  const receive = useEffectEvent(onPage);
  const previous = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    const was = previous.current;
    previous.current = {key, hostBusy};
    const ended = (was?.key && was.key !== key) || (was?.hostBusy && !hostBusy);
    if (ended && projectView) receive(null);
    if (projectView && !hostBusy) return;
    // Project cards can show the running job's outputs directly.
    if (key && projectView) return;
    if (!key && !hostBusy && !ended && !verifyPending) return;
    const lifetime = new AbortController();
    let timer;
    async function refresh() {
      try {
        const {items, running} = await withRequestTimeout(signal =>
          api("/api/library?kind=output&pending=1&queued=1", {signal}), 15000, "读取最新图片超时。", lifetime.signal);
        await afterWorkspaceSwipe(lifetime.signal);
        if (!lifetime.signal.aborted && (!projectView || items?.length)) receive(items, running);
      } catch { /* A transient error must not replace the already visible gallery. */ }
      if (!lifetime.signal.aborted && (hostBusy || verifyPending) && !key) timer = setTimeout(refresh, 8000);
    }
    void refresh();
    return () => {lifetime.abort(); clearTimeout(timer);};
  }, [enabled, key, state, count, hostBusy, verifyPending, projectView]);
}
