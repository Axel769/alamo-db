// SQL tabs bound to a file on disk (§9.5.2): open, save, save as. The text
// stays in the per-tab autosave (§9.4) like any query tab, so quitting
// loses nothing: the tab comes back with its file and its unsaved changes.
import { create } from "zustand";
import { asErrorOut } from "./errors";
import { t } from "./i18n";
import { ErrorOut, ipc, SqlFileOut } from "./ipc";
import { unsavedCount, useStore } from "./store";
import { activateTab, editCount, flushAutosave, makePermanent, newSqlTab, persistWorkspace, tabSql } from "./tabs";

/// What the file banner of the Studio says: an error, or a save refused
/// because another program changed the file (`conflict`, the tab id: the
/// banner offers to overwrite).
export type FileNote = { error: ErrorOut; conflict?: string };
export const useFileNote = create<{ note: FileNote | null }>(() => ({ note: null }));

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

/// A file already open in a tab comes to the front instead of a second copy:
/// two tabs saving the same file would overwrite each other.
function openInTab(f: SqlFileOut): void {
  note(null);
  const open = useStore.getState().tabs.find((x) => x.file?.path === f.path);
  if (open) {
    activateTab(open.id);
    return;
  }
  const id = newSqlTab(f.text, false, f.name);
  useStore.getState().setFile(id, { path: f.path, bom: f.bom, crlf: f.crlf, mtime: f.mtime, dirty: false });
  persistWorkspace();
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
      useStore.getState().retitleTab(id, r.name);
      makePermanent(id);
    }
  } catch (e) {
    const err = asErrorOut(e);
    note({ error: err });
    return err;
  }
  if (useFileNote.getState().note?.conflict === id) note(null);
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
/// grid's (`table.save`, the user's choice of 2026-12-02, like DBeaver).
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
