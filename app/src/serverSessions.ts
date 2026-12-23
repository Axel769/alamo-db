// The sessions of the server (§10.1) as their tab shows them: order, search,
// durations, and what each tab was looking at.
import { create } from "zustand";
import { t } from "./i18n";
import { ServerSessionOut } from "./ipc";

export type SessionsShow = "all" | "busy";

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

export const sessionKey = (s: ServerSessionOut): string => `${s.id} ${s.started ?? ""}`;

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

/// Every word of `filter` in what the row shows.
export function matches(s: ServerSessionOut, filter: string): boolean {
  const text = [s.id, s.user, s.client, s.program, s.database, stateLabel(s), s.detail, s.query].join(" ").toLowerCase();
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
