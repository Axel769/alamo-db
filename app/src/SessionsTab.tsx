// The sessions of the server (§10.1): who is connected, what they run and
// since when. Read again on request or every few seconds, only while the tab
// is the one in front: it is mounted then and only then.
import { useQuery } from "@tanstack/react-query";
import { KeyboardEvent, useMemo, useRef } from "react";
import CatalogError from "./CatalogError";
import { runTime } from "./clock";
import { useCopy } from "./copy";
import { useDragSize } from "./dragSize";
import { t } from "./i18n";
import { IconAlert, IconCopy, IconRefresh, IconStop } from "./icons";
import { ipc, LocksOut, ServerSessionOut, ServerSessionsOut } from "./ipc";
import { useAction, withKey } from "./keymap";
import {
  clientLabel,
  duration,
  isBusy,
  lockLabel,
  LockRow,
  filterLockRows,
  lockRows,
  matches,
  sessionKey,
  SessionsShow,
  sortSessions,
  stateLabel,
  useSessionsView,
} from "./serverSessions";
import { SessionSql } from "./SessionSql";
import { askStopSession } from "./StopSessionDialog";
import { connById, TabUi, useStore } from "./store";
import { VirtualRows } from "./virtualRows";

const EVERY = [0, 2, 5, 10, 30];
const ROW_PX = 24;

export default function SessionsTab({ tab }: { tab: TabUi }) {
  const connId = tab.connId;
  const profile = useStore((s) => connById(s, connId)?.profile);
  const [view, setView] = useSessionsView(tab.id);
  // Read only when looked at: on a busy server the locks are many.
  const locks = view.show === "locks";
  const q = useQuery({
    queryKey: ["server-sessions", connId, locks],
    queryFn: () => ipc.serverSessions(connId!, locks),
    enabled: connId !== null,
    refetchInterval: view.every > 0 ? view.every * 1000 : false,
  });
  const refresh = () => {
    if (connId !== null && !q.isFetching) void q.refetch();
  };
  useAction("run.refresh", () => {
    refresh();
    return true;
  });

  const all = useMemo(() => sortSessions(q.data?.sessions ?? []), [q.data]);
  const filter = view.filter.trim();
  const rows = useMemo<Row[]>(() => {
    if (locks) {
      const list = lockRows(all, q.data?.locks?.waits ?? []);
      return filter === "" ? list : filterLockRows(list, filter);
    }
    return all
      .filter((s) => (view.show === "all" || isBusy(s)) && (filter === "" || matches(s, filter)))
      .map((s) => ({ s }));
  }, [all, locks, q.data, view.show, filter]);
  const selected = all.find((s) => sessionKey(s) === view.selected);
  const list = useRef<HTMLDivElement>(null);
  // Only part of the rows is in the page: a screen reader is told which one
  // each is, and of how many.
  const place = useMemo(() => new Map(rows.map((x, i) => [x, i])), [rows]);

  const move = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (rows.length === 0) return;
    const at = rows.findIndex((x) => sessionKey(x.s) === view.selected);
    const to = e.key === "ArrowDown" ? Math.min(rows.length - 1, at + 1) : Math.max(0, at - 1);
    setView({ selected: sessionKey(rows[to].s) });
    // The one after may not be rendered yet: by its place, not its element.
    const box = list.current!;
    const row = box.querySelector<HTMLElement>(".session-row")?.offsetHeight ?? ROW_PX;
    const head = box.querySelector<HTMLElement>(".session-head")!.offsetHeight;
    box.scrollTop = Math.min(to * row, Math.max(box.scrollTop, (to + 1) * row + head - box.clientHeight));
  };

  if (connId === null)
    return (
      <div className="results-pane">
        <div className="hint">{t("connection closed — reconnect the profile")}</div>
      </div>
    );
  const show = (what: SessionsShow, label: string, title: string) => (
    <button className={view.show === what ? "on" : ""} aria-pressed={view.show === what} title={title} onClick={() => setView({ show: what })}>
      {label}
    </button>
  );
  return (
    <div className="results-pane">
      <div className="conn-page-tool sessions-tool">
        <input
          className="conn-page-filter"
          value={view.filter}
          placeholder={t("filter by user, address, database, query…")}
          aria-label={t("filter by user, address, database, query…")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setView({ filter: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape" && view.filter !== "") setView({ filter: "" });
          }}
        />
        <div className="seg">
          {show("all", t("All"), t("Every session of the server"))}
          {show("busy", t("Busy"), t("Those running something or holding a transaction open"))}
          {show("locks", t("Locks"), t("Who waits for whom"))}
        </div>
        {q.data && (
          <span className="conn-page-count">
            {rows.length === all.length
              ? t("{n} sessions", { n: all.length })
              : t("{n} of {tot}", { n: rows.length, tot: all.length })}
          </span>
        )}
        <div className="spacer" />
        {q.dataUpdatedAt > 0 && (
          <span className="conn-page-count">{t("read at {time}", { time: runTime(q.dataUpdatedAt) })}</span>
        )}
        <label className="sessions-every">
          {t("Refresh every")}
          <select className="db-select" value={view.every} onChange={(e) => setView({ every: Number(e.target.value) })}>
            {EVERY.map((s) => (
              <option key={s} value={s}>
                {s === 0 ? t("never") : `${s} s`}
              </option>
            ))}
          </select>
        </label>
        <button
          className="btn small"
          title={withKey(t("Read the sessions again"), "run.refresh")}
          disabled={q.isFetching}
          onClick={refresh}
        >
          {q.isFetching ? <span className="spinner" aria-hidden /> : <IconRefresh />} {t("Refresh")}
        </button>
      </div>
      {q.data && <SeenNote seen={q.data.seen} />}
      {q.data?.locks && <LocksNote locks={q.data.locks} />}
      {q.isError && (
        <CatalogError
          className="program-error"
          label={q.data ? t("sessions not read: the list is the one of before") : t("sessions not available")}
          error={q.error}
          retrying={q.isFetching}
          onRetry={refresh}
        />
      )}
      {q.data ? (
        <div className={"sessions-list" + (locks ? " locks" : "")} role="grid" aria-label={t("Sessions")} tabIndex={0} ref={list} onKeyDown={move}
          aria-rowcount={rows.length + 1}
          aria-activedescendant={selected && rowId(selected)}>
          <div className="session-head" role="row" aria-rowindex={1}>
            <span role="columnheader">{t("ID")}</span>
            <span role="columnheader">{t("User")}</span>
            <span role="columnheader">{t("From")}</span>
            <span role="columnheader">{t("Database")}</span>
            <span role="columnheader">{t("State")}</span>
            <span role="columnheader">{t("For")}</span>
            <span role="columnheader">{t("Transaction")}</span>
            <span role="columnheader">{t("Query")}</span>
          </div>
          <VirtualRows
            items={rows}
            keyOf={(x) => sessionKey(x.s)}
            rowHeight={ROW_PX}
            render={(x) => (
              <SessionRow
                key={sessionKey(x.s)}
                row={x}
                index={place.get(x)! + 2}
                selected={sessionKey(x.s) === view.selected}
                onSelect={() => setView({ selected: sessionKey(x.s) })}
              />
            )}
          />
          {rows.length === 0 && (
            <div className="hint">
              {q.data.sessions.length === 0
                ? q.data.seen === "all"
                  ? t("No other session on the server.")
                  : t("No other session of your user.")
                : !locks || filter !== ""
                  ? t("no results")
                  : q.data.locks?.unread === null && q.data.seen === "all"
                    ? t("Nobody is waiting for a lock.")
                    : t("None of those you can see is waiting for a lock.")}
            </div>
          )}
        </div>
      ) : (
        !q.isError && <div className="hint">{t("loading…")}</div>
      )}
      {q.data && view.selected !== null && <SessionPanel s={selected} readAt={q.dataUpdatedAt} connId={connId} dialect={profile?.dialect ?? ""} readOnly={profile?.read_only ?? false} />}
    </div>
  );
}

/// What this user is not shown, and the permission it takes.
function SeenNote({ seen }: { seen: ServerSessionsOut["seen"] }) {
  if (seen === "all") return null;
  return (
    <div className="banner neutral">
      <IconAlert />
      {seen === "own_only"
        ? t("You only see the sessions of your own user, without their open transactions: the server shows the rest with the PROCESS privilege.")
        : t("You do not see what other users run: the server shows it to members of the pg_read_all_stats role.")}
    </div>
  );
}

/// What is missing from the picture of the locks.
function LocksNote({ locks }: { locks: LocksOut }) {
  const notes = [
    locks.unread === "performance_schema" &&
      t("Some locks are missing: to read them all your user needs the SELECT permission on performance_schema."),
    locks.unread === "process" && t("The locks on the rows are missing: to read them your user needs the PROCESS privilege."),
    locks.unread === "not_kept" &&
      t("The server keeps no record of who holds some of these locks (performance_schema is off): look among the open transactions, in “Busy”."),
    locks.cut && t("Too many sessions are waiting to read every wait: the queues are not complete."),
    locks.unread === null &&
      !locks.cut &&
      locks.waits.some((w) => w.blocking === null) &&
      t("Of some sessions the server does not say whom they wait for: look among the open transactions, in “Busy”."),
  ].filter(Boolean);
  return notes.map((n) => (
    <div key={String(n)} className="banner neutral">
      <IconAlert />
      {n}
    </div>
  ));
}

const oneLine = (sql: string) => sql.slice(0, 300).replace(/\s+/g, " ").trim();

/// A row of the list; with the locks, its place in the queue too.
type Row = { s: ServerSessionOut } | LockRow;

const rowId = (s: ServerSessionOut) => `session-${s.id}`;

function SessionRow({
  row,
  index,
  selected,
  onSelect,
}: {
  row: Row;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const s = row.s;
  const lock = "depth" in row ? row : null;
  const live = s.state === "active";
  return (
    <div
      className={`session-row ${s.state}` + (selected ? " sel" : "")}
      role="row"
      id={rowId(s)}
      aria-rowindex={index}
      aria-selected={selected}
      onClick={onSelect}
    >
      <span role="gridcell" className="num" style={lock ? { paddingLeft: 8 + Math.min(lock.depth, 3) * 8 } : undefined}>
        {lock && lock.depth > 0 && <span className="lock-branch">└ </span>}
        {s.id}
      </span>
      <span role="gridcell" className="session-user">
        <span dir="auto">{s.user ?? ""}</span>
        {s.own && <OwnTag />}
      </span>
      <span role="gridcell">{clientLabel(s)}</span>
      <span role="gridcell" dir="auto">
        {s.database ?? ""}
      </span>
      <span role="gridcell">
        <span className="session-state">{lock ? lockLabel(lock) : stateLabel(s)}</span>
        {!lock && s.detail && <span className="session-detail"> · {s.detail}</span>}
        {lock?.waits.length === 0 && <span className="session-detail"> · {stateLabel(s)}</span>}
      </span>
      <span role="gridcell" className="num">
        {duration(s.seconds)}
      </span>
      <span role="gridcell" className="num">
        {duration(s.transaction_seconds)}
      </span>
      <span role="gridcell" className={"session-query" + (live ? "" : " last")} dir="auto">
        {s.query && oneLine(s.query)}
      </span>
    </div>
  );
}

const OwnTag = () => (
  <span className="session-own" title={t("A connection opened by this Alamo")}>
    Alamo
  </span>
);

/// The selected session, with its whole query and what can be done with it.
function SessionPanel({
  s,
  readAt,
  connId,
  dialect,
  readOnly,
}: {
  s: ServerSessionOut | undefined;
  /// When `s` was read.
  readAt: number;
  connId: number;
  dialect: string;
  readOnly: boolean;
}) {
  const drag = useDragSize("alamo.sessions-panel");
  const panel = useRef<HTMLDivElement>(null);
  const copied = useCopy(s && sessionKey(s));
  const query = s?.query ?? null;
  // Why the two buttons do nothing: written in the panel, not in a tooltip.
  const blocked = readOnly
    ? t("Read-only profile: here the sessions can only be watched.")
    : s?.state === "background"
      ? t("A process of the server: it cannot be stopped from here.")
      : null;
  return (
    <div className="inspect-panel" ref={panel} style={drag.size ? { height: drag.size } : undefined}>
      <div
        className="inspect-grip"
        title={t("Drag to resize, double-click for the default height")}
        onDoubleClick={drag.reset}
        onPointerDown={(e) => {
          const el = panel.current!;
          const bottom = el.getBoundingClientRect().bottom;
          const max = el.offsetHeight + Math.max(0, el.previousElementSibling!.clientHeight - 120);
          drag.startDrag(e, (ev) => Math.max(80, Math.min(max, Math.round(bottom - ev.clientY))));
        }}
      />
      {s ? (
        <>
          <div className="inspect-head sessions-panel-head">
            <span className="inspect-col">{t("Session {id}", { id: s.id })}</span>
            <span dir="auto">{s.user ?? ""}</span>
            {s.own && <OwnTag />}
            <span className="session-facts">
              {[clientLabel(s), s.database, [stateLabel(s), s.detail].filter(Boolean).join(": ")].filter(Boolean).join(" · ")}
            </span>
            <div className="spacer" />
            <button
              className="btn small"
              disabled={query === null}
              title={copied.error ?? undefined}
              onClick={() => copied.copy(query!)}
            >
              <IconCopy /> {copied.label(t("Copy query"))}
            </button>
            <button
              className="btn small"
              disabled={blocked !== null || s.state !== "active"}
              onClick={() => askStopSession({ connId, session: s, readAt, whole: false })}
            >
              <IconStop /> {t("Stop the query")}
            </button>
            <button
              className="btn small danger"
              disabled={blocked !== null}
              onClick={() => askStopSession({ connId, session: s, readAt, whole: true })}
            >
              {t("Close the connection")}
            </button>
          </div>
          {blocked && <div className="session-note">{blocked}</div>}
          {query === null ? (
            <div className="hint">{s.state === "hidden" ? t("The server does not show its query to your user.") : t("No query running.")}</div>
          ) : (
            <SessionSql s={s} dialect={dialect} className="ddl-pane session-sql" />
          )}
        </>
      ) : (
        <div className="hint">{t("This session has ended.")}</div>
      )}
    </div>
  );
}
