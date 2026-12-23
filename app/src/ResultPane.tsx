// Results pane of a single statement: grid, banners, errors. Extracted
// from Studio because both the SQL tabs and the Data sub-tab of the table
// tab use it (§9.5) — same events, same rendering.
import { useRef, useState } from "react";
import { ipc, ColumnOut, ErrorOut, PendingValue } from "./ipc";
import { StatementUi, tableMayHaveMore, TabUi } from "./store";
import { stopExecution } from "./sticky";
import GridView, { RowActions, ServerSortProps } from "./GridView";
import InspectPanel from "./InspectPanel";
import PlanView, { PlanBar } from "./PlanView";
import RowPanel, { RowLinks } from "./RowPanel";
import { locale, t, tMsg } from "./i18n";
import { useCopy } from "./copy";

export function StatementPane({
  tab,
  st,
  gridHost,
  gridSize,
  onHeaderContext,
  editable,
  cellEditable,
  onEditCell,
  pendingAt,
  canSetNull,
  columnDefault,
  onEditCells,
  onPasteCells,
  onFilterCell,
  cellActions,
  linkCols,
  onFollowLink,
  rowLinks,
  onNearEnd,
  serverSort,
  extraRows,
  focusCell,
  rowActions,
}: {
  tab: TabUi;
  st: StatementUi;
  gridHost: React.RefObject<HTMLDivElement>;
  gridSize: { w: number; h: number };
  /// Context menu on the header (decision 10): only the table tab passes
  /// it — on SQL tabs the right click has no server actions.
  onHeaderContext?: (col: number, x: number, y: number) => void;
  /// M4: cell editing — the table tab with a PK (decision 6) and the SQL
  /// tab when the result comes from one table with its key (§9.5.1).
  editable?: boolean;
  /// Per column (position): computed columns stay read-only.
  cellEditable?: (col: number) => boolean;
  /// `value === null` = set NULL (context menu / Delete).
  onEditCell?: (row: number, col: number, value: PendingValue) => void;
  /// Pending value of the cell, see GridView.
  pendingAt?: (row: number, col: number) => PendingValue | undefined;
  canSetNull?: (col: number) => boolean;
  /// Default of the column (introspection) for "Set DEFAULT".
  columnDefault?: (col: number) => string | null;
  /// Multi-cell and paste (decision 12): only the table tab passes them.
  onEditCells?: (rect: { x: number; y: number; width: number; height: number }, value: PendingValue) => void;
  onPasteCells?: (row: number, col: number, values: string[][]) => void;
  onFilterCell?: (column: string, value: string | null, exclude: boolean) => void;
  cellActions?: (row: number, col: number) => { label: string; onClick: () => void }[];
  /// Foreign keys drawn as links in the grid (table tab), see GridView.
  linkCols?: ReadonlyMap<number, readonly number[]>;
  onFollowLink?: (row: number, col: number, newTab: boolean) => void;
  /// Records linked to the row (foreign keys), for the row card.
  rowLinks?: (row: number) => RowLinks;
  /// Scroll near the last row: the table tab loads more rows.
  onNearEnd?: () => void;
  /// Table tab: header click = server-side sort.
  serverSort?: ServerSortProps;
  /// Pending new rows and cell to bring on screen, see GridView.
  extraRows?: { after: readonly number[]; cell: (i: number, col: number) => PendingValue };
  focusCell?: { col: number; row: number; nonce: number };
  /// Add / Duplicate / Delete row (table tab), see GridView.
  rowActions?: RowActions;
}) {
  const failed = st.outcome?.kind === "failed" ? st.outcome.error : null;
  // "Explain plan" (§9.5.5): the tree, or the rows the server answered.
  const [rowsView, setRowsView] = useState(false);
  const showPlan = !!st.plan && !rowsView;
  // Inspected cell, tied to the result set: if the result changes (new
  // execution, another statement) the panel disappears by itself.
  const [inspect, setInspect] = useState<{ resultId: number; row: number; col: number } | null>(
    null
  );
  // M3.5: the result sets live in the tab's session. Disconnected tab = no
  // data (statements cleared on disconnect), here connId is needed only
  // when a resultId exists — so it is never null in those branches.
  const connId = tab.connId;
  // Where to inspect: "cell" = value of the cell at the bottom (InspectPanel),
  // "row" = row card on the right (RowPanel). User preference.
  const [inspectMode, setInspectMode] = useState<"cell" | "row">(() =>
    localStorage.getItem("alamo.inspect") === "row" ? "row" : "cell"
  );
  // With the row card, the cell panel opens below it to edit a long value
  // (the card stays): the result set it was opened for.
  const [cardPanel, setCardPanel] = useState<number | null>(null);
  const switchMode = (m: "cell" | "row") => {
    localStorage.setItem("alamo.inspect", m);
    setInspectMode(m);
    setCardPanel(null);
  };
  // Edit in the cell panel (long value, Shift+Enter): the panel opens on
  // the cell and takes the focus (once: the request is dropped as soon as
  // the panel has taken it).
  const [panelFocus, setPanelFocus] = useState(false);
  const editInPanel = (row: number, col: number) => {
    if (st.resultId === null) return;
    setInspect({ resultId: st.resultId, row, col });
    if (inspectMode === "row") setCardPanel(st.resultId);
    setPanelFocus(true);
  };
  const cellPanel = inspectMode === "cell" || (cardPanel !== null && cardPanel === st.resultId);
  // Back from the panel (⌘↵, Esc): the focus returns to the grid, on the
  // same cell.
  const focusGrid = () =>
    gridHost.current?.querySelector<HTMLElement>('canvas[tabindex="0"]')?.focus();
  // Paged SQL tab (row pause): scrolling to the bottom asks
  // for the next page. One request per page: `asked` remembers at how many
  // rows of which result it was already asked (a refresh changes the result
  // under the same pane, §9.5.9).
  const asked = useRef<string | null>(null);
  const execId = tab.execId;
  const sqlNextPage =
    !onNearEnd && st.budgetPaused && st.budgetByRows && connId !== null && execId !== null
      ? () => {
          const page = `${st.resultId}:${st.rows}`;
          if (asked.current === page) return;
          asked.current = page;
          void ipc.budgetMore(connId, execId);
        }
      : undefined;
  // "Load all" clicked for this execution: the pages bar disappears right
  // away, without waiting for the download to finish.
  const [allFor, setAllFor] = useState<number | null>(null);
  // When paged the bar stays even between one page and the next: appearing
  // and disappearing at every page would make the grid jump while scrolling.
  // Stop or Cancel sent: no more pages will come.
  const paged =
    st.budgetByRows && (st.budgetPaused || st.streaming) && allFor !== execId && !tab.stoppingSince;
  // New rows are `st.rows + i`: both panels show their pending values.
  const extraCount = extraRows?.after.length ?? 0;
  const inspecting =
    connId !== null &&
    inspect &&
    inspect.resultId === st.resultId &&
    st.columns &&
    inspect.row < st.rows + extraCount
      ? inspect
      : null;
  const fresh = inspecting !== null && inspecting.row >= st.rows;
  const pendingOf = (row: number, col: number) =>
    row >= st.rows ? extraRows?.cell(row - st.rows, col) : pendingAt?.(row, col);
  const rowEditable = (row: number) => !!editable && !!onEditCell && !rowActions?.deletedAt?.(row);
  return (
    <>
      {st.budgetByRows
        ? paged && <PagesBar tab={tab} st={st} onAll={() => setAllFor(execId)} />
        : st.budgetPaused && <BudgetBanner tab={tab} st={st} />}
      {st.errorPaused && <ErrorPauseBanner tab={tab} st={st} />}
      {failed && <ErrorPanel error={failed} />}
      {st.outcome?.kind === "cancelled" && (
        <div className="banner neutral">
          {t("Cancelled by the user.")}{" "}
          {/* A cancelled export has no result set: its rows are in the
              .part file the notice below names, not in a grid. */}
          {st.rows > 0 && st.outcome.result_id !== null && (
            <>
              {t("The {n} rows already received remain readable (partial).", {
                n: st.rows.toLocaleString(locale()),
              })}
            </>
          )}
        </div>
      )}
      {st.outcome?.kind === "affected" && (
        <div className="banner ok">
          {t("{n} rows affected.", { n: st.outcome.rows.toLocaleString(locale()) })}
        </div>
      )}
      {st.outcome?.kind === "void" && <div className="banner ok">{t("Done.")}</div>}
      {st.outcome?.kind === "exported" && (
        <div className="banner ok">
          {t("{n} rows written to", { n: st.outcome.rows.toLocaleString(locale()) })}{" "}
          <span className="mono">{st.outcome.path}</span>
        </div>
      )}
      {st.outcome?.kind === "skipped" && (
        <div className="banner neutral">
          {t("Not executed: a previous statement failed or was cancelled.")}
        </div>
      )}
      {st.notices.length > 0 && (
        <div className="notices">
          {st.notices.map((n, i) => (
            <div key={i} className={"notice " + n.severity}>
              <span className="sev">{n.severity.toUpperCase()}</span> {tMsg(n.message)}
            </div>
          ))}
        </div>
      )}
      {st.plan && <PlanBar plan={st.plan} showPlan={showPlan} onShowPlan={(v) => setRowsView(!v)} />}
      <div className="grid-row">
      <div className="grid-host" ref={gridHost}>
        {showPlan && st.plan && <PlanView plan={st.plan} />}
        {!showPlan && connId !== null && st.resultId !== null && st.columns && st.rows + extraCount > 0 && (
          <GridView
            connId={connId}
            resultId={st.resultId}
            columns={st.columns}
            rows={st.rows}
            width={gridSize.w}
            height={gridSize.h}
            // Table tab with more pages on the server: the first is "complete"
            // but the local sort sees only the downloaded rows — the badge is needed.
            incomplete={resultIncomplete(st) || tableMayHaveMore(tab)}
            onInspect={(row, col) => {
              if (st.resultId === null) return;
              setInspect({ resultId: st.resultId, row, col });
              setPanelFocus(false);
            }}
            onHeaderContext={onHeaderContext}
            exportName={
              tab.kind === "table" && tab.table
                ? `${tab.table.schema}.${tab.table.name}`
                : (singleSourceTable(st.columns) ?? st.source?.table ?? t("result"))
            }
            widthKey={
              tab.kind === "table" && tab.table
                ? `t:${tab.table.schema}.${tab.table.name}`
                : `s:${tab.id}`
            }
            editable={editable}
            cellEditable={cellEditable}
            onEditInPanel={editable && onEditCell ? editInPanel : undefined}
            onEditCell={onEditCell}
            pendingAt={pendingAt}
            canSetNull={canSetNull}
            columnDefault={columnDefault}
            onEditCells={onEditCells}
            onPasteCells={onPasteCells}
            onFilterCell={onFilterCell}
            cellActions={cellActions}
            linkCols={linkCols}
            onFollowLink={onFollowLink}
            onNearEnd={onNearEnd ?? sqlNextPage}
            serverSort={serverSort}
            extraRows={extraRows}
            focusCell={focusCell}
            rowActions={rowActions}
          />
        )}
        {st.resultId !== null && st.rows === 0 && st.streaming && (
          <div className="hint">{t("waiting for the first rows…")}</div>
        )}
        {st.resultId !== null && st.rows === 0 && extraCount === 0 && !st.streaming && !failed && (
          <div className="hint">{t("0 rows.")}</div>
        )}
      </div>
      {inspecting && inspectMode === "row" && (
        <RowPanel
          connId={connId!}
          resultId={inspecting.resultId}
          columns={st.columns!}
          row={inspecting.row}
          col={inspecting.col}
          onClose={() => {
            setInspect(null);
            setCardPanel(null);
          }}
          onCellMode={() => switchMode("cell")}
          onSelectCol={(col) => setInspect({ ...inspecting, col })}
          links={fresh ? undefined : rowLinks?.(inspecting.row)}
          pendingAt={(col) => pendingOf(inspecting.row, col)}
          fresh={fresh}
          edit={
            rowEditable(inspecting.row)
              ? {
                  onEdit: (col, value) => onEditCell!(inspecting.row, col, value),
                  onEditInPanel: (col) => editInPanel(inspecting.row, col),
                  canSetNull: (col) => canSetNull?.(col) ?? true,
                  cellEditable,
                }
              : undefined
          }
        />
      )}
      </div>
      {inspecting && cellPanel && (
        <InspectPanel
          connId={connId!}
          resultId={inspecting.resultId}
          columns={st.columns!}
          row={inspecting.row}
          col={inspecting.col}
          onClose={inspectMode === "row" ? () => setCardPanel(null) : () => setInspect(null)}
          onRowMode={inspectMode === "cell" ? () => switchMode("row") : undefined}
          editable={rowEditable(inspecting.row)}
          fresh={fresh}
          pending={pendingOf(inspecting.row, inspecting.col)}
          onEdit={onEditCell && ((value) => onEditCell(inspecting.row, inspecting.col, value))}
          focusRequest={panelFocus}
          onFocusTaken={() => setPanelFocus(false)}
          onDone={() => {
            if (inspectMode === "row") setCardPanel(null);
            focusGrid();
          }}
        />
      )}
    </>
  );
}

/// Paged SQL tab (row pause): thin bar, the next rows arrive by scrolling
/// to the bottom; "Load all" removes the pages (export, sort and copy on
/// the whole result). No "Stop": the pause closes by itself with Run,
/// Commit, Rollback, database change or after the timeout.
function PagesBar({ tab, st, onAll }: { tab: TabUi; st: StatementUi; onAll: () => void }) {
  const execId = tab.execId;
  const connId = tab.connId;
  const ok = connId !== null && execId !== null;
  return (
    <div className="banner neutral pages-bar">
      <span>
        {t("First {n} rows — scroll to the bottom to load more.", {
          n: st.rows.toLocaleString(locale()),
        })}
      </span>
      <button
        className="btn small"
        onClick={() => {
          if (!ok) return;
          onAll();
          void ipc.budgetResume(connId, execId);
        }}
      >
        {t("Load all")}
      </button>
    </div>
  );
}

/// Banner of §5: budget reached, the user decides. "Export to file" comes
/// with the export (M4).
function BudgetBanner({ tab, st }: { tab: TabUi; st: StatementUi }) {
  const execId = tab.execId;
  const connId = tab.connId;
  const ok = connId !== null && execId !== null;
  return (
    <div className="banner warn">
      {t("{n} rows loaded, {mb} MB — the soft memory budget has been reached.", {
        n: st.rows.toLocaleString(locale()),
        mb: (st.layoutBytes / 1048576).toFixed(0),
      })}
      <button className="btn" onClick={() => ok && void ipc.budgetResume(connId, execId)}>
        {t("Continue")}
      </button>
      <button className="btn" onClick={() => ok && stopExecution(connId, execId, "stop")}>
        {t("Stop")}
      </button>
    </div>
  );
}

/// A statement of the script failed and the script waits (§6.4). Nothing
/// runs on the server meanwhile; on PostgreSQL inside a transaction the
/// failed statement has already been undone to its savepoint.
function ErrorPauseBanner({ tab, st }: { tab: TabUi; st: StatementUi }) {
  const { connId, execId } = tab;
  if (connId === null || execId === null) return null;
  const left = tab.statements.length - st.index - 1;
  const decide = (d: "stop" | "skip" | "skip_all" | "retry") => {
    if (d === "stop") stopExecution(connId, execId, "stop");
    else void ipc.errorDecision(connId, execId, d);
  };
  return (
    <div className="banner warn error-pause">
      <span>
        {left === 1
          ? t("Statement {n} failed. 1 statement left: what now?", { n: st.index + 1 })
          : t("Statement {n} failed. {left} statements left: what now?", { n: st.index + 1, left })}
      </span>
      <button className="btn" onClick={() => decide("stop")} title={t("The statements after it do not run")}>
        {t("Stop")}
      </button>
      <button className="btn primary" onClick={() => decide("skip")} title={t("Goes on with the next statement")}>
        {t("Skip")}
      </button>
      <button className="btn" onClick={() => decide("skip_all")} title={t("Goes on, and skips the next errors of this script without asking")}>
        {t("Skip all")}
      </button>
      <button className="btn" onClick={() => decide("retry")} title={t("Runs the failed statement again, as it was sent")}>
        {t("Retry")}
      </button>
    </div>
  );
}

/// Hierarchical, never concatenated into one line (§6): message, detail,
/// hint, context kept distinct. Click → position in the editor (§6.1).
export function ErrorPanel({ error }: { error: ErrorOut }) {
  const copied = useCopy();
  // Full text for the Copy button: one line per part, so it can be pasted
  // in a ticket or a chat and read.
  const text = [
    [error.code, tMsg(error.message)].filter(Boolean).join(" "),
    error.detail && tMsg(error.detail),
    error.hint ? `${t("Hint:")} ${tMsg(error.hint)}` : null,
    error.context,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div
      className="error-panel"
      onClick={() => {
        // The message can be selected with the mouse: releasing a selection
        // must not move the cursor in the editor.
        if (window.getSelection()?.toString()) return;
        if (error.statement_char_offset !== null) {
          // The editor is a singleton in the Studio module: reach it via an event.
          window.dispatchEvent(
            new CustomEvent("alamo:show-error", {
              detail: { offset: error.statement_char_offset, pos: error.position_char },
            })
          );
        }
      }}
      title={error.statement_char_offset !== null ? t("Click to highlight in the editor") : undefined}
    >
      <div className="error-head">
        {error.code && <span className="error-code">{error.code}</span>}
        <span className="error-message">{tMsg(error.message)}</span>
        <div className="spacer" />
        <button
          className="btn small error-copy"
          title={copied.error ?? t("Copy the error message")}
          onClick={(e) => {
            e.stopPropagation();
            copied.copy(text);
          }}
        >
          {copied.label(t("Copy"))}
        </button>
      </div>
      {error.detail && <div className="error-detail">{tMsg(error.detail)}</div>}
      {error.hint && <div className="error-hint">{t("Hint:")} {tMsg(error.hint)}</div>}
      {error.context && <pre className="error-context">{error.context}</pre>}
    </div>
  );
}

/// §7.3: the incompleteness flag propagates to the local sort — the badge
/// "only the N downloaded rows sorted" comes from here.
export function resultIncomplete(st: StatementUi): boolean {
  if (st.streaming || st.budgetPaused) return true;
  if (st.outcome?.kind === "cancelled") return true;
  if (st.outcome?.kind === "row_set") return st.outcome.state !== "complete";
  return false;
}

/// Name for the INSERT export of a query: the source table if ALL the
/// columns come from it (`SELECT * FROM t`); with joins, computed columns
/// or unknown source (PG) `null` and it stays "result".
export function singleSourceTable(columns: ColumnOut[] | null | undefined): string | null {
  const first = columns?.[0]?.source_table ?? null;
  if (first === null || !columns!.every((c) => c.source_table === first)) return null;
  return first;
}
