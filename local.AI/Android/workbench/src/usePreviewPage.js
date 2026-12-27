import {useEffectEvent, useLayoutEffect, useRef} from "react";

// A native photo and a WebView detail page share one visual handoff.
// Keep both mounted until the destination compositor has an opaque frame.
export function usePreviewPage(session, ready, back, finish) {
  const request = useRef(null);
  const onBack = useEffectEvent(back);
  const onFinish = useEffectEvent(finish);
  useLayoutEffect(() => {
    if (!session) return;
    const {bridge, id, index} = session;
    const send = action => bridge.postMessage(JSON.stringify({action, id, index}));
    let returning = false, done = false, fallback;
    const complete = () => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      onFinish();
    };
    request.current = () => {
      if (returning || done) return;
      returning = true;
      fallback = setTimeout(complete, 1300);
      send("traceReturn");
    };
    function receive(event) {
      let reply;
      try { reply = JSON.parse(event.data); } catch { return; }
      if (reply.id !== id || reply.index !== index || done) return;
      if (reply.type === "traceBack" && !returning) onBack();
      if (reply.type === "traceRestored" && returning || reply.type === "snapshotStale") complete();
    }
    bridge.addEventListener("message", receive);
    // A snapshot starts holding the parent at this point, after the fetch.
    // A trace has already held it since the initial tap.
    if (ready === "snapshotReady") send(ready);
    const frame = ready === "traceReady" && requestAnimationFrame(() => {
      if (!returning) send(ready);
    });
    return () => {
      request.current = null;
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(fallback);
      bridge.removeEventListener("message", receive);
      send("traceClosed");
    };
  }, [session, ready]);
  return request;
}
