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
import { ipc, ServerSessionOut, ServerSessionsOut } from "./ipc";
import { useAction, withKey } from "./keymap";
import { clientLabel, duration, isBusy, matches, sessionKey, SessionsShow, sortSessions, stateLabel, useSessionsView } from "./serverSessions";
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
  const q = useQuery({
    queryKey: ["server-sessions", connId],
    queryFn: () => ipc.serverSessions(connId!),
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
  const shown = useMemo(
    () => all.filter((s) => (view.show === "all" || isBusy(s)) && (filter === "" || matches(s, filter))),
    [all, view.show, filter]
  );
  const selected = all.find((s) => sessionKey(s) === view.selected);
  const list = useRef<HTMLDivElement>(null);

  const move = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (shown.length === 0) return;
    const at = shown.findIndex((s) => sessionKey(s) === view.selected);
    const to = e.key === "ArrowDown" ? Math.min(shown.length - 1, at + 1) : Math.max(0, at - 1);
    setView({ selected: sessionKey(shown[to]) });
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
        </div>
        {q.data && (
          <span className="conn-page-count">
            {shown.length === all.length
              ? t("{n} sessions", { n: all.length })
              : t("{n} of {tot}", { n: shown.length, tot: all.length })}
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
        <div className="sessions-list" role="grid" aria-label={t("Sessions")} tabIndex={0} ref={list} onKeyDown={move}>
          <div className="session-head" role="row">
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
            items={shown}
            keyOf={sessionKey}
            rowHeight={ROW_PX}
            render={(s) => (
              <SessionRow
                key={sessionKey(s)}
                s={s}
                selected={sessionKey(s) === view.selected}
                onSelect={() => setView({ selected: sessionKey(s) })}
              />
            )}
          />
          {shown.length === 0 && (
            <div className="hint">{all.length === 0 ? t("No other session on the server.") : t("no results")}</div>
          )}
        </div>
      ) : (
        !q.isError && <div className="hint">{t("loading…")}</div>
      )}
      {q.data && view.selected !== null && <SessionPanel s={selected} connId={connId} dialect={profile?.dialect ?? ""} readOnly={profile?.read_only ?? false} />}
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

const oneLine = (sql: string) => sql.slice(0, 300).replace(/\s+/g, " ").trim();

function SessionRow({ s, selected, onSelect }: { s: ServerSessionOut; selected: boolean; onSelect: () => void }) {
  const live = s.state === "active";
  return (
    <div
      className={`session-row ${s.state}` + (selected ? " sel" : "")}
      role="row"
      aria-selected={selected}
      onClick={onSelect}
    >
      <span role="gridcell" className="num">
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
        <span className="session-state">{stateLabel(s)}</span>
        {s.detail && <span className="session-detail"> · {s.detail}</span>}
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
  connId,
  dialect,
  readOnly,
}: {
  s: ServerSessionOut | undefined;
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
              onClick={() => askStopSession({ connId, session: s, whole: false })}
            >
              <IconStop /> {t("Stop the query")}
            </button>
            <button
              className="btn small danger"
              disabled={blocked !== null}
              onClick={() => askStopSession({ connId, session: s, whole: true })}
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
