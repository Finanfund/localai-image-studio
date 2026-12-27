import Marquee from "./Marquee";
import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {ArrowUpDown, CalendarDays, Camera, Check, ChevronDown, ChevronLeft, MapPin, RefreshCw, X} from "lucide-react";
import {closeSheet, cancelSheet, useDialogLightDismiss} from "./workspaceNavigation";
import {cameraLabel, cloudModes, dateLabel, filterCloud, phoneModes, timeLevel, timeLevels} from "./cloudTimeline";
import {cloudSorts} from "./cloudPhotos";

const countText = n => n.toLocaleString() + " 张";
const titles = {camera: "筛选相机", date: "拍摄日期", sort: "排序与显示"};
const tick = <Check size={15} strokeWidth={2.6}/>;

function DateChoices({value, onChange, periods}) {
  const [open, setOpen] = useState(value === "?" ? "" : value.slice(0, 7));
  const year = open.slice(0, 4);
  const month = open.length === 7;
  const years = useMemo(() => [...periods.keys()].filter(s => s.length === 4).sort().reverse(), [periods]);
  const children = useMemo(() => !year ? years : [...periods.keys()]
    .filter(s => s.length === open.length + 3 && s.startsWith(open)).sort(), [years, open, periods, year]);
  const step = key => {
    onChange(key);
    if (key !== "?" && key.length < 10) setOpen(key);
  };
  return <>
    <div className="cloud-crumbs">
      {open && <button type="button" onClick={() => setOpen(month ? year : "")} aria-label={month ? "返回月份" : "返回年份"}>
        <ChevronLeft size={17}/>{dateLabel(open)}</button>}
      <button type="button" aria-pressed={open === value} onClick={() => onChange(open)}>
        {month ? "整月" : year ? "全年" : "全部日期"}<small>{countText(periods.get(open) || 0)}</small>
      </button>
    </div>
    <div className="cloud-dates" data-days={month}>
      {children.map(key => <button key={key} type="button" aria-pressed={key === value}
        aria-label={dateLabel(key)} onClick={() => step(key)}>
        {open ? Number(key.slice(-2)) + (month ? "日" : "月") : key + "年"}
        <small>{(periods.get(key) || 0).toLocaleString()}</small>
      </button>)}
      {!year && periods.has("?") && <button type="button" aria-pressed={value === "?"} onClick={() => step("?")}>
        日期未知<small>{periods.get("?").toLocaleString()}</small></button>}
    </div>
  </>;
}

function Options({phone, panel, settings, facets, columns, close, onApply, modelMatches, placeMatches}) {
  const ref = useRef(null);
  const dismiss = useDialogLightDismiss(ref);
  const [draft, setDraft] = useState(settings);
  const patch = data => setDraft(prev => ({...prev, ...data}));
  const {period, level, sort, combine} = draft;
  const place = panel === "place";
  const dimension = place ? "places" : "cameras";
  const selected = draft[dimension];
  const counts = place ? facets.placeCounts : facets.cameraCounts;
  const {periods} = facets;
  const models = useMemo(() => [...new Set([...counts.keys(), ...settings[dimension]])]
    .sort((a,b) => Number(!a) - Number(!b) || (counts.get(b) || 0) - (counts.get(a) || 0)), [counts, settings, dimension]);
  const confirmed = useRef(false);
  useLayoutEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => node.close();
  }, []);
  const count = panel === "date" ? periods.get(period) :
    selected.length ? selected.reduce((n, key) => n + (counts.get(key) || 0), 0) :
      [...counts.values()].reduce((n, size) => n + size, 0);
  const title = place ? "附近城市" : phone && panel === "camera" ? "筛选拍摄设备" : titles[panel];
  return <dialog ref={ref} className="cloud-sheet" aria-label={title} data-workspace-swipe-ignore=""
    {...dismiss} onCancel={cancelSheet} onClose={() => {
      close();
      if (confirmed.current) onApply(draft);
    }}>
    <div className="cloud-sheet-bar">
      <h2>{title}</h2>
      {panel !== "sort" && <button type="button" className="cloud-reset"
        onClick={() => patch(panel === "date" ? {period: ""} : {[dimension]: []})}>重置</button>}
      <button type="button" aria-label="关闭" onClick={() => closeSheet(ref.current)}><X size={20}/></button>
    </div>
    <div className="cloud-options">
      {panel === "date" && <DateChoices key={period === "" ? "all" : "chosen"} periods={periods}
        value={period} onChange={period => patch({period})}/>}
      {(panel === "camera" || place) && <>
        {phone && (place ? <p>{placeMatches ? "已匹配 " + countText(placeMatches) + "。" : "暂无可匹配的地点。"}
          由 GeoNames 地名数据离线估算（CC BY 4.0），仅表示附近城市。</p> :
          modelMatches > 0 && <p>已从电脑影像库匹配 {countText(modelMatches)}，其余照片在本机识别。</p>)}
        <button type="button" className="cloud-choice" aria-pressed={!selected.length} onClick={() => patch({[dimension]: []})}>
          <i>{!selected.length && tick}</i>{place ? "全部地点" : phone ? "全部设备" : "全部相机"}</button>
        {models.map(key => {
          const checked = selected.includes(key);
          return <button type="button" key={key} className="cloud-choice" aria-pressed={checked}
            onClick={() => patch({[dimension]: checked ? selected.filter(v => v !== key) : [...selected, key]})}>
            <i>{checked && tick}</i><span>{place ? key || "地点未知" : cameraLabel(key)}</span>
            <small>{countText(counts.get(key) || 0)}</small>
          </button>;
        })}
      </>}
      {panel === "sort" && <>
        {settings.people === "list" ? <>
          <h3>人物排序</h3>
          <div className="cloud-sorts">{[["count","照片最多"],["latest","最近出现"],["first","最早出现"]].map(([key,label]) =>
            <button type="button" key={key} aria-pressed={(draft.peopleSort || "count") === key}
              onClick={() => patch({peopleSort:key})}>{label}{(draft.peopleSort || "count") === key && tick}</button>)}</div>
        </> : <>
        {settings.mode === "time" && <>
          <h3>时间分段</h3>
          <div className="cloud-levels">{timeLevels.map(([key, label]) =>
            <button type="button" key={key} aria-pressed={level === key} onClick={() => patch({level:key})}>{label}</button>)}</div>
          {level === "auto" && <p>{import.meta.env.VITE_LOCALAI_DESKTOP === "1" ? "调整列数切换年、月、日。" : "双指缩放切换年、月、日。"}当前按{timeLevels.find(([key]) => key === timeLevel(columns))[1]}显示。</p>}
        </>}
        <h3>{["camera","place"].includes(settings.mode) ? "组内排序" : "照片排序"}</h3>
        <div className="cloud-sorts">{cloudSorts.map(([key, label]) =>
          <button type="button" key={key} aria-pressed={key === sort} onClick={() => patch({sort:key})}>
            {label}{key === sort && tick}</button>)}</div>
        {settings.mode === "time" && !["newest","oldest"].includes(sort) && <p>按名称或大小排序会切换到「全部」。</p>}
        </>}
        {!phone && <button type="button" className="cloud-choice cloud-merge" aria-pressed={combine} onClick={() => patch({combine:!combine})}>
          <i>{combine && tick}</i>合并内容相同的副本</button>}
      </>}
    </div>
    <button className="primary-button cloud-apply" type="button" onClick={() => {
      confirmed.current = true;
      closeSheet(ref.current);
    }}>应用{panel !== "sort" && count != null ? " · " + countText(count) : ""}</button>
  </dialog>;
}

export default function CloudControls({phone, deviceRows, modelMatches, placeMatches, settings, facets, columns, onApply, count, peopleCount, refresh, loading, online,
  picker, multiple, selected, reset, canPick, start, add, back, personId}) {
  const [panel, setPanel] = useState("");
  const usb = phone && import.meta.env.VITE_LOCALAI_DESKTOP === "1";
  const {mode, period, cameras, places, sort, people} = settings;
  const browsing = people === "list";
  const modes = (phone ? phoneModes : cloudModes).filter(([value]) => !usb || value === "time" || value === "all");
  if (peopleCount != null) modes.splice(-1, 0, ["people", "人物"]);
  const current = useMemo(() => panel === "camera" && deviceRows
    ? filterCloud(deviceRows, cameras, period, places) : facets, [panel, deviceRows, cameras, period, places, facets]);
  return <>
    <div className="cloud-row cloud-primary" data-local={phone || undefined} data-people={peopleCount != null || undefined}>
      {picker && !multiple && <button type="button" className="icon-button" aria-label="返回首页" onClick={back}><ChevronLeft size={20}/></button>}
      <div className="cloud-modes" role="group" aria-label="照片分组">
        {modes.map(([value, label]) => <button key={value} type="button" aria-pressed={(browsing ? "people" : mode) === value}
          onClick={() => onApply(value === "people" ? {...settings, people:"list"} :
            {...settings, mode:value, people:browsing ? null : people})}>{label}</button>)}
      </div>
      <Marquee className="cloud-total">{browsing ? (peopleCount ? peopleCount.toLocaleString() + " 组" : "") : countText(count)}</Marquee>
      {multiple && <button type="button" onClick={reset}>取消</button>}
      {canPick && (!browsing || multiple) && (multiple ? <button className="cloud-action" disabled={!selected || !online} type="button" onClick={add}>
        添加{selected ? " " + selected : ""}</button> :
        <button type="button" className="cloud-action" disabled={!count} onClick={start}>{picker ? "多选" : "选作参考图"}</button>)}
    </div>
    {people && !browsing && <div className="cloud-row cloud-target person-filter">
      <button type="button" aria-label="返回人物列表" onClick={() => onApply({...settings, people:"list"})}>
        <ChevronLeft size={17}/>人物</button>
      <Marquee>{personId != null && "人物 " + personId + " · " + countText(count)}</Marquee>
      <button type="button" className="button" onClick={() => onApply({...settings, people:null})}>清除人物</button>
    </div>}
    <div className="cloud-row cloud-refine">
      <button type="button" className="cloud-filter" aria-label="筛选日期" aria-haspopup="dialog" aria-pressed={!!period}
        onClick={() => setPanel("date")}><CalendarDays size={16}/><Marquee>{dateLabel(period)}</Marquee><ChevronDown size={14}/></button>
      {!usb && <button type="button" className="cloud-filter" aria-label={phone ? "筛选拍摄设备" : "筛选相机"} aria-haspopup="dialog" aria-pressed={!!cameras.length}
        onClick={() => setPanel("camera")}><Camera size={17}/><Marquee>{!cameras.length ? (phone ? "全部设备" : "全部相机") : cameras.length === 1 ?
          cameraLabel(cameras[0]) : cameras.length + (phone ? " 种设备" : " 款相机")}</Marquee><ChevronDown size={14}/></button>}
      {phone && !usb && <button type="button" className="cloud-icon" aria-label="筛选附近城市" aria-haspopup="dialog"
        aria-pressed={!!places.length} onClick={() => setPanel("place")}><MapPin size={18}/></button>}
      <button type="button" className="cloud-icon" aria-label="排序与显示" aria-haspopup="dialog"
        aria-pressed={browsing ? (settings.peopleSort || "count") !== "count" : sort !== "newest"}
        onClick={() => setPanel("sort")}><ArrowUpDown size={18}/></button>
      <button type="button" className="cloud-icon" disabled={loading || (!phone && !online)} aria-label={phone ? "刷新手机照片" : "刷新云盘索引"}
        aria-busy={loading} onClick={refresh}><RefreshCw size={17}/></button>
    </div>
    {phone && places.length > 0 && <div className="cloud-row cloud-target">
      <Marquee>{places.map(place => place || "地点未知").join("、")}</Marquee>
      <button type="button" className="button" onClick={() => onApply({...settings, places:[]})}>清除地点</button>
    </div>}
    {panel && <Options {...{phone, panel, settings, columns, onApply, modelMatches, placeMatches}} facets={current} close={() => setPanel("")}/>}
  </>;
}
