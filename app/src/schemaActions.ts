// Structure changes started from the tree (§9.5.8): tables, schemas and
// databases. Each one goes through `DdlDialog` (the SQL, then the run) and
// then says what changed to the catalog cache and to the open tabs.
import type { QueryClient } from "@tanstack/react-query";
import { openDdl } from "./DdlDialog";
import { locale, t } from "./i18n";
import { ipc } from "./ipc";
import { guardUnsaved } from "./pending";
import { invalidateSchemas, invalidateTable } from "./schemaCache";
import { closeLoss, closeTab, disconnectConn, releaseTabResults } from "./tabs";
import { openConnFor, useStore } from "./store";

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
