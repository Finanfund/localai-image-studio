import {useLayoutEffect, useRef, useState} from "react";
import {compareOffset} from "./compareLayout";

export default function CompareButton({layout, arrows, ...props}) {
  const ref = useRef(null);
  const [size, setSize] = useState(null);
  const floating = layout?.mode === "floating";
  useLayoutEffect(() => {
    if (!floating) return;
    const stage = ref.current.parentElement;
    const measure = () => setSize({width: stage.clientWidth, height: stage.clientHeight});
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    measure();
    return () => observer.disconnect();
  }, [floating]);
  const offset = floating && size && compareOffset(layout, size.width, size.height, arrows);
  const style = offset ? {transform: `translate3d(${offset.left}px,${offset.top}px,0)`} : undefined;
  return <button type="button" ref={ref} className="lai-android-compare-button" data-floating={floating}
    style={style} {...props}>
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" aria-hidden="true">
      <rect x="4" y="5.5" width="16" height="13" rx="2"/>
      <path d="M12 3v18"/>
      <path fill="currentColor" stroke="none" d="M12 6h6q1.5 0 1.5 1.5v9q0 1.5-1.5 1.5h-6z"/>
    </svg>
  </button>;
}
