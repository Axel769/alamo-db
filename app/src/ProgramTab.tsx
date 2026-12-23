// The code of a stored program or trigger (§10): read-only, coloured, as the
// server has it.
import { useEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { useQuery } from "@tanstack/react-query";
import CatalogError from "./CatalogError";
import { useCopy } from "./copy";
import { codeEditorState } from "./editor";
import { t } from "./i18n";
import { IconCopy, IconRefresh } from "./icons";
import { ipc, ProgramRef } from "./ipc";
import { programSourceKey, programTitle } from "./programs";
import { useSettings } from "./settings";
import { connById, TabUi, useStore } from "./store";

const KIND_LABEL: Record<ProgramRef["kind"], string> = {
  procedure: "Procedure",
  function: "Function",
  event: "Event",
  trigger: "Trigger",
};

export default function ProgramTab({ tab }: { tab: TabUi }) {
  const program = tab.program!;
  const connId = tab.connId;
  const dialect = useStore((s) => connById(s, connId)?.profile.dialect ?? "");
  const source = useQuery({
    queryKey: programSourceKey(connId, program),
    queryFn: () => ipc.programSource(connId!, program),
    enabled: connId !== null,
    staleTime: Infinity,
  });
  const code = source.data?.code;
  const copied = useCopy(code);
  return (
    <div className="results-pane">
      <div className="subtab-bar">
        <span className="program-kind">{t(KIND_LABEL[program.kind])}</span>
        <span className="program-name mono" dir="auto" title={programTitle(program)}>
          {programTitle(program)}
        </span>
        <div className="spacer" />
        <button
          className="btn small"
          disabled={code === undefined || source.isError}
          title={copied.error ?? undefined}
          onClick={() => code !== undefined && copied.copy(code)}
        >
          <IconCopy /> {copied.label(t("Copy"))}
        </button>
        <button
          className="btn small"
          title={t("Read the code again")}
          aria-label={t("Read the code again")}
          disabled={connId === null || source.isFetching}
          onClick={() => void source.refetch()}
        >
          <IconRefresh />
        </button>
      </div>
      {connId === null ? (
        <div className="hint">{t("connection closed — reconnect the profile")}</div>
      ) : source.isError ? (
        <CatalogError
          className="program-error"
          label={t("code not available")}
          error={source.error}
          retrying={source.isFetching}
          onRetry={() => void source.refetch()}
        />
      ) : code === undefined ? (
        <div className="hint">{t("loading…")}</div>
      ) : (
        <CodeView code={code} dialect={dialect} />
      )}
    </div>
  );
}

function CodeView({ code, dialect }: { code: string; dialect: string }) {
  const host = useRef<HTMLDivElement>(null);
  // Font, size and shortcuts are in the state: made again when they change.
  const settings = useSettings((s) => s.settings);
  useEffect(() => {
    const view = new EditorView({ parent: host.current!, state: codeEditorState(code, dialect) });
    return () => view.destroy();
  }, [code, dialect, settings]);
  return <div className="program-code" ref={host} />;
}
