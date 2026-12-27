import {ChevronDown} from "lucide-react";
import Marquee from "./Marquee";

// WebView draws native select text itself. Keep the real control over its
// visible label for keyboard access, touch selection and screen readers.
export default function AlbumFilter({value, options, onChange, label, sort = false}) {
  const selected = options.find(([key]) => key === value) ?? options[0];
  return <div className={sort ? "album-project album-sort" : "album-project"}>
    <Marquee aria-hidden="true">{selected?.[1]}</Marquee>
    <ChevronDown size={14} aria-hidden="true"/>
    <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
      {options.map(([id, name, disabled]) => <option key={id} value={id} disabled={disabled}>{name}</option>)}
    </select>
  </div>;
}
