// Zustand store (§9.2): UI and execution state live here, NEVER the rows.
// The window cache stays outside React (rowCache.ts): putting it in a store
// would mean a cascade of re-renders on every scroll.
//
// M2: execution state is PER TAB (§9.5, single bar).
// M3.5: several connections open together, every tab bound
// to its own via `connId`. The "one execution at a time" constraint is PER
// connection (single sticky per session, §3): it is derived from the tabs'
// `running` flags, no global counter.
import { create } from "zustand";
import {
  BoundSpan,
  CellAssign,
  ColumnOut,
  ConnSecurity,
  emptyTableQuery,
  ErrorOut,
  ExecEvent,
  ipc,
  OrderBy,
  OutcomeOut,
  ParamValue,
  PendingValue,
  PlanOut,
  Profile,
  ProgramRef,
  ProgramSource,
  ResultSourceOut,
  TableDef,
  TableMoreOut,
  TableQuery,
  TxnState,
} from "./ipc";
import { barOrder, distinctDbs, emptyDbs, slotOf, withMarkers } from "./dbSlots";
import { canSwitchDb } from "./engines";
import { dropEffective, executionFor } from "./settings";
import { dropCache } from "./rowCache";

export type StatementUi = {
  index: number;
  /// Offset (code point) in the executed SQL, known for every statement as
  /// soon as the execution starts; null only before that.
  charOffset: number | null;
  running: boolean;
  outcome: OutcomeOut | null;
  /// When it started (Date.now()); null while it waits its turn, and for
  /// good if it is skipped.
  startedAt: number | null;
  elapsedMs: number;
  notices: ErrorOut[];
  resultId: number | null;
  columns: ColumnOut[] | null;
  rows: number;
  layoutBytes: number;
  budgetPaused: boolean;
  /// A statement of the script failed and the script waits for the user
  /// (§6.4): Stop, Skip, Skip all or Retry.
  errorPaused: boolean;
  /// "Explain plan" (§9.5.5): the plan read from this statement's rows.
  plan?: PlanOut;
  /// The pause is the precautionary one at N rows, not the memory budget.
  budgetByRows: boolean;
  /// State of the result set while it arrives (§5.2: unknown total → "N+").
  streaming: boolean;
  /// Direct export (§5): the rows are going to a file, `rows` counts the
  /// ones written.
  exporting: boolean;
  /// §9.5.1: the table the result can be written to, or why it cannot.
  /// `undefined` = not asked yet, `null` = the question failed.
  source?: ResultSourceOut | null;
  /// Pinned (§9.5.7): at the next run it is kept, as a `PinnedResult`.
  pinned?: boolean;
};

/// A result kept when its tab ran again (§9.5.7): its
/// result set stays alive in the backend until it is unpinned or the tab
/// closes. `sql`: its statement as it ran.
export type PinnedResult = { id: number; st: StatementUi; sql: string; ranAt: number };

/// The text of statement `i` of `sql` (an execution's text), from its
/// offset to the next statement's.
export function statementText(sql: string, sts: StatementUi[], i: number): string {
  const from = sts[i]?.charOffset ?? null;
  if (from === null) return "";
  const next = sts[i + 1]?.charOffset ?? null;
  return Array.from(sql).slice(from, next ?? undefined).join("");
}

/// Statement `i` as a kept result, if it is pinned.
function keptPin(t: TabUi, i: number): PinnedResult[] {
  const st = t.statements[i];
  return st.pinned && st.resultId !== null && st.startedAt !== null
    ? [{ id: nextPinId++, st: { ...st, pinned: false }, sql: statementText(t.execSql, t.statements, i), ranAt: st.startedAt }]
    : [];
}

/// Refresh (§9.5.9) runs one statement alone: its events, numbered from
/// zero, as those of statement `index` at `offset` of the text on screen.
function eventAt(ev: ExecEvent, index: number, offset: number): ExecEvent {
  if (!("index" in ev)) return ev;
  if (ev.type !== "statement_finished" || ev.outcome.kind !== "failed") return { ...ev, index };
  const error = ev.outcome.error;
  const at = error.statement_char_offset;
  return {
    ...ev,
    index,
    outcome: { kind: "failed", error: { ...error, statement_index: index, statement_char_offset: at === null ? null : at + offset } },
  };
}

function emptyStatement(index: number): StatementUi {
  return {
    index,
    charOffset: null,
    running: false,
    outcome: null,
    startedAt: null,
    elapsedMs: 0,
    notices: [],
    resultId: null,
    columns: null,
    rows: 0,
    layoutBytes: 0,
    budgetPaused: false,
    errorPaused: false,
    budgetByRows: false,
    streaming: false,
    exporting: false,
  };
}

/// The execution waits for the user, on a fetch pause or a failed
/// statement: it holds the sticky but is not working.
export const isPaused = (st: StatementUi): boolean => st.budgetPaused || st.errorPaused;

/// Table a table tab points to (§9.5).
export type TableRef = { schema: string; name: string };
export type TableSub = "data" | "structure" | "ddl";
/// "program": the code of a procedure, function, event or trigger.
export type TabKind = "sql" | "table" | "program" | "sessions";
/// Which connection a tab's execution runs on (§3.1): the editor's sticky
/// or the shared one of the table tabs.
export type Lane = "sticky" | "shared";

/// Open transaction on the sticky (§9.7). `openForMs` is the backend's at
/// fetch time: the visible timer adds `Date.now() - fetchedAt`.
export type TxnUi = {
  hasWrites: boolean;
  writes: number;
  openForMs: number;
  /// Since the last statement: automatic ROLLBACK at `idleRollbackMs` (§9.7.2).
  idleForMs: number;
  idleRollbackMs: number;
  fetchedAt: number;
};

/// Open connection (M3.5): the profile lives here, not in a Studio state —
/// the toolbar shows the one of the active tab's connection.
export type ConnUi = {
  connId: number;
  profile: Profile;
  /// Current database of the sticky (on MySQL it changes with USE).
  currentDb: string | null;
  /// Open transaction on the sticky, `null` = none (§9.7).
  txn: TxnUi | null;
  /// Actual encryption and verification of the channel, measured at connect.
  security: ConnSecurity;
  /// PG (§3.3): one database per connection — the tree lists the server's
  /// databases and each one is opened on a connection of its own.
  oneDbPerConn: boolean;
  /// Connection to another database of the profile (§3.3): the profile's
  /// connection it belongs to, which shows it in the tree and closes it.
  /// `null` = the profile's connection.
  parent: number | null;
  /// Manual commit (§9.7): implicit BEGIN before the first write (smart
  /// commit: SELECTs stay in auto-commit), explicit Commit/Rollback. Always
  /// on prod; on the other profiles the toolbar switch turns it on.
  manualCommit: boolean;
  /// Bumped when writes of the transaction are undone (Rollback, idle
  /// rollback, connection lost): the table tabs re-read what they show.
  undone: number;
};

/// The profiles' connections (tree roots, panel, dots): not those to the
/// other databases of a PG server, which live under their profile's.
export function profileConns(conns: ConnUi[]): ConnUi[] {
  return conns.filter((c) => c.parent === null);
}

/// Database of the profile's connection on PG: without one in the profile,
/// PG connects to the user's namesake.
export function profileDatabase(conn: Pick<ConnUi, "profile">): string {
  return conn.profile.database.trim() || conn.profile.username;
}

/// A profile's connection and those to the other databases of its server
/// (§3.3): what closing the profile closes.
export function connFamily(conns: ConnUi[], rootId: number): Set<number> {
  return new Set(conns.filter((c) => c.connId === rootId || c.parent === rootId).map((c) => c.connId));
}

/// Uncommitted writes on a profile's connection or on those to its server's
/// other databases: what disconnecting the profile would roll back.
export function familyWrites(conns: ConnUi[], rootId: number): boolean {
  const family = connFamily(conns, rootId);
  return conns.some((c) => family.has(c.connId) && !!c.txn?.hasWrites);
}

/// The profile hides some databases (`db_include`/`db_exclude`).
export function hasDbFilter(conn: ConnUi): boolean {
  return conn.profile.db_include.trim() !== "" || conn.profile.db_exclude.trim() !== "";
}

/// The profile's connection a connection belongs to (itself for a profile's).
export function rootConnId(conns: ConnUi[], connId: number | null): number | null {
  return conns.find((c) => c.connId === connId)?.parent ?? connId;
}

/// Connection already open on `db` for the profile's connection `rootId`,
/// if any.
export function openConnFor(conns: ConnUi[], rootId: number, db: string): number | undefined {
  return conns.find(
    (c) =>
      (c.connId === rootId && profileDatabase(c) === db) ||
      (c.parent === rootId && c.profile.database === db)
  )?.connId;
}

/// Next pages of the table tab (the grid asks for them on reaching the
/// bottom). Valid only for THAT result set: a reload creates a new one and
/// this state lapses by itself, without scattered resets.
export type TableMoreUi = {
  resultId: number;
  loading: boolean;
  /// The last page was short: the table is over.
  done: boolean;
  /// Page failed: no more automatic attempts until one retries.
  error: ErrorOut | null;
};

/// One stop of the navigation inside a table tab (foreign keys): the table
/// and the query it was being looked at with.
export type TableNav = { table: TableRef; query: TableQuery };

/// The result set the pending edits belong to and the table they are
/// written to (§9.5.1). Set with the first change, cleared with the last;
/// it survives a lost connection: the writes are by key, not by row.
export type EditTarget = { resultId: number; schema: string; table: string; numeric: string[] };

export type TabUi = {
  id: string;
  title: string;
  kind: TabKind;
  /// Connection of the tab (M3.5). `null` = disconnected: the profile is
  /// closed, the tab stays visible but without data until one reconnects.
  connId: number | null;
  /// Origin profile, to reattach the tab on reconnection and for workspace
  /// persistence. `null` only for pre-M3.5 tabs (migration).
  profileId: number | null;
  /// Present only for kind "table".
  table: TableRef | null;
  /// Present only for kind "program".
  program: ProgramRef | null;
  /// Database of the SQL tab (MySQL): every tab has its own, it is not the
  /// connection's. The `USE` on the sticky starts BEFORE executing, if the
  /// connection's database is another. `null` = whatever is there.
  db: string | null;
  /// Active sub-tab of the table tab (§9.5: Data / Structure / DDL).
  sub: TableSub;
  /// Server-side sort and filters of the table tab (decision 10, second
  /// half): explicit re-query, separate from the local sort on permutation.
  tableQuery: TableQuery;
  /// History of the foreign-key navigation inside the tab (like the
  /// browser's back/forward). In memory only: the workspace saves the
  /// current stop.
  navBack: TableNav[];
  navFwd: TableNav[];
  more: TableMoreUi | null;
  /// Table tab just opened (or reached through a foreign key): before
  /// loading, the default sort saved for the table is read.
  /// `false` for tabs restored from the workspace: their query wins.
  applyDefaultSort: boolean;
  /// Preview tab (§9.5): the next click from the tree replaces it; double
  /// click or an edit make it permanent.
  preview: boolean;
  /// Pin (§9.5): protects from "close others" and from accidental closing
  /// (the × disappears; it only closes from the context menu).
  pinned: boolean;
  execId: number | null;
  execState: string;
  running: boolean;
  /// When the current execution started (Date.now()): the "running for N s"
  /// counter survives the tab switch.
  startedAt: number | null;
  /// When Stop or Cancel was asked (Date.now()) of the running execution:
  /// until it finishes the status bar says it is stopping, and after a
  /// while the termination of the connection is offered (§7.2).
  stoppingSince?: number | null;
  statements: StatementUi[];
  /// Index of the statement selected in the results pane.
  selected: number;
  /// Results kept from earlier runs (§9.5.7), oldest first.
  pins: PinnedResult[];
  /// The pin shown in place of the selected statement; null = the statement.
  pinShown: number | null;
  /// SQL of the current or last execution: the labels of the statement
  /// strip come from here (the editor may have changed in the meantime).
  execSql: string;
  /// Database `execSql` started on: a refresh (§9.5.9) goes back to it.
  execDb: string | null;
  /// The execution is an "Explain plan" (§9.5.5), with ANALYZE if true.
  execExplain: boolean | null;
  /// Offset (code point) of `execSql` in the editor text: errors arrive
  /// relative to the SQL sent and this is added to highlight them.
  execBase: number;
  /// Cells modified in the grid and not yet saved (table tab): they are all
  /// written together with Save / Cmd+S.
  pending: PendingEdits;
  /// New rows ("+ Row" / "Duplicate") not yet saved: each
  /// right below the row it was added under (`rowLayout`), they become
  /// INSERTs with Save, after the UPDATEs. In screen order (`after`
  /// non-decreasing).
  newRows: NewRow[];
  /// Rows marked for deletion (Del / "Delete"), not yet
  /// saved: by PK id (`pendingRowId`) → key. They become DELETEs with Save,
  /// before everything else.
  deleted: Record<string, CellAssign[]>;
  /// Where the pending changes go, `null` without any.
  edit: EditTarget | null;
  /// Structure being changed in the Structure sub-tab (§9.5.8), `null` =
  /// nothing changed. Saved only from its tab, after the SQL is shown.
  structEdit: StructEdit | null;
  /// Code changed in a program tab and not saved (§10), `null` = as read.
  /// `before` is what the change started from; the text is in the tab's
  /// editor state (programs.ts).
  programEdit: { before: ProgramSource } | null;
  /// SQL file the tab is bound to (§9.5.2), `null` for a plain query tab.
  file: TabFile | null;
  /// Last values given to the query parameters (§9.5.4), by name: the
  /// dialog starts from them at the next run.
  params: Record<string, ParamValue>;
  /// The parameter values in `execSql`: error positions, relative to the
  /// text sent, go back to the editor's text through them.
  execSpans: BoundSpan[];
  /// The current execution re-reads one result (§9.5.9). `next` is the new
  /// one until its first rows: up to then the old one stays on screen as it
  /// was, and a cancel leaves it there. Not if it is `stale`: edits on it
  /// were saved just before, and its rows do not have them.
  refresh: { index: number; next: StatementUi | null; stale: boolean } | null;
};

/// The table as read and the edited copy (§9.5.8). `before` null: a table
/// that does not exist yet (New table).
export type StructEdit = { before: TableDef | null; after: TableDef };

/// A SQL tab's file (§9.5.2): where it is, how it was encoded (kept on
/// save), the modification the tab last saw and whether the text differs.
export type TabFile = { path: string; bom: boolean; crlf: boolean; mtime: number; dirty: boolean };

/// Pending new row: one value per column (DEFAULT = the server decides).
/// `id` only serves React and the selection, it does not go to the database.
/// `after`: row of the view it sits below (-1 = at the top).
export type NewRow = { id: string; after: number; values: Record<string, PendingValue> };

/// Pending edits of a row: its PK key and the changed columns (`null` =
/// NULL). One row per UPDATE on save.
export type PendingRow = { key: CellAssign[]; set: Record<string, PendingValue> };
/// Per row, indexed by the serialised PK values (`pendingRowId`) and not by
/// the row index: sort and next pages move the rows.
export type PendingEdits = Record<string, PendingRow>;

export function pendingRowId(keyValues: (string | null)[]): string {
  return JSON.stringify(keyValues);
}

export function pendingCount(p: PendingEdits): number {
  let n = 0;
  for (const r of Object.values(p)) n += Object.keys(r.set).length;
  return n;
}

/// Everything Save would write: modified cells + new rows. It is the number
/// that decides "are there unsaved changes?" (bar, dialog, closing gate).
export function unsavedCount(tab: Pick<TabUi, "pending" | "newRows" | "deleted">): number {
  // Modified cells of a row to delete are not written: they do not count.
  let cells = 0;
  for (const [id, r] of Object.entries(tab.pending))
    if (!(id in tab.deleted)) cells += Object.keys(r.set).length;
  return cells + tab.newRows.length + Object.keys(tab.deleted).length;
}

/// A table tab whose table does not exist yet: only its draft (§9.5.8).
export function isNewTable(tab: Pick<TabUi, "structEdit">): boolean {
  return tab.structEdit !== null && tab.structEdit.before === null;
}

/// Anything closing the tab would lose: grid edits, a changed structure
/// (§9.5.8) or changed code.
export function hasUnsaved(tab: TabUi): boolean {
  return unsavedCount(tab) > 0 || tab.structEdit !== null || tab.programEdit !== null;
}

export function emptyTab(
  id: string,
  title: string,
  preview = false,
  kind: TabKind = "sql",
  table: TableRef | null = null,
  connId: number | null = null,
  profileId: number | null = null,
  db: string | null = null
): TabUi {
  return {
    id,
    title,
    kind,
    connId,
    profileId,
    table,
    program: null,
    db,
    sub: "data",
    tableQuery: emptyTableQuery(),
    navBack: [],
    navFwd: [],
    more: null,
    applyDefaultSort: false,
    preview,
    pinned: false,
    execId: null,
    execState: "idle",
    running: false,
    startedAt: null,
    statements: [],
    selected: 0,
    pins: [],
    pinShown: null,
    execSql: "",
    execDb: null,
    execExplain: null,
    execBase: 0,
    pending: {},
    newRows: [],
    deleted: {},
    edit: null,
    structEdit: null,
    programEdit: null,
    file: null,
    params: {},
    execSpans: [],
    refresh: null,
  };
}

type Store = {
  /// Open connections (M3.5), in opening order.
  connections: ConnUi[];
  /// "Current" connection for new tabs: the last connected or that of the
  /// most recently activated tab.
  activeConnId: number | null;
  connectError: ErrorOut | null;
  tabs: TabUi[];
  /// Order of the groups in the tab bar (profile ids): stable, a group does
  /// not change place when it opens the first tab or closes the last.
  groupOrder: number[];
  activeTabId: string;
  /// Connection page in the foreground (connId), in place of the active
  /// tab: it is not a tab — it has no editor, results nor persistence — but
  /// in the bar it lives on the group label. `null` = the tab is shown.
  connPage: number | null;
  /// What each connection's page has open: a database on MySQL, a schema on
  /// PG. Absent = the list of them. It outlives the page, which unmounts when
  /// a tab is activated: coming back one finds the tables one started from,
  /// and a new SQL tab opened from the page is born on that database.
  openedDb: Record<number, string>;
  /// PG (§3.3), by profile's connection: the server's database the page has
  /// entered, on that database's connection. Absent = the server's list.
  enteredDb: Record<number, string>;
  /// By profile's connection: databases opened on its page and not closed
  /// since. Each has its marker in the tab bar, with or without tabs.
  openDbs: Record<number, string[]>;
  /// By profile's connection: its databases, with tabs or opened, in the
  /// order the bar has them. It gives a marker without tabs its place
  /// (`dbSlots.ts`); kept up to date by the subscription below the store.
  dbOrder: Record<number, string[]>;
  /// MRU order, most recent first (§9.5): tab ids, and the connection
  /// pages (`pageMru`) that were in front, so closing a tab goes back to
  /// the page it was opened from. Ctrl+Tab skips the pages.
  mru: string[];
  nextTabId: number;

  /// Registers the connection and reattaches the orphan tabs of its profile
  /// (and the pre-M3.5 ones without a profile: migration).
  /// `manualCommit` starts as the profile says (on for prod).
  addConnection: (conn: Omit<ConnUi, "manualCommit" | "undone">) => void;
  setManualCommit: (connId: number, on: boolean) => void;
  noteUndone: (connId: number) => void;
  /// Removes the connection: its tabs remain, disconnected and without
  /// execution state — the results must be released BEFORE by the caller.
  removeConnection: (connId: number) => void;
  setCurrentDb: (connId: number, db: string | null) => void;
  /// Database of ONE SQL tab (MySQL): from the toolbar picker or from the
  /// executed `USE`. Does not touch the connection: the real `USE` starts at
  /// execution.
  setTabDb: (id: string, db: string | null) => void;
  /// Updates the transaction state from the backend (§9.7).
  setTxnState: (connId: number, st: TxnState) => void;
  setConnectError: (err: ErrorOut | null) => void;
  /// Shows the page of an open connection (which becomes the current one),
  /// at the level it was left at.
  openConnPage: (connId: number) => void;
  /// Database (PG: schema) the page of this connection has open; `null` =
  /// back to the list. Remembered per profile.
  setOpenedDb: (connId: number, name: string | null) => void;
  /// The same one level up, for the profile's connection `rootId`: the
  /// database its marker in the tab bar stands for (`pageDatabase`). PG: its
  /// connection must be open already.
  setPageDb: (rootId: number, db: string | null) => void;
  /// Closes a database opened on the page: its marker goes, unless it has
  /// tabs, and a page that was on it goes back to the list.
  forgetDb: (rootId: number, db: string) => void;
  hydrate: (tabs: TabUi[], activeTabId: string, nextTabId: number) => void;
  addTab: (tab: TabUi) => void;
  activateTab: (id: string) => void;
  closeTab: (id: string) => void;
  makePermanent: (id: string) => void;
  retitleTab: (id: string, title: string) => void;
  setSub: (id: string, sub: TableSub) => void;
  setPending: (id: string, pending: PendingEdits) => void;
  setNewRows: (id: string, newRows: NewRow[]) => void;
  setDeleted: (id: string, deleted: Record<string, CellAssign[]>) => void;
  setEdit: (id: string, edit: EditTarget | null) => void;
  setStructEdit: (id: string, structEdit: StructEdit | null) => void;
  setProgramEdit: (id: string, programEdit: TabUi["programEdit"]) => void;
  /// The program of a tab after a save changed its arguments.
  setProgram: (id: string, program: ProgramRef) => void;
  /// The tab's results are gone (released by the caller): a table tab
  /// loads its data again.
  clearStatements: (id: string) => void;
  setFile: (id: string, file: TabFile | null) => void;
  setStatementSource: (tabId: string, resultId: number, source: ResultSourceOut | null) => void;
  /// Result set rows grown outside a load (inserted rows appended by the
  /// save): the grid gets longer without reloading.
  setStatementRows: (tabId: string, resultId: number, rows: number) => void;
  setTableQuery: (id: string, query: TableQuery) => void;
  /// Outcome of reading the default (`applyDefaultSort`): `order` sets it,
  /// `null` = none. If in the meantime the user has already sorted, their
  /// sort wins.
  resolveDefaultSort: (id: string, order: OrderBy[] | null) => void;
  /// The table tab moves to another table (or another filter) keeping the
  /// current stop in the history. The results must be released BEFORE by
  /// the caller; the view reloads by itself (empty statements).
  navigateTable: (id: string, table: TableRef, query: TableQuery) => void;
  /// A table renamed from the app (§9.5.8): its tabs follow it.
  tableRenamed: (connId: number, from: TableRef, to: TableRef) => void;
  /// Back (-1) / forward (+1) in the tab's history.
  navStep: (id: string, dir: -1 | 1) => void;
  setPinned: (id: string, pinned: boolean) => void;
  /// Drag and drop in the bar: `id` lands right before/after `target`.
  /// Both must be in the same group, otherwise nothing moves — groups
  /// stay contiguous whatever the drop.
  moveTab: (id: string, target: string, side: "before" | "after") => void;
  /// Next page of the table tab: start and outcome (`out` with the new
  /// rows, or `error`). An outcome for a result set the tab no longer shows
  /// (reloaded in the meantime) is discarded.
  tableMoreStart: (tabId: string, resultId: number) => void;
  tableMoreEnd: (
    tabId: string,
    resultId: number,
    out: TableMoreOut | null,
    error: ErrorOut | null
  ) => void;
  startExecution: (tabId: string, execId: number, lane?: Lane, sql?: string, base?: number, spans?: BoundSpan[], explain?: boolean | null) => void;
  /// Execution `execId` runs statement `index` of the tab again, alone.
  startRefresh: (tabId: string, execId: number, index: number, stale: boolean) => void;
  setParams: (id: string, params: Record<string, ParamValue>) => void;
  /// Stop or Cancel sent for `execId`: see `TabUi.stoppingSince`. The
  /// pause is over (no more pages are asked for).
  markStopping: (connId: number, execId: number) => void;
  handleEvent: (connId: number, ev: ExecEvent) => void;
  select: (tabId: string, i: number) => void;
  /// Pin or unpin statement `i`'s result for the next run (§9.5.7).
  togglePin: (tabId: string, i: number) => void;
  showPin: (tabId: string, id: number) => void;
  /// Drops a kept result and frees its result set.
  unpin: (tabId: string, id: number) => void;
};

let nextPinId = 1;

/// Database the page of a profile's connection is on, `null` when it shows
/// the list of databases: which of the two is selected in the tab bar.
export function pageDatabase(s: Pick<Store, "openedDb" | "enteredDb">, root: ConnUi): string | null {
  return (root.oneDbPerConn ? s.enteredDb : s.openedDb)[root.connId] ?? null;
}

/// Connection the page of a profile's connection is on: on PG that of the
/// database entered.
function pageConn(s: Pick<Store, "connections" | "enteredDb">, rootId: number): number {
  const db = s.enteredDb[rootId];
  return (db !== undefined ? openConnFor(s.connections, rootId, db) : undefined) ?? rootId;
}

/// `openedDb`, remembered per profile across startups: on reconnecting, the
/// page restarts from the database that was being looked at. Local
/// preference, like `alamo.lastDb`.
const OPENED_DB_KEY = "alamo.openedDb";

function openedDbMap(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OPENED_DB_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function savedOpenedDb(profileId: number): string | null {
  const v = openedDbMap()[String(profileId)];
  return typeof v === "string" && v !== "" ? v : null;
}

function rememberOpenedDb(profileId: number, name: string | null): void {
  try {
    const m = openedDbMap();
    if (name === null) delete m[String(profileId)];
    else m[String(profileId)] = name;
    localStorage.setItem(OPENED_DB_KEY, JSON.stringify(m));
  } catch {
    // Storage unavailable: only the memory is lost.
  }
}

/// Filter of the connection page, per level (database list or tables of a
/// database): survives the tab switch like `openedDb`. Key:
/// `pageFilterKey`.
export const pageFilterByConn = new Map<string, string>();

export function pageFilterKey(connId: number, opened: string | null): string {
  return `${connId}\u0000${opened ?? ""}`;
}

/// Group of a tab in the bar: the profile of its connection. Pre-M3.5 tabs
/// without a profile stay together until they are reattached.
export function tabGroup(t: TabUi): number {
  return t.profileId ?? -1;
}

/// Database a tab works on (§9.5). MySQL: a table's schema (the schema IS
/// the database), an SQL tab's own database. PG: the database of the tab's
/// connection (§3.3), kept in `tab.db` since tabs of older versions have
/// none. "" = unknown, or a tab of the whole server.
export function tabDatabase(tab: TabUi, switchDb: boolean, connDb: string | null | undefined): string {
  if (tab.kind === "sessions") return "";
  if (!switchDb) return tab.db ?? connDb ?? "";
  if (tab.kind === "table" && tab.table) return tab.table.schema;
  return tab.db ?? "";
}

/// Bar order: the tabs of a connection are contiguous, groups in the order
/// of `groupOrder` (§9.5). Stable: inside the group the order stays as it is.
function regroup(tabs: TabUi[], groupOrder: number[]): TabUi[] {
  const order = [...groupOrder];
  const by = new Map<number, TabUi[]>();
  for (const t of tabs) {
    const k = tabGroup(t);
    if (!by.has(k)) {
      by.set(k, []);
      if (!order.includes(k)) order.push(k);
    }
    by.get(k)!.push(t);
  }
  return order.flatMap((k) => by.get(k) ?? []);
}

/// Databases of the tabs of a profile's connection, in bar order.
export function groupDbs(root: ConnUi, tabs: TabUi[]): string[] {
  const switchDb = canSwitchDb(root.profile.dialect);
  return tabs.filter((t) => tabGroup(t) === root.profile.id).map((t) => tabDatabase(t, switchDb, root.currentDb));
}

/// Index in `tabs` for the first tab of database `db`.
function newBlockAt(s: Pick<Store, "connections" | "dbOrder">, tabs: TabUi[], tab: TabUi, db: string): number {
  const rootId = rootConnId(s.connections, tab.connId);
  const root = s.connections.find((c) => c.connId === rootId);
  if (!root) return tabs.length;
  const next = tabs.filter((t) => tabGroup(t) === tabGroup(tab))[slotOf(db, groupDbs(root, tabs), s.dbOrder[root.connId] ?? [])];
  return next ? tabs.indexOf(next) : tabs.length;
}

/// The databases of a profile's connection open without tabs, by slot.
export function markersOf(s: Pick<Store, "tabs" | "openDbs" | "dbOrder">, root: ConnUi): Map<number, string[]> {
  return emptyDbs(groupDbs(root, s.tabs), s.openDbs[root.connId] ?? [], s.dbOrder[root.connId] ?? []);
}

/// `openDbs` with `db` opened on the page of connection `rootId`.
function withOpenDb(s: Pick<Store, "openDbs">, rootId: number, db: string): Record<number, string[]> {
  const opened = s.openDbs[rootId] ?? [];
  return opened.includes(db) ? s.openDbs : { ...s.openDbs, [rootId]: [...opened, db] };
}

/// Bar with `tab` added (§9.5): inside its connection's group, in the block
/// of its database — an SQL tab after the block's last SQL tab or at its
/// start, a table after the block's last tab. A database without tabs
/// starts a block where its marker is, or at the end of the group. A tab of
/// the whole server goes before every database. No other open tab moves.
export function placeTab(
  s: Pick<Store, "connections" | "groupOrder" | "dbOrder">,
  tabs: TabUi[],
  tab: TabUi
): { tabs: TabUi[]; groupOrder: number[] } {
  const groupOrder = withGroup(s.groupOrder, tabGroup(tab));
  const conn = s.connections.find((c) => c.connId === tab.connId);
  const switchDb = canSwitchDb(conn?.profile.dialect);
  const db = tabDatabase(tab, switchDb, conn?.currentDb);
  const block = db
    ? tabs.flatMap((t, i) =>
        tabGroup(t) === tabGroup(tab) && tabDatabase(t, switchDb, conn?.currentDb) === db ? [i] : []
      )
    : [];
  const sql = block.filter((i) => tabs[i].kind === "sql");
  const first = tabs.findIndex((t) => tabGroup(t) === tabGroup(tab));
  const at =
    tab.kind === "sessions"
      ? Math.max(0, first)
      : block.length === 0
        ? newBlockAt(s, tabs, tab, db)
        : tab.kind === "sql"
          ? sql.length > 0
            ? sql[sql.length - 1] + 1
            : block[0]
          : block[block.length - 1] + 1;
  return { tabs: regroup([...tabs.slice(0, at), tab, ...tabs.slice(at)], groupOrder), groupOrder };
}

/// The group joins the end of the order when it appears (as a connection or
/// as a tab) and from there it no longer moves while it is in the bar.
function withGroup(order: number[], gid: number): number[] {
  return order.includes(gid) ? order : [...order, gid];
}

/// The groups still in the bar: an open connection or at least one tab. One
/// that left it goes to the end when it comes back, not to its old place.
function liveGroups(order: number[], connections: ConnUi[], tabs: TabUi[]): number[] {
  return order.filter(
    (gid) => profileConns(connections).some((c) => c.profile.id === gid) || tabs.some((t) => tabGroup(t) === gid)
  );
}

/// The tab looks at another table: title, query and execution state start
/// over; whoever navigates cares about it, so it is no longer a preview.
function resetTableView(t: TabUi, table: TableRef, query: TableQuery): TabUi {
  return {
    ...t,
    table,
    title: table.name,
    tableQuery: query,
    sub: "data",
    preview: false,
    execId: null,
    execState: "idle",
    running: false,
    statements: [],
    selected: 0,
    // Another table: the pending edits belonged to the previous one.
    pending: {},
    newRows: [],
    deleted: {},
    edit: null,
    structEdit: null,
  };
}

function touchMru(mru: string[], id: string): string[] {
  return [id, ...mru.filter((x) => x !== id)];
}

/// MRU entry of the page of a profile's connection, whatever it shows: tab
/// ids are numbers, no clash.
const pageMru = (rootId: number) => `page:${rootId}`;

/// Copies of a per-connection record: without some keys, or with one set
/// (`null` removes it).
function without<T>(record: Record<number, T>, gone: (key: number) => boolean): Record<number, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !gone(Number(k))));
}
function withEntry(record: Record<number, string>, key: number, value: string | null): Record<number, string> {
  return value === null ? without(record, (k) => k === key) : { ...record, [key]: value };
}

// invoke/channel race: events travel on a channel separate from the
// `invoke` response, so for instantaneous queries (e.g. immediate error)
// they can arrive BEFORE startExecution registers the execId on the tab.
// Without a buffer `finished` would be lost too and the tab would stay
// "running" forever — which on the shared lane blocks all the table tabs.
// Composite key connId:execId: exec_ids are per-session counters.
const pendingEvents = new Map<string, ExecEvent[]>();
const PENDING_CAP = 8;

/// The events that arrived before the execId was registered on the tab.
function replayQueued(s: Store, tabId: string, execId: number): void {
  const connId = s.tabs.find((t) => t.id === tabId)?.connId;
  if (connId === null || connId === undefined) return;
  const key = `${connId}:${execId}`;
  const queued = pendingEvents.get(key);
  pendingEvents.delete(key);
  queued?.forEach((ev) => s.handleEvent(connId, ev));
}

export const useStore = create<Store>((set, get) => ({
  connections: [],
  activeConnId: null,
  connectError: null,
  tabs: [],
  groupOrder: [],
  activeTabId: "",
  connPage: null,
  openedDb: {},
  enteredDb: {},
  openDbs: {},
  dbOrder: {},
  mru: [],
  nextTabId: 1,

  addConnection: (fresh) =>
    set((s) => {
      const conn: ConnUi = { ...fresh, manualCommit: fresh.profile.is_production, undone: 0 };
      // Another database of an open profile (§3.3): its detached tabs (after
      // a restart or a reconnection) come back on it; the current
      // connection stays the same.
      if (conn.parent !== null)
        return {
          connections: [...s.connections, conn],
          tabs: s.tabs.map((t) =>
            t.connId === null && t.profileId === conn.profile.id && t.db === conn.profile.database
              ? { ...t, connId: conn.connId }
              : t
          ),
        };
      const groupOrder =
        conn.profile.id !== null ? withGroup(s.groupOrder, conn.profile.id) : s.groupOrder;
      return {
        connections: [...s.connections, conn],
        activeConnId: conn.connId,
        connectError: null,
        groupOrder,
        // Reattached tabs may change group (pre-M3.5 migration).
        // On PG only the tabs of the profile's database: the others belong to
        // a connection of their own (§3.3).
        tabs: regroup(
          s.tabs.map((t) =>
            t.connId === null &&
            (t.profileId === conn.profile.id || t.profileId === null) &&
            (!conn.oneDbPerConn || t.db === null || t.db === profileDatabase(conn))
              ? { ...t, connId: conn.connId, profileId: conn.profile.id }
              : t
          ),
          groupOrder
        ),
      };
    }),

  removeConnection: (connId) =>
    set((s) => {
      // The connections to the profile's other databases close with it
      // (§3.3, the backend closes them too).
      const gone = connFamily(s.connections, connId);
      dropEffective(gone);
      const connections = s.connections.filter((c) => !gone.has(c.connId));
      const roots = profileConns(connections);
      const closed = s.connections.find((c) => c.connId === connId);
      const connPage = s.connPage !== null && gone.has(s.connPage) ? null : s.connPage;
      const front = s.tabs.find((t) => t.id === s.activeTabId)?.connId ?? null;
      return {
        connections,
        openedDb: without(s.openedDb, (id) => gone.has(id)),
        openDbs: without(s.openDbs, (id) => gone.has(id)),
        // Another database of a PG server closed on its own (dropped): the
        // page is not on it any more.
        enteredDb: without(
          s.enteredDb,
          (id) => gone.has(id) || (id === closed?.parent && s.enteredDb[id] === closed.profile.database)
        ),
        // A profile without tabs leaves the bar with its connection.
        groupOrder: liveGroups(s.groupOrder, connections, s.tabs),
        connPage,
        // The one of what is left in front, if it has one.
        activeConnId:
          s.activeConnId !== null && gone.has(s.activeConnId)
            ? (connPage ?? (front !== null && !gone.has(front) ? front : roots[roots.length - 1]?.connId ?? null))
            : s.activeConnId,
        // The old connection's data dies with it: statements zeroed, the
        // tab remains as a disconnected placeholder.
        tabs: s.tabs.map((t) =>
          t.connId !== null && gone.has(t.connId)
            ? {
                ...t,
                connId: null,
                execId: null,
                execState: "idle",
                running: false,
                stoppingSince: null,
                statements: [],
                selected: 0,
                pins: [],
                pinShown: null,
                refresh: null,
              }
            : t
        ),
      };
    }),

  setCurrentDb: (connId, db) =>
    set((s) => {
      const conn = s.connections.find((c) => c.connId === connId);
      if (conn && db !== null && conn.profile.id !== null && canSwitchDb(conn.profile.dialect)) {
        rememberDb(conn.profile.id, db);
      }
      return {
        connections: s.connections.map((c) => (c.connId === connId ? { ...c, currentDb: db } : c)),
      };
    }),

  setTabDb: (id, db) =>
    set((s) => {
      const tab = s.tabs.find((t) => t.id === id);
      if (!tab || tab.db === db) return {};
      const conn = s.connections.find((c) => c.connId === tab.connId);
      if (conn && db !== null && conn.profile.id !== null && canSwitchDb(conn.profile.dialect)) {
        rememberDb(conn.profile.id, db);
      }
      // An SQL tab joins its new database's block (§9.5): a database shows
      // up once in the bar, never split around a tab that left it.
      return placeTab(
        s,
        s.tabs.filter((t) => t.id !== id),
        { ...tab, db }
      );
    }),

  setManualCommit: (connId, on) =>
    set((s) => ({
      connections: s.connections.map((c) => (c.connId === connId ? { ...c, manualCommit: on } : c)),
    })),

  noteUndone: (connId) =>
    set((s) => ({
      connections: s.connections.map((c) => (c.connId === connId ? { ...c, undone: c.undone + 1 } : c)),
    })),

  setTxnState: (connId, st) =>
    set((s) => ({
      connections: s.connections.map((c) =>
        c.connId === connId
          ? {
              ...c,
              txn: st.open
                ? {
                    hasWrites: st.has_writes,
                    writes: st.writes,
                    openForMs: st.open_for_ms ?? 0,
                    idleForMs: st.idle_for_ms ?? 0,
                    idleRollbackMs: st.idle_rollback_ms,
                    fetchedAt: Date.now(),
                  }
                : null,
            }
          : c
      ),
    })),

  setConnectError: (err) => set({ connectError: err }),

  openConnPage: (connId) =>
    set((s) => {
      if (!s.connections.some((c) => c.connId === connId)) return {};
      const rootId = rootConnId(s.connections, connId) ?? connId;
      const page = pageConn(s, rootId);
      return { connPage: page, activeConnId: page, mru: touchMru(s.mru, pageMru(rootId)) };
    }),

  setOpenedDb: (connId, name) =>
    set((s) => {
      const conn = s.connections.find((c) => c.connId === connId);
      if (!conn) return {};
      // Remembered only for the profile's own database: the schemas of the
      // server's others do not exist there (§3.3).
      if (conn.profile.id !== null && conn.parent === null) rememberOpenedDb(conn.profile.id, name);
      return {
        openedDb: withEntry(s.openedDb, connId, name),
        // On PG this is a schema: the bar has the databases.
        ...(name !== null && !conn.oneDbPerConn ? { openDbs: withOpenDb(s, connId, name) } : {}),
      };
    }),

  setPageDb: (rootId, db) => {
    const s = get();
    const root = s.connections.find((c) => c.connId === rootId);
    if (!root?.oneDbPerConn) {
      s.setOpenedDb(rootId, db);
      return;
    }
    const enteredDb = withEntry(s.enteredDb, rootId, db);
    // The page in front follows: each database has its own connection.
    const front = s.connPage !== null && rootConnId(s.connections, s.connPage) === rootId;
    const page = pageConn({ connections: s.connections, enteredDb }, rootId);
    set({
      enteredDb,
      ...(db !== null ? { openDbs: withOpenDb(s, rootId, db) } : {}),
      ...(front ? { connPage: page, activeConnId: page } : {}),
    });
  },

  forgetDb: (rootId, db) => {
    const s = get();
    const root = s.connections.find((c) => c.connId === rootId);
    if (!root) return;
    set({ openDbs: { ...s.openDbs, [rootId]: (s.openDbs[rootId] ?? []).filter((d) => d !== db) } });
    if (pageDatabase(s, root) === db) s.setPageDb(rootId, null);
  },

  hydrate: (tabs, activeTabId, nextTabId) =>
    set({
      // At startup the group order is that of the saved tabs.
      groupOrder: tabs.reduce<number[]>((o, t) => withGroup(o, tabGroup(t)), []),
      tabs: regroup(tabs, []),
      activeTabId,
      nextTabId,
      mru: touchMru(tabs.map((t) => t.id), activeTabId),
    }),

  addTab: (tab) =>
    set((s) => {
      // The group keeps the place it has in `groupOrder`: a connection
      // without tabs does not jump to the front when it opens the first.
      const { tabs, groupOrder } = placeTab(s, s.tabs, tab);
      return {
        tabs,
        groupOrder,
        activeTabId: tab.id,
        connPage: null,
        mru: touchMru(s.mru, tab.id),
        // The "current" connection follows the active tab, the new one too:
        // "+" from a table opened from the tree is born on its connection.
        activeConnId: tab.connId ?? s.activeConnId,
        nextTabId: Math.max(s.nextTabId, Number(tab.id) + 1 || s.nextTabId),
      };
    }),

  activateTab: (id) =>
    set((s) => {
      const tab = s.tabs.find((t) => t.id === id);
      if (!tab) return {};
      return {
        activeTabId: id,
        connPage: null,
        mru: touchMru(s.mru, id),
        // The "current" connection follows the active tab (M3.5).
        activeConnId: tab.connId ?? s.activeConnId,
      };
    }),

  closeTab: (id) =>
    set((s) => {
      const tabs = s.tabs.filter((t) => t.id !== id);
      const mru = s.mru.filter((x) => x !== id);
      const groupOrder = liveGroups(s.groupOrder, s.connections, tabs);
      if (s.activeTabId !== id) return { tabs, mru, groupOrder };
      // MRU, not positional: back to where one was working (§9.5), the
      // connection page too when the tab was opened from there.
      const activeTabId = mru.find((x) => tabs.some((t) => t.id === x)) ?? tabs[0]?.id ?? "";
      const back = mru.find((x) => x === activeTabId || s.connections.some((c) => x === pageMru(c.connId)));
      const page = s.connPage === null ? s.connections.find((c) => back === pageMru(c.connId)) : undefined;
      if (!page) {
        // The current connection follows the tab that comes to the front.
        const front = s.connPage === null ? tabs.find((t) => t.id === activeTabId)?.connId : null;
        return { tabs, mru, groupOrder, activeTabId, activeConnId: front ?? s.activeConnId };
      }
      const connPage = pageConn(s, page.connId);
      return { tabs, mru, groupOrder, activeTabId, connPage, activeConnId: connPage };
    }),

  makePermanent: (id) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id && t.preview ? { ...t, preview: false } : t)),
    })),

  retitleTab: (id, title) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)) })),

  setPending: (id, pending) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, pending } : t)) })),

  setNewRows: (id, newRows) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, newRows } : t)) })),

  setDeleted: (id, deleted) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, deleted } : t)) })),

  setEdit: (id, edit) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, edit } : t)) })),

  setStructEdit: (id, structEdit) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, structEdit } : t)) })),

  setProgramEdit: (id, programEdit) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, programEdit } : t)) })),

  setProgram: (id, program) => set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, program } : t)) })),

  clearStatements: (id) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, statements: [], execId: null, execState: "idle" } : t)),
    })),

  setFile: (id, file) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, file } : t)) })),

  setParams: (id, params) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, params } : t)) })),

  setStatementSource: (tabId, resultId, source) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== tabId
          ? t
          : { ...t, statements: t.statements.map((st) => (st.resultId === resultId ? { ...st, source } : st)) }
      ),
    })),

  setStatementRows: (tabId, resultId, rows) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== tabId
          ? t
          : { ...t, statements: t.statements.map((st) => (st.resultId === resultId ? { ...st, rows } : st)) }
      ),
    })),

  setSub: (id, sub) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, sub } : t)) })),

  setTableQuery: (id, query) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, tableQuery: query } : t)),
    })),

  resolveDefaultSort: (id, order) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id && t.applyDefaultSort
          ? {
              ...t,
              applyDefaultSort: false,
              tableQuery:
                order && order.length > 0 && t.tableQuery.order_by.length === 0
                  ? { ...t.tableQuery, order_by: order }
                  : t.tableQuery,
            }
          : t
      ),
    })),

  tableRenamed: (connId, from, to) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.kind === "table" && t.connId === connId && t.table?.schema === from.schema && t.table.name === from.name
          ? { ...t, table: to, title: to.name }
          : t.connId === connId && t.program?.schema === from.schema && t.program.table === from.name
            ? { ...t, program: { ...t.program, schema: to.schema, table: to.name } }
            : t
      ),
    })),

  navigateTable: (id, table, query) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id && t.kind === "table" && t.table
          ? {
              ...resetTableView(t, table, query),
              // Another table: its default sort, if any.
              applyDefaultSort: true,
              navBack: [...t.navBack, { table: t.table, query: t.tableQuery }],
              navFwd: [],
            }
          : t
      ),
    })),

  navStep: (id, dir) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== id || t.kind !== "table" || !t.table) return t;
        const from = dir < 0 ? t.navBack : t.navFwd;
        const to = from[from.length - 1];
        if (!to) return t;
        const here = { table: t.table, query: t.tableQuery };
        return {
          ...resetTableView(t, to.table, to.query),
          // Back/forward: the stop already has its query, no default.
          applyDefaultSort: false,
          navBack: dir < 0 ? t.navBack.slice(0, -1) : [...t.navBack, here],
          navFwd: dir < 0 ? [...t.navFwd, here] : t.navFwd.slice(0, -1),
        };
      }),
    })),

  moveTab: (id, target, side) =>
    set((s) => {
      const from = s.tabs.find((t) => t.id === id);
      const to = s.tabs.find((t) => t.id === target);
      if (!from || !to || from === to || tabGroup(from) !== tabGroup(to)) return {};
      const tabs = s.tabs.filter((t) => t.id !== id);
      const at = tabs.findIndex((t) => t.id === target) + (side === "after" ? 1 : 0);
      tabs.splice(at, 0, from);
      const moved = regroup(tabs, s.groupOrder);
      const root = profileConns(s.connections).find((c) => c.profile.id === tabGroup(from));
      if (!root) return { tabs: moved };
      // Only the dragged tab moves: the markers without tabs stay where they
      // are, not after the database that preceded them.
      const dbs = groupDbs(root, s.tabs);
      const own = s.tabs.filter((t) => tabGroup(t) === root.profile.id).map((t, i) => ({ id: t.id, db: dbs[i] }));
      const bar = withMarkers(own, markersOf(s, root), (db) => ({ id: "", db })).filter((x) => x.id !== id);
      bar.splice(bar.findIndex((x) => x.id === target) + (side === "after" ? 1 : 0), 0, own.find((x) => x.id === id)!);
      return { tabs: moved, dbOrder: { ...s.dbOrder, [root.connId]: distinctDbs(bar.map((x) => x.db)) } };
    }),
  setPinned: (id, pinned) =>
    set((s) => ({
      // A pinned tab is no longer a preview: there is the intent to keep it.
      tabs: s.tabs.map((t) =>
        t.id === id ? { ...t, pinned, preview: pinned ? false : t.preview } : t
      ),
    })),

  tableMoreStart: (tabId, resultId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, more: { resultId, loading: true, done: false, error: null } } : t
      ),
    })),

  tableMoreEnd: (tabId, resultId, out, error) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || t.more?.resultId !== resultId) return t;
        const st = t.statements[0];
        if (!st || st.resultId !== resultId) return { ...t, more: null };
        return {
          ...t,
          more: { resultId, loading: false, done: out !== null && !out.more, error },
          statements: out
            ? [{ ...st, rows: out.rows, layoutBytes: st.layoutBytes + out.layout_bytes }]
            : t.statements,
        };
      }),
    })),

  startExecution: (tabId, execId, _lane = "sticky", sql = "", base = 0, spans = [], explain = null) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              execId,
              execState: "running",
              running: true,
              startedAt: Date.now(),
              stoppingSince: null,
              // The pinned results of the previous run are kept (§9.5.7).
              pins: [...t.pins, ...t.statements.flatMap((_, i) => keptPin(t, i))],
              pinShown: null,
              statements: [],
              selected: 0,
              execSql: sql,
              execDb: s.connections.find((c) => c.connId === t.connId)?.currentDb ?? null,
              execExplain: explain,
              execBase: base,
              execSpans: spans,
              refresh: null,
            }
          : t
      ),
    }));
    replayQueued(get(), tabId, execId);
  },

  startRefresh: (tabId, execId, index, stale) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              execId,
              execState: "running",
              running: true,
              startedAt: Date.now(),
              stoppingSince: null,
              refresh: { index, stale, next: { ...emptyStatement(index), charOffset: t.statements[index].charOffset } },
            }
          : t
      ),
    }));
    replayQueued(get(), tabId, execId);
  },

  markStopping: (connId, execId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.connId === connId && t.execId === execId && t.running
          ? {
              ...t,
              stoppingSince: t.stoppingSince ?? Date.now(),
              statements: t.statements.map((st) =>
                isPaused(st) ? { ...st, budgetPaused: false, errorPaused: false } : st
              ),
            }
          : t
      ),
    })),

  select: (tabId, i) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, selected: i, pinShown: null } : t)),
    })),

  togglePin: (tabId, i) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.statements[i]?.resultId != null
          ? { ...t, statements: t.statements.map((st, j) => (j === i ? { ...st, pinned: !st.pinned } : st)) }
          : t
      ),
    })),

  showPin: (tabId, id) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId && t.pins.some((p) => p.id === id) ? { ...t, pinShown: id } : t)),
    })),

  unpin: (tabId, id) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const pin = tab?.pins.find((p) => p.id === id);
    if (!tab || !pin) return;
    if (tab.connId !== null && pin.st.resultId !== null) {
      void ipc.releaseResult(tab.connId, pin.st.resultId);
      dropCache(tab.connId, pin.st.resultId);
    }
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, pins: t.pins.filter((p) => p.id !== id), pinShown: t.pinShown === id ? null : t.pinShown } : t
      ),
    }));
  },

  handleEvent: (connId, sent) => {
    // §9.3: events of past executions or of closed tabs are ignored — but
    // those of an execution not yet registered must be queued (see
    // pendingEvents): they might belong to an execId whose invoke has not
    // resolved yet.
    const tab = get().tabs.find((t) => t.connId === connId && t.execId === sent.exec_id);
    if (!tab) {
      const key = `${connId}:${sent.exec_id}`;
      const q = pendingEvents.get(key) ?? [];
      q.push(sent);
      pendingEvents.set(key, q);
      // The execIds of already closed tabs will never be replayed: the cap
      // throws away the oldest and keeps the map small.
      while (pendingEvents.size > PENDING_CAP) {
        const oldest = pendingEvents.keys().next().value;
        if (oldest === undefined) break;
        pendingEvents.delete(oldest);
      }
      return;
    }
    const tabId = tab.id;
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return {};
      const t = { ...s.tabs[idx] };
      const statements = [...t.statements];
      t.statements = statements;
      const refresh = t.refresh;
      const ev = refresh ? eventAt(sent, refresh.index, statements[refresh.index]?.charOffset ?? 0) : sent;
      const drop = (st: StatementUi): void => {
        if (st.resultId === null) return;
        void ipc.releaseResult(connId, st.resultId);
        dropCache(connId, st.resultId);
      };
      const at = (i: number): StatementUi => {
        if (t.refresh?.next) {
          const next = { ...t.refresh.next };
          t.refresh = { ...t.refresh, next };
          return next;
        }
        while (statements.length <= i) statements.push(emptyStatement(statements.length));
        statements[i] = { ...statements[i] };
        return statements[i];
      };
      const byResult = (rid: number): StatementUi | undefined => {
        if (t.refresh?.next?.resultId === rid) return at(t.refresh.index);
        const i = statements.findIndex((st) => st.resultId === rid);
        return i >= 0 ? at(i) : undefined;
      };

      /// The refreshed statement takes the place of the one on screen.
      const swapIn = (): void => {
        if (!t.refresh?.next) return;
        const { index, next } = t.refresh;
        const old = statements[index];
        if (old.pinned) t.pins = [...t.pins, ...keptPin(t, index)];
        else drop(old);
        statements[index] = next;
        t.refresh = { ...t.refresh, next: null };
      };

      const patch: Partial<Store> = {};
      switch (ev.type) {
        case "started": {
          if (refresh) break;
          ev.char_offsets.forEach((offset, i) => {
            at(i).charOffset = offset;
          });
          break;
        }
        case "statement_started": {
          // Retry (§6.4): the same statement again, from a clean state.
          const prev = refresh ? undefined : statements[ev.index];
          if (prev?.outcome) {
            drop(prev);
            statements[ev.index] = { ...emptyStatement(ev.index), charOffset: prev.charOffset };
          }
          statements.forEach((x, i) => {
            if (x.errorPaused) at(i).errorPaused = false;
          });
          const st = at(ev.index);
          st.running = true;
          st.startedAt = Date.now();
          t.selected = ev.index;
          break;
        }
        case "plan": {
          at(ev.index).plan = ev.plan;
          break;
        }
        case "error_paused": {
          at(ev.index).errorPaused = !t.stoppingSince;
          t.selected = ev.index;
          break;
        }
        case "schema": {
          const st = at(ev.index);
          st.resultId = ev.result_id;
          st.columns = ev.columns;
          st.streaming = true;
          st.source = undefined;
          break;
        }
        case "rows": {
          const st = byResult(ev.result_id);
          if (st) {
            st.rows = ev.rows;
            st.layoutBytes = ev.layout_bytes;
            // New rows = the fetch restarted ("Continue"): banner gone.
            st.budgetPaused = false;
            if (ev.rows > 0) swapIn();
          }
          break;
        }
        case "budget_paused": {
          const st = byResult(ev.result_id);
          if (st) {
            st.rows = ev.rows;
            st.layoutBytes = ev.layout_bytes;
            // A pause that crossed the Stop: the execution is ending.
            st.budgetPaused = !t.stoppingSince;
            st.budgetByRows = ev.by_rows;
            swapIn();
          }
          break;
        }
        case "exported": {
          const st = at(ev.index);
          st.exporting = true;
          st.rows = ev.rows;
          break;
        }
        case "notice": {
          at(ev.index).notices.push(ev.notice);
          break;
        }
        case "statement_finished": {
          const st = at(ev.index);
          st.running = false;
          st.streaming = false;
          st.exporting = false;
          st.budgetPaused = false;
          st.outcome = ev.outcome;
          st.elapsedMs = ev.elapsed_ms;
          if (ev.outcome.kind === "row_set") st.rows = ev.outcome.rows;
          if (ev.outcome.kind === "cancelled") st.rows = ev.outcome.rows;
          if (ev.outcome.kind === "exported") st.rows = ev.outcome.rows;
          if (ev.outcome.kind === "failed") t.selected = ev.index;
          // A cancel before the statement is sent makes it "skipped".
          if (!["cancelled", "skipped"].includes(ev.outcome.kind) || t.refresh?.stale) swapIn();
          break;
        }
        case "finished": {
          t.running = false;
          t.stoppingSince = null;
          t.execState = ev.state;
          // A refresh cancelled before its first row: the old rows stay.
          if (t.refresh?.stale) swapIn();
          else if (t.refresh?.next) drop(t.refresh.next);
          t.refresh = null;
          // Execution dropped by Reconnect or Disconnect (§7.2): its open
          // statement got no `statement_finished`. Its rows stay, cancelled.
          t.statements.forEach((st, i) => {
            if (st.errorPaused) at(i).errorPaused = false;
            if (!st.running && !st.streaming && !st.budgetPaused) return;
            const open = at(i);
            open.running = false;
            open.streaming = false;
            open.exporting = false;
            open.budgetPaused = false;
            open.outcome ??= { kind: "cancelled", result_id: open.resultId, rows: open.rows };
          });
          break;
        }
      }
      const tabs = [...s.tabs];
      tabs[idx] = t;
      return { ...patch, tabs };
    });
    // §9.7: at the end of an execution on the sticky (SQL tab) the
    // transaction state may have changed — asked of the backend, never polled.
    if (sent.type === "finished" && tab.kind === "sql") {
      void ipc
        .txnState(connId)
        .then((st) => get().setTxnState(connId, st))
        .catch(() => {});
      // On MySQL a `USE` in the text changes the sticky's database: it is
      // re-read and becomes the database of the tab that executed (and of
      // the connection, for new tabs). Not after a refresh (§9.5.9): it goes
      // back to the database of the result, the tab stays on its own.
      const conn = get().connections.find((c) => c.connId === connId);
      if (canSwitchDb(conn?.profile.dialect)) {
        void ipc
          .currentDatabase(connId)
          .then((db) => {
            get().setCurrentDb(connId, db);
            if (!tab.refresh) get().setTabDb(tab.id, db);
          })
          .catch(() => {});
      }
    }
  },
}));

// `dbOrder` follows every change of the tabs and of the open databases: a
// database that loses its last tab still knows what it stood next to.
useStore.subscribe((s, prev) => {
  if (s.tabs === prev.tabs && s.openDbs === prev.openDbs && s.connections === prev.connections) return;
  const dbOrder = Object.fromEntries(
    profileConns(s.connections).map((c) => [
      c.connId,
      barOrder(groupDbs(c, s.tabs), s.openDbs[c.connId] ?? [], s.dbOrder[c.connId] ?? []),
    ])
  );
  if (JSON.stringify(dbOrder) !== JSON.stringify(s.dbOrder)) useStore.setState({ dbOrder });
});

/// Last database used per profile (MySQL): on reconnection one restarts
/// from there instead of from "no database". Local preference, like the theme.
const LAST_DB_KEY = "alamo.lastDb";

function lastDbMap(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LAST_DB_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function lastDb(profileId: number): string | null {
  const v = lastDbMap()[String(profileId)];
  return typeof v === "string" && v !== "" ? v : null;
}

function rememberDb(profileId: number, db: string): void {
  try {
    const m = lastDbMap();
    if (m[String(profileId)] === db) return;
    m[String(profileId)] = db;
    localStorage.setItem(LAST_DB_KEY, JSON.stringify(m));
  } catch {
    // Storage unavailable: only the memory is lost.
  }
}

/// Convenience selectors.
export function activeTab(s: { tabs: TabUi[]; activeTabId: string }): TabUi | undefined {
  return s.tabs.find((t) => t.id === s.activeTabId);
}

export function connById(
  s: { connections: ConnUi[] },
  connId: number | null | undefined
): ConnUi | undefined {
  return connId === null || connId === undefined
    ? undefined
    : s.connections.find((c) => c.connId === connId);
}

/// SQL tab occupying the sticky of a connection, if any (§3: one editor
/// execution at a time PER connection).
export function stickyRunningTab(s: { tabs: TabUi[] }, connId: number): TabUi | undefined {
  return s.tabs.find((t) => t.connId === connId && t.kind === "sql" && t.running);
}

/// Table tab occupying the shared lane of a connection, if any (§3.1: one
/// table load at a time per connection).
export function sharedBusyTab(s: { tabs: TabUi[] }, connId: number): TabUi | undefined {
  return s.tabs.find(
    (t) => t.connId === connId && t.kind === "table" && (t.running || t.more?.loading === true)
  );
}

/// The table tab may have more rows beyond those loaded: first page full
/// and no short page seen so far. The total is unknown (§5.2: no automatic
/// COUNT) — in the status bar it is "N+".
export function tableMayHaveMore(tab: TabUi): boolean {
  const st = tab.statements[0];
  if (tab.kind !== "table" || !st || st.resultId === null) return false;
  if (st.outcome?.kind !== "row_set" || st.outcome.state !== "complete") return false;
  // A first page shorter than the page size (a setting, §16, the
  // connection's own) is the whole table.
  if (st.rows < executionFor(tab.connId).table_page_rows) return false;
  return !(tab.more?.resultId === st.resultId && tab.more.done);
}
