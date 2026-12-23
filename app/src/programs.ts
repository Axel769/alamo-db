// Stored programs and triggers as the UI names them: their identity, their
// title and what is read of them.
import { ProgramOut, ProgramRef } from "./ipc";

export const programRef = ({ schema, name, kind, arguments: args }: ProgramOut): ProgramRef => ({
  schema,
  name,
  kind,
  arguments: args,
  table: null,
});

export const triggerRef = (schema: string, table: string, name: string): ProgramRef => ({
  schema,
  name,
  kind: "trigger",
  arguments: null,
  table,
});

/// What tells a program apart on its server.
export const programKey = (p: ProgramRef): string => JSON.stringify([p.schema, p.kind, p.name, p.arguments, p.table]);

export const programTitle = (p: ProgramRef): string =>
  `${p.schema}.${p.name}` + (p.arguments === null ? "" : `(${p.arguments})`);

export const programSourceKey = (connId: number | null, p: ProgramRef) => ["program-source", connId, programKey(p)];
