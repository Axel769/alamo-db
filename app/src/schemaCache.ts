// The catalog cache after a structure change made from the app (§9.5.8):
// the tree, the connection page and the table tabs read it from TanStack
// Query with infinite staleTime, so whoever changes it says so.
import type { QueryClient } from "@tanstack/react-query";

/// A table was created, changed, renamed or dropped: the lists of the
/// schema, what the table tabs show of it and the autocomplete. Foreign keys
/// of every table: another table may point to this one.
export function invalidateTable(qc: QueryClient, connId: number, schema: string, table: string): void {
  const keys: unknown[][] = [
    ["relations", connId, schema],
    ["relations-all", connId],
    ["schemaStats", connId],
    ["autocomplete", connId],
    ["fks", connId],
  ];
  for (const k of ["columns", "ddl", "structure", "triggers"]) keys.push([k, connId, schema, table]);
  for (const queryKey of keys) void qc.invalidateQueries({ queryKey });
}

/// Stored programs or triggers changed: their lists and the code on screen.
export function invalidatePrograms(qc: QueryClient, connId: number): void {
  for (const k of ["programs", "programs-all", "triggers", "program-source"]) void qc.invalidateQueries({ queryKey: [k, connId] });
}

/// A schema (on MySQL/MariaDB a database) was created or dropped: the
/// connection's list of them and what is searched across them.
export function invalidateSchemas(qc: QueryClient, connId: number): void {
  for (const queryKey of [
    ["schemas", connId],
    ["relations-all", connId],
    ["programs-all", connId],
    ["schemaStats", connId],
    ["autocomplete", connId],
  ])
    void qc.invalidateQueries({ queryKey });
}
