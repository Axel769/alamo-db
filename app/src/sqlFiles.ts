// SQL tabs bound to a file on disk (§9.5.2): open, save, save as. The text
// stays in the per-tab autosave (§9.4) like any query tab, so quitting
// loses nothing: the tab comes back with its file and its unsaved changes.
import { create } from "zustand";
import { asErrorOut } from "./errors";
import { t } from "./i18n";
import { ErrorOut, ipc, SqlFileOut } from "./ipc";
import { unsavedCount, useStore } from "./store";
import { activateTab, editCount, flushAutosave, makePermanent, newSqlTab, persistWorkspace, replaceTabText, tabSql } from "./tabs";

/// What the file banner of the Studio says: an error (also of a tree action
/// that opens an SQL tab, schemaActions.ts), a save refused
/// because another program changed the file (`conflict`: the banner offers
/// Overwrite), or a modified tab whose file changed meanwhile (`reload`:
/// the banner offers to read the file again), or a tab whose file is gone
/// (`gone`). All carry the tab id: a save or a reload of that tab clears them.
export type FileNote = { error: ErrorOut; conflict?: string; reload?: string; gone?: string };

/// The banner is about this tab: its save or reload answered it.
function clearNoteOf(id: string): void {
  const n = useFileNote.getState().note;
  if (n && (n.conflict === id || n.reload === id || n.gone === id)) note(null);
}
export const useFileNote = create<{ note: FileNote | null; dragging: boolean }>(() => ({ note: null, dragging: false }));

const note = (n: FileNote | null) => useFileNote.setState({ note: n });

export async function openSqlFile(): Promise<void> {
  let f: SqlFileOut | null;
  try {
    f = await ipc.sqlFileOpen();
  } catch (e) {
    note({ error: asErrorOut(e) });
    return;
  }
  if (f) openInTab(f);
}

/// A recent file or one dropped on the window. A recent file that is gone
/// leaves the list.
export async function openSqlFilePath(path: string): Promise<void> {
  try {
    openInTab(await ipc.sqlFileRead(path));
  } catch (e) {
    if ((await ipc.sqlFileStat(path).catch(() => undefined)) === null) forgetRecent(path);
    note({ error: asErrorOut(e) });
  }
}

/// A file already open in a tab comes to the front instead of a second copy:
/// two tabs saving the same file would overwrite each other.
function openInTab(f: SqlFileOut): void {
  note(null);
  rememberRecent(f.path);
  const open = useStore.getState().tabs.find((x) => x.file?.path === f.path);
  if (open) {
    activateTab(open.id);
    return;
  }
  const id = newSqlTab(f.text, false, f.name);
  useStore.getState().setFile(id, { path: f.path, bom: f.bom, crlf: f.crlf, mtime: f.mtime, dirty: false });
  persistWorkspace();
}

// ------------------------------------------------------------ recent files

/// Most recent first. In localStorage like the query history: a convenience,
/// not data to keep.
const RECENT_KEY = "alamo.recentSqlFiles";
const RECENT_MAX = 10;

export function recentFiles(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function storeRecent(list: string[]): void {
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
}

function rememberRecent(path: string): void {
  storeRecent([path, ...recentFiles().filter((p) => p !== path)]);
}

function forgetRecent(path: string): void {
  storeRecent(recentFiles().filter((p) => p !== path));
}

export function clearRecent(): void {
  storeRecent([]);
}

/// Name and folder of a path, for the lists.
export function splitPath(path: string): { name: string; dir: string } {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { name: path.slice(i + 1), dir: path.slice(0, Math.max(i, 0)) };
}

/// `null` = saved; `"cancelled"` = the user closed the Save as dialog.
export type SaveOutcome = null | "cancelled" | ErrorOut;

/// Saves the tab into its file, or asks where with Save as (`as`, or a tab
/// without a file). `overwrite`: the user chose to replace a file another
/// program changed.
export async function saveTabFile(id: string, as = false, overwrite = false): Promise<SaveOutcome> {
  const tab = useStore.getState().tabs.find((x) => x.id === id);
  if (!tab || tab.kind !== "sql") return null;
  flushAutosave(id);
  const text = tabSql(id);
  // Typing while the file is written: the tab stays modified.
  const before = editCount(id);
  const file = tab.file;
  try {
    if (file && !as) {
      const r = await ipc.sqlFileSave(file.path, text, file.bom, file.crlf, overwrite ? null : file.mtime);
      if (r.kind === "changed_on_disk") {
        const err = asErrorOut(
          t("{name} was changed by another program after it was opened here: nothing was saved.", { name: tab.title })
        );
        note({ error: err, conflict: id });
        return err;
      }
      settle(id, { ...file, mtime: r.mtime }, before);
    } else {
      const r = await ipc.sqlFileSaveAs(suggestedName(tab.title), text, file?.bom ?? false, file?.crlf ?? false);
      if (!r) return "cancelled";
      settle(id, { path: r.path, bom: file?.bom ?? false, crlf: file?.crlf ?? false, mtime: r.mtime }, before);
      rememberRecent(r.path);
      useStore.getState().retitleTab(id, r.name);
      makePermanent(id);
    }
  } catch (e) {
    const err = asErrorOut(e);
    note({ error: err });
    return err;
  }
  reported.delete(id);
  clearNoteOf(id);
  return null;
}

function settle(id: string, file: { path: string; bom: boolean; crlf: boolean; mtime: number }, before: number): void {
  useStore.getState().setFile(id, { ...file, dirty: editCount(id) !== before });
  persistWorkspace();
}

/// The name Save as proposes: the tab's, with `.sql` if it has none.
function suggestedName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|]/g, "_").trim() || "query";
  return /\.\w+$/.test(base) ? base : `${base}.sql`;
}

/// ⌘S: the active SQL tab into its file (Save as for a tab without one).
/// Not while the grid has changes to save or the focus: then ⌘S is the
/// grid's (`table.save`, the user's choice of 2026-12-02).
export function saveActiveFile(as = false): boolean {
  const s = useStore.getState();
  const tab = s.tabs.find((x) => x.id === s.activeTabId);
  if (s.connPage !== null || tab?.kind !== "sql") return false;
  if (!as && (unsavedCount(tab) > 0 || document.activeElement?.closest("[data-grid], #portal"))) return false;
  void saveTabFile(tab.id, as);
  return true;
}

export function revealFile(path: string): void {
  ipc.sqlFileReveal(path).catch((e) => note({ error: asErrorOut(e) }));
}

// ------------------------------------------------- the file changed on disk

/// Modification time already reported per tab: coming back to the window
/// does not repeat the same banner.
const reported = new Map<string, number | null>();

/// The active tab's file checked against the disk, when the tab comes to the
/// front, when the window does and at startup. Changed and the tab has no
/// edits: read again, silently (the tab only mirrors the file). Changed and
/// the tab has edits, or gone: the banner says so, once.
export async function checkActiveFile(): Promise<void> {
  const s = useStore.getState();
  const tab = s.tabs.find((x) => x.id === s.activeTabId);
  const file = tab?.file;
  if (!tab || !file) return;
  let now: number | null;
  try {
    now = await ipc.sqlFileStat(file.path);
  } catch {
    return;
  }
  if (now === file.mtime || reported.get(tab.id) === now) return;
  if (now !== null && !file.dirty) {
    await reloadTabFile(tab.id);
    return;
  }
  reported.set(tab.id, now);
  note(
    now === null
      ? {
          error: asErrorOut(t("{name} is no longer at {path}: Save writes it again there, Save as puts it elsewhere.", { name: tab.title, path: file.path })),
          gone: tab.id,
        }
      : {
          error: asErrorOut(t("{name} was changed by another program, and this tab has unsaved changes.", { name: tab.title })),
          reload: tab.id,
        }
  );
}

/// The tab's text replaced by its file's (the banner's "Reload": the tab's
/// unsaved changes are dropped).
export async function reloadTabFile(id: string): Promise<void> {
  const file = useStore.getState().tabs.find((x) => x.id === id)?.file;
  if (!file) return;
  try {
    const f = await ipc.sqlFileRead(file.path);
    replaceTabText(id, f.text);
    useStore.getState().setFile(id, { path: f.path, bom: f.bom, crlf: f.crlf, mtime: f.mtime, dirty: false });
    persistWorkspace();
    reported.delete(id);
    clearNoteOf(id);
  } catch (e) {
    note({ error: asErrorOut(e) });
  }
}

/// Files dropped on the window (Rust's `signal_files_dragged`): the SQL
/// ones open, the others are named in the banner.
const DROPPABLE = /\.(sql|ddl|txt)$/i;

async function openDropped(paths: string[]): Promise<void> {
  const other = paths.filter((p) => !DROPPABLE.test(p));
  for (const p of paths.filter((p) => DROPPABLE.test(p))) await openSqlFilePath(p);
  if (other.length > 0)
    note({
      error: asErrorOut(
        t("Only .sql, .ddl and .txt files open in the editor: {names}", { names: other.map((p) => splitPath(p).name).join(", ") })
      ),
    });
}

/// Once, at startup: the checks and the drag and drop of files.
export function installFileWatch(): () => void {
  const unsub = useStore.subscribe((s, prev) => {
    if (s.activeTabId !== prev.activeTabId || (s.connPage === null && prev.connPage !== null)) void checkActiveFile();
  });
  const onFocus = () => void checkActiveFile();
  const onDrag = (e: Event) => useFileNote.setState({ dragging: !!(e as CustomEvent<boolean>).detail });
  const onDrop = (e: Event) => {
    useFileNote.setState({ dragging: false });
    void openDropped((e as CustomEvent<string[]>).detail);
  };
  window.addEventListener("focus", onFocus);
  window.addEventListener("alamo:files-drag", onDrag);
  window.addEventListener("alamo:files-dropped", onDrop);
  return () => {
    unsub();
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("alamo:files-drag", onDrag);
    window.removeEventListener("alamo:files-dropped", onDrop);
  };
}
