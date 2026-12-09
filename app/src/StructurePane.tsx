/// Structure sub-tab of the table tab (§9.5.8): columns, indexes and
/// outgoing foreign keys, read in one call and changed in place. The
/// changes stay a draft on the tab (`structEdit`) until Save shows their SQL.

import { useEffect, useState } from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { ColumnDef, ErrorOut, ForeignKeyOut, ipc, TableDef } from "./ipc";
import { connById, TableRef, TabUi, useStore } from "./store";
import { t, tMsg } from "./i18n";
import { useAction, withKey } from "./keymap";
import { asErrorOut } from "./errors";
import { engineOf } from "./engines";
import { sqlPieces } from "./editor";
import { persistWorkspace, releaseTabResults } from "./tabs";
import { openDdl } from "./DdlDialog";
import { invalidateTable } from "./schemaCache";
import { IconChevronDown, IconChevronUp, IconKey, IconPlus, IconTrash, IconX } from "./icons";
import {
  addColumn,
  addForeignKey,
  addIndex,
  ddlRequestOf,
  FK_ACTIONS,
  moveColumn,
  orNull,
  removeColumn,
  removeForeignKey,
  removeIndex,
  sameDef,
  setColumn,
  setForeignKey,
  setIndex,
  togglePrimary,
} from "./structureEdit";

/// Query key of the structure: the ⟳ of the tab and a saved change
/// invalidate it.
export const structureKey = (connId: number | null, table: TableRef) => ["structure", connId, table.schema, table.name];

type Update = (fn: (d: TableDef) => TableDef) => void;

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
    if (base && sameDef(next, base)) s.setStructEdit(tab.id, null);
    else s.setStructEdit(tab.id, { before: base, after: next });
  };
  const engine = engineOf(profile?.dialect ?? "");
  return (
    <div className="structure-pane">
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
      <IndexesSection def={def} editable={editable} update={update} />
      <ForeignKeysSection
        def={def}
        editable={editable}
        update={update}
        connId={connId}
        tables={(rels.data ?? []).filter((r) => r.kind === "table").map((r) => r.name)}
      />
      {tab.structEdit && <LiveSql connId={connId} tab={tab} />}
    </div>
  );
}

/// The draft's bar in the sub-tab strip: Discard / Save. Nothing without a draft.
export function StructureBar({ tab, connId }: { tab: TabUi; connId: number | null }) {
  const qc = useQueryClient();
  if (!tab.structEdit) return null;
  return (
    <span className="pending-bar">
      <span className="pending-count">{t("Structure changed")}</span>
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
  openDdl({
    connId,
    build: () => ddlRequestOf(edit),
    title: edit.before
      ? t("Change table {name}", { name: from.name })
      : t("Create table {name}", { name: to.name }),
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

/// A text value: an input while editing, the text otherwise.
function TextCell({
  value,
  editable,
  onChange,
  mono,
  placeholder,
  list,
  disabled,
  width,
}: {
  value: string;
  editable: boolean;
  onChange: (v: string) => void;
  mono?: boolean;
  placeholder?: string;
  list?: string;
  disabled?: boolean;
  width?: string;
}) {
  if (!editable) return <span className={mono ? "mono" : undefined}>{value}</span>;
  return (
    <input
      className={"struct-input" + (mono ? " mono" : "")}
      style={width ? { width } : undefined}
      value={value}
      placeholder={placeholder}
      list={list}
      disabled={disabled}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function CheckCell({
  on,
  editable,
  onChange,
  disabled,
  label,
}: {
  on: boolean;
  editable: boolean;
  onChange: () => void;
  disabled?: boolean;
  label: string;
}) {
  if (!editable) return <>{on ? "✓" : ""}</>;
  return <input type="checkbox" aria-label={label} checked={on} disabled={disabled} onChange={onChange} />;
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
  if (!editable) {
    const parts = [
      def.engine && `${t("Engine")}: ${def.engine}`,
      def.collation && `${t("Collation")}: ${def.collation}`,
      def.comment && `${t("Comment")}: ${def.comment}`,
    ].filter(Boolean);
    return parts.length > 0 ? <div className="structure-options muted">{parts.join(" · ")}</div> : null;
  }
  const field = (label: string, value: string | null, set: (v: string | null) => TableDef, width: string) => (
    <label className="struct-option">
      <span className="muted">{label}</span>
      <TextCell value={value ?? ""} editable mono width={width} onChange={(v) => update(() => set(orNull(v)))} />
    </label>
  );
  return (
    <div className="structure-options">
      {field(t("Name"), def.name, (v) => ({ ...def, name: v ?? "" }), "16em")}
      {field(t("Comment"), def.comment, (v) => ({ ...def, comment: v }), "20em")}
      {tableOptions && field(t("Engine"), def.engine, (v) => ({ ...def, engine: v }), "8em")}
      {tableOptions && field(t("Collation"), def.collation, (v) => ({ ...def, collation: v }), "14em")}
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
  const kept = new Set(def.columns.map((c) => c.origin));
  const dropped = (base?.columns ?? []).filter((c) => !kept.has(c.origin));
  const was = (c: ColumnDef) => (c.origin === null ? null : (base?.columns.find((b) => b.origin === c.origin) ?? null));
  const set = (i: number, patch: Partial<ColumnDef>) => update((d) => setColumn(d, i, patch));
  // Without `column_order` a new column can only go at the end: the arrows
  // move only among the new ones, after the existing columns.
  const canMove = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= def.columns.length) return false;
    return order || (def.columns[i].origin === null && def.columns[j].origin === null);
  };
  return (
    <>
      <h3 className="structure-head">
        {t("Columns")}
        {editable && (
          <button className="btn small" onClick={() => update((d) => addColumn(d, types[0] ?? ""))}>
            <IconPlus />
            {t("Column")}
          </button>
        )}
      </h3>
      <datalist id="struct-types">
        {types.map((ty) => (
          <option key={ty} value={ty} />
        ))}
      </datalist>
      <table className="structure-table">
        <thead>
          <tr>
            <th>#</th>
            <th title={t("Primary key")}>
              <IconKey />
            </th>
            <th>{t("Column")}</th>
            <th>{t("Type")}</th>
            <th>{t("Not null")}</th>
            <th>{t("Default")}</th>
            <th>{t("Auto increment")}</th>
            {showCollation && <th>{t("Collation")}</th>}
            <th>{t("Comment")}</th>
            {editable && <th></th>}
          </tr>
        </thead>
        <tbody>
          {def.columns.map((c, i) => {
            const b = was(c);
            const state = c.origin === null ? "struct-new" : b && JSON.stringify(b) !== JSON.stringify(c) ? "struct-changed" : undefined;
            const gen = c.generated !== null;
            return (
              <tr key={c.origin ?? `new-${i}`} className={state}>
                <td className="num">{i + 1}</td>
                <td>
                  <CheckCell
                    on={pk.has(c.name)}
                    editable={editable}
                    disabled={gen}
                    label={t("Primary key")}
                    onChange={() => update((d) => togglePrimary(d, c.name))}
                  />
                </td>
                <td>
                  <TextCell value={c.name} editable={editable} mono onChange={(v) => set(i, { name: v })} />
                </td>
                <td>
                  <TextCell
                    value={c.data_type}
                    editable={editable}
                    mono
                    list="struct-types"
                    disabled={gen}
                    onChange={(v) => set(i, { data_type: v })}
                  />
                </td>
                <td>
                  <CheckCell
                    on={!c.nullable}
                    editable={editable}
                    label={t("Not null")}
                    onChange={() => set(i, { nullable: !c.nullable })}
                  />
                </td>
                <td className="mono muted">
                  {gen ? (
                    `AS ${c.generated!.expression}${c.generated!.stored ? " STORED" : ""}`
                  ) : (
                    <TextCell
                      value={c.default ?? ""}
                      editable={editable}
                      mono
                      placeholder={editable ? t("SQL expression, e.g. 'text' or 0") : undefined}
                      onChange={(v) => set(i, { default: orNull(v) })}
                    />
                  )}
                  {c.on_update && ` ON UPDATE ${c.on_update}`}
                </td>
                <td>
                  <CheckCell
                    on={c.auto_increment}
                    editable={editable}
                    disabled={gen}
                    label={t("Auto increment")}
                    onChange={() => set(i, { auto_increment: !c.auto_increment })}
                  />
                </td>
                {showCollation && (
                  <td className="mono muted">
                    <TextCell value={c.collation ?? ""} editable={editable} mono onChange={(v) => set(i, { collation: orNull(v) })} />
                  </td>
                )}
                <td className="muted">
                  <TextCell value={c.comment ?? ""} editable={editable} onChange={(v) => set(i, { comment: orNull(v) })} />
                </td>
                {editable && (
                  <td className="struct-tools">
                    <button
                      className="btn small"
                      title={t("Move up")}
                      disabled={!canMove(i, -1)}
                      onClick={() => update((d) => moveColumn(d, i, -1))}
                    >
                      <IconChevronUp />
                    </button>
                    <button
                      className="btn small"
                      title={t("Move down")}
                      disabled={!canMove(i, 1)}
                      onClick={() => update((d) => moveColumn(d, i, 1))}
                    >
                      <IconChevronDown />
                    </button>
                    <button className="btn small" title={t("Drop the column")} onClick={() => update((d) => removeColumn(d, i))}>
                      <IconTrash />
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {dropped.length > 0 && (
        <div className="struct-dropped">
          {t("Columns to drop:")} <span className="mono">{dropped.map((c) => c.name).join(", ")}</span>
        </div>
      )}
    </>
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
  if (!editable) return <span className="mono">{value.join(", ")}</span>;
  const free = options.filter((o) => !value.includes(o));
  return (
    <span className="struct-chips">
      {value.map((c) => (
        <span key={c} className="struct-chip mono">
          {c}
          <button className="chip-x" aria-label={t("Remove {col}", { col: c })} onClick={() => onChange(value.filter((x) => x !== c))}>
            <IconX />
          </button>
        </span>
      ))}
      {free.length > 0 && (
        <select
          className="struct-select"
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
  const empty = def.primary_key === null && def.indexes.length === 0;
  return (
    <>
      <h3 className="structure-head">
        {t("Indexes")}
        {editable && (
          <button className="btn small" onClick={() => update(addIndex)}>
            <IconPlus />
            {t("Index")}
          </button>
        )}
      </h3>
      {empty ? (
        <div className="hint">{t("No indexes")}</div>
      ) : (
        <table className="structure-table">
          <thead>
            <tr>
              <th>{t("Name")}</th>
              <th>{t("Columns")}</th>
              <th>{t("Unique")}</th>
              <th>{t("Method")}</th>
              {editable && <th></th>}
            </tr>
          </thead>
          <tbody>
            {def.primary_key && (
              <tr>
                <td className="mono">{def.primary_key.name || "PRIMARY KEY"}</td>
                <td className="mono">{def.primary_key.columns.join(", ")}</td>
                <td>{t("Primary key")}</td>
                <td></td>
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
                <td>
                  <CheckCell
                    on={ix.unique}
                    editable={editable}
                    disabled={ix.advanced}
                    label={t("Unique")}
                    onChange={() => update((d) => setIndex(d, i, { unique: !ix.unique }))}
                  />
                </td>
                <td className="muted">{ix.method ?? ""}</td>
                {editable && (
                  <td className="struct-tools">
                    <button className="btn small" title={t("Drop the index")} onClick={() => update((d) => removeIndex(d, i))}>
                      <IconTrash />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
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
    <>
      <h3 className="structure-head">
        {t("Foreign keys")}
        {editable && (
          <button className="btn small" onClick={() => update(addForeignKey)}>
            <IconPlus />
            {t("Foreign key")}
          </button>
        )}
      </h3>
      {def.foreign_keys.length === 0 ? (
        <div className="hint">{t("No foreign keys")}</div>
      ) : (
        <table className="structure-table">
          <thead>
            <tr>
              <th>{t("Name")}</th>
              <th>{t("References")}</th>
              <th>{t("Columns")}</th>
              <th>{t("On delete")}</th>
              <th>{t("On update")}</th>
              {editable && <th></th>}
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
    </>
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
  const setPair = (i: number, col: string, ref: string) =>
    set({
      columns: fk.columns.map((c, j) => (j === i ? col : c)),
      ref_columns: fk.ref_columns.map((c, j) => (j === i ? ref : c)),
    });
  const action = (value: ForeignKeyOut["on_delete"], onChange: (v: ForeignKeyOut["on_delete"]) => void) =>
    editable ? (
      <select className="struct-select" value={value} onChange={(e) => onChange(e.target.value as ForeignKeyOut["on_delete"])}>
        {FK_ACTIONS.map((a) => (
          <option key={a.value} value={a.value}>
            {a.sql}
          </option>
        ))}
      </select>
    ) : (
      FK_ACTIONS.find((a) => a.value === value)?.sql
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
        <TextCell value={fk.name} editable={editable} mono onChange={(v) => set({ name: v })} />
      </td>
      <td className="mono">
        {fk.ref_schema !== def.schema && `${fk.ref_schema}.`}
        <TextCell
          value={fk.ref_table}
          editable={editable}
          mono
          list="struct-tables"
          placeholder={t("table")}
          onChange={(v) => set({ ref_table: v, ref_columns: fk.ref_columns.map(() => "") })}
        />
      </td>
      <td>
        {editable ? (
          <span className="struct-pairs">
            {pairs.map(([c, r], i) => (
              <span key={i} className="struct-pair">
                {colSelect(
                  c,
                  def.columns.map((x) => x.name),
                  (v) => setPair(i, v, r),
                  t("Column")
                )}
                <span className="muted">→</span>
                {colSelect(r, refNames, (v) => setPair(i, c, v), t("Referenced column"))}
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
              </span>
            ))}
            <button
              className="btn small"
              title={t("Add a column to the key")}
              onClick={() => set({ columns: [...fk.columns, ""], ref_columns: [...fk.ref_columns, ""] })}
            >
              <IconPlus />
            </button>
          </span>
        ) : (
          <span className="mono">{pairs.map(([c, r]) => `${c} → ${r}`).join(", ")}</span>
        )}
      </td>
      <td>{action(fk.on_delete, (v) => set({ on_delete: v }))}</td>
      <td>{action(fk.on_update, (v) => set({ on_update: v }))}</td>
      {editable && (
        <td className="struct-tools">
          <button className="btn small" title={t("Drop the foreign key")} onClick={remove}>
            <IconTrash />
          </button>
        </td>
      )}
    </tr>
  );
}

/// The SQL Save would run, written by the backend as the draft changes; or
/// what keeps it from being written.
function LiveSql({ connId, tab }: { connId: number; tab: TabUi }) {
  const edit = tab.structEdit!;
  const dialect = useStore((s) => connById(s, connId)?.profile.dialect ?? "");
  const [sql, setSql] = useState<string[] | null>(null);
  const [error, setError] = useState<ErrorOut | null>(null);
  const key = JSON.stringify(edit);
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
  const text = sql?.map((s) => s + ";").join("\n\n") ?? "";
  return (
    <div className="struct-sql">
      <h3 className="structure-head">{t("SQL to run")}</h3>
      {error ? (
        <div className="banner warn">{tMsg(error.message)}</div>
      ) : sql && sql.length === 0 ? (
        <div className="hint">{t("Nothing to change.")}</div>
      ) : (
        <pre className="ddl-pane">
          {sqlPieces(text, dialect).map((p, i) => (
            <span key={i} className={p.cls || undefined}>
              {p.text}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}
