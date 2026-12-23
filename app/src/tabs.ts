// Tab orchestration (§9.5) — outside React (§9.2): the per-tab
// `EditorState`s and the workspace persistence must not go through the store
// on every keystroke or switch.
//
// The backend stays at one execution at a time (single sticky, §3): tabs
// share the connection, they do not multiply it.
import { EditorState } from "@codemirror/state";
import type { QueryClient } from "@tanstack/react-query";
import { guardUnsaved } from "./pending";
import { RunMode, SqlEditor } from "./editor";
import { t } from "./i18n";
import { ipc, normalizeTableQuery, ParamValue, ProgramRef, TableDef, TableQuery } from "./ipc";
import { programDrafts, programKey } from "./programs";
import { dropCache } from "./rowCache";
import { forgetSessionsView } from "./serverSessions";
import { withMarkers } from "./dbSlots";
import { connForDatabase, openDatabaseList, openDatabasePageOn } from "./databases";
import {
  activeTab,
  connById,
  ConnUi,
  connFamily,
  emptyTab,
  familyWrites,
  groupDbs,
  hasUnsaved,
  isNewTable,
  markersOf,
  openConnFor,
  placeTab,
  profileConns,
  profileDatabase,
  rootConnId,
  tabGroup,
  TableRef,
  TabFile,
  TabKind,
  TabUi,
  useStore,
} from "./store";
import { canSwitchDb } from "./engines";

type PersistedTab = {
  id: string;
  title: string;
  preview: boolean;
  // Absent in workspaces written before table tabs: default "sql".
  kind?: TabKind;
  table?: TableRef | null;
  program?: ProgramRef | null;
  pinned?: boolean;
  // Absent in workspaces written before the re-query (decision 10).
  tableQuery?: TableQuery;
  // M3.5: origin profile of the tab. Tabs are reborn disconnected
  // (connId null) and reattach when their profile reconnects.
  // Absent in pre-M3.5 workspaces: reattaches to the first connection.
  profileId?: number | null;
  /// Database of the SQL tab (MySQL). Absent in earlier workspaces: null,
  /// the tab takes the connection's at the first execution.
  db?: string | null;
  /// SQL file of the tab (§9.5.2). Its text is the autosave's, saved or not.
  file?: TabFile | null;
  /// Last query parameter values (§9.5.4). Absent in earlier workspaces.
  params?: Record<string, ParamValue>;
};
type Workspace = { tabs: PersistedTab[]; active: string; next: number };

const states = new Map<string, EditorState>();
let editor: SqlEditor | null = null;
let onRun: (mode: RunMode) => void = () => {};
let onDocChanged: (() => void) | undefined;

const DEFAULT_SQL = "SELECT * FROM bench_wide LIMIT 100;";

export function registerEditor(e: SqlEditor, run: (mode: RunMode) => void, docChanged?: () => void): void {
  editor = e;
  onRun = run;
  onDocChanged = docChanged;
}

/// Runs the SQL tab in front, as its Run button does.
export function runActiveTab(mode: RunMode): void {
  onRun(mode);
}

export function unregisterEditor(): void {
  // The active tab's state survives the unmounting of the view.
  saveActiveState();
  editor = null;
}

function saveActiveState(): void {
  const s = useStore.getState();
  const id = s.activeTabId;
  // Only SQL tabs have an editor state: with a table tab active the view
  // shows (hidden) the doc of another tab — saving it here would attribute
  // it to the wrong tab.
  const tab = s.tabs.find((t) => t.id === id);
  if (editor && id && tab?.kind === "sql") states.set(id, editor.getState());
}

/// Current SQL of a tab, mounted or not.
export function tabSql(id: string): string {
  const s = useStore.getState();
  if (editor && id === s.activeTabId) return editor.sql();
  return states.get(id)?.doc.toString() ?? "";
}

// ------------------------------------------------------------------ autosave

// §9.4: per-tab debounce, key `editor:<id>`. The id is captured WHEN the
// save is scheduled: if the timer fires after a tab switch, the right
// content comes from the states map, not from the view.
const AUTOSAVE_DEBOUNCE_MS = 800;
let saveTimer: number | undefined;

/// Edits per tab since the start: a file save compares the count before
/// and after writing, so typing meanwhile leaves the tab modified.
const edits = new Map<string, number>();

export function editCount(id: string): number {
  return edits.get(id) ?? 0;
}

/// On every change of the active tab's text.
export function scheduleAutosave(): void {
  const s = useStore.getState();
  const id = s.activeTabId;
  if (!id) return;
  edits.set(id, editCount(id) + 1);
  // Editing a preview makes it permanent (§9.5): there is work inside.
  const tab = s.tabs.find((t) => t.id === id);
  if (tab?.preview) makePermanent(id);
  if (tab?.file && !tab.file.dirty) {
    s.setFile(id, { ...tab.file, dirty: true });
    persistWorkspace();
  }
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => flushAutosave(id), AUTOSAVE_DEBOUNCE_MS);
}

export function flushAutosave(id?: string): void {
  window.clearTimeout(saveTimer);
  const s = useStore.getState();
  const tabId = id ?? s.activeTabId;
  if (!tabId || s.tabs.find((t) => t.id === tabId)?.kind !== "sql") return;
  saveActiveState();
  void ipc.autosaveSet(tabId, tabSql(tabId));
}

// ------------------------------------------------------------------ workspace

/// Tabs must survive a crash (§9.4): structure on SQLite via kv, SQL
/// content in the per-tab autosave (`editor:<id>`).
let persistTimer: number | undefined;

export function persistWorkspace(): void {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    // The empty workspace is saved too: "all closed" must survive the
    // restart, not resurrect the previous tabs.
    const s = useStore.getState();
    const ws: Workspace = {
      tabs: s.tabs.filter((t) => !isNewTable(t)).map((t) => ({
        id: t.id,
        title: t.title,
        preview: t.preview,
        kind: t.kind,
        table: t.table,
        program: t.program,
        pinned: t.pinned,
        tableQuery: t.tableQuery,
        profileId: t.profileId,
        db: t.db,
        file: t.file,
        params: t.params,
      })),
      active: s.activeTabId,
      next: s.nextTabId,
    };
    void ipc.workspaceSet(JSON.stringify(ws));
  }, 400);
}

/// Startup: rebuilds the tabs from the saved workspace. Without a workspace
/// (first start) it restarts from M1's single tab (id "0", same autosave
/// buffer: free migration); a saved **empty** workspace stays empty — the
/// user had closed everything.
export async function loadWorkspace(): Promise<void> {
  let ws: Workspace | null = null;
  try {
    const raw = await ipc.workspaceGet();
    if (raw) ws = JSON.parse(raw) as Workspace;
  } catch {
    ws = null;
  }
  if (!ws) {
    ws = { tabs: [{ id: "0", title: t("SQL {n}", { n: 1 }), preview: false }], active: "0", next: 1 };
  }
  const docs = await Promise.all(
    ws.tabs.map((t) =>
      (t.kind ?? "sql") === "sql" ? ipc.autosaveGet(t.id).catch(() => null) : Promise.resolve(null)
    )
  );
  if (!editor) return;
  ws.tabs.forEach((t, i) => {
    if ((t.kind ?? "sql") !== "sql") return;
    states.set(t.id, editor!.newState(docs[i] ?? (t.id === "0" ? DEFAULT_SQL : ""), onRun, onDocChanged));
  });
  const active = ws.tabs.some((t) => t.id === ws!.active)
    ? ws.active
    : ws.tabs[0]?.id ?? "";
  useStore
    .getState()
    .hydrate(
      ws.tabs.map((t) => {
        // connId null: tabs are reborn disconnected, they reattach on the
        // connect of their profile (addConnection).
        const tab = emptyTab(
          t.id,
          // Old workspaces have "schema.table" titles: recomputed.
          t.kind === "table" && t.table ? tableTitle(t.table.schema, t.table.name) : t.title,
          t.preview,
          t.kind ?? "sql",
          t.table ?? null,
          null,
          t.profileId ?? null,
          // Table tabs: PG only, the database of their connection (§3.3).
          t.db ?? null
        );
        // Workspaces saved before the WHERE bar or the multi-column sort.
        const tableQuery = t.tableQuery ? normalizeTableQuery(t.tableQuery) : tab.tableQuery;
        return { ...tab, pinned: t.pinned ?? false, tableQuery, program: t.program ?? null, file: t.file ?? null, params: t.params ?? {} };
      }),
      active,
      ws.tabs.length === 0 ? 0 : ws.next
    );
  const st = states.get(active);
  if (st) editor.setState(st);
}

// ------------------------------------------------------------------ actions

/// `db`: database of the new tab (MySQL). Without it, inherits the active
/// SQL tab's if it is on the same connection, otherwise the connection's
/// (the last used).
export function newSqlTab(initialSql = "", preview = false, title?: string, db?: string | null): string {
  saveActiveState();
  const s = useStore.getState();
  const id = String(s.nextTabId);
  // The new tab is born on the current connection (M3.5).
  const conn = s.connections.find((c) => c.connId === s.activeConnId);
  const cur = activeTab(s);
  const inherited =
    cur?.kind === "sql" && conn && cur.connId === conn.connId && cur.db !== null
      ? cur.db
      : conn?.currentDb ?? null;
  useStore.setState({ nextTabId: s.nextTabId + 1 });
  useStore
    .getState()
    .addTab(
      emptyTab(
        id,
        title ?? t("SQL {n}", { n: Number(id) + 1 }),
        preview,
        "sql",
        null,
        conn?.connId ?? null,
        conn?.profile.id ?? null,
        canSwitchDb(conn?.profile.dialect) ? (db === undefined ? inherited : db) : pgDbOf(conn?.connId ?? null)
      )
    );
  const st = editor!.newState(initialSql, onRun, onDocChanged);
  states.set(id, st);
  editor!.setState(st);
  // New tab = the query is written right away. On the next frame: coming
  // from the connection page the editor was hidden and must be shown first,
  // and the click on "+" or the closing palette are done with the focus.
  requestAnimationFrame(() => {
    if (useStore.getState().activeTabId === id) editor?.focus();
  });
  if (initialSql) void ipc.autosaveSet(id, initialSql);
  persistWorkspace();
  return id;
}

/// Database marker of the tab bar: the connection page on that database, as
/// if entered from the list.
export function openDatabasePage(connId: number, db: string): void {
  // PG (§3.3): the database has a connection of its own, and the marker
  // stands for its schemas, not for the one its page was left in. If it
  // cannot be opened, the list of the server's databases says why on a
  // double click.
  const s = useStore.getState();
  const own = connById(s, connId)?.oneDbPerConn ? openConnFor(s.connections, connId, db) : undefined;
  if (own !== undefined) s.setOpenedDb(own, null);
  void openDatabasePageOn(connId, db).catch(() => openDatabaseList(connId));
}

/// "New query" from the menu of a tab or of a database marker: a SQL tab on
/// that connection, on that database (`null`: none chosen yet). PG (§3.3):
/// on that database's connection.
export function newSqlTabOn(connId: number, db: string | null): void {
  const conn = useStore.getState().connections.find((c) => c.connId === connId);
  if (conn?.oneDbPerConn && db !== null) {
    void connForDatabase(connId, db).then((id) => {
      useStore.setState({ activeConnId: id });
      newSqlTab();
    });
    return;
  }
  useStore.setState({ activeConnId: connId });
  newSqlTab("", false, undefined, db);
}

/// "+" of the tabbar: like newSqlTab, but while looking at a MySQL table the
/// new tab is born on that table's database — the unqualified query hits
/// the table in front of you right away. The real `USE` starts at the first
/// execution (see `run` in Studio). MySQL only (on PG the database is fixed
/// at connect).
export function newSqlTabFromContext(): string {
  const s = useStore.getState();
  const tab = activeTab(s);
  // Connection page in the foreground: the context is the database opened
  // there (if any), not the table tab underneath.
  const ctx =
    s.connPage !== null
      ? { connId: s.connPage, db: s.openedDb[s.connPage] ?? null }
      : tab && tab.connId !== null && (tab.table ?? tab.program)
        ? { connId: tab.connId, db: (tab.table ?? tab.program)!.schema }
        : null;
  const conn = ctx ? s.connections.find((c) => c.connId === ctx.connId) : undefined;
  if (ctx && ctx.db !== null && canSwitchDb(conn?.profile.dialect)) return newSqlTab("", false, undefined, ctx.db);
  return newSqlTab();
}

/// The text of a SQL tab replaced from outside the editor (its file read
/// again, §9.5.2): a fresh state, so undo does not go back to the old text
/// and no edit is counted.
export function replaceTabText(id: string, text: string): void {
  if (!editor) return;
  const st = editor.newState(text, onRun, onDocChanged);
  states.set(id, st);
  if (useStore.getState().activeTabId === id) editor.setState(st);
  void ipc.autosaveSet(id, text);
}

export function activateTab(id: string): void {
  const s = useStore.getState();
  if (!s.tabs.some((t) => t.id === id)) return;
  if (id === s.activeTabId) {
    // Already the active tab, but covered by the connection page: the
    // click must bring it back to the foreground, not be ignored.
    if (s.connPage !== null) s.activateTab(id);
    return;
  }
  // The pending save of the current tab starts NOW, before the view
  // mounts the other tab.
  flushAutosave();
  s.activateTab(id);
  const st = states.get(id);
  if (st && editor) editor.setState(st);
  persistWorkspace();
}

/// Closing: releases the result sets in Rust too (§8) and the autosave
/// buffer — without that, orphans pile up. A tab that is executing does not
/// close: its execution occupies the sticky and must be cancelled first.
///
/// The last tab really closes too: the "no tabs" state is legitimate (the
/// view shows the empty state, one restarts from the +) and the title
/// counter restarts — closing everything must not leave an "SQL 7" around.
export function closeTab(id: string): void {
  const s = useStore.getState();
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab || tab.running) return;
  // The editor is set again below: without this the tab in front would lose
  // what was typed since its last autosave.
  saveActiveState();
  releaseTabResults(tab);
  states.delete(id);
  programDrafts.delete(id);
  forgetSessionsView(id);
  edits.delete(id);
  void ipc.autosaveDelete(id);
  s.closeTab(id);
  const cur = useStore.getState();
  if (cur.tabs.length === 0) {
    useStore.setState({ nextTabId: 0 });
    // Last tab closed: instead of an empty page we go back to the
    // connection page (the closed tab's, or the first open one).
    const back = cur.connections.find((c) => c.connId === tab.connId) ?? cur.connections[0];
    if (back && cur.connPage === null) cur.openConnPage(back.connId);
  } else {
    const st = states.get(cur.activeTabId);
    if (st && editor) editor.setState(st);
  }
  persistWorkspace();
}

export function releaseTabResults(tab: TabUi): void {
  // Disconnected tab (connId null): the session is already dead and the
  // result sets with it — nothing to release.
  if (tab.connId === null) return;
  const next = tab.refresh?.next;
  for (const stmt of [...tab.statements, ...tab.pins.map((p) => p.st), ...(next ? [next] : [])]) {
    if (stmt.resultId !== null) {
      void ipc.releaseResult(tab.connId, stmt.resultId);
      dropCache(tab.connId, stmt.resultId);
    }
  }
}

// Name only: the schema/database prefix made the tab unreadable.
// The qualified name stays in the tooltip (TabBar).
function tableTitle(_schema: string, table: string): string {
  return table;
}

function profileIdOf(connId: number): number | null {
  const s = useStore.getState();
  return s.connections.find((c) => c.connId === connId)?.profile.id ?? null;
}

/// PG (§3.3): the database of the tab's connection, kept on the tab to put
/// it back on that database after a restart. `null` elsewhere.
function pgDbOf(connId: number | null): string | null {
  const conn = useStore.getState().connections.find((c) => c.connId === connId);
  return conn?.oneDbPerConn ? (conn.currentDb ?? profileDatabase(conn)) : null;
}

/// What a tab opened from the tree shows, before it has an id.
type TabMaker = (id: string, preview: boolean) => TabUi;

const tableTab =
  (connId: number, schema: string, name: string): TabMaker =>
  (id, preview) => ({
    ...emptyTab(id, tableTitle(schema, name), preview, "table", { schema, name }, connId, profileIdOf(connId), pgDbOf(connId)),
    applyDefaultSort: true,
  });

/// `db`: on MySQL the program's schema is the tab's database.
const programTab =
  (connId: number, program: ProgramRef): TabMaker =>
  (id, preview) => ({
    ...emptyTab(id, program.name, preview, "program", null, connId, profileIdOf(connId), pgDbOf(connId) ?? program.schema),
    program,
  });

function addNewTab(make: TabMaker, preview: boolean): string {
  saveActiveState();
  const s = useStore.getState();
  const id = String(s.nextTabId);
  useStore.setState({ nextTabId: s.nextTabId + 1 });
  useStore.getState().addTab(make(id, preview));
  persistWorkspace();
  return id;
}

export function newTableTab(connId: number, schema: string, name: string): string {
  return addNewTab(tableTab(connId, schema, name), false);
}

/// "New table" from the tree (§9.5.8): a table tab on the Structure
/// sub-tab, with a draft table of one column. Nothing is read until Save
/// creates it; not kept in the workspace before then.
export function newTableDraft(connId: number, schema: string, columnType: string): void {
  saveActiveState();
  const s = useStore.getState();
  const id = String(s.nextTabId);
  const name = "new_table";
  const after: TableDef = {
    schema,
    name,
    columns: [
      {
        origin: null,
        name: "id",
        data_type: columnType,
        nullable: false,
        default: null,
        auto_increment: true,
        generated: null,
        on_update: null,
        comment: null,
        collation: null,
      },
    ],
    primary_key: { name: "", columns: ["id"] },
    indexes: [],
    foreign_keys: [],
    comment: null,
    engine: null,
    collation: null,
  };
  useStore.setState({ nextTabId: s.nextTabId + 1 });
  useStore.getState().addTab({
    ...emptyTab(id, tableTitle(schema, name), false, "table", { schema, name }, connId, profileIdOf(connId), pgDbOf(connId)),
    sub: "structure",
    structEdit: { before: null, after },
  });
}

/// Click from the tree (§9.5): preview table tab, only one — the next click
/// replaces it. Double click makes it permanent. The data is loaded by the
/// view (shared lane of ITS connection, §3.1).
export function openTablePreview(connId: number, schema: string, table: string): string {
  return openPreview(
    (t) => t.kind === "table" && t.connId === connId && t.table?.schema === schema && t.table?.name === table,
    tableTab(connId, schema, table)
  );
}

/// The code of a program or trigger, opened like a table.
export function openProgramPreview(connId: number, program: ProgramRef): string {
  const key = programKey(program);
  return openPreview(
    (t) => t.connId === connId && t.program !== null && programKey(t.program) === key,
    programTab(connId, program)
  );
}

/// The sessions of the server (§10.1): one tab per profile's connection.
export function openSessions(connId: number): string {
  const s = useStore.getState();
  const rootId = rootConnId(s.connections, connId) ?? connId;
  const same = s.tabs.find((x) => x.kind === "sessions" && x.connId === rootId);
  if (same) {
    activateTab(same.id);
    return same.id;
  }
  return addNewTab(
    (id, preview) => emptyTab(id, t("Sessions"), preview, "sessions", null, rootId, profileIdOf(rootId)),
    false
  );
}

/// `isSame`: the tab that already shows it, activated instead. Same name on
/// another connection = distinct tab (M3.5).
function openPreview(isSame: (t: TabUi) => boolean, make: TabMaker): string {
  const s = useStore.getState();
  const same = s.tabs.find(isSame);
  if (same) {
    activateTab(same.id);
    return same.id;
  }
  const existing = s.tabs.find((t) => t.preview);
  // A preview that is executing is not replaced: it would lose the
  // execution (and the Cancel button), nor one with unsaved work. It is
  // promoted and a new one opens.
  if (existing && (existing.running || hasUnsaved(existing))) {
    makePermanent(existing.id);
    return addNewTab(make, true);
  }
  if (existing) {
    saveActiveState();
    releaseTabResults(existing);
    // The preview could be an SQL tab (old workspaces): drop the editor
    // state and the autosave buffer, the replacement is not one.
    states.delete(existing.id);
    void ipc.autosaveDelete(existing.id);
    const fresh = make(existing.id, true);
    // Replacement + repositioning: into the block of its database (§9.5).
    useStore.setState((prev) =>
      placeTab(prev, prev.tabs.filter((t) => t.id !== existing.id), fresh)
    );
    useStore.getState().activateTab(existing.id);
    persistWorkspace();
    return existing.id;
  }
  return addNewTab(make, true);
}

export function makePermanent(id: string): void {
  useStore.getState().makePermanent(id);
  persistWorkspace();
}

export function togglePin(id: string): void {
  const s = useStore.getState();
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab) return;
  s.setPinned(id, !tab.pinned);
  persistWorkspace();
}

/// Drop of a dragged tab (TabBar): new position, then the workspace is
/// saved — the order of the bar is part of it.
export function moveTab(id: string, target: string, side: "before" | "after"): void {
  useStore.getState().moveTab(id, target, side);
  persistWorkspace();
}

/// Closes the tabs after the Save / Discard / Cancel question, if any has
/// unsaved grid edits or an unsaved file. Cancel = none of them closes, and
/// `false`.
export async function closeTabsGuarded(ids: string[]): Promise<boolean> {
  if (ids.length > 0 && !(await guardUnsaved(ids, true))) return false;
  for (const id of ids) closeTab(id);
  return true;
}

/// Whether a closing command for several tabs may close this one: spares the
/// pinned ones and those executing, because an execution occupies its
/// connection and must be cancelled first.
const isFree = (tab: TabUi) => !tab.pinned && !tab.running;

export function closable(tabs: TabUi[]): string[] {
  return tabs.filter(isFree).map((t) => t.id);
}

/// A database of the bar, as a thing to close beside the tabs: tab ids are
/// numbers, no clash.
const DB_ID = /^db:(\d+):(.*)$/s;
export function databaseId(rootId: number, db: string): string {
  return `db:${rootId}:${db}`;
}

/// Closing of several things at once, from a menu or from the × of a
/// database: tabs and databases (`databaseId`). The databases it leaves
/// without tabs close too; closing the last tab by its own × does not.
export async function closeSeveral(ids: string[]): Promise<void> {
  const s = useStore.getState();
  const dbs = new Map<string, [number, string]>();
  const tabIds: string[] = [];
  for (const id of ids) {
    const m = DB_ID.exec(id);
    if (m) dbs.set(id, [Number(m[1]), m[2]]);
    else tabIds.push(id);
  }
  for (const root of profileConns(s.connections)) {
    const own = s.tabs.filter((t) => tabGroup(t) === root.profile.id);
    groupDbs(root, own).forEach((db, i) => {
      if (tabIds.includes(own[i].id)) dbs.set(databaseId(root.connId, db), [root.connId, db]);
    });
  }
  if (!(await closeTabsGuarded(tabIds))) return;
  for (const [rootId, db] of dbs.values()) {
    const now = useStore.getState();
    const root = now.connections.find((c) => c.connId === rootId);
    if (root && !groupDbs(root, now.tabs).includes(db)) now.forgetDb(rootId, db);
  }
}

/// What the bar holds, from left to right: the tabs and, at their place, the
/// databases open without any. `free` = a command for several may close it.
function barItems(): { id: string; gid: number; free: boolean }[] {
  const s = useStore.getState();
  return s.groupOrder.flatMap((gid) => {
    const own = s.tabs.filter((t) => tabGroup(t) === gid);
    const items = own.map((t) => ({ id: t.id, gid, free: isFree(t) }));
    const root = profileConns(s.connections).find((c) => c.profile.id === gid);
    if (!root) return items;
    return withMarkers(items, markersOf(s, root), (db) => ({ id: databaseId(root.connId, db), gid, free: true }));
  });
}

const freeIds = (items: { id: string; free: boolean }[]) => items.filter((x) => x.free).map((x) => x.id);

/// What the closing entries of a tab's menu close (§9.5): the whole bar,
/// across connections. Closing inside one connection or one database is the
/// job of their label and marker (`closableInGroups`, `closableNear`).
export function closableInBar(id: string, which: "others" | "left" | "right" | "all"): string[] {
  const items = barItems();
  const at = items.findIndex((x) => x.id === id);
  if (at < 0) return [];
  return freeIds(
    which === "all"
      ? items
      : which === "others"
        ? items.filter((x) => x.id !== id)
        : which === "right"
          ? items.slice(at + 1)
          : items.slice(0, at)
  );
}

/// What "close the others / to the right / to the left" close from the menu
/// of a database marker (§9.5): `ids` are the database's tabs, or its own
/// `databaseId` when it has none. Only inside its connection.
export function closableNear(ids: string[], which: "others" | "left" | "right"): string[] {
  const items = barItems();
  const gid = items.find((x) => ids.includes(x.id))?.gid;
  const peers = items.filter((x) => x.gid === gid);
  const mine = peers.map((x) => ids.includes(x.id));
  return freeIds(
    which === "others"
      ? peers.filter((_, i) => !mine[i])
      : which === "right"
        ? peers.slice(mine.lastIndexOf(true) + 1)
        : peers.slice(0, mine.indexOf(true))
  );
}

/// What a connection's label closes: what is its own ("mine"), of every
/// other connection ("others"), of the connections after or before it in
/// the bar ("right", "left", its own excluded). The connections stay open.
export function closableInGroups(gid: number, which: "mine" | "others" | "right" | "left"): string[] {
  const order = useStore.getState().groupOrder;
  const at = order.indexOf(gid);
  const pick = (g: number) => {
    const j = order.indexOf(g);
    switch (which) {
      case "mine":
        return g === gid;
      case "others":
        return g !== gid;
      case "right":
        return j > at;
      case "left":
        return j < at;
    }
  };
  return freeIds(barItems().filter((x) => pick(x.gid)));
}

/// Ctrl+Tab: MRU, not positional (§9.5). `Ctrl+PgUp/PgDn` do the
/// positional cycle.
export function cycleMru(): void {
  const s = useStore.getState();
  // From the connection page the tab under it is the last one used: it is
  // the first to go back to, not skipped.
  const next = s.mru.find((id) => (s.connPage !== null || id !== s.activeTabId) && s.tabs.some((t) => t.id === id));
  if (next) activateTab(next);
}

/// What Disconnect or Reconnect of a profile's connection throws away,
/// said on the first click: the second confirms (§9.7.2). Lost writes come
/// first; a running query, even one stuck stopping, ends cancelled (§7.2).
/// `null` = nothing is lost, it acts at once.
export function closeLoss(s: { connections: ConnUi[]; tabs: TabUi[] }, rootId: number): string | null {
  if (familyWrites(s.connections, rootId)) return t("Uncommitted writes — confirm?");
  const family = connFamily(s.connections, rootId);
  if (s.tabs.some((tb) => tb.running && tb.connId !== null && family.has(tb.connId))) {
    return t("Query running: it will be stopped — confirm?");
  }
  return null;
}

/// Disconnection of ONE connection (M3.5): releases the results of its tabs
/// (which remain, disconnected: see `closeConnection`) and closes the session in Rust, with those
/// to its server's other databases (§3.3). A query still running ends
/// there: it is the way out of one stuck on the server (§7.2).
export function disconnectConn(connId: number): Promise<void> {
  const s = useStore.getState();
  const family = connFamily(s.connections, connId);
  for (const t of s.tabs) {
    if (t.connId !== null && family.has(t.connId)) releaseTabResults(t);
  }
  s.removeConnection(connId);
  persistWorkspace();
  return ipc.disconnect(connId);
}

/// "Disconnect" (§9.5): closes a profile's connection and its tabs, after the
/// question on unsaved work. Pinned tabs stay, disconnected, and so do SQL
/// tabs whose text is in no file: it would be lost. `false` = the user
/// cancelled, nothing was closed.
export async function closeConnection(qc: QueryClient, connId: number): Promise<boolean> {
  const s = useStore.getState();
  const gid = connById(s, connId)?.profile.id;
  const own = s.tabs.filter((x) => tabGroup(x) === gid);
  const stays = (x: TabUi) => x.pinned || (x.kind === "sql" && !x.file && tabSql(x.id).trim() !== "");
  const closing = own.filter((x) => !stays(x));
  // A tab that stays loses its unsaved edits with the connection, not its file.
  const asked = own.filter((x) => closing.includes(x) || hasUnsaved(x));
  if (!(await guardUnsaved(asked.map((x) => x.id), true))) return false;
  const family = connFamily(useStore.getState().connections, connId);
  // First the connection: a tab whose query runs does not close before.
  void disconnectConn(connId);
  for (const x of closing) closeTab(x.id);
  // The introspection of the other connections stays (keys ["...", connId, ...]).
  qc.removeQueries({ predicate: (q) => family.has(q.queryKey[1] as number) });
  return true;
}

/// The tab at a place of the bar, counted from the left across the groups
/// (`tabs` is in bar order). No tab there = nothing happens.
export function activatePosition(place: number | "last"): void {
  const { tabs } = useStore.getState();
  const tab: TabUi | undefined = tabs[place === "last" ? tabs.length - 1 : place];
  if (tab) activateTab(tab.id);
}

export function cyclePositional(delta: 1 | -1): void {
  const s = useStore.getState();
  const i = s.tabs.findIndex((t) => t.id === s.activeTabId);
  if (i < 0 || s.tabs.length < 2) return;
  const j = (i + delta + s.tabs.length) % s.tabs.length;
  activateTab(s.tabs[j].id);
}
