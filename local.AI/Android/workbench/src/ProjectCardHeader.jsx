import Marquee from "./Marquee";
import {Ellipsis, Pencil, SlidersHorizontal, Trash2} from "lucide-react";
import {compactTime} from "./projectRow";
import {isLive} from "./pendingSlots";

export function cardDetails(version) {
  const total = version.progress?.total ?? version.requested;
  const status = version.state === "queued" ? (version.progress?.paused ? "已暂停" : "排队中")
    : version.state === "stopping" ? "正在停止" : version.state === "running" ? "生成中"
    : version.state === "cancelled" ? "已停止" : "已完成";
  return {
    time: compactTime(version.created),
    name: version.name?.trim() || version.progress?.queueName || version.taskName || "生成任务",
    status,
    count: version.outputs.length + (total ? "/" + total : " 张"),
    edit: "编辑名称和标签",
    delete: "将版本移至回收站",
    snapshot: isLive(version) ? "查看任务详情" : "查看生成快照",
  };
}

export function ProjectCardHeader({version, fields, onEdit, onDelete, onReview, onMore, deleting}) {
  const details = cardDetails(version);
  const live = isLive(version);
  const bar = key => fields[key] === "bar";
  const more = Object.values(fields).includes("more");
  const metadata = bar("time") || bar("status") || bar("count");
  const label = [details.time, details.name].join(" ");
  return <header className="lg-version-header">
    {(metadata || bar("name")) && <span className="lg-version-info">
      {metadata && <span className="lg-title-line">
        {bar("time") && details.time && <time dateTime={new Date(version.created * 1000).toISOString()}>{details.time}</time>}
        {bar("status") && <span className="lg-version-progress">{details.status}</span>}
        {bar("count") && <span className="lg-version-progress">{details.count}</span>}
      </span>}
      {bar("name") && <Marquee manual className="lg-version-title">{details.name}</Marquee>}
    </span>}
    {(bar("snapshot") || bar("edit") || bar("delete") || more) && <div className="lg-card-actions">
      {bar("snapshot") && <button type="button" onClick={onReview} aria-label={details.snapshot + " " + label}>
        <SlidersHorizontal/></button>}
      {bar("edit") && <button type="button" onClick={onEdit} disabled={live} aria-haspopup="dialog"
        aria-label={details.edit + " " + label}><Pencil/></button>}
      {bar("delete") && <button type="button" onClick={onDelete} disabled={live || deleting}
        className="lg-delete" aria-label={details.delete + " " + label}><Trash2/></button>}
      {more && <button type="button" className="lg-more" onClick={onMore}
        aria-label={"任务操作 " + label} aria-haspopup="dialog"><Ellipsis/></button>}
    </div>}
  </header>;
}
