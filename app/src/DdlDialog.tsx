// Confirmation of a structure change (§9.5.8): the exact statements, what
// happens if one fails on this engine, then the outcome. Opened from the
// Structure sub-tab and the tree with `openDdl`; mounted once in Studio.
// A name to type (new database, rename) and a CASCADE choice are asked here
// too, with the SQL following them as they change.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { BatchUpdateOut, DdlRequest, DdlSql, ErrorOut, ipc } from "./ipc";
import { connById, useStore } from "./store";
import { newSqlTab } from "./tabs";
import { useCopy } from "./copy";
import { locale, t, tMsg } from "./i18n";
import { asErrorOut } from "./errors";
import { engineName, engineOf, transactionalDdl } from "./engines";
import { ErrorPanel } from "./ResultPane";
import { ProdTag } from "./ProdTag";
import { IconCheck, IconTrash, IconX } from "./icons";
import { sqlPieces } from "./editor";

export type DdlField = { key: string; label: string; initial?: string; placeholder?: string };
/// One line of what a change does, as a chip ("+1 column", "−1 column").
export type DdlChip = { text: string; tone: "new" | "changed" | "dropped" | "plain" };
type Values = Record<string, string>;

type DdlAsk = {
  connId: number;
  /// What is changed, as the title says it ("Change orders").
  title: string;
  /// The request from what the dialog asked: the fields' values and the
  /// CASCADE choice.
  build: (values: Values, cascade: boolean) => DdlRequest;
  fields?: DdlField[];
  /// Under the title: what is at stake ("about 48,000 rows").
  detail?: string;
  /// What the change does, counted.
  summary?: DdlChip[];
  /// What goes with it, said before running; it may depend on the SQL.
  warning?: string | ((sql: string[]) => string | undefined);
  /// Where DDL cannot be rolled back: what a failure half way does, if not
  /// the usual "the ones before it stay applied".
  recovery?: string;
  /// Something is destroyed: Run waits until this name is typed, and is
  /// labelled `runLabel` ("Drop table").
  confirmName?: string;
  runLabel?: string;
  /// Offer CASCADE (where the engine has it).
  cascade?: boolean;
  /// Right before running: what must be closed first. A message = refused.
  beforeRun?: () => Promise<string | null>;
  /// Called once the statements ran, failed or not: the caller re-reads
  /// what changed and settles its draft.
  onDone?: (result: BatchUpdateOut, values: Values) => void;
};

const useDdl = create<{ ask: DdlAsk | null; seq: number }>(() => ({ ask: null, seq: 0 }));

export function openDdl(ask: DdlAsk): void {
  useDdl.setState((s) => ({ ask, seq: s.seq + 1 }));
}

export default function DdlDialog() {
  const ask = useDdl((s) => s.ask);
  const seq = useDdl((s) => s.seq);
  return ask ? <DdlDialogBody key={seq} ask={ask} /> : null;
}

function DdlDialogBody({ ask }: { ask: DdlAsk }) {
  const profile = useStore((s) => connById(s, ask.connId)?.profile ?? null);
  const [values, setValues] = useState<Values>(() =>
    Object.fromEntries((ask.fields ?? []).map((f) => [f.key, f.initial ?? ""]))
  );
  const [cascade, setCascade] = useState(false);
  // Nothing typed yet: "needs a name" would only nag.
  const [touched, setTouched] = useState(false);
  const [typed, setTyped] = useState("");
  const [sql, setSql] = useState<DdlSql | null>(null);
  // What keeps the request from becoming SQL (a missing name): a note, not an error.
  const [invalid, setInvalid] = useState<string | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  const [phase, setPhase] = useState<"confirm" | "running" | "done">("confirm");
  const [result, setResult] = useState<BatchUpdateOut | null>(null);
  const copy = useCopy();

  // The focus comes here: left in an editor behind, what is typed would
  // change it without being seen.
  const box = useRef<HTMLDivElement>(null);
  const [from] = useState(() => document.activeElement);
  useEffect(() => {
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    return () => {
      if (from instanceof HTMLElement) from.focus();
    };
  }, [from]);

  const key = JSON.stringify([values, cascade]);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(
      () => {
        ipc.ddlSql(ask.connId, ask.build(values, cascade)).then(
          (s) => {
            if (!live) return;
            setSql(s);
            setInvalid(null);
          },
          (e) => {
            if (!live) return;
            setSql(null);
            setInvalid(asErrorOut(e).message);
          }
        );
      },
      ask.fields ? 200 : 0
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const n = sql?.statements.length ?? 0;
  const confirmed = ask.confirmName === undefined || typed === ask.confirmName;
  const ready = phase === "confirm" && sql !== null && n > 0 && confirmed;

  const close = () => {
    if (phase !== "running") useDdl.setState({ ask: null });
  };
  const run = async () => {
    if (!ready) return;
    setPhase("running");
    setError(null);
    try {
      const refused = ask.beforeRun ? await ask.beforeRun() : null;
      if (refused !== null) {
        setError(asErrorOut(refused));
        setPhase("confirm");
        return;
      }
      const r = await ipc.ddlApply(ask.connId, ask.build(values, cascade));
      setResult(r);
      setPhase("done");
      ask.onDone?.(r, values);
    } catch (e) {
      // Refused before running (read-only, busy, open transaction).
      setError(asErrorOut(e));
      setPhase("confirm");
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (phase === "confirm") void run();
        else if (phase === "done") close();
      } else if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const dialect = profile?.dialect ?? "";
  const danger = ask.confirmName !== undefined;
  const failed = result?.error ? (result.error_index ?? 0) + 1 : 0;
  const text = sql?.script ?? "";
  const editing = phase === "confirm";
  const warning = typeof ask.warning === "function" ? sql && ask.warning(sql.statements) : ask.warning;
  const openInTab = () => {
    useDdl.setState({ ask: null });
    useStore.setState({ activeConnId: ask.connId });
    newSqlTab(text);
  };
  return (
    <div className="dialog-overlay">
      <div ref={box} tabIndex={-1} className={"dialog ddl-dialog" + (danger ? " danger" : "")} role="dialog" aria-label={ask.title}>
        <div className="ddl-head">
          {danger && (
            <span className="ddl-danger-icon" aria-hidden>
              <IconTrash />
            </span>
          )}
          <div className="ddl-head-text">
            <h2>{ask.title}</h2>
            <span className="muted">
              {ask.detail ?? (profile ? `${profile.name} · ${engineName(dialect)}` : "")}
            </span>
          </div>
          {profile?.is_production && <ProdTag long />}
          <button
            className="btn small dialog-close"
            aria-label={t("Close")}
            disabled={phase === "running"}
            onClick={close}
          >
            <IconX />
          </button>
        </div>
        <div className="dialog-body ddl-body">
          {ask.summary && ask.summary.length > 0 && (
            <div className="ddl-chips">
              {ask.summary.map((c, i) => (
                <span key={i} className={"ddl-chip " + c.tone}>
                  {c.text}
                </span>
              ))}
            </div>
          )}
          {ask.fields?.map((f, i) => (
            <label key={f.key} className="form-row">
              {f.label}
              <input
                className="mono"
                value={values[f.key]}
                placeholder={f.placeholder}
                autoFocus={i === 0}
                disabled={!editing}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => {
                  setTouched(true);
                  setValues({ ...values, [f.key]: e.target.value });
                }}
              />
            </label>
          ))}
          {ask.cascade && engineOf(dialect)?.drop_cascade && (
            <label className="check">
              <input type="checkbox" checked={cascade} disabled={!editing} onChange={() => setCascade(!cascade)} />
              {t("Also drop what depends on it (CASCADE)")}
            </label>
          )}
          {invalid && (touched || !ask.fields) && <div className="banner neutral">{tMsg(invalid)}</div>}
          {sql && n === 0 && <div className="banner neutral">{t("Nothing to change.")}</div>}
          {sql && n > 0 && (
            <pre className="ddl-pane ddl-sql">
              {sqlPieces(text, dialect).map((p, i) => (
                <span key={i} className={p.cls || undefined}>
                  {p.text}
                </span>
              ))}
            </pre>
          )}
          {warning && phase !== "done" && (
            <div className="banner warn">
              <strong>{t("Warning")}</strong> {warning}
            </div>
          )}
          {n > 1 && editing && !transactionalDdl(dialect) && (
            <div className={"banner " + (ask.recovery ? "neutral" : "warn")}>
              {ask.recovery ??
                t(
                  "Each statement is applied at once and cannot be rolled back: if one fails, the ones before it stay applied."
                )}
            </div>
          )}
          {ask.confirmName !== undefined && phase !== "done" && (
            <label className="form-row">
              {t("Type {name} to confirm", { name: ask.confirmName })}
              <input
                className="mono"
                value={typed}
                autoFocus={!ask.fields}
                disabled={!editing}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => setTyped(e.target.value)}
              />
            </label>
          )}
          {error && <ErrorPanel error={error} />}
          {result?.error && (
            <>
              <ErrorPanel error={result.error} />
              <div className="banner warn">
                {t("Statement {n} of {total} failed.", { n: failed, total: n })}{" "}
                {result.rolled_back || result.applied.length === 0
                  ? ask.recovery
                    ? t("The code in use is still the one from before.")
                    : t("Nothing was changed.")
                  : // Of a program, the error says what became of the code.
                    !ask.recovery && t("The {n} statements before it were applied and stay.", { n: result.applied.length })}
              </div>
            </>
          )}
          {result && !result.error && (
            <div className="banner ok ddl-done">
              <IconCheck />
              {n === 1
                ? t("1 statement executed.")
                : t("{n} statements executed.", { n: n.toLocaleString(locale()) })}
            </div>
          )}
          <div className="form-actions">
            {n > 0 && (
              <>
                <button className="btn small link" title={copy.error ?? undefined} onClick={() => copy.copy(text)}>
                  {copy.label(t("Copy SQL"))}
                </button>
                {phase !== "running" && (
                  <button className="btn small link" onClick={openInTab}>
                    {t("Open in an SQL tab")}
                  </button>
                )}
              </>
            )}
            <div className="spacer" />
            {phase === "done" ? (
              <button className="btn primary" onClick={close}>
                {t("Close")}
              </button>
            ) : (
              <>
                <button className="btn" disabled={phase === "running"} onClick={close}>
                  {t("Cancel")}
                </button>
                <button className={danger ? "btn danger solid" : "btn primary"} disabled={!ready} onClick={() => void run()}>
                  {phase === "running" ? t("Running…") : (ask.runLabel ?? t("Run"))}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
