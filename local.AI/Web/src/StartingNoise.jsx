import React from "react";

const percentages = Array.from({length: 21}, (_, index) => index * 5).map((value) =>
  <option key={value} value={value}>{value}%</option>);

function NoiseSelect({label, value, change, readonly}) {
  const isPreset = (number) => Number.isInteger(number) && number >= 0 && number <= 100 && number % 5 === 0;
  const [custom, setCustom] = React.useState(() => !isPreset(value));
  const [draft, setDraft] = React.useState(() => String(value));
  const emitted = React.useRef(value);
  React.useEffect(() => {
    if (emitted.current !== value) {
      setCustom(!isPreset(value));
      setDraft(String(value));
    }
    emitted.current = value;
  }, [value]);
  const valid = /^\d+$/.test(draft) && Number(draft) <= 100;
  const update = (number) => { emitted.current = number; change(number); };
  return <div className="parameter-row"><span>{label}</span>
    <div className="parameter-custom-field" style={{display: "grid", gap: 6, minWidth: 0}}>
    <select aria-label={label} value={custom ? "custom" : value} disabled={readonly}
      onChange={(event) => {
        if (event.target.value === "custom") { setCustom(true); setDraft(String(value)); }
        else { setCustom(false); update(Number(event.target.value)); }
      }}>{percentages}<option value="custom">自定义</option></select>
    {custom && <><input type="text" inputMode="numeric" style={{width: "100%", minWidth: 0}} aria-label={`自定义${label}`} aria-invalid={!valid}
      aria-describedby={!valid ? `${label}-error` : undefined} readOnly={readonly} value={draft}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        if (/^\d+$/.test(next) && Number(next) <= 100) update(Number(next));
      }} onBlur={() => { if (!valid) setDraft(String(value)); }}/>
      {!valid && <span id={`${label}-error`} className="parameter-validation" role="alert">请输入 0–100 的整数</span>}</>}
    </div>
  </div>;
}

export default function StartingNoise({settings, masked, readonly, patch}) {
  const regions = masked ? settings.maskNoise : null;
  return <>
    {masked && (!readonly || regions) && <label className="toggle-row">
      <span>按蒙版分开设置噪声</span>
      <input type="checkbox" role="switch" checked={Boolean(regions)} disabled={readonly}
        onChange={(event) => patch({maskNoise: event.target.checked ? {removed: settings.noise, kept: 0} : null})}/>
    </label>}
    {regions ? <>
      <NoiseSelect label="灰色区域噪声" value={regions.removed} readonly={readonly}
        change={(removed) => patch({maskNoise: {...regions, removed}})}/>
      <NoiseSelect label="保留区域噪声" value={regions.kept} readonly={readonly}
        change={(kept) => patch({maskNoise: {...regions, kept}})}/>
    </> : <NoiseSelect label="起始噪声" value={settings.noise} readonly={readonly}
      change={(noise) => patch({noise})}/>}
  </>;
}
