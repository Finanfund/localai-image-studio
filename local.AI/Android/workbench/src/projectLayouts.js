// Physical density 2 is retained by the desktop layout only.
export const projectModes = [["stacked", "双行"], ["row", "单行"], ["columns", "双栏"]];
export const projectFields = [["time", "时间戳"], ["name", "生成名称"], ["status", "状态"], ["count", "数量"],
  ["edit", "编辑"], ["delete", "删除"], ["snapshot", "快照"]];
export const projectMode = density => density === 0 ? "stacked" : density === 3 ? "columns" : "row";
const defaults = {stacked: [176, 54], row: [112, 50], columns: [82, 48]};
const bound = (n, lo, hi, fallback) => Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fallback;

export function projectLayouts(saved) {
  return Object.fromEntries(projectModes.map(([key]) => {
    const data = saved?.[key];
    const [height, header] = defaults[key];
    const fields = Object.fromEntries(projectFields.map(([field]) => {
      const choice = data?.fields?.[field];
      return [field, ["bar", "more", "off"].includes(choice) ? choice :
        key === "columns" && ["status","count"].includes(field) ? "more" : "bar"];
    }));
    return [key, {height: bound(data?.height, 56, 320, height), header: bound(data?.header, 32, 88, header),
      width: bound(data?.width, 30, 50, 50), ratio: bound(data?.ratio, 50, 150, 100),
      square: data?.square === true, fields}];
  }));
}

export function projectLayoutStyle(layouts) {
  const style = {};
  for (const density of [0, 1, 3]) {
    const mode = layouts[projectMode(density)];
    const prefix = "--lg-" + density + "-";
    style[prefix + "height"] = mode.height + "px";
    style[prefix + "head"] = mode.header + "px";
    style[prefix + "in"] = Number((mode.height * Math.min(1, 100 / mode.ratio)).toFixed(2)) + "px";
    style[prefix + "out"] = Number((mode.height * Math.min(1, mode.ratio / 100)).toFixed(2)) + "px";
    style[prefix + "square"] = mode.square ? 1 : 0;
    style[prefix + "fit"] = mode.square ? "cover" : "contain";
    style[prefix + "width"] = mode.width + "%";
  }
  return style;
}
