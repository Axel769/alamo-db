// Confirmation of a structure change (§9.5.8): the exact statements, what
// happens if one fails on this engine, then the outcome. Opened from the
// Structure sub-tab and the tree with `openDdl`; mounted once in Studio.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { BatchUpdateOut, DdlRequest, ErrorOut, ipc } from "./ipc";
import { connById, useStore } from "./store";
import { locale, t } from "./i18n";
import { asErrorOut } from "./errors";
import { transactionalDdl } from "./engines";
import { ErrorPanel } from "./ResultPane";
import { ProdTag } from "./ProdTag";
import { IconX } from "./icons";
import { sqlPieces } from "./editor";

type DdlAsk = {
  connId: number;
  request: DdlRequest;
  /// What is changed, as the title says it ("Change orders").
  title: string;
  /// Called once the statements ran, failed or not: the caller re-reads
  /// what changed and settles its draft.
  onDone?: (result: BatchUpdateOut) => void;
};

const useDdl = create<{ ask: DdlAsk | null }>(() => ({ ask: null }));

export function openDdl(ask: DdlAsk): void {
  useDdl.setState({ ask });
}

export default function DdlDialog() {
  const ask = useDdl((s) => s.ask);
  return ask ? <DdlDialogBody key={JSON.stringify(ask.request)} ask={ask} /> : null;
}

function DdlDialogBody({ ask }: { ask: DdlAsk }) {
  const profile = useStore((s) => connById(s, ask.connId)?.profile ?? null);
  const [sql, setSql] = useState<string[] | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  const [phase, setPhase] = useState<"confirm" | "running" | "done">("confirm");
  const [result, setResult] = useState<BatchUpdateOut | null>(null);

  useEffect(() => {
    ipc.ddlSql(ask.connId, ask.request).then(setSql, (e) => setError(asErrorOut(e)));
  }, [ask]);

  const close = () => {
    if (phase !== "running") useDdl.setState({ ask: null });
  };
  const run = async () => {
    if (phase !== "confirm" || !sql || sql.length === 0) return;
    setPhase("running");
    setError(null);
    try {
      const r = await ipc.ddlApply(ask.connId, ask.request);
      setResult(r);
      setPhase("done");
      ask.onDone?.(r);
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
  const n = sql?.length ?? 0;
  const failed = result?.error ? (result.error_index ?? 0) + 1 : 0;
  const text = sql?.map((s) => s + ";").join("\n\n") ?? "";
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
          {sql && n > 0 && phase === "confirm" && !transactionalDdl(dialect) && (
            <div className="banner warn">
              {t(
                "Each statement is applied at once and cannot be rolled back: if one fails, the ones before it stay applied."
              )}
            </div>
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
                <button className="btn primary" disabled={phase === "running" || !sql || n === 0} onClick={() => void run()}>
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
