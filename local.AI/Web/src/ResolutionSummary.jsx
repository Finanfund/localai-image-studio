import {equivalentResolution, outputDimensions, referenceDimensions} from "./imageDimensions";

function desktopSize(width, height) {
  return `${width} × ${height} · 等效 ${equivalentResolution(width, height)} px`;
}

export function OutputResolution({main, settings, formatSize = desktopSize}) {
  const [width, height] = outputDimensions(main, settings);
  return <p className="parameter-note">
    {main && <>主图 {formatSize(main.width, main.height)}<br/></>}
    输出 {formatSize(width, height)}
    {Math.max(width, height) > 8192 && " · 单边超过 8192 px"}
  </p>;
}

export function ReferenceResolution({asset, item, settings, primary, formatSize = desktopSize}) {
  const [width, height] = referenceDimensions(asset, item.resolution, settings.resolution);
  return <p className="reference-resolution">
    {primary ? "主图" : "原图"} {formatSize(asset.width, asset.height)}
    {settings.condition && <><br/>参考编码 {formatSize(width, height)}</>}
  </p>;
}
