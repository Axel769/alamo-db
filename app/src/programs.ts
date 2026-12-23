// Stored programs and triggers as the UI names them: their identity, their
// title and what is read of them.
import type { EditorState } from "@codemirror/state";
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

/// Changed code by tab id, outside React (§9.2): text, cursor and undo
/// survive the switch to another tab.
export const programDrafts = new Map<string, EditorState>();

/// The code as the editor holds it: written on Windows it would differ from
/// its own text on screen.
export const shownCode = (code: string): string => code.replace(/\r\n?/g, "\n");

/// And back, with the line ends the program had.
export const writtenCode = (text: string, before: string): string =>
  before.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;

/// What tells a program apart on its server.
export const programKey = (p: ProgramRef): string => JSON.stringify([p.schema, p.kind, p.name, p.arguments, p.table]);

export const programTitle = (p: ProgramRef): string =>
  `${p.schema}.${p.name}` + (p.arguments === null ? "" : `(${p.arguments})`);

export const programSourceKey = (connId: number | null, p: ProgramRef) => ["program-source", connId, programKey(p)];
