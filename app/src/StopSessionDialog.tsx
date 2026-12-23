// Before stopping a query or closing a connection of the server (§10.1):
// whose it is and what it runs. The backend reads the session again right
// before acting: if it does something else by now, the dialog shows that and
// asks again.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { asErrorOut } from "./errors";
import { t } from "./i18n";
import { IconStop, IconX } from "./icons";
import { ErrorOut, ipc, ServerSessionOut } from "./ipc";
import { ProdTag } from "./ProdTag";
import { ErrorPanel } from "./ResultPane";
import { clientLabel, duration, stateLabel } from "./serverSessions";
import { SessionSql } from "./SessionSql";
import { connById, useStore } from "./store";

type StopAsk = {
  connId: number;
  session: ServerSessionOut;
  readAt: number;
  /// The whole connection, not only what it runs.
  whole: boolean;
};

const useStop = create<{ ask: StopAsk | null; seq: number }>(() => ({ ask: null, seq: 0 }));

export function askStopSession(ask: StopAsk): void {
  useStop.setState((s) => ({ ask, seq: s.seq + 1 }));
}

export default function StopSessionDialog() {
  const ask = useStop((s) => s.ask);
  const seq = useStop((s) => s.seq);
  return ask ? <Body key={seq} ask={ask} /> : null;
}

function Body({ ask: { connId, session, readAt, whole } }: { ask: StopAsk }) {
  const profile = useStore((s) => connById(s, connId)?.profile ?? null);
  const client = useQueryClient();
  /// The session as last read: what is shown is what is confirmed.
  const [{ s, at }, setRead] = useState({ s: session, at: readAt });
  const [phase, setPhase] = useState<"confirm" | "running" | "over">("confirm");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  /// The dialog shows something new: for a moment the button does nothing, or
  /// the second half of a double click would confirm it unread.
  const [settling, setSettling] = useState(false);
  useEffect(() => {
    if (!settling) return;
    const timer = window.setTimeout(() => setSettling(false), 800);
    return () => window.clearTimeout(timer);
  }, [settling]);
  // On the harmless button: Enter, pressed without reading, closes nothing.
  const cancel = useRef<HTMLButtonElement>(null);
  const [from] = useState(() => document.activeElement);
  useEffect(() => {
    return () => {
      if (from instanceof HTMLElement) from.focus();
    };
  }, [from]);
  // Again after each answer: the buttons lose the focus while it runs.
  useEffect(() => {
    if (phase !== "running") cancel.current?.focus();
  }, [phase]);

  const close = () => {
    if (phase !== "running") useStop.setState({ ask: null });
  };
  const reread = () => void client.invalidateQueries({ queryKey: ["server-sessions", connId] });
  const run = async () => {
    setPhase("running");
    setError(null);
    try {
      const out = await ipc.stopServerSession(connId, {
        id: s.id,
        started: s.started,
        user: s.user,
        client: s.client,
        query: s.query,
        seconds: s.seconds === null ? null : s.seconds + Math.floor((Date.now() - at) / 1000),
        transaction: s.transaction_seconds !== null,
        whole,
        // Asked again with the new query in sight: a busy connection would
        // change under every question.
        anyway: whole && note !== null,
      });
      reread();
      if (out.outcome === "done") {
        useStop.setState({ ask: null });
        // The server only passes the word on: it may take it a moment to end.
        window.setTimeout(reread, 1000);
        return;
      }
      if (out.now) setRead({ s: out.now, at: Date.now() });
      if (out.outcome === "gone") {
        setNote(t("This connection has already ended: there is nothing to close."));
        setPhase("over");
      } else if (!whole && out.now?.state !== "active") {
        setNote(t("That query has already ended: nothing was stopped."));
        setPhase("over");
      } else {
        setNote(t("Nothing was stopped: meanwhile it went on to something else. This is what it does now."));
        setSettling(true);
        setPhase("confirm");
      }
    } catch (e) {
      setError(asErrorOut(e));
      setPhase("confirm");
      reread();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const title = whole ? t("Close this connection?") : t("Stop this query?");
  const facts: [string, string][] = [
    [t("User"), s.user ?? ""],
    [t("From"), clientLabel(s)],
    [t("Database"), s.database ?? ""],
    [t("State"), [stateLabel(s), s.detail, duration(s.seconds)].filter(Boolean).join(" · ")],
    [t("Transaction"), s.transaction_seconds === null ? "" : t("open for {time}", { time: duration(s.transaction_seconds) })],
  ];
  return (
    <div className="dialog-overlay">
      <div className="dialog ddl-dialog danger stop-dialog" role="alertdialog" aria-label={title}>
        <div className="ddl-head">
          <span className="ddl-danger-icon" aria-hidden>
            {whole ? <IconX /> : <IconStop />}
          </span>
          <div className="ddl-head-text">
            <h2>{title}</h2>
            <span className="muted">
              {t("Session {id}", { id: s.id })}
              {profile && ` · ${profile.name}`}
            </span>
          </div>
          {profile?.is_production && <ProdTag long />}
          <button className="btn small dialog-close" aria-label={t("Close")} disabled={phase === "running"} onClick={close}>
            <IconX />
          </button>
        </div>
        <div className="dialog-body ddl-body">
          {note && <div className={"banner " + (phase === "over" ? "neutral" : "warn")}>{note}</div>}
          <dl className="stop-facts">
            {facts
              .filter(([, v]) => v !== "")
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd dir="auto">{v}</dd>
                </div>
              ))}
          </dl>
          {s.query !== null && <SessionSql s={s} dialect={profile?.dialect ?? ""} className="ddl-pane ddl-sql" />}
          {phase !== "over" && (
            <div className="banner warn">
              {s.own && <>{t("It is a connection of this Alamo.")} </>}
              {!whole
                ? t("The program that runs it gets an error. Its connection stays open.")
                : s.transaction_seconds !== null
                  ? t("Its open transaction is rolled back: the changes it has not committed are lost. The program that uses it gets an error.")
                  : t("If it has a transaction open, the changes it has not committed are lost. The program that uses it gets an error.")}
            </div>
          )}
          {error && <ErrorPanel error={error} />}
          <div className="form-actions">
            <div className="spacer" />
            <button className="btn" ref={cancel} disabled={phase === "running"} onClick={close}>
              {phase === "over" ? t("Close") : t("Cancel")}
            </button>
            {phase !== "over" && (
              <button className="btn danger solid" disabled={phase === "running" || settling} onClick={() => void run()}>
                {phase === "running"
                  ? t("Stopping…")
                  : whole
                    ? note === null
                      ? t("Close the connection")
                      : t("Close it anyway")
                    : t("Stop the query")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
