import {createContext, useContext} from "react";
import {Clock3, Ellipsis, Aperture} from "lucide-react";
import {slotStatus} from "./pendingSlots";
import "./PendingTile.css";

export const LiveSlots = createContext(null);

export default function PendingTile({version, index, job, fallback}) {
  const current = useContext(LiveSlots)?.get(version);
  const {kind, text, percent} = slotStatus(index, current ?? job, fallback);
  const Icon = kind === "queued" ? Clock3 : kind === "waiting" ? Ellipsis : Aperture;
  return <div className="pending-tile" data-state={kind}
    aria-label={`第 ${index + 1} 张，${text}`} role={percent == null ? "img" : "progressbar"}
    aria-valuenow={percent} style={percent == null ? undefined : {"--progress": percent / 100}}>
    {percent != null && <span className="pending-fill" aria-hidden="true"/>}
    <div className="pending-caption">
      {percent == null ? <Icon size={20} aria-hidden="true"/> : <b>{percent}%</b>}
      <span>{text}</span>
    </div>
  </div>;
}
