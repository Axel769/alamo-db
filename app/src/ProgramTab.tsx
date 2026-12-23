// The code of a stored program or trigger (§10), as the server has it. It is
// changed right here and saved through the confirmation with its SQL
// (schemaActions.ts).
import { useEffect, useRef } from "react";
import { openSearchPanel } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import CatalogError from "./CatalogError";
import { useCopy } from "./copy";
import { codeEditorState } from "./editor";
import { t } from "./i18n";
import { IconCopy, IconPlay, IconRefresh, IconTrash } from "./icons";
import { ipc, ProgramRef, ProgramSource } from "./ipc";
import { useAction, withKey } from "./keymap";
import { programDrafts, programSourceKey, programTitle, shownCode, writtenCode } from "./programs";
import { dropProgram, runProgram, saveProgram } from "./schemaActions";
import { useSettings } from "./settings";
import { connById, TabUi, useStore } from "./store";
import { makePermanent } from "./tabs";

const KIND_LABEL: Record<ProgramRef["kind"], string> = {
  procedure: "Procedure",
  function: "Function",
  event: "Event",
  trigger: "Trigger",
};

export default function ProgramTab({ tab }: { tab: TabUi }) {
  const qc = useQueryClient();
  const program = tab.program!;
  const connId = tab.connId;
  const profile = useStore((s) => connById(s, connId)?.profile);
  const source = useQuery({
    queryKey: programSourceKey(connId, program),
    queryFn: () => ipc.programSource(connId!, program),
    enabled: connId !== null,
    staleTime: Infinity,
  });
  const edited = tab.programEdit !== null;
  // While there are changes, what they started from: a newer read must not
  // slip under them.
  const base = tab.programEdit?.before ?? source.data;
  const editable = connId !== null && !!profile && !profile.read_only;
  const copied = useCopy(base);
  const text = () => (edited ? programDrafts.get(tab.id)?.doc.toString() : undefined) ?? base?.code ?? "";
  const save = () => {
    if (!edited || !editable || document.querySelector(".dialog-overlay, .cmdk-overlay")) return true;
    saveProgram(qc, tab.id, writtenCode(text(), base!.code));
    return true;
  };
  const discard = () => {
    // The program is gone from the server: what the change started from may
    // be the last copy of its code, and it stays on screen.
    if (source.isError || !source.data) qc.setQueryData(programSourceKey(connId, program), tab.programEdit!.before);
    useStore.getState().setProgramEdit(tab.id, null);
  };
  useAction("run.refresh", () => {
    if (connId !== null && !edited && !source.isFetching) void source.refetch();
    return true;
  });
  useAction("table.save", save);
  useAction("file.save", save);
  return (
    <div className="results-pane">
      <div className="subtab-bar">
        <span className="program-kind">{t(KIND_LABEL[program.kind])}</span>
        <span className="program-name" dir="auto" title={programTitle(program)}>
          {programTitle(program)}
        </span>
        <div className="spacer" />
        {edited && (
          <span className="pending-bar">
            <span className="pending-count">{t("Code not saved")}</span>
            <button
              className="btn small"
              title={t("Goes back to the code on the server")}
              onClick={discard}
            >
              {t("Discard")}
            </button>
            <button
              className="btn small primary"
              title={withKey(t("Shows the SQL, then saves the code on the server"), "table.save")}
              disabled={!editable}
              onClick={save}
            >
              {t("Save")}
            </button>
          </span>
        )}
        {(program.kind === "procedure" || program.kind === "function") && (
          <button
            className="btn small"
            title={t("Runs the code saved on the server: it asks for the values first")}
            disabled={connId === null || edited}
            onClick={() => void runProgram(connId!, program)}
          >
            <IconPlay /> {t("Run…")}
          </button>
        )}
        <button
          className="btn small"
          disabled={!base}
          title={copied.error ?? undefined}
          onClick={() => copied.copy(text())}
        >
          <IconCopy /> {copied.label(t("Copy"))}
        </button>
        <button
          className="btn small"
          title={withKey(t("Read the code again"), "run.refresh")}
          aria-label={t("Read the code again")}
          disabled={connId === null || edited || source.isFetching}
          onClick={() => void source.refetch()}
        >
          <IconRefresh />
        </button>
        {editable && (
          <button
            className="btn small"
            title={t("Drop…")}
            aria-label={t("Drop…")}
            onClick={() => dropProgram(qc, connId!, program)}
          >
            <IconTrash />
          </button>
        )}
      </div>
      {source.isError && !edited ? (
        <CatalogError
          className="program-error"
          label={t("code not available")}
          error={source.error}
          retrying={source.isFetching}
          onRetry={() => void source.refetch()}
        />
      ) : base ? (
        <CodeEditor tabId={tab.id} base={base} edited={edited} editable={editable} dialect={profile?.dialect ?? ""} />
      ) : (
        <div className="hint">{connId === null ? t("connection closed — reconnect the profile") : t("loading…")}</div>
      )}
    </div>
  );
}

function CodeEditor({
  tabId,
  base,
  edited,
  editable,
  dialect,
}: {
  tabId: string;
  base: ProgramSource;
  edited: boolean;
  editable: boolean;
  dialect: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef({ base, edited });
  latest.current = { base, edited };
  const settings = useSettings((s) => s.settings);
  useAction("editor.search", () => {
    if (!view.current || document.querySelector(".dialog-overlay, .cmdk-overlay")) return false;
    openSearchPanel(view.current);
    return true;
  });
  // Font, keys and language are in the state: made again when they change.
  useEffect(() => {
    const now = latest.current;
    const state = codeEditorState(
      (now.edited && programDrafts.get(tabId)) || shownCode(now.base.code),
      dialect,
      editable
        ? (state) => {
            const { base } = latest.current;
            const same = state.doc.toString() === shownCode(base.code);
            const s = useStore.getState();
            const tab = s.tabs.find((x) => x.id === tabId);
            if (!tab) return;
            if (same) programDrafts.delete(tabId);
            else programDrafts.set(tabId, state);
            if (same === (tab.programEdit === null)) return;
            s.setProgramEdit(tabId, same ? null : { before: base });
            // There is work inside: the next click must not replace it.
            if (!same && tab.preview) makePermanent(tabId);
          }
        : null
    );
    const v = new EditorView({ parent: host.current!, state });
    view.current = v;
    return () => v.destroy();
  }, [tabId, dialect, editable, settings]);
  // Discarded, saved or read again: the text of the server.
  useEffect(() => {
    const v = view.current;
    const code = shownCode(base.code);
    if (edited || !v || v.state.doc.toString() === code) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: code } });
  }, [edited, base.code]);
  return <div className="program-code" ref={host} />;
}
