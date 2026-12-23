// The sessions of the server (§10.1) as their tab shows them: order, search,
// durations, and what each tab was looking at.
import { create } from "zustand";
import { t } from "./i18n";
import { LockWaitOut, ServerSessionOut, SessionKeyOut } from "./ipc";

export type SessionsShow = "all" | "busy" | "locks";

export type SessionsView = {
  filter: string;
  show: SessionsShow;
  /// Seconds between two automatic readings, 0 = only on request.
  every: number;
  /// `sessionKey` of the one in the panel below.
  selected: string | null;
};

const START: SessionsView = { filter: "", show: "all", every: 0, selected: null };

/// By tab id: it survives the switch to another tab.
const useViews = create<Record<string, SessionsView>>(() => ({}));

export function useSessionsView(tabId: string): [SessionsView, (patch: Partial<SessionsView>) => void] {
  const view = useViews((s) => s[tabId] ?? START);
  return [view, (patch) => useViews.setState((s) => ({ [tabId]: { ...START, ...s[tabId], ...patch } }))];
}

export function forgetSessionsView(tabId: string): void {
  useViews.setState(({ [tabId]: _, ...rest }) => rest, true);
}

export const clientLabel = (s: ServerSessionOut): string => [s.client, s.program].filter(Boolean).join(" · ");

export const sessionKey = (s: SessionKeyOut): string => `${s.id} ${s.started ?? ""}`;

/// Doing something, or holding a transaction and its locks.
export const isBusy = (s: ServerSessionOut): boolean => s.state === "active" || s.state === "idle_in_transaction";

const ORDER: ServerSessionOut["state"][] = ["active", "idle_in_transaction", "hidden", "idle", "background"];

/// What is likely looked for on top: who is working, the longest first.
export function sortSessions(list: ServerSessionOut[]): ServerSessionOut[] {
  return [...list].sort(
    (a, b) =>
      ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (b.seconds ?? -1) - (a.seconds ?? -1) || a.id - b.id
  );
}

/// A session in the picture of who waits for whom.
export type LockRow = {
  s: ServerSessionOut;
  /// How many it has before it in the queue.
  depth: number;
  /// What it waits for; empty = it holds up the others.
  waits: LockWaitOut[];
  /// Of one that waits for nobody: how many wait because of it, also through
  /// others.
  holds: number;
};

/// The queues, each under the session that starts it: who holds up the most
/// first, then those behind it. One that waits for several is shown once,
/// under the last of them to go. Then those that wait for somebody the
/// server does not name.
export function lockRows(sessions: ServerSessionOut[], waits: LockWaitOut[]): LockRow[] {
  const byKey = new Map(sessions.map((s) => [sessionKey(s), s]));
  const waitsOf = new Map<string, LockWaitOut[]>();
  const heldBy = new Map<string, string[]>();
  for (const w of waits) {
    const k = sessionKey(w.waiting);
    if (!byKey.has(k)) continue;
    push(waitsOf, k, w);
    const b = w.blocking && sessionKey(w.blocking);
    if (b && byKey.has(b)) push(heldBy, b, k);
  }
  const blockers = (k: string) =>
    (waitsOf.get(k) ?? []).flatMap((w) => (w.blocking && byKey.has(sessionKey(w.blocking)) ? [sessionKey(w.blocking)] : []));
  // Each one computed once: on one row everybody waits for all those before.
  // `open`: a deadlock the server has not broken yet goes round in circles.
  const depths = new Map<string, number>();
  const open = new Set<string>();
  const depthOf = (k: string): number => {
    const known = depths.get(k);
    if (known !== undefined) return known;
    open.add(k);
    let depth = 0;
    for (const b of blockers(k)) if (!open.has(b)) depth = Math.max(depth, 1 + depthOf(b));
    open.delete(k);
    depths.set(k, depth);
    return depth;
  };
  const keys = [...new Set([...waitsOf.keys(), ...heldBy.keys()])];
  keys.forEach(depthOf);
  const holds = (k: string) => {
    const seen = new Set<string>();
    const visit = (x: string) => {
      for (const next of heldBy.get(x) ?? []) {
        if (next === k || seen.has(next)) continue;
        seen.add(next);
        visit(next);
      }
    };
    visit(k);
    return seen.size;
  };
  const rows: LockRow[] = [];
  const shown = new Set<string>();
  const add = (k: string) => {
    if (shown.has(k)) return;
    shown.add(k);
    const depth = depths.get(k)!;
    rows.push({ s: byKey.get(k)!, depth, waits: waitsOf.get(k) ?? [], holds: held.get(k) ?? 0 });
    for (const next of [...new Set(heldBy.get(k) ?? [])].sort((a, b) => depths.get(a)! - depths.get(b)!)) {
      if (depths.get(next) === depth + 1) add(next);
    }
  };
  const first = keys.filter((k) => depths.get(k) === 0);
  const held = new Map(first.map((k) => [k, holds(k)]));
  const waiting = (k: string) => Number(waitsOf.has(k));
  first
    .sort((a, b) => waiting(a) - waiting(b) || held.get(b)! - held.get(a)! || byKey.get(a)!.id - byKey.get(b)!.id)
    .forEach(add);
  return rows;
}

function push<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

/// The rows with every word of `filter`, each with those it waits for: alone
/// it would not say why it waits.
export function filterLockRows(rows: LockRow[], filter: string): LockRow[] {
  const keep = new Set<number>();
  rows.forEach((row, i) => {
    if (!matches(row.s, filter, lockLabel(row))) return;
    keep.add(i);
    for (let up = i, depth = row.depth; depth > 0 && up-- > 0; ) {
      if (rows[up].depth === depth - 1) {
        keep.add(up);
        depth--;
      }
    }
  });
  return rows.filter((_, i) => keep.has(i));
}

/// "waits for 48, 49 · shop.t", or how many it holds up.
export function lockLabel(row: LockRow): string {
  if (row.waits.length === 0)
    return row.holds === 1 ? t("holds up 1 session") : t("holds up {n} sessions", { n: row.holds });
  const ids = [...new Set(row.waits.flatMap((w) => (w.blocking ? [w.blocking.id] : [])))];
  const objects = [...new Set(row.waits.flatMap((w) => (w.object ? [w.object] : [])))];
  const some = ids.slice(0, 3).join(", ") + (ids.length > 3 ? ` +${ids.length - 3}` : "");
  return [ids.length > 0 ? t("waits for {ids}", { ids: some }) : t("waits for a lock"), ...objects].join(" · ");
}

/// Every word of `filter` in what the row shows.
export function matches(s: ServerSessionOut, filter: string, more = ""): boolean {
  const text = [more, s.id, s.user, s.client, s.program, s.database, stateLabel(s), s.detail, s.query].join(" ").toLowerCase();
  return filter
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w));
}

export function stateLabel(s: ServerSessionOut): string {
  switch (s.state) {
    case "active":
      return t("active");
    case "idle":
      return t("idle");
    case "idle_in_transaction":
      return t("idle, transaction open");
    case "background":
      return t("server process");
    case "hidden":
      return t("not visible");
  }
}

/// Two units at most: "42 s", "4 min 12 s", "3 h 05 min", "12 d 4 h".
export function duration(seconds: number | null): string {
  if (seconds === null) return "";
  const m = Math.floor(seconds / 60);
  const h = Math.floor(m / 60);
  const two = (n: number) => String(n).padStart(2, "0");
  if (m === 0) return `${seconds} s`;
  if (h === 0) return `${m} min ${two(seconds % 60)} s`;
  if (h < 24) return `${h} h ${two(m % 60)} min`;
  return t("{d} d {h} h", { d: Math.floor(h / 24), h: h % 24 });
}
