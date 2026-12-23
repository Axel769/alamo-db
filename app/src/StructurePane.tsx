/// Structure sub-tab of the table tab (§9.5.8): columns, indexes and
/// outgoing foreign keys, read in one call and changed in place. The
/// changes stay a draft on the tab (`structEdit`) until Save shows their SQL,
/// written live in the panel beside them.

import { useEffect, useRef, useState } from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { ColumnDef, DdlSql, ErrorOut, ForeignKeyOut, ipc, TableDef } from "./ipc";
import { connById, TableRef, TabUi, useStore } from "./store";
import { locale, t, tMsg } from "./i18n";
import { useAction, withKey } from "./keymap";
import { asErrorOut } from "./errors";
import { engineName, engineOf, transactionalDdl } from "./engines";
import { sqlPieces } from "./editor";
import { makePermanent, openProgramPreview, persistWorkspace, releaseTabResults } from "./tabs";
import { triggerRef } from "./programs";
import { newProgram } from "./schemaActions";
import { DdlChip, openDdl } from "./DdlDialog";
import { invalidateTable } from "./schemaCache";
import { useCopy } from "./copy";
import CatalogError from "./CatalogError";
import { IconGrip, IconKey, IconPlus, IconTrash, IconUndo, IconX } from "./icons";
import {
  addColumn,
  addForeignKey,
  addIndex,
  columnState,
  ddlRequestOf,
  FK_ACTIONS,
  moveColumn,
  orNull,
  removeColumn,
  removeForeignKey,
  removeIndex,
  restoreColumn,
  revertColumn,
  sameDef,
  setColumn,
  setForeignKey,
  setIndex,
  summarize,
  togglePrimary,
  typeFamily,
} from "./structureEdit";

/// Query key of the structure: the ⟳ of the tab and a saved change
/// invalidate it.
export const structureKey = (connId: number | null, table: TableRef) => ["structure", connId, table.schema, table.name];

export const triggersKey = (connId: number | null, table: TableRef) => ["triggers", connId, table.schema, table.name];

type Update = (fn: (d: TableDef) => TableDef) => void;

/// How many changes the tab's draft holds: the bar and the sub-tab say it.
export const draftChanges = (tab: TabUi): number =>
  tab.structEdit ? summarize(tab.structEdit.before, tab.structEdit.after).total : 0;

export default function StructurePane({ connId, tab }: { connId: number; tab: TabUi }) {
  const table = tab.table!;
  const creating = tab.structEdit !== null && tab.structEdit.before === null;
  const q = useQuery({
    queryKey: structureKey(connId, table),
    queryFn: () => ipc.tableStructure(connId, table.schema, table.name),
    staleTime: Infinity,
    enabled: !creating,
  });
  const rels = useQuery({
    queryKey: ["relations", connId, table.schema],
    queryFn: () => ipc.schemaRelations(connId, table.schema),
    staleTime: Infinity,
  });
  const profile = useStore((s) => connById(s, connId)?.profile ?? null);
  const qc = useQueryClient();

  useAction("table.save", () => {
    if (!tab.structEdit) return false;
    saveStructure(tab.id, connId, qc);
    return true;
  });

  const base = creating ? null : (tab.structEdit?.before ?? q.data ?? null);
  const def = tab.structEdit?.after ?? q.data ?? null;
  if (!creating) {
    if (q.isLoading) return <div className="hint">{t("loading…")}</div>;
    if (q.isError) return <div className="hint">{t("structure not available")}</div>;
  }
  if (!def) return <div className="hint">{t("The table no longer exists. Reload the tree.")}</div>;

  // Only tables, never views, and not on a read-only profile.
  const kind = rels.data?.find((r) => r.name === table.name)?.kind;
  const editable = !profile?.read_only && (creating || kind === "table");
  const update: Update = (fn) => {
    const next = fn(def);
    const s = useStore.getState();
    // There is work inside: the next click in the tree must not replace it.
    if (tab.preview) makePermanent(tab.id);
    if (base && sameDef(next, base)) s.setStructEdit(tab.id, null);
    else s.setStructEdit(tab.id, { before: base, after: next });
  };
  const engine = engineOf(profile?.dialect ?? "");
  return (
    <div className="structure-pane struct-layout">
      <div className="struct-main">
        <TableOptions def={def} editable={editable} update={update} tableOptions={!!engine?.table_options} />
        <ColumnsSection
          def={def}
          base={base}
          editable={editable}
          update={update}
          types={engine?.column_types ?? []}
          collation={!!engine?.column_collation}
          order={!!engine?.column_order}
        />
        <div className="struct-sections">
          <IndexesSection def={def} editable={editable} update={update} />
          <ForeignKeysSection
            def={def}
            editable={editable}
            update={update}
            connId={connId}
            tables={(rels.data ?? []).filter((r) => r.kind === "table").map((r) => r.name)}
          />
          {!creating && <TriggersSection connId={connId} table={table} readOnly={!!profile?.read_only} />}
        </div>
      </div>
      {tab.structEdit && <LiveSql connId={connId} tab={tab} />}
    </div>
  );
}

/// The draft's bar in the sub-tab strip: how many changes, Discard, Save.
/// Nothing without a draft.
export function StructureBar({ tab, connId }: { tab: TabUi; connId: number | null }) {
  const qc = useQueryClient();
  if (!tab.structEdit) return null;
  const n = draftChanges(tab);
  return (
    <span className="pending-bar">
      <span className="pending-count">
        {tab.structEdit.before === null
          ? t("New table, not created yet")
          : n === 1
            ? t("1 unsaved change")
            : t("{n} unsaved changes", { n: n.toLocaleString(locale()) })}
      </span>
      <button
        className="btn small"
        title={t("Discards the changes to the structure")}
        onClick={() => useStore.getState().setStructEdit(tab.id, null)}
      >
        {t("Discard")}
      </button>
      <button
        className="btn small primary"
        title={withKey(t("Shows the SQL, then changes the table"), "table.save")}
        disabled={connId === null}
        onClick={() => connId !== null && saveStructure(tab.id, connId, qc)}
      >
        {t("Save")}
      </button>
    </span>
  );
}

/// Save: the SQL in the confirmation, then the run. A change that ran,
/// even in part, ends the draft: what is on the server is read again. One
/// that changed nothing (refused, rolled back) stays to be fixed.
export function saveStructure(tabId: string, connId: number, qc: QueryClient): void {
  const tab = useStore.getState().tabs.find((x) => x.id === tabId);
  const edit = tab?.structEdit;
  if (!tab || !edit || !tab.table) return;
  const from = tab.table;
  const to: TableRef = { schema: edit.after.schema, name: edit.after.name };
  const sum = summarize(edit.before, edit.after);
  const dropped = edit.before
    ? edit.before.columns.filter((c) => !edit.after.columns.some((a) => a.origin === c.origin)).map((c) => c.name)
    : [];
  openDdl({
    connId,
    build: () => ddlRequestOf(edit),
    title: edit.before
      ? t("Change table {name}", { name: from.name })
      : t("Create table {name}", { name: to.name }),
    summary: edit.before ? summaryChips(sum) : [{ text: t("{n} columns", { n: sum.added }), tone: "new" }],
    warning:
      dropped.length > 0
        ? t("Dropped with their data: {cols}.", { cols: dropped.join(", ") })
        : undefined,
    onDone: (r) => {
      invalidateTable(qc, connId, from.schema, from.name);
      if (to.name !== from.name) invalidateTable(qc, connId, to.schema, to.name);
      if (r.error && (r.rolled_back || r.applied.length === 0)) return;
      const s = useStore.getState();
      s.setStructEdit(tabId, null);
      if (!r.error && to.name !== from.name) s.tableRenamed(connId, from, to);
      persistWorkspace();
      // The data on screen has the old columns: it loads again.
      const now = s.tabs.find((x) => x.id === tabId);
      if (now && now.statements.length > 0 && !now.running) {
        releaseTabResults(now);
        s.clearStatements(tabId);
      }
    },
  });
}

function summaryChips(s: ReturnType<typeof summarize>): DdlChip[] {
  const chips: DdlChip[] = [];
  const add = (n: number, one: string, many: string, tone: DdlChip["tone"]) =>
    n > 0 && chips.push({ text: n === 1 ? t(one) : t(many, { n }), tone });
  add(s.added, "+1 column", "+{n} columns", "new");
  add(s.renamed, "1 renamed", "{n} renamed", "changed");
  add(s.changed, "1 column changed", "{n} columns changed", "changed");
  add(s.dropped, "−1 column", "−{n} columns", "dropped");
  add(s.indexes, "1 index", "{n} indexes", "plain");
  add(s.foreignKeys, "1 foreign key", "{n} foreign keys", "plain");
  add(s.table, "table options", "table options", "plain");
  return chips;
}

/// A text value: an input while editing, the text otherwise.
function TextCell({
  value,
  editable,
  onChange,
  mono,
  placeholder,
  list,
  disabled,
  className,
  label,
}: {
  value: string;
  editable: boolean;
  onChange: (v: string) => void;
  mono?: boolean;
  placeholder?: string;
  list?: string;
  disabled?: boolean;
  className?: string;
  label?: string;
}) {
  const cls = (mono ? "mono " : "") + (className ?? "");
  if (!editable) return <span className={cls || undefined}>{value}</span>;
  return (
    <input
      className={"struct-input " + cls}
      value={value}
      placeholder={placeholder}
      list={list}
      disabled={disabled}
      aria-label={label}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function TableOptions({
  def,
  editable,
  update,
  tableOptions,
}: {
  def: TableDef;
  editable: boolean;
  update: Update;
  tableOptions: boolean;
}) {
  const field = (label: string, value: string | null, set: (v: string | null) => TableDef, cls: string, mono = true) => (
    <label className={"struct-option " + cls}>
      <span>{label}</span>
      {editable ? (
        <input
          className={"struct-field" + (mono ? " mono" : "")}
          value={value ?? ""}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => update(() => set(orNull(e.target.value)))}
        />
      ) : (
        <span className={"struct-value" + (mono ? " mono" : "")}>{value || "—"}</span>
      )}
    </label>
  );
  return (
    <div className="struct-card">
      <label className="struct-option struct-name">
        <span>{t("Table")}</span>
        <span className="struct-qualified">
          <span className="mono muted">{def.schema} .</span>
          {editable ? (
            <input
              className="struct-field mono"
              value={def.name}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => update((d) => ({ ...d, name: e.target.value }))}
            />
          ) : (
            <span className="struct-value mono">{def.name}</span>
          )}
        </span>
      </label>
      {field(t("Comment"), def.comment, (v) => ({ ...def, comment: v }), "struct-grow", false)}
      {tableOptions && field(t("Engine"), def.engine, (v) => ({ ...def, engine: v }), "struct-engine")}
      {tableOptions && field(t("Collation"), def.collation, (v) => ({ ...def, collation: v }), "struct-coll")}
    </div>
  );
}

type Row = { kind: "col"; c: ColumnDef; i: number } | { kind: "dropped"; c: ColumnDef };

/// The rows as shown: the columns of the draft, and each dropped one where
/// it was, struck through until Save.
function rowsOf(def: TableDef, base: TableDef | null): Row[] {
  const rows: Row[] = def.columns.map((c, i) => ({ kind: "col", c, i }));
  if (!base) return rows;
  const kept = new Set(def.columns.map((c) => c.origin));
  base.columns.forEach((d, bi) => {
    if (kept.has(d.origin)) return;
    let at = 0;
    for (let k = bi - 1; k >= 0; k--) {
      const j = rows.findIndex((r) => r.c.origin === base.columns[k].origin);
      if (j >= 0) {
        at = j + 1;
        break;
      }
    }
    rows.splice(at, 0, { kind: "dropped", c: d });
  });
  return rows;
}

function SectionHead({
  title,
  count,
  note,
  add,
  addLabel,
}: {
  title: string;
  count: number;
  note?: string;
  add?: () => void;
  addLabel?: string;
}) {
  return (
    <div className="struct-head">
      <h3>
        {title} <span className="struct-count">{count}</span>
      </h3>
      {note && <span className="struct-note">{note}</span>}
      <div className="spacer" />
      {add && (
        <button className="btn small" onClick={add}>
          <IconPlus />
          {addLabel}
        </button>
      )}
    </div>
  );
}

function ColumnsSection({
  def,
  base,
  editable,
  update,
  types,
  collation,
  order,
}: {
  def: TableDef;
  base: TableDef | null;
  editable: boolean;
  update: Update;
  types: string[];
  collation: boolean;
  order: boolean;
}) {
  const pk = new Set(def.primary_key?.columns ?? []);
  const showCollation = collation && (editable || def.columns.some((c) => c.collation));
  const set = (i: number, patch: Partial<ColumnDef>) => update((d) => setColumn(d, i, patch));
  // Without `column_order` a new column can only go at the end: it moves
  // only among the new ones, after the existing columns.
  const canMove = (from: number, to: number) =>
    to >= 0 &&
    to < def.columns.length &&
    to !== from &&
    (order || (def.columns[from].origin === null && def.columns[to].origin === null));
  const movable = (i: number) => canMove(i, i - 1) || canMove(i, i + 1);

  // Dragging by the grip: pointer events (HTML5 drag and drop is taken by
  // the webview's file drop), the target from the rows' positions.
  const body = useRef<HTMLTableSectionElement>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const targetAt = (y: number, from: number): number => {
    const trs = [...(body.current?.querySelectorAll<HTMLTableRowElement>("tr[data-col]") ?? [])];
    let to = from;
    for (const tr of trs) {
      const r = tr.getBoundingClientRect();
      const i = Number(tr.dataset.col);
      if (y >= r.top && y < r.bottom) to = i;
    }
    if (trs.length > 0) {
      if (y < trs[0].getBoundingClientRect().top) to = 0;
      if (y >= trs[trs.length - 1].getBoundingClientRect().bottom) to = def.columns.length - 1;
    }
    return canMove(from, to) ? to : from;
  };

  const rows = rowsOf(def, base);
  const colCount = 8 + (showCollation ? 1 : 0) + (editable ? 1 : 0);
  return (
    <section className="struct-section">
      <SectionHead
        title={t("Columns")}
        count={def.columns.length}
        note={editable ? t("Drag ⋮⋮ to change the order · types are suggested as you type") : undefined}
        add={editable ? () => update((d) => addColumn(d, types[0] ?? "")) : undefined}
        addLabel={t("Column")}
      />
      <datalist id="struct-types">
        {types.map((ty) => (
          <option key={ty} value={ty} />
        ))}
      </datalist>
      <div className="struct-scroll">
        <table className="struct-table">
          <thead>
            <tr>
              <th scope="col" className="struct-narrow">
                {editable ? "" : "#"}
              </th>
              <th scope="col" className="struct-narrow">
                PK
              </th>
              <th scope="col">{t("Name")}</th>
              <th scope="col">{t("Type")}</th>
              <th scope="col">{t("Null")}</th>
              <th scope="col">{t("Default")}</th>
              <th scope="col">{t("Auto inc.")}</th>
              {showCollation && <th scope="col">{t("Collation")}</th>}
              <th scope="col">{t("Comment")}</th>
              {editable && <th scope="col" className="struct-narrow"></th>}
            </tr>
          </thead>
          <tbody ref={body}>
            {rows.map((row) => {
              if (row.kind === "dropped") {
                const c = row.c;
                return (
                  <tr key={`d-${c.origin}`} className="struct-dropped">
                    <td></td>
                    <td></td>
                    <td>
                      <span className="mono struck">{c.name}</span>
                    </td>
                    <td>
                      <span className="mono struck">{c.data_type}</span>
                    </td>
                    <td colSpan={colCount - 5}>
                      <span className="struct-tag dropped">{t("TO DROP")}</span>
                    </td>
                    <td className="struct-tools">
                      <button
                        className="btn small link"
                        onClick={() => update((d) => restoreColumn(d, base!, c.origin!))}
                      >
                        {t("Restore")}
                      </button>
                    </td>
                  </tr>
                );
              }
              const { c, i } = row;
              const state = columnState(base, c);
              const gen = c.generated !== null;
              const was = state === "renamed" ? base?.columns.find((b) => b.origin === c.origin)?.name : undefined;
              const dragCls =
                drag && drag.to === i && drag.from !== i ? (drag.to > drag.from ? " drop-after" : " drop-before") : "";
              return (
                <tr
                  key={c.origin ?? `new-${i}`}
                  data-col={i}
                  className={(state ? `struct-${state === "renamed" ? "changed" : state}` : "") + dragCls}
                >
                  <td className="struct-narrow">
                    {editable ? (
                      <button
                        className="struct-grip"
                        aria-label={t("Move {name} (arrow keys or drag)", { name: c.name })}
                        disabled={!movable(i)}
                        onKeyDown={(e) => {
                          const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : null;
                          if (to === null || !canMove(i, to)) return;
                          e.preventDefault();
                          update((d) => moveColumn(d, i, to));
                        }}
                        onPointerDown={(e) => {
                          if (!movable(i)) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          setDrag({ from: i, to: i });
                        }}
                        onPointerMove={(e) => drag && setDrag({ from: drag.from, to: targetAt(e.clientY, drag.from) })}
                        onPointerUp={() => {
                          if (drag && drag.to !== drag.from) update((d) => moveColumn(d, drag.from, drag.to));
                          setDrag(null);
                        }}
                        onPointerCancel={() => setDrag(null)}
                      >
                        <IconGrip />
                      </button>
                    ) : (
                      <span className="muted">{i + 1}</span>
                    )}
                  </td>
                  <td className="struct-narrow">
                    <button
                      className={"struct-pk" + (pk.has(c.name) ? " on" : "")}
                      aria-pressed={pk.has(c.name)}
                      aria-label={t("Primary key")}
                      title={t("Primary key")}
                      disabled={!editable || gen}
                      onClick={() => update((d) => togglePrimary(d, c.name))}
                    >
                      {pk.has(c.name) && <IconKey />}
                    </button>
                  </td>
                  <td>
                    <div className="struct-name-cell">
                      <TextCell
                        value={c.name}
                        editable={editable}
                        mono
                        label={t("Name")}
                        onChange={(v) => set(i, { name: v })}
                      />
                      {state === "new" && <span className="struct-tag new">{t("NEW")}</span>}
                    </div>
                    {was && <div className="struct-was">{t("was {name}", { name: was })}</div>}
                  </td>
                  <td>
                    <TextCell
                      value={c.data_type}
                      editable={editable}
                      mono
                      list="struct-types"
                      disabled={gen}
                      label={t("Type")}
                      className={"type-" + typeFamily(c.data_type)}
                      onChange={(v) => set(i, { data_type: v })}
                    />
                  </td>
                  <td>
                    <button
                      className={"struct-null" + (c.nullable ? "" : " on")}
                      aria-pressed={!c.nullable}
                      disabled={!editable}
                      title={c.nullable ? t("Accepts NULL: click for NOT NULL") : t("NOT NULL: click to accept NULL")}
                      onClick={() => set(i, { nullable: !c.nullable })}
                    >
                      {c.nullable ? "NULL" : "NOT NULL"}
                    </button>
                  </td>
                  <td>
                    {gen ? (
                      <span className="mono muted">
                        AS {c.generated!.expression}
                        {c.generated!.stored ? " STORED" : ""}
                      </span>
                    ) : (
                      <TextCell
                        value={c.default ?? ""}
                        editable={editable}
                        mono
                        label={t("Default")}
                        placeholder={editable ? "—" : undefined}
                        onChange={(v) => set(i, { default: orNull(v) })}
                      />
                    )}
                    {c.on_update && <div className="struct-was mono">ON UPDATE {c.on_update}</div>}
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={t("Auto increment")}
                      checked={c.auto_increment}
                      disabled={!editable || gen}
                      onChange={() => set(i, { auto_increment: !c.auto_increment })}
                    />
                  </td>
                  {showCollation && (
                    <td>
                      <TextCell
                        value={c.collation ?? ""}
                        editable={editable}
                        mono
                        label={t("Collation")}
                        className="muted"
                        onChange={(v) => set(i, { collation: orNull(v) })}
                      />
                    </td>
                  )}
                  <td>
                    <TextCell
                      value={c.comment ?? ""}
                      editable={editable}
                      label={t("Comment")}
                      onChange={(v) => set(i, { comment: orNull(v) })}
                    />
                  </td>
                  {editable && (
                    <td className="struct-tools">
                      {(state === "changed" || state === "renamed") && (
                        <button
                          className="struct-icon"
                          aria-label={t("Undo the changes to {name}", { name: c.name })}
                          title={t("Undo the changes to {name}", { name: c.name })}
                          onClick={() => update((d) => revertColumn(d, i, base!))}
                        >
                          <IconUndo />
                        </button>
                      )}
                      <button
                        className="struct-icon"
                        aria-label={t("Drop the column {name}", { name: c.name })}
                        title={t("Drop the column {name}", { name: c.name })}
                        onClick={() => update((d) => removeColumn(d, i))}
                      >
                        <IconTrash />
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/// Columns of an index as chips: × takes one out, the menu adds one.
function ColumnsPicker({
  value,
  options,
  editable,
  onChange,
}: {
  value: string[];
  options: string[];
  editable: boolean;
  onChange: (cols: string[]) => void;
}) {
  const free = options.filter((o) => !value.includes(o));
  return (
    <span className="struct-chips">
      {value.map((c) => (
        <span key={c} className="struct-chip mono">
          {c}
          {editable && (
            <button className="chip-x" aria-label={t("Remove {col}", { col: c })} onClick={() => onChange(value.filter((x) => x !== c))}>
              <IconX />
            </button>
          )}
        </span>
      ))}
      {editable && free.length > 0 && (
        <select
          className="struct-add"
          value=""
          aria-label={t("Add a column")}
          onChange={(e) => e.target.value && onChange([...value, e.target.value])}
        >
          <option value="">{t("+ column")}</option>
          {free.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      )}
    </span>
  );
}

function IndexesSection({ def, editable, update }: { def: TableDef; editable: boolean; update: Update }) {
  const names = def.columns.map((c) => c.name);
  const count = def.indexes.length + (def.primary_key ? 1 : 0);
  return (
    <section className="struct-section">
      <SectionHead
        title={t("Indexes")}
        count={count}
        add={editable ? () => update(addIndex) : undefined}
        addLabel={t("Index")}
      />
      {count === 0 ? (
        <div className="struct-empty">{t("No indexes")}</div>
      ) : (
        <table className="struct-table">
          <thead>
            <tr>
              <th scope="col">{t("Name")}</th>
              <th scope="col">{t("Columns")}</th>
              <th scope="col">{t("Kind")}</th>
              {editable && <th scope="col" className="struct-narrow"></th>}
            </tr>
          </thead>
          <tbody>
            {def.primary_key && (
              <tr>
                <td className="mono">{def.primary_key.name || "PRIMARY"}</td>
                <td>
                  <ColumnsPicker value={def.primary_key.columns} options={[]} editable={false} onChange={() => {}} />
                </td>
                <td className="struct-kind primary">{t("Primary")}</td>
                {editable && <td></td>}
              </tr>
            )}
            {def.indexes.map((ix, i) => (
              <tr key={i}>
                <td>
                  <TextCell
                    value={ix.name}
                    editable={editable && !ix.advanced}
                    mono
                    label={t("Name")}
                    onChange={(v) => update((d) => setIndex(d, i, { name: v }))}
                  />
                </td>
                <td>
                  {ix.advanced ? (
                    <span className="mono" title={t("Change this index with SQL: its parts are not plain columns")}>
                      {ix.definition}
                    </span>
                  ) : (
                    <ColumnsPicker
                      value={ix.columns}
                      options={names}
                      editable={editable}
                      onChange={(cols) => update((d) => setIndex(d, i, { columns: cols }))}
                    />
                  )}
                </td>
                <td className="struct-kind">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={ix.unique}
                      disabled={!editable || ix.advanced}
                      onChange={() => update((d) => setIndex(d, i, { unique: !ix.unique }))}
                    />
                    {t("Unique")}
                  </label>
                  {ix.method && <span className="muted"> · {ix.method}</span>}
                </td>
                {editable && (
                  <td className="struct-tools">
                    <button
                      className="struct-icon"
                      aria-label={t("Drop the index {name}", { name: ix.name })}
                      title={t("Drop the index {name}", { name: ix.name })}
                      onClick={() => update((d) => removeIndex(d, i))}
                    >
                      <IconTrash />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ForeignKeysSection({
  def,
  editable,
  update,
  connId,
  tables,
}: {
  def: TableDef;
  editable: boolean;
  update: Update;
  connId: number;
  tables: string[];
}) {
  return (
    <section className="struct-section">
      <SectionHead
        title={t("Foreign keys")}
        count={def.foreign_keys.length}
        add={editable ? () => update(addForeignKey) : undefined}
        addLabel={t("Foreign key")}
      />
      {def.foreign_keys.length === 0 ? (
        <div className="struct-empty">{t("No foreign keys")}</div>
      ) : (
        <table className="struct-table">
          <thead>
            <tr>
              <th scope="col">{t("Link")}</th>
              <th scope="col">{t("On delete")}</th>
              <th scope="col">{t("On update")}</th>
              {editable && <th scope="col" className="struct-narrow"></th>}
            </tr>
          </thead>
          <tbody>
            {def.foreign_keys.map((fk, i) => (
              <ForeignKeyRow
                key={i}
                fk={fk}
                def={def}
                editable={editable}
                connId={connId}
                tables={tables}
                set={(patch) => update((d) => setForeignKey(d, i, patch))}
                remove={() => update((d) => removeForeignKey(d, i))}
              />
            ))}
          </tbody>
        </table>
      )}
      <datalist id="struct-tables">
        {tables.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </section>
  );
}

/// The table's triggers, apart from the draft: they are not part of
/// `TableDef`. Each one is changed in the tab with its code.
function TriggersSection({ connId, table, readOnly }: { connId: number; table: TableRef; readOnly: boolean }) {
  const q = useQuery({
    queryKey: triggersKey(connId, table),
    queryFn: () => ipc.tableTriggers(connId, table.schema, table.name),
    staleTime: Infinity,
  });
  if (q.isError)
    return (
      <section className="struct-section">
        <CatalogError
          label={t("triggers unavailable")}
          error={q.error}
          retrying={q.isFetching}
          onRetry={() => void q.refetch()}
        />
      </section>
    );
  if (!q.data) return null;
  const calls = q.data.some((g) => g.function !== null);
  return (
    <section className="struct-section">
      <SectionHead
        title={t("Triggers")}
        count={q.data.length}
        add={readOnly ? undefined : () => void newProgram(connId, "trigger", table.schema, table.name)}
        addLabel={t("Trigger")}
      />
      {q.data.length === 0 ? (
        <div className="struct-empty">{t("No triggers that this user can see")}</div>
      ) : (
        <table className="struct-table">
          <thead>
            <tr>
              <th scope="col">{t("Name")}</th>
              <th scope="col">{t("When")}</th>
              {calls && <th scope="col">{t("Function")}</th>}
            </tr>
          </thead>
          <tbody>
            {q.data.map((g) => (
              <tr key={g.name}>
                <td className="mono">
                  <button
                    className="btn link small mono"
                    title={t("Open the code")}
                    onClick={() => {
                      // The table one comes from stays open too.
                      makePermanent(useStore.getState().activeTabId);
                      makePermanent(openProgramPreview(connId, triggerRef(table.schema, table.name, g.name)));
                    }}
                  >
                    {g.name}
                  </button>
                  {!g.enabled && <span className="struct-note"> · {t("disabled")}</span>}
                </td>
                <td className="mono">
                  {g.timing} {g.events.join(" OR ")}
                  <span className="struct-note"> · {g.per_row ? "FOR EACH ROW" : "FOR EACH STATEMENT"}</span>
                </td>
                {calls && <td className="mono">{g.function}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ForeignKeyRow({
  fk,
  def,
  editable,
  connId,
  tables,
  set,
  remove,
}: {
  fk: ForeignKeyOut;
  def: TableDef;
  editable: boolean;
  connId: number;
  tables: string[];
  set: (patch: Partial<ForeignKeyOut>) => void;
  remove: () => void;
}) {
  // The referenced table's columns, once it is one the schema has; the
  // table itself (self-reference) offers its columns as edited.
  const self = fk.ref_table === def.name && fk.ref_schema === def.schema;
  const known = fk.ref_table !== "" && (fk.ref_schema !== def.schema || tables.includes(fk.ref_table));
  const refCols = useQuery({
    queryKey: ["columns", connId, fk.ref_schema, fk.ref_table],
    queryFn: () => ipc.schemaColumns(connId, fk.ref_schema, fk.ref_table),
    staleTime: Infinity,
    enabled: editable && known && !self,
  });
  const refNames = self ? def.columns.map((c) => c.name) : (refCols.data ?? []).map((c) => c.name);
  const pairs = fk.columns.map((c, i) => [c, fk.ref_columns[i] ?? ""] as const);
  const refTable = (fk.ref_schema !== def.schema ? `${fk.ref_schema}.` : "") + fk.ref_table;
  const setPair = (i: number, col: string, ref: string) =>
    set({
      columns: fk.columns.map((c, j) => (j === i ? col : c)),
      ref_columns: fk.ref_columns.map((c, j) => (j === i ? ref : c)),
    });
  const action = (value: ForeignKeyOut["on_delete"], label: string, onChange: (v: ForeignKeyOut["on_delete"]) => void) =>
    editable ? (
      <select
        className="struct-select mono"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value as ForeignKeyOut["on_delete"])}
      >
        {FK_ACTIONS.map((a) => (
          <option key={a.value} value={a.value}>
            {a.sql}
          </option>
        ))}
      </select>
    ) : (
      <span className="mono">{FK_ACTIONS.find((a) => a.value === value)?.sql}</span>
    );
  const colSelect = (value: string, options: string[], onChange: (v: string) => void, label: string) => (
    <select className="struct-select mono" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {!options.includes(value) && <option value={value}>{value || "…"}</option>}
      {options.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
  return (
    <tr>
      <td>
        {editable ? (
          <div className="struct-link">
            <div className="struct-pairs">
              {pairs.map(([c, r], i) => (
                <span key={i} className="struct-pair">
                  {colSelect(
                    c,
                    def.columns.map((x) => x.name),
                    (v) => setPair(i, v, r),
                    t("Column")
                  )}
                  <span className="muted">→</span>
                  {i === 0 ? (
                    <TextCell
                      value={fk.ref_table}
                      editable
                      mono
                      list="struct-tables"
                      label={t("Referenced table")}
                      placeholder={t("table")}
                      className="struct-ref-table"
                      onChange={(v) => set({ ref_table: v, ref_columns: fk.ref_columns.map(() => "") })}
                    />
                  ) : (
                    <span className="mono muted">{refTable}</span>
                  )}
                  <span className="muted">.</span>
                  {colSelect(r, refNames, (v) => setPair(i, c, v), t("Referenced column"))}
                  {pairs.length > 1 && (
                    <button
                      className="chip-x"
                      aria-label={t("Remove the pair")}
                      onClick={() =>
                        set({
                          columns: fk.columns.filter((_, j) => j !== i),
                          ref_columns: fk.ref_columns.filter((_, j) => j !== i),
                        })
                      }
                    >
                      <IconX />
                    </button>
                  )}
                </span>
              ))}
              <button
                className="btn small link"
                onClick={() => set({ columns: [...fk.columns, ""], ref_columns: [...fk.ref_columns, ""] })}
              >
                {t("+ column")}
              </button>
            </div>
            <TextCell value={fk.name} editable mono label={t("Name")} className="struct-fk-name" onChange={(v) => set({ name: v })} />
          </div>
        ) : (
          <div className="struct-link">
            <span className="mono">
              {pairs.map(([c, r]) => `${c} → ${refTable}.${r}`).join(", ")}
            </span>
            <span className="struct-fk-name mono">{fk.name}</span>
          </div>
        )}
      </td>
      <td>{action(fk.on_delete, t("On delete"), (v) => set({ on_delete: v }))}</td>
      <td>{action(fk.on_update, t("On update"), (v) => set({ on_update: v }))}</td>
      {editable && (
        <td className="struct-tools">
          <button
            className="struct-icon"
            aria-label={t("Drop the foreign key {name}", { name: fk.name })}
            title={t("Drop the foreign key {name}", { name: fk.name })}
            onClick={remove}
          >
            <IconTrash />
          </button>
        </td>
      )}
    </tr>
  );
}

/// The SQL Save would run, written by the backend as the draft changes; or
/// what keeps it from being written. Beside the editor, with what a failure
/// would leave behind on this engine.
function LiveSql({ connId, tab }: { connId: number; tab: TabUi }) {
  const edit = tab.structEdit!;
  const dialect = useStore((s) => connById(s, connId)?.profile.dialect ?? "");
  const [sql, setSql] = useState<DdlSql | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  const key = JSON.stringify(edit);
  const copy = useCopy(key);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      ipc.ddlSql(connId, ddlRequestOf(edit)).then(
        (s) => {
          if (!live) return;
          setSql(s);
          setError(null);
        },
        (e) => {
          if (!live) return;
          setSql(null);
          setError(asErrorOut(e));
        }
      );
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, key]);
  const n = sql?.statements.length ?? 0;
  const text = sql?.script ?? "";
  return (
    <aside className="struct-sql" aria-label={t("SQL to run")}>
      <div className="struct-sql-head">
        <h3>{t("SQL to run")}</h3>
        {n > 0 && (
          <span className="struct-chip-count">
            {n === 1 ? t("1 statement") : t("{n} statements", { n })}
          </span>
        )}
        <div className="spacer" />
        {n > 0 && (
          <button className="btn small" title={copy.error ?? undefined} onClick={() => copy.copy(text)}>
            {copy.label(t("Copy"))}
          </button>
        )}
      </div>
      {error ? (
        <div className="banner neutral">{tMsg(error.message)}</div>
      ) : sql && n === 0 ? (
        <div className="struct-empty">{t("Nothing to change.")}</div>
      ) : (
        <pre className="struct-sql-text">
          {sqlPieces(text, dialect).map((p, i) => (
            <span key={i} className={p.cls || undefined}>
              {p.text}
            </span>
          ))}
        </pre>
      )}
      {n > 1 && !transactionalDdl(dialect) && (
        <div className="banner warn">
          {t("{engine} does not roll back DDL: if a statement fails, the ones before it stay applied. The outcome says which.", {
            engine: engineName(dialect),
          })}
        </div>
      )}
    </aside>
  );
}
