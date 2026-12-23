// The query of a server session, coloured, with what the text alone does not
// tell: it is over, or cut by the server.
import { useMemo } from "react";
import { sqlPieces } from "./editor";
import { t } from "./i18n";
import { ServerSessionOut } from "./ipc";

export function SessionSql({ s, dialect, className }: { s: ServerSessionOut; dialect: string; className: string }) {
  const pieces = useMemo(() => sqlPieces(s.query ?? "", dialect), [s.query, dialect]);
  return (
    <>
      {s.state !== "active" && <div className="session-note">{t("Not running: this is the last one.")}</div>}
      {s.query_cut && <div className="session-note">{t("The server gives only the start of this query.")}</div>}
      <pre className={className}>
        {pieces.map((p, i) => (
          <span key={i} className={p.cls || undefined}>
            {p.text}
          </span>
        ))}
      </pre>
    </>
  );
}
