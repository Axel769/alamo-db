// The values of the query parameters (§9.5.4), asked by `bindForRun`
// (queryParams.ts) before a run. Enter runs, Esc cancels.
import { useEffect, useState } from "react";
import { ParamValue } from "./ipc";
import { t } from "./i18n";
import { IconX } from "./icons";
import { paramLabel, useParamsAsk } from "./queryParams";

type Kind = ParamValue["kind"];
const KINDS: { kind: Kind; label: string }[] = [
  { kind: "text", label: "Text" },
  { kind: "number", label: "Number" },
  { kind: "null", label: "NULL" },
  { kind: "sql", label: "SQL as written" },
];

const valueOf = (v: ParamValue | undefined): string => (v && v.kind !== "null" ? v.value : "");

export default function ParamsDialog() {
  const req = useParamsAsk((s) => s.req);
  const [values, setValues] = useState<Record<string, ParamValue>>({});
  useEffect(() => {
    if (!req) return;
    setValues(Object.fromEntries(req.names.map((n) => [n, req.initial[n] ?? { kind: "text", value: "" }])));
  }, [req]);

  const finish = (run: boolean) => {
    if (!req) return;
    useParamsAsk.setState({ req: null });
    req.resolve(run ? values : null);
  };

  useEffect(() => {
    if (!req) return;
    // In capture: the editor underneath must not get Enter or Esc.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  if (!req) return null;
  const set = (name: string, v: ParamValue) => setValues((cur) => ({ ...cur, [name]: v }));
  return (
    <div className="dialog-overlay">
      <div className="dialog small-dialog params-dialog">
        <div className="dialog-title">
          <span>{t("Query parameters")}</span>
          <button className="btn small dialog-close" onClick={() => finish(false)}>
            <IconX />
          </button>
        </div>
        <div className="dialog-body">
          <div className="params-grid">
            {req.names.map((name, i) => {
              const v = values[name] ?? { kind: "text", value: "" };
              return (
                <label key={name} className="params-row">
                  <span className="mono params-name">{paramLabel(name)}</span>
                  <select
                    value={v.kind}
                    onChange={(e) => {
                      const kind = e.target.value as Kind;
                      set(name, kind === "null" ? { kind } : { kind, value: valueOf(v) });
                    }}
                  >
                    {KINDS.map((k) => (
                      <option key={k.kind} value={k.kind}>
                        {t(k.label)}
                      </option>
                    ))}
                  </select>
                  <input
                    className="mono"
                    autoFocus={i === 0}
                    spellCheck={false}
                    disabled={v.kind === "null"}
                    placeholder={v.kind === "null" ? "NULL" : undefined}
                    value={valueOf(v)}
                    onChange={(e) => v.kind !== "null" && set(name, { kind: v.kind, value: e.target.value })}
                  />
                </label>
              );
            })}
          </div>
          <div className="muted params-help">
            {t("Text is quoted for you; Number is written bare; SQL as written goes in exactly as typed (a table name, a list).")}
          </div>
          <div className="form-actions">
            <div className="spacer" />
            <button className="btn" onClick={() => finish(false)}>
              {t("Cancel")}
            </button>
            <button className="btn primary" onClick={() => finish(true)}>
              {t("Run")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
