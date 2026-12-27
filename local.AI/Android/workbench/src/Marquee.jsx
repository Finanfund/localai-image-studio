import {forwardRef, useLayoutEffect, useRef} from "react";
import {marqueeMotion} from "./marqueeMotion.js";
import "./marquee.css";

// Keep a single copy of the label for selection, accessible names and title
// matching. The animation only transforms the inner text, never the hit box.
export default forwardRef(function Marquee({as:Tag = "span", className = "", children,
  lines = 1, manual = false, ...props}, ref) {
  const text = useRef(null);
  useLayoutEffect(() => marqueeMotion()?.watch(text.current.parentElement), [Tag, manual]);
  useLayoutEffect(() => {
    marqueeMotion()?.changed(text.current.parentElement);
  }, [children, lines]);
  return <Tag {...props} ref={ref} className={("lai-marquee " + className).trim()}
    data-lines={lines} data-manual={manual || undefined}>
    <span className="lai-marquee-text" ref={text}>{children}</span>
  </Tag>;
});
