export const minHeight = 72;
export const maxHeight = 560;

const savedHeight = n => Number.isInteger(n) && n >= minHeight && n <= maxHeight ? n : null;

export function homeLayout(_theme, saved) {
  // All palettes share the existing results-first layout, including user overrides.
  const value = saved?.tide;
  return {
    first: ["result", "reference"].includes(value?.first) ? value.first : "result",
    resultHeight: savedHeight(value?.resultHeight),
    referenceHeight: savedHeight(value?.referenceHeight),
    resultSquare: value?.resultSquare === true,
    referenceSquare: value?.referenceSquare === true,
  };
}

export function photoRatio(item) {
  return item?.height > 0 && item?.width > 0 ? item.width / item.height : 1;
}

export function layoutAttributes(layout) {
  return {
    "data-first": layout.first,
    "data-result-shape": layout.resultSquare ? "square" : "original",
    "data-reference-shape": layout.referenceSquare ? "square" : "original",
    style: {
      "--result-height": layout.resultHeight ? layout.resultHeight + "px" : undefined,
      "--reference-height": layout.referenceHeight ? layout.referenceHeight + "px" : undefined,
    },
  };
}
