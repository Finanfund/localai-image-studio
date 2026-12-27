import {palettes} from "./palettes.js";

export const themes = palettes.map(palette => ({
  ...palette, color:palette.swatches[2], layout:"results",
}));

// Retired and unknown palettes both fall back to the original results view.
export const themeFor = id => themes.find(item => item.id === id) ?? themes[0];
