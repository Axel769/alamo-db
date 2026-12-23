// Keyboard shortcuts (§16): one registry of the actions a key can trigger,
// one notation for their combos, one dispatcher for the DOM. The SQL editor
// gets the same bindings as a CodeMirror keymap (editor.ts) and the texts
// of the interface (tooltips, menus, palette) read the combo from here, so
// a remapped shortcut is shown everywhere it is mentioned.
//
// Notation: CodeMirror's (`Shift-Mod-Enter`, `Alt-Insert`, `Ctrl-.`, `F5`):
// modifiers `Ctrl`, `Alt`, `Shift`, `Mod` (⌘ on macOS, Ctrl elsewhere) and
// `Meta`, then the key as `KeyboardEvent.key` (letters in lower case,
// `Space` for the space bar). One string serves the DOM dispatcher and the
// editor alike.
//
// The combo in force is the user's override (settings `shortcuts.overrides`,
// "" = none), else the preset's (`shortcuts.preset`: DBeaver or DataGrip
// for the actions they share with Alamo), else Alamo's default.
//
// Lives outside React (§9.2): the editor and the handlers read it directly.
import { useEffect, useRef } from "react";
import { t } from "./i18n";
import { useSettings } from "./settings";
import { Settings } from "./settingsSchema";

export const isMac = /Mac/.test(navigator.platform);

/// Where an action applies. `global` works everywhere; the others only while
/// a SQL tab (`editor`), a table tab (`table`) or a focused grid (`grid`)
/// is in front. Conflicts are checked within a context and against `global`.
export type KeyContext = "global" | "editor" | "table" | "grid";

export const CONTEXTS: readonly { id: KeyContext; label: string }[] = [
  { id: "global", label: "Everywhere" },
  { id: "editor", label: "SQL editor" },
  { id: "table", label: "Table tab" },
  { id: "grid", label: "Grid" },
];

export interface ActionDef {
  readonly id: string;
  /// English, also the i18n key.
  readonly label: string;
  readonly context: KeyContext;
  /// Alamo's defaults: the same on every platform, `Mod` resolves. An
  /// action can have none (a button only) or more than one combo.
  readonly keys: readonly string[];
}

export const ACTIONS = [
  { id: "palette.toggle", label: "Command palette", context: "global", keys: ["Mod-k"] },
  { id: "sidebar.toggle", label: "Show or hide the sidebar", context: "global", keys: ["Mod-b"] },
  { id: "tab.new_query", label: "New query tab", context: "global", keys: ["Mod-t"] },
  { id: "tab.close", label: "Close tab", context: "global", keys: ["Mod-w"] },
  { id: "tab.mru", label: "Last used tab", context: "global", keys: ["Ctrl-Tab"] },
  { id: "tab.prev", label: "Previous tab", context: "global", keys: ["Ctrl-PageUp"] },
  { id: "tab.next", label: "Next tab", context: "global", keys: ["Ctrl-PageDown"] },
  { id: "tab.go_1", label: "Go to tab 1", context: "global", keys: ["Mod-1"] },
  { id: "tab.go_2", label: "Go to tab 2", context: "global", keys: ["Mod-2"] },
  { id: "tab.go_3", label: "Go to tab 3", context: "global", keys: ["Mod-3"] },
  { id: "tab.go_4", label: "Go to tab 4", context: "global", keys: ["Mod-4"] },
  { id: "tab.go_5", label: "Go to tab 5", context: "global", keys: ["Mod-5"] },
  { id: "tab.go_6", label: "Go to tab 6", context: "global", keys: ["Mod-6"] },
  { id: "tab.go_7", label: "Go to tab 7", context: "global", keys: ["Mod-7"] },
  { id: "tab.go_8", label: "Go to tab 8", context: "global", keys: ["Mod-8"] },
  { id: "tab.go_last", label: "Go to the last tab", context: "global", keys: ["Mod-9"] },
  { id: "settings.open", label: "Open settings", context: "global", keys: ["Mod-,"] },
  { id: "file.open", label: "Open SQL file", context: "global", keys: ["Mod-o"] },
  { id: "run", label: "Run", context: "editor", keys: ["Mod-Enter"] },
  { id: "run.all", label: "Run the whole script", context: "editor", keys: ["Shift-Mod-Enter"] },
  { id: "run.refresh", label: "Refresh the result", context: "editor", keys: ["F5", "Mod-r"] },
  { id: "run.cancel", label: "Cancel the running query", context: "editor", keys: [] },
  { id: "run.export", label: "Run and export to file", context: "editor", keys: [] },
  { id: "run.explain", label: "Explain plan", context: "editor", keys: ["Shift-Mod-e"] },
  { id: "run.explain_analyze", label: "Explain analyze", context: "editor", keys: [] },
  { id: "txn.commit", label: "Commit", context: "editor", keys: [] },
  { id: "txn.rollback", label: "Rollback", context: "editor", keys: [] },
  { id: "editor.complete", label: "Autocomplete", context: "editor", keys: ["Ctrl-."] },
  { id: "editor.search", label: "Find in the SQL", context: "editor", keys: ["Mod-f"] },
  { id: "editor.toggle_comment", label: "Comment or uncomment the line", context: "editor", keys: ["Mod-/"] },
  { id: "editor.format", label: "Format the SQL", context: "editor", keys: ["Shift-Mod-f"] },
  { id: "file.save", label: "Save the SQL file", context: "editor", keys: ["Mod-s"] },
  { id: "file.save_as", label: "Save the SQL as a new file", context: "editor", keys: ["Shift-Mod-s"] },
  { id: "table.save", label: "Save the grid changes", context: "table", keys: ["Mod-s"] },
  { id: "table.discard", label: "Discard the grid changes", context: "table", keys: [] },
  { id: "table.where", label: "Go to the WHERE condition", context: "table", keys: ["Mod-f"] },
  { id: "table.filter_add", label: "Add a filter", context: "table", keys: ["Shift-Mod-f"] },
  { id: "table.reload", label: "Reload", context: "table", keys: ["F5", "Mod-r"] },
  { id: "table.back", label: "Back", context: "table", keys: ["Alt-ArrowLeft"] },
  { id: "table.forward", label: "Forward", context: "table", keys: ["Alt-ArrowRight"] },
  { id: "grid.row_add", label: "Add row", context: "grid", keys: ["Alt-Insert"] },
  { id: "grid.row_duplicate", label: "Duplicate row", context: "grid", keys: ["Ctrl-Alt-Insert"] },
  { id: "grid.row_delete", label: "Delete row", context: "grid", keys: ["Delete", "Backspace"] },
  { id: "grid.set_null", label: "Set NULL", context: "grid", keys: ["Shift-Delete", "Shift-Backspace"] },
  { id: "grid.edit_in_panel", label: "Edit the cell in the panel", context: "grid", keys: ["Shift-Enter"] },
] as const satisfies readonly ActionDef[];

export type ActionId = (typeof ACTIONS)[number]["id"];

/// "Go to tab N" by place in the bar: the first entry is the first tab.
export const TAB_PLACES: readonly ActionId[] = [
  "tab.go_1",
  "tab.go_2",
  "tab.go_3",
  "tab.go_4",
  "tab.go_5",
  "tab.go_6",
  "tab.go_7",
  "tab.go_8",
];

export function actionDef(id: ActionId): ActionDef {
  return ACTIONS.find((a) => a.id === id)!;
}

/// A preset's combo: one for every platform, or one per platform where the
/// tool itself differs (DBeaver's Commit is Ctrl+Alt+Shift+K on Windows
/// and ⌃4 on macOS).
type PresetKey = string | { mac: string; other: string };
type Preset = Partial<Record<ActionId, PresetKey>>;

/// Only the actions the tool documents with a default key (DBeaver:
/// dbeaver.com/docs/dbeaver/Shortcuts; DataGrip: jetbrains.com/help/datagrip,
/// keymap reference, data editor, run queries). Where the documentation gives
/// only the Windows form, macOS takes ⌘ for Ctrl.
const PRESETS: Record<Exclude<Settings["shortcuts"]["preset"], "alamo">, Preset> = {
  dbeaver: {
    run: "Mod-Enter",
    "run.all": "Alt-x",
    "txn.commit": { mac: "Ctrl-4", other: "Ctrl-Alt-Shift-k" },
    "txn.rollback": { mac: "Ctrl-8", other: "Ctrl-Alt-Shift-r" },
    "tab.new_query": { mac: "Ctrl-]", other: "Ctrl-]" },
    "tab.close": { mac: "Mod-w", other: "Ctrl-F4" },
    "tab.prev": "Ctrl-PageUp",
    "tab.next": "Ctrl-PageDown",
    "editor.complete": "Ctrl-Space",
    "editor.toggle_comment": "Ctrl-/",
    "editor.format": "Shift-Mod-f",
    "run.explain": "Shift-Mod-e",
    // Not Mod+R too: on Windows and Linux it is this preset's discard.
    "run.refresh": "F5",
    "table.save": "Mod-s",
    "table.discard": "Ctrl-r",
    "grid.row_add": "Alt-Insert",
    "grid.row_delete": "Alt-Delete",
    "grid.row_duplicate": "Ctrl-Alt-Insert",
  },
  datagrip: {
    run: "Mod-Enter",
    "run.cancel": "Mod-F2",
    "run.refresh": "Mod-F5",
    "txn.commit": "Mod-Alt-Shift-Enter",
    "tab.close": { mac: "Mod-w", other: "Ctrl-F4" },
    "tab.prev": { mac: "Shift-Mod-[", other: "Alt-ArrowLeft" },
    "tab.next": { mac: "Shift-Mod-]", other: "Alt-ArrowRight" },
    "table.back": { mac: "Mod-[", other: "Ctrl-Alt-ArrowLeft" },
    "table.forward": { mac: "Mod-]", other: "Ctrl-Alt-ArrowRight" },
    "editor.complete": "Ctrl-Space",
    "editor.toggle_comment": "Mod-/",
    "editor.format": "Mod-Alt-l",
    "table.save": "Mod-Enter",
    "table.discard": "Mod-Alt-z",
    "table.reload": "Mod-F5",
    "grid.row_add": { mac: "Mod-n", other: "Alt-Insert" },
    "grid.row_delete": { mac: "Mod-Backspace", other: "Ctrl-y" },
    "grid.set_null": "Mod-Alt-n",
    "settings.open": { mac: "Mod-,", other: "Ctrl-Alt-s" },
  },
};

/// A combo with `Mod` resolved for this platform.
export interface Combo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /// `KeyboardEvent.key`, letters in lower case, `Space` for " ".
  key: string;
}

const MODIFIERS: Record<string, keyof Omit<Combo, "key">> = {
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "meta",
  mod: isMac ? "meta" : "ctrl",
};

/// `null` when the text is not a combo (unknown modifier, no key).
export function parseCombo(text: string): Combo | null {
  const parts = text.split("-");
  // A trailing "-" is the minus key itself ("Mod--").
  if (parts.length > 1 && parts[parts.length - 1] === "") {
    parts.pop();
    parts[parts.length - 1] = "-";
  }
  const key = parts.pop();
  if (!key) return null;
  const c: Combo = { ctrl: false, alt: false, shift: false, meta: false, key: normalizeKey(key) };
  for (const p of parts) {
    const m = MODIFIERS[p.toLowerCase()];
    if (!m) return null;
    c[m] = true;
  }
  return c;
}

function normalizeKey(key: string): string {
  if (key === " ") return "Space";
  if (key === "Help") return "Insert"; // macOS extended keyboards: same key
  return key.length === 1 ? key.toLowerCase() : key;
}

/// The combo a key event is, or `null` for a modifier alone.
export function comboOf(e: KeyboardEvent): Combo | null {
  let key = e.key;
  if (key === "Control" || key === "Alt" || key === "Shift" || key === "Meta" || key === "Dead" || key === "Unidentified") return null;
  // With ⌥ held macOS reports the typed symbol (⌥X is "≈"): the letter or
  // digit comes from the physical key. The digit also with ⌘ or Ctrl alone:
  // on a French keyboard the 1 key types "&".
  const physical = e.altKey ? /^(?:Key|Digit)(\w)$/ : (e.metaKey || e.ctrlKey) && !e.shiftKey ? /^Digit(\d)$/ : null;
  const m = physical?.exec(e.code);
  if (m) key = m[1];
  return { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, key: normalizeKey(key) };
}

/// The webview's own keys to reload the page: F5 and Ctrl/⌘+R, with any
/// other modifier (Ctrl+F5, Ctrl+Shift+R), and the keyboard's refresh key.
export function isPageReload(e: KeyboardEvent): boolean {
  const c = comboOf(e);
  return c !== null && (c.key === "F5" || c.key === "BrowserRefresh" || (c.key === "r" && (c.ctrl || c.meta) && !c.alt));
}

const comboKey = (c: Combo) => `${+c.ctrl}${+c.alt}${+c.shift}${+c.meta}:${c.key}`;

/// A field where the keys write text (CodeMirror is contenteditable): its
/// own shortcuts (⌘A, ⌥←) win over the app's.
export function isTextField(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

/// Something is open over the tab in front: a dialog, the palette or a cell
/// editor (Glide's #portal).
export function overTab(): boolean {
  return document.querySelector(".dialog-overlay, .cmdk-overlay, #portal textarea") !== null;
}

/// ⌘A / Ctrl+A. Fixed, not in ACTIONS: Glide reads the same combo itself.
const SELECT_ALL = comboKey(parseCombo("Mod-a")!);
export function isSelectAll(e: KeyboardEvent): boolean {
  const c = comboOf(e);
  return c !== null && comboKey(c) === SELECT_ALL;
}

/// The combo back in the registry's notation, `Mod` for this platform's
/// primary modifier (⌘ on macOS, Ctrl elsewhere): what a recorded shortcut
/// is saved as, so the settings file reads the same on every OS.
export function comboText(c: Combo): string {
  const out: string[] = [];
  if (isMac ? c.ctrl : c.meta) out.push(isMac ? "Ctrl" : "Meta");
  if (c.alt) out.push("Alt");
  if (c.shift) out.push("Shift");
  if (isMac ? c.meta : c.ctrl) out.push("Mod");
  out.push(c.key);
  return out.join("-");
}

const MAC_KEYS: Record<string, string> = {
  Enter: "↵",
  Backspace: "⌫",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  PageUp: "⇞",
  PageDown: "⇟",
  Escape: "Esc",
  Tab: "⇥",
};
const OTHER_KEYS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  PageUp: "PgUp",
  PageDown: "PgDn",
  Escape: "Esc",
};

/// The combo as the interface shows it: glyphs on macOS (⇧⌘↵, ⌥←),
/// `Ctrl+Shift+Enter` elsewhere. Key names the user reads in words (Enter,
/// Del) are translated.
export function formatCombo(text: string): string {
  const c = parseCombo(text);
  if (!c) return text;
  const key = c.key === "Delete" ? t("Del") : c.key === "Enter" && !isMac ? t("Enter") : c.key;
  if (isMac) {
    return (c.ctrl ? "⌃" : "") + (c.alt ? "⌥" : "") + (c.shift ? "⇧" : "") + (c.meta ? "⌘" : "") + (MAC_KEYS[key] ?? (key.length === 1 ? key.toUpperCase() : key));
  }
  const parts: string[] = [];
  if (c.ctrl) parts.push("Ctrl");
  if (c.alt) parts.push("Alt");
  if (c.shift) parts.push("Shift");
  if (c.meta) parts.push("Win");
  parts.push(OTHER_KEYS[key] ?? (key.length === 1 ? key.toUpperCase() : key));
  return parts.join("+");
}

// ---- bindings in force --------------------------------------------------

type Bindings = ReadonlyMap<ActionId, readonly string[]>;

const presetKey = (k: PresetKey | undefined): string | undefined => (typeof k === "object" ? (isMac ? k.mac : k.other) : k);

/// The combos of the action under the given settings, overrides left out:
/// the preset's, else Alamo's default.
export function presetKeys(id: ActionId, shortcuts: Settings["shortcuts"]): readonly string[] {
  const p = shortcuts.preset === "alamo" ? undefined : presetKey(PRESETS[shortcuts.preset][id]);
  return p !== undefined ? [p] : actionDef(id).keys;
}

function compute(shortcuts: Settings["shortcuts"]): Bindings {
  const out = new Map<ActionId, readonly string[]>();
  for (const a of ACTIONS) {
    const o = shortcuts.overrides[a.id];
    out.set(a.id, o !== undefined && parseCombo(o) !== null ? [o] : o === "" ? [] : presetKeys(a.id, shortcuts));
  }
  return out;
}

let cache: { key: string; bindings: Bindings; byCombo: Map<string, ActionId[]> } | null = null;

/// Combos per action in force now, from the settings; recomputed when the
/// Shortcuts section changes.
export function bindings(): Bindings {
  const shortcuts = useSettings.getState().settings.shortcuts;
  const key = JSON.stringify(shortcuts);
  if (cache?.key === key) return cache.bindings;
  const b = compute(shortcuts);
  const byCombo = new Map<string, ActionId[]>();
  for (const [id, keys] of b) {
    for (const k of keys) {
      const c = parseCombo(k);
      if (!c) continue;
      const slot = comboKey(c);
      const list = byCombo.get(slot);
      if (list) list.push(id);
      else byCombo.set(slot, [id]);
    }
  }
  cache = { key, bindings: b, byCombo };
  return b;
}

/// Actions whose combo is also another action's, in the same context or
/// across `global` and another: the Shortcuts section shows them in red.
export function conflicts(): ReadonlyMap<ActionId, ActionId[]> {
  bindings();
  const out = new Map<ActionId, ActionId[]>();
  for (const ids of cache!.byCombo.values()) {
    for (const a of ids) {
      const ca = actionDef(a).context;
      const others = ids.filter((b) => b !== a && (actionDef(b).context === ca || ca === "global" || actionDef(b).context === "global"));
      if (others.length) out.set(a, [...(out.get(a) ?? []), ...others]);
    }
  }
  return out;
}

/// The first combo of the action, formatted; "" when it has none.
export function keyHint(id: ActionId): string {
  const k = bindings().get(id)?.[0];
  return k ? formatCombo(k) : "";
}

/// `label (combo)`, or the label alone when the action has no combo: the
/// text of a tooltip or a menu entry.
export function withKey(label: string, id: ActionId): string {
  const k = keyHint(id);
  return k ? `${label} (${k})` : label;
}

// ---- dispatcher -----------------------------------------------------------

/// `true` = handled: the event is stopped and nobody else sees it.
export type ActionHandler = (e: KeyboardEvent) => boolean | void;

const handlers = new Map<ActionId, ActionHandler[]>();

/// Registers a handler while a component or a module is interested; the
/// last registered is tried first. Returns the unregister function.
export function bindAction(id: ActionId, h: ActionHandler): () => void {
  let list = handlers.get(id);
  if (!list) handlers.set(id, (list = []));
  list.push(h);
  return () => {
    const l = handlers.get(id);
    if (!l) return;
    const i = l.lastIndexOf(h);
    if (i >= 0) l.splice(i, 1);
  };
}

/// `bindAction` for a component: bound once, the handler always current.
export function useAction(id: ActionId, h: ActionHandler): void {
  const ref = useRef(h);
  ref.current = h;
  useEffect(() => bindAction(id, (e) => ref.current(e)), [id]);
}

/// While the Shortcuts section records a key, no action fires.
let recording = false;
export function setRecording(on: boolean): void {
  recording = on;
}

/// Grid actions run in the capture phase, before Glide's own keys (Delete,
/// Enter): the others in the bubble phase, after CodeMirror and the
/// dialogs, which stop what they handle.
function dispatch(e: KeyboardEvent, capture: boolean): void {
  if (e.defaultPrevented || recording) return;
  const c = comboOf(e);
  if (!c) return;
  bindings();
  const ids = cache!.byCombo.get(comboKey(c));
  if (!ids) return;
  for (const id of ids) {
    if ((actionDef(id).context === "grid") !== capture) continue;
    const list = handlers.get(id);
    if (!list) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i](e)) {
        e.preventDefault();
        if (capture) e.stopPropagation();
        return;
      }
    }
  }
}

let installed = false;
/// One pair of listeners on the window, installed with the app.
export function installKeymap(): void {
  if (installed) return;
  installed = true;
  window.addEventListener("keydown", (e) => dispatch(e, true), true);
  window.addEventListener("keydown", (e) => dispatch(e, false));
  // ⌘A outside text fields and grids (a grid takes it, GridView) would
  // select the text of the whole page: it selects the text block clicked
  // last (selectAllScope), else nothing.
  window.addEventListener("pointerdown", (e) => (lastPointer = e.target), true);
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || !isSelectAll(e) || isTextField(e.target)) return;
    e.preventDefault();
    const scope = selectAllScope();
    if (scope) getSelection()?.selectAllChildren(scope);
  });
}

let lastPointer: EventTarget | null = null;

/// Read-only text the user can select and copy: a dialog's body (release
/// notes, transaction log), a `pre` (DDL, error context), an error.
const TEXT_SCOPE = "pre, .error-panel, .catalog-error";

/// The text block ⌘A should select: the one clicked last, if the focus
/// is still there (on the page, or on a control inside it). `null` = none.
export function selectAllScope(): Element | null {
  const el = lastPointer instanceof Element ? lastPointer : null;
  const active = document.activeElement;
  if (!el?.isConnected || (active && active !== document.body && !active.contains(el) && !el.contains(active))) return null;
  return el.closest(".dialog-body") ?? el.closest(TEXT_SCOPE);
}
