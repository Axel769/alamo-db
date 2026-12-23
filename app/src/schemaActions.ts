// Structure changes started from the tree (§9.5.8): tables, schemas and
// databases. Each one goes through `DdlDialog` (the SQL, then the run) and
// then says what changed to the catalog cache and to the open tabs.
import type { QueryClient } from "@tanstack/react-query";
import { openDdl } from "./DdlDialog";
import { locale, t } from "./i18n";
import { asErrorOut } from "./errors";
import { ipc, ProgramRef, ProgramSource } from "./ipc";
import { engineOf } from "./engines";
import { programDrafts, programKey, programSourceKey, shownCode } from "./programs";
import { setting } from "./settings";
import { useFileNote } from "./sqlFiles";
import { guardUnsaved } from "./pending";
import { invalidatePrograms, invalidateSchemas, invalidateTable } from "./schemaCache";
import { closeLoss, closeTab, disconnectConn, newSqlTab, persistWorkspace, runActiveTab, releaseTabResults } from "./tabs";
import { connById, openConnFor, useStore } from "./store";

const tableTabs = (connId: number, schema: string, name: string) =>
  useStore
    .getState()
    .tabs.filter((x) => x.kind === "table" && x.connId === connId && x.table?.schema === schema && x.table.name === name);

export function renameTable(qc: QueryClient, connId: number, schema: string, name: string): void {
  openDdl({
    connId,
    title: t("Rename table {name}", { name }),
    fields: [{ key: "name", label: t("New name"), initial: name }],
    build: (v) => ({ kind: "rename_table", schema, from: name, to: v.name }),
    onDone: (r, v) => {
      invalidateTable(qc, connId, schema, name);
      if (r.error) return;
      invalidateTable(qc, connId, schema, v.name);
      useStore.getState().tableRenamed(connId, { schema, name }, { schema, name: v.name });
    },
  });
}

/// What goes with a table, said before it goes: its estimated rows and
/// the foreign keys of other tables that point to it.
async function tableStakes(qc: QueryClient, connId: number, schema: string, name: string, rows: number | null, fks: boolean) {
  const parts: string[] = [];
  if (rows !== null && rows > 0) parts.push(t("About {n} rows.", { n: rows.toLocaleString(locale()) }));
  if (fks) {
    try {
      const all = await qc.fetchQuery({
        queryKey: ["fks", connId, schema, name],
        queryFn: () => ipc.schemaForeignKeys(connId, schema, name),
        staleTime: Infinity,
      });
      const n = all.filter(
        (f) => f.ref_schema === schema && f.ref_table === name && !(f.schema === schema && f.table === name)
      ).length;
      if (n > 0) parts.push(n === 1 ? t("1 foreign key points to it.") : t("{n} foreign keys point to it.", { n }));
    } catch {
      // Not known: the server says it if they stop the drop.
    }
  }
  parts.push(t("It cannot be undone."));
  return parts.join(" ");
}

export async function truncateTable(qc: QueryClient, connId: number, schema: string, name: string, rows: number | null): Promise<void> {
  openDdl({
    connId,
    title: t("Empty table {name}?", { name }),
    detail: await tableStakes(qc, connId, schema, name, rows, false),
    runLabel: t("Empty table"),
    confirmName: name,
    build: () => ({ kind: "truncate_table", schema, name }),
    onDone: (r) => {
      invalidateTable(qc, connId, schema, name);
      if (r.error) return;
      // The rows on screen are gone: the open tabs load again.
      const s = useStore.getState();
      for (const tab of tableTabs(connId, schema, name)) {
        if (tab.running) continue;
        releaseTabResults(tab);
        s.clearStatements(tab.id);
      }
    },
  });
}

export async function dropTable(qc: QueryClient, connId: number, schema: string, name: string, rows: number | null): Promise<void> {
  openDdl({
    connId,
    title: t("Drop table {name}?", { name }),
    detail: await tableStakes(qc, connId, schema, name, rows, true),
    runLabel: t("Drop table"),
    confirmName: name,
    cascade: true,
    build: (_, cascade) => ({ kind: "drop_table", schema, name, cascade }),
    onDone: (r) => {
      invalidateTable(qc, connId, schema, name);
      if (r.error) return;
      // Its tabs show a table that is gone, edits included.
      for (const tab of tableTabs(connId, schema, name)) closeTab(tab.id);
    },
  });
}

/// MySQL/MariaDB: a database is a schema of the tree. The character set
/// and collation are left to the server when empty.
export function createDatabase(qc: QueryClient, connId: number, withCollation: boolean, onPgServer: boolean): void {
  openDdl({
    connId,
    title: t("New database"),
    fields: [
      { key: "name", label: t("Name") },
      {
        key: "charset",
        label: withCollation ? t("Character set") : t("Encoding"),
        placeholder: t("server default"),
      },
      ...(withCollation ? [{ key: "collation", label: t("Collation"), placeholder: t("server default") }] : []),
    ],
    build: (v) => ({
      kind: "create_database",
      name: v.name,
      charset: v.charset?.trim() || null,
      collation: v.collation?.trim() || null,
    }),
    onDone: (r) => {
      if (r.error) return;
      if (onPgServer) void qc.invalidateQueries({ queryKey: ["databases", connId] });
      else invalidateSchemas(qc, connId);
    },
  });
}

/// A database (MySQL) or schema (PG) is gone: the connection page goes back
/// to the list if it was on it.
function schemaDropped(qc: QueryClient, connId: number, name: string): void {
  const s = useStore.getState();
  if (s.openedDb[connId] === name) s.setOpenedDb(connId, null);
  // PG: `name` is a schema, the bar has databases.
  if (!s.connections.find((c) => c.connId === connId)?.oneDbPerConn) s.forgetDb(connId, name);
  invalidateSchemas(qc, connId);
}

/// MySQL/MariaDB: the database is a schema node of the connection.
export function dropDatabase(qc: QueryClient, connId: number, name: string): void {
  openDdl({
    connId,
    title: t("Drop database {name}?", { name }),
    detail: t("Every table in it goes, with its data. It cannot be undone."),
    runLabel: t("Drop database"),
    confirmName: name,
    build: () => ({ kind: "drop_database", name }),
    onDone: (r) => {
      if (!r.error) schemaDropped(qc, connId, name);
    },
  });
}

/// PostgreSQL: a database other than the profile's, dropped from the
/// profile's connection. Alamo's own connection to it closes first: the
/// server refuses to drop a database someone is connected to.
export function dropPgDatabase(qc: QueryClient, rootId: number, name: string): void {
  openDdl({
    connId: rootId,
    title: t("Drop database {name}?", { name }),
    detail: t("Every table in it goes, with its data. It cannot be undone."),
    runLabel: t("Drop database"),
    confirmName: name,
    beforeRun: async () => {
      const s = useStore.getState();
      const child = openConnFor(s.connections, rootId, name);
      if (child === undefined) return null;
      if (closeLoss(s, child) !== null) {
        return t("Database {name} has uncommitted writes or a running query: finish them first.", { name });
      }
      const tabs = s.tabs.filter((x) => x.connId === child).map((x) => x.id);
      if (!(await guardUnsaved(tabs))) return t("Cancelled: the changes on {name} are still open.", { name });
      await disconnectConn(child);
      qc.removeQueries({ predicate: (q) => q.queryKey[1] === child });
      return null;
    },
    build: () => ({ kind: "drop_database", name }),
    onDone: (r) => {
      if (r.error) return;
      useStore.getState().forgetDb(rootId, name);
      void qc.invalidateQueries({ queryKey: ["databases", rootId] });
    },
  });
}

export function createSchema(qc: QueryClient, connId: number): void {
  openDdl({
    connId,
    title: t("New schema"),
    fields: [{ key: "name", label: t("Name") }],
    build: (v) => ({ kind: "create_schema", name: v.name }),
    onDone: (r) => {
      if (!r.error) invalidateSchemas(qc, connId);
    },
  });
}

export function dropSchema(qc: QueryClient, connId: number, name: string): void {
  openDdl({
    connId,
    title: t("Drop schema {name}?", { name }),
    detail: t("Every table in it goes, with its data. It cannot be undone."),
    runLabel: t("Drop schema"),
    confirmName: name,
    cascade: true,
    build: (_, cascade) => ({ kind: "drop_schema", name, cascade }),
    onDone: (r) => {
      if (!r.error) schemaDropped(qc, connId, name);
    },
  });
}

/// "New procedure" and its kin: the script to complete, in an SQL tab. It
/// runs from there like any other, so nothing is created before Run.
export async function newProgram(connId: number, kind: ProgramRef["kind"], schema: string, table: string | null = null): Promise<void> {
  try {
    scriptTab(connId, schema, await ipc.newProgramSql(connId, kind, schema, table));
  } catch (e) {
    useFileNote.setState({ note: { error: asErrorOut(e) } });
  }
}

/// An SQL tab with `sql`, on that connection and database.
function scriptTab(connId: number, schema: string, sql: string, title?: string): void {
  useStore.setState({ activeConnId: connId });
  newSqlTab(sql, false, title, schema);
}

/// "Run…" on a procedure or function: its call in an SQL tab. With values to
/// give it starts at once, since the dialog that asks for them comes first;
/// without any it waits for Run: a click on a menu must not run a procedure.
export async function runProgram(connId: number, program: ProgramRef): Promise<void> {
  const ask = setting("editor.query_parameters") !== "off";
  try {
    const sql = await ipc.programCallSql(connId, program, ask);
    const values = ask ? await ipc.sqlParams(connId, sql, false) : [];
    scriptTab(connId, program.schema, sql, program.name);
    if (values.length > 0) runActiveTab("all");
  } catch (e) {
    useFileNote.setState({ note: { error: asErrorOut(e) } });
  }
}

const dialectOf = (connId: number) => connById(useStore.getState(), connId)?.profile.dialect ?? "";

/// Saves the changed code of a program tab: the SQL first, then the run. The
/// draft ends only when the server has the new code.
export function saveProgram(qc: QueryClient, tabId: string, code: string): void {
  const tab = useStore.getState().tabs.find((x) => x.id === tabId);
  const program = tab?.program;
  const before = tab?.programEdit?.before;
  if (!tab || !program || !before || tab.connId === null) return;
  const connId = tab.connId;
  const keepsAll = !!engineOf(dialectOf(connId))?.replace_keeps_all;
  let known: string[] = [];
  openDdl({
    connId,
    title: t("Save {name}", { name: program.name }),
    runLabel: t("Save"),
    warning: (sql) => {
      if (keepsAll) return undefined;
      if (program.kind === "trigger")
        return t("If the table has other triggers for the same moment, this one will run after them.");
      // With `OR REPLACE` the only one dropped is the copy it was tried on.
      const replaced = sql.some((s) => s.startsWith("CREATE OR REPLACE "));
      return !replaced && sql.some((s) => s.startsWith("DROP "))
        ? t("It is dropped and created again: the permissions given on it alone are lost.")
        : undefined;
    },
    recovery: t("The code in use is not touched if the new one has an error."),
    beforeRun: async () => {
      known = await overloads(connId, program);
      return null;
    },
    build: () => ({ kind: "replace_program", program, before, code }),
    onDone: (r) => {
      if (r.error) {
        if (!r.rolled_back) invalidatePrograms(qc, connId);
        return;
      }
      void endDraft(qc, tabId, connId, program, code, known).finally(() => invalidatePrograms(qc, connId));
    },
  });
}

/// The server has `code`: the draft of the tab ends, unless something was
/// typed since.
async function endDraft(
  qc: QueryClient,
  tabId: string,
  connId: number,
  program: ProgramRef,
  code: string,
  known: string[]
): Promise<void> {
  let now = program;
  let source: ProgramSource | null = null;
  try {
    // PG: other arguments make it another function, the one that was not
    // there before.
    const added = (await overloads(connId, program)).filter((a) => !known.includes(a));
    if (added.length === 1) now = { ...program, arguments: added[0] };
    // The new code first, then the end of the draft: the editor would go
    // back to the old one for a moment.
    source = await qc.fetchQuery({
      queryKey: programSourceKey(connId, now),
      queryFn: () => ipc.programSource(connId, now),
      staleTime: 0,
    });
  } catch {
    // Saved but not readable (another DEFINER, a lost connection): the tab
    // reads it again and says why.
  }
  const s = useStore.getState();
  const draft = programDrafts.get(tabId)?.doc.toString();
  const typed = draft !== undefined && draft !== shownCode(code);
  s.setProgram(tabId, now);
  if (!typed) s.setProgramEdit(tabId, null);
  else if (source) s.setProgramEdit(tabId, { before: source });
  persistWorkspace();
}

/// The arguments of the programs with this name (PG overloads).
async function overloads(connId: number, p: ProgramRef): Promise<string[]> {
  if (p.arguments === null) return [];
  const all = await ipc.schemaPrograms(connId, p.schema);
  return all.filter((x) => x.kind === p.kind && x.name === p.name).map((x) => x.arguments ?? "");
}

export function dropProgram(qc: QueryClient, connId: number, program: ProgramRef): void {
  openDdl({
    connId,
    title: t("Drop {name}?", { name: program.name }),
    detail: t("Its code goes with it: copy it first if you may need it again. It cannot be undone."),
    runLabel: t("Drop"),
    confirmName: program.name,
    cascade: true,
    build: (_, cascade) => ({ kind: "drop_program", program, cascade }),
    onDone: (r) => {
      invalidatePrograms(qc, connId);
      if (r.error) return;
      const key = programKey(program);
      for (const tab of useStore.getState().tabs)
        if (tab.connId === connId && tab.program && programKey(tab.program) === key) closeTab(tab.id);
    },
  });
}
