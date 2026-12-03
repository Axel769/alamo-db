// Query parameters (§9.5.4): before a run, the values of `:name`,
// `${name}` (and `?` when the setting says so) are asked and the backend
// puts them in the text. What runs, and what the gates and the history see,
// is the text with the values; error positions go back to the editor's
// text through the spans.
import { create } from "zustand";
import { BoundSpan, BoundSql, ipc, ParamValue } from "./ipc";
import { setting } from "./settings";
import { useStore } from "./store";
import { persistWorkspace } from "./tabs";

export type ParamsRequest = {
  names: string[];
  initial: Record<string, ParamValue>;
  resolve: (values: Record<string, ParamValue> | null) => void;
};

/// The question on screen (ParamsDialog), one at a time.
export const useParamsAsk = create<{ req: ParamsRequest | null }>(() => ({ req: null }));

function askValues(names: string[], initial: Record<string, ParamValue>): Promise<Record<string, ParamValue> | null> {
  if (useParamsAsk.getState().req) return Promise.resolve(null);
  return new Promise((resolve) => useParamsAsk.setState({ req: { names, initial, resolve } }));
}

/// `sql` ready to run: unchanged without parameters, with their values
/// otherwise. `null` = the user cancelled the dialog. A value the backend
/// refuses (not a number) throws its message.
export async function bindForRun(connId: number, tabId: string, sql: string): Promise<BoundSql | null> {
  const syntax = setting("editor.query_parameters");
  if (syntax === "off") return { sql, spans: [] };
  const positional = syntax === "all";
  const names = await ipc.sqlParams(connId, sql, positional);
  if (names.length === 0) return { sql, spans: [] };
  const before = useStore.getState().tabs.find((t) => t.id === tabId)?.params ?? {};
  const values = await askValues(names, before);
  if (!values) return null;
  useStore.getState().setParams(tabId, { ...before, ...values });
  persistWorkspace();
  return ipc.bindSqlParams(connId, sql, positional, values);
}

/// A position in the text sent, in the text written: inside a value it is
/// the start of its placeholder.
export function toWritten(spans: BoundSpan[], sent: number): number {
  let shift = 0;
  for (const s of spans) {
    if (sent < s.sent_start) break;
    if (sent < s.sent_start + s.sent_len) return s.written_start;
    shift = s.written_start + s.written_len - (s.sent_start + s.sent_len);
  }
  return sent + shift;
}

/// How the user wrote it, for the dialog: `:name`, `?1`.
export const paramLabel = (name: string): string => (name.startsWith("?") ? name : `:${name}`);
