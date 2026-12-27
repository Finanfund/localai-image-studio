import {previewThumb} from "./projectPreview.js";
import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {ChevronLeft, Images, Trash2} from "lucide-react";
import AlbumGrid from "./AlbumGrid";
import FastScroll from "./FastScroll";
import {Participation, previewInputs, ReferenceBulk} from "./References";
import {GenerationButton} from "./Parameters";
import {useReferenceSort} from "./useReferenceSort";
import "./ReferenceAlbum.css";

const orders = [["manual", "手动排序"], ["added", "添加日期"], ["used", "最后生图时间"]];

export default function ReferenceAlbum({projectId, draft, assets, excluded, primaryId, generation, previewing, referenceOrder,
  onToggle, onSetAll, onPreview, onClose, onClear, outputs, onOutput, patch}) {
  const dialog = useRef(null);
  const scroller = useRef(null);
  const confirm = useRef(null);
  const [snapshot, setSnapshot] = useState(null);
  const {order, items: orderedItems, changeOrder, failed, loading, retry} = referenceOrder;
  const manual = order.field === "manual";
  const items = useMemo(() => previewInputs(draft, assets, orderedItems), [orderedItems, assets]);
  useReferenceSort(scroller, draft.groups, manual && !previewing && patch, items);
  const positionKey = "references:" + projectId + (manual ? "" : ":" + order.field + (order.descending ? ":desc" : ":asc"));
  const count = draft.groups.reduce((n, group) => n + group.items.length, 0);
  const active = draft.groups.reduce((n, group) => n + group.items.filter(item => !excluded.has(item.id)).length, 0);
  useLayoutEffect(() => {
    const modal = dialog.current;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog className="ref-album" ref={dialog} aria-labelledby="ref-album-title" onClose={event => {
    if (event.target === dialog.current) onClose();
  }}>
    <header>
      <button type="button" className="page-back" aria-label="返回项目" onClick={() => dialog.current.close()}><ChevronLeft/></button>
      <h2 id="ref-album-title">参考图库</h2>
      <button className="button" type="button" disabled={!count} onClick={() => {
        setSnapshot(draft.groups);
        confirm.current.showModal();
      }}><Trash2 size={16}/>清空</button>
    </header>
    <div className="ref-album-scroll" ref={scroller}>
      <AlbumGrid key={positionKey} items={items} positionKey={positionKey} densityKey="references" excluded={excluded} scrollRef={scroller} tools={<>
        <span>已启用 {active} / {count}</span>
        <ReferenceBulk used={active} total={count} onSetAll={onSetAll}/>
        <div className="ref-album-order" role="group" aria-label="参考图显示顺序">
          {orders.map(([field, label]) => <button type="button" key={field} aria-pressed={order.field === field}
            onClick={() => changeOrder(field)}>
            {label}
            {order.field === field && <small>{manual ? "长按拖动" : order.descending ? "最新在上" : "最新在下"}</small>}
          </button>)}
        </div>
        {order.field === "used" && (failed ? <button type="button" className="button" onClick={retry}>
          读取生图记录失败，点此重试</button> : loading && <span role="status">正在读取生图记录…</span>)}
      </>}
        onPreview={(_, index) => onPreview({items, index})}
        renderOverlay={item => {
          const enabled = !excluded.has(item.referenceId);
          return <>
            <Participation item={{id: item.referenceId}} asset={item} enabled={enabled} onToggle={onToggle}/>
            {item.referenceId === primaryId && <span className="reference-primary" aria-label="主图">主图</span>}
          </>;
        }}/>
      {!items.length && <div className="ref-album-empty"><Images size={34}/>{count ? "图片暂不可用" : "还没有参考图"}</div>}
    </div>
    {!previewing && <FastScroll scrollRef={scroller}/>}
    <footer>
      {outputs.length > 0 && <div className="ref-output-strip">{outputs.map((item, index) =>
        <button type="button" key={item.url} aria-label={`预览输出 ${index + 1}`} onClick={() => onOutput({items: outputs, index, inputs: items})}>
          <img src={previewThumb(item) || item.url} alt="" loading="lazy" decoding="async"/>
        </button>)}</div>}
      <span role="status">{generation.statusText || "使用当前项目参数"}</span>
      <GenerationButton {...generation}/>
    </footer>
    <dialog className="app-settings job-confirm" ref={confirm} aria-labelledby="clear-references-title">
      <h2 id="clear-references-title">清空当前项目的 {count} 张参考图？</h2>
      <p>{snapshot === draft.groups ? "只从当前草稿移除。图库原图、历史版本和已提交的任务都会保留。" : "参考图已变化，请重新确认。"}</p>
      <div className="job-confirm-actions">
        <button type="button" className="button" onClick={() => confirm.current.close()}>取消</button>
        <button type="button" className="button confirm-stop" disabled={snapshot !== draft.groups}
          onClick={() => {confirm.current.close(); setSnapshot(null); onClear();}}>确认清空</button>
      </div>
    </dialog>
  </dialog>;
}
