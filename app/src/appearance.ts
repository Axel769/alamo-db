// Appearance settings (§16) as the editor and the grid consume them:
// the font of a text field is a CSS family list, the density a row
// height. A font left blank falls back to the default stack, so an empty
// field never gives an unreadable editor or an invalid canvas font.
import { useSettings } from "./settings";
import { DEFAULTS, Settings } from "./settingsSchema";

export function editorFont(s: Settings): string {
  return s.appearance.editor_font.trim() || DEFAULTS.appearance.editor_font;
}

export function gridFont(s: Settings): string {
  return s.appearance.grid_font.trim() || DEFAULTS.appearance.grid_font;
}

/// Row height of the grid for the chosen density (§9.6.2 presets).
export function gridRowHeight(s: Settings): number {
  return { dense: 22, compact: 26, comfortable: 30 }[s.appearance.grid_density];
}

/// Height of the grid's column names: a little more than a row.
export function gridHeaderHeight(s: Settings): number {
  return gridRowHeight(s) + 2;
}

/// Writes the interface text size on <html>: the CSS sizes (`--text-*`,
/// tokens.css) follow it. Called before the first render, then it follows
/// the setting.
export function applyUiFontSize(): void {
  const set = (px: number) => document.documentElement.style.setProperty("--ui-font-size", `${px}px`);
  set(useSettings.getState().settings.appearance.ui_font_size);
  useSettings.subscribe((s, prev) => {
    const px = s.settings.appearance.ui_font_size;
    if (px !== prev.settings.appearance.ui_font_size) set(px);
  });
}
