// Confirmation of a structure change (§9.5.8): the exact statements, what
// happens if one fails on this engine, then the outcome. Opened from the
// Structure sub-tab and the tree with `openDdl`; mounted once in Studio.
// A name to type (new database, rename) and a CASCADE choice are asked here
// too, with the SQL following them as they change.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { BatchUpdateOut, DdlRequest, ErrorOut, ipc } from "./ipc";
import { connById, useStore } from "./store";
import { locale, t, tMsg } from "./i18n";
import { asErrorOut } from "./errors";
import { engineOf, transactionalDdl } from "./engines";
import { ErrorPanel } from "./ResultPane";
import { ProdTag } from "./ProdTag";
import { IconX } from "./icons";
import { sqlPieces } from "./editor";

export type DdlField = { key: string; label: string; initial?: string; placeholder?: string };
type Values = Record<string, string>;

type DdlAsk = {
  connId: number;
  /// What is changed, as the title says it ("Change orders").
  title: string;
  /// The request from what the dialog asked: the fields' values and the
  /// CASCADE choice.
  build: (values: Values, cascade: boolean) => DdlRequest;
  fields?: DdlField[];
  /// Something is destroyed: Run waits until this name is typed.
  confirmName?: string;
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
  const [sql, setSql] = useState<string[] | null>(null);
  // What keeps the request from becoming SQL (a missing name): a note, not an error.
  const [invalid, setInvalid] = useState<string | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  const [phase, setPhase] = useState<"confirm" | "running" | "done">("confirm");
  const [result, setResult] = useState<BatchUpdateOut | null>(null);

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

  const n = sql?.length ?? 0;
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
  const failed = result?.error ? (result.error_index ?? 0) + 1 : 0;
  const text = sql?.map((s) => s + ";").join("\n\n") ?? "";
  const editing = phase === "confirm";
  return (
    <div className="dialog-overlay">
      <div className="dialog update-dialog">
        <div className="dialog-title">
          <span>
            {ask.title}
            {profile?.is_production && (
              <>
                {" "}
                <ProdTag long />
              </>
            )}
          </span>
          <button className="btn small dialog-close" disabled={phase === "running"} onClick={close}>
            <IconX />
          </button>
        </div>
        <div className="dialog-body">
          {profile && <div className="update-target muted">{profile.name}</div>}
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
            <pre className="ddl-pane update-sql">
              {sqlPieces(text, dialect).map((p, i) => (
                <span key={i} className={p.cls || undefined}>
                  {p.text}
                </span>
              ))}
            </pre>
          )}
          {n > 1 && editing && !transactionalDdl(dialect) && (
            <div className="banner warn">
              {t(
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
                  ? t("Nothing was changed.")
                  : t("The {n} statements before it were applied and stay.", { n: result.applied.length })}
              </div>
            </>
          )}
          {result && !result.error && (
            <div className="banner ok">
              {n === 1
                ? t("1 statement executed.")
                : t("{n} statements executed.", { n: n.toLocaleString(locale()) })}
            </div>
          )}
          <div className="form-actions">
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
                <button
                  className={ask.confirmName !== undefined ? "btn danger solid" : "btn primary"}
                  disabled={!ready}
                  onClick={() => void run()}
                >
                  {phase === "running" ? t("Running…") : t("Run")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
