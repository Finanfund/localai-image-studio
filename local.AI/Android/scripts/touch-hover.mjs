// Android WebView can keep :hover after a tap. Process the merged workbench
// so shared Web styles and Android overrides follow the same rule.
export default {
  postcssPlugin: "android-touch-hover",
  Once(root, { AtRule }) {
    // The shared site swaps to desktop controls above 880px. Keep the APK
    // touch shell in all window sizes without touching the desktop bundle,
    // narrower breakpoints or motion preferences.
    root.walkAtRules("media", rule => {
      const touch = /^\(max-width:\s*880px\)(?:\s+and\s+(.+))?$/i.exec(rule.params);
      if (touch) rule.params = touch[1] || "all";
    });
    const hoverRules = [];
    root.walkRules(rule => {
      if (rule.selector.includes(":hover")) hoverRules.push(rule);
    });

    for (const rule of hoverRules) {
      // Keep keyboard focus and selected states in mixed selector lists
      // available even when the primary pointer is a touchscreen.
      const selectors = rule.selectors;
      const hover = selectors.filter(selector => selector.includes(":hover"));
      const other = selectors.filter(selector => !selector.includes(":hover"));
      const media = new AtRule({ name: "media", params: "(hover: hover) and (pointer: fine)" });
      media.append(rule.clone({ selectors: hover }));
      rule.after(media);
      if (other.length) rule.selectors = other;
      else rule.remove();
    }
  }
};
