// Changes to a table definition in the structure editor (§9.5.8). Pure
// functions on `TableDef`: the store keeps the table as read and the edited
// copy, the backend compares them and writes the SQL.
import type { ColumnDef, DdlRequest, FkAction, ForeignKeyOut, IndexDef, SemanticClass, TableDef } from "./ipc";
import type { StructEdit } from "./store";

export const sameDef = (a: TableDef, b: TableDef): boolean => JSON.stringify(a) === JSON.stringify(b);

/// The request Save sends: a new table or the change of one.
export function ddlRequestOf(edit: StructEdit): DdlRequest {
  return edit.before
    ? { kind: "alter_table", before: edit.before, after: edit.after }
    : { kind: "create_table", table: edit.after };
}

/// First of `base`, `base_2`, `base_3`… not in `taken`.
function freeName(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}_${n}`)) return `${base}_${n}`;
}

/// Replaces a column name in a list, or drops it (`to` null).
function swapName(cols: string[], from: string, to: string | null): string[] {
  return to === null ? cols.filter((c) => c !== from) : cols.map((c) => (c === from ? to : c));
}

/// The primary key, indexes and foreign keys follow a renamed or removed
/// column; what is left without columns goes.
function followColumn(def: TableDef, from: string, to: string | null): TableDef {
  const pkCols = def.primary_key ? swapName(def.primary_key.columns, from, to) : [];
  return {
    ...def,
    primary_key: def.primary_key && pkCols.length > 0 ? { ...def.primary_key, columns: pkCols } : null,
    indexes: def.indexes
      .map((ix) => (ix.advanced ? ix : { ...ix, columns: swapName(ix.columns, from, to) }))
      .filter((ix) => ix.advanced || ix.columns.length > 0),
    foreign_keys: def.foreign_keys.flatMap((fk) => {
      const at = fk.columns.indexOf(from);
      if (at < 0) return [fk];
      if (to !== null) return [{ ...fk, columns: swapName(fk.columns, from, to) }];
      // A column of the key goes: the referenced column paired with it too.
      const columns = fk.columns.filter((_, i) => i !== at);
      return columns.length === 0 ? [] : [{ ...fk, columns, ref_columns: fk.ref_columns.filter((_, i) => i !== at) }];
    }),
  };
}

export function setColumn(def: TableDef, i: number, patch: Partial<ColumnDef>): TableDef {
  const old = def.columns[i];
  const columns = def.columns.map((c, j) => (j === i ? { ...c, ...patch } : c));
  const next = { ...def, columns };
  return patch.name !== undefined && patch.name !== old.name ? followColumn(next, old.name, patch.name) : next;
}

export function addColumn(def: TableDef, type: string): TableDef {
  const name = freeName(
    "column",
    def.columns.map((c) => c.name)
  );
  const col: ColumnDef = {
    origin: null,
    name,
    data_type: type,
    nullable: true,
    default: null,
    auto_increment: false,
    generated: null,
    on_update: null,
    comment: null,
    collation: null,
  };
  return { ...def, columns: [...def.columns, col] };
}

export function removeColumn(def: TableDef, i: number): TableDef {
  const name = def.columns[i].name;
  return followColumn({ ...def, columns: def.columns.filter((_, j) => j !== i) }, name, null);
}

/// The column at `from` goes to `to` (dragged, or one place with the keys).
export function moveColumn(def: TableDef, from: number, to: number): TableDef {
  if (to < 0 || to >= def.columns.length || to === from) return def;
  const columns = [...def.columns];
  const [c] = columns.splice(from, 1);
  columns.splice(to, 0, c);
  return { ...def, columns };
}

/// A dropped column comes back as it was read, after the nearest column
/// before it that is still there.
export function restoreColumn(def: TableDef, base: TableDef, origin: number): TableDef {
  const bi = base.columns.findIndex((c) => c.origin === origin);
  if (bi < 0) return def;
  let at = 0;
  for (let k = bi - 1; k >= 0; k--) {
    const j = def.columns.findIndex((c) => c.origin === base.columns[k].origin);
    if (j >= 0) {
      at = j + 1;
      break;
    }
  }
  const columns = [...def.columns];
  columns.splice(at, 0, base.columns[bi]);
  return { ...def, columns };
}

/// A changed column back to how it was read (its name too, followed by
/// the keys).
export function revertColumn(def: TableDef, i: number, base: TableDef): TableDef {
  const b = base.columns.find((c) => c.origin === def.columns[i].origin);
  return b ? setColumn(def, i, b) : def;
}

export type ColumnState = "new" | "renamed" | "changed" | null;

export function columnState(base: TableDef | null, c: ColumnDef): ColumnState {
  if (c.origin === null) return "new";
  const b = base?.columns.find((x) => x.origin === c.origin);
  if (!b) return null;
  if (b.name !== c.name) return "renamed";
  return JSON.stringify(b) !== JSON.stringify(c) ? "changed" : null;
}

/// What a draft changes, counted for the bar, the sub-tab and the
/// confirmation. A changed key or index counts once.
export type StructSummary = {
  added: number;
  dropped: number;
  renamed: number;
  changed: number;
  indexes: number;
  foreignKeys: number;
  table: number;
  total: number;
};

function changedByName<T extends { name: string }>(before: T[], after: T[]): number {
  const was = new Map(before.map((x) => [x.name, JSON.stringify(x)]));
  const now = new Set(after.map((x) => x.name));
  let n = before.filter((x) => !now.has(x.name)).length;
  for (const x of after) if (was.get(x.name) !== JSON.stringify(x)) n++;
  return n;
}

export function summarize(before: TableDef | null, after: TableDef): StructSummary {
  const s: StructSummary = { added: 0, dropped: 0, renamed: 0, changed: 0, indexes: 0, foreignKeys: 0, table: 0, total: 0 };
  if (!before) {
    s.added = after.columns.length;
    s.indexes = after.indexes.length;
    s.foreignKeys = after.foreign_keys.length;
  } else {
    for (const c of after.columns) {
      const st = columnState(before, c);
      if (st === "new") s.added++;
      else if (st === "renamed") s.renamed++;
      else if (st === "changed") s.changed++;
    }
    const kept = new Set(after.columns.map((c) => c.origin));
    s.dropped = before.columns.filter((c) => !kept.has(c.origin)).length;
    const pk = (d: TableDef) => (d.primary_key ? [{ ...d.primary_key, name: "PRIMARY" }] : []);
    s.indexes = changedByName([...pk(before), ...before.indexes], [...pk(after), ...after.indexes]);
    s.foreignKeys = changedByName(before.foreign_keys, after.foreign_keys);
    for (const k of ["name", "comment", "engine", "collation"] as const) if (before[k] !== after[k]) s.table++;
  }
  s.total = s.added + s.dropped + s.renamed + s.changed + s.indexes + s.foreignKeys + s.table;
  return s;
}

/// The family of a type as written, for its colour (the grid's type
/// colours). Display only: an unknown name is text.
export function typeFamily(dataType: string): SemanticClass {
  const t = dataType.toLowerCase();
  if (/^(bool|boolean|bit\b|tinyint\(1\))/.test(t)) return "boolean";
  if (/(int|serial|dec|numeric|float|double|real|money)/.test(t)) return "numeric";
  if (/(date|time|year|interval)/.test(t)) return "temporal";
  if (/(json|xml|\[\]|array|hstore|geometry|point)/.test(t)) return "structured";
  return "text";
}

/// In the primary key or out of it. A key column is NOT NULL.
export function togglePrimary(def: TableDef, name: string): TableDef {
  const cols = def.primary_key?.columns ?? [];
  const on = !cols.includes(name);
  const next = on ? [...cols, name] : cols.filter((c) => c !== name);
  const columns = on ? def.columns.map((c) => (c.name === name ? { ...c, nullable: false } : c)) : def.columns;
  return {
    ...def,
    columns,
    primary_key: next.length === 0 ? null : { name: def.primary_key?.name ?? "", columns: next },
  };
}

export function addIndex(def: TableDef): TableDef {
  const taken = def.indexes.map((ix) => ix.name);
  const ix: IndexDef = {
    name: freeName(`ix_${def.name}`, taken),
    columns: [],
    unique: false,
    method: null,
    constraint: false,
    advanced: false,
    definition: "",
  };
  return { ...def, indexes: [...def.indexes, ix] };
}

export function setIndex(def: TableDef, i: number, patch: Partial<IndexDef>): TableDef {
  return { ...def, indexes: def.indexes.map((ix, j) => (j === i ? { ...ix, ...patch } : ix)) };
}

export function removeIndex(def: TableDef, i: number): TableDef {
  return { ...def, indexes: def.indexes.filter((_, j) => j !== i) };
}

export function addForeignKey(def: TableDef): TableDef {
  const taken = def.foreign_keys.map((fk) => fk.name);
  const fk: ForeignKeyOut = {
    name: freeName(`fk_${def.name}`, taken),
    schema: def.schema,
    table: def.name,
    columns: [],
    ref_schema: def.schema,
    ref_table: "",
    ref_columns: [],
    on_delete: "no_action",
    on_update: "no_action",
  };
  return { ...def, foreign_keys: [...def.foreign_keys, fk] };
}

export function setForeignKey(def: TableDef, i: number, patch: Partial<ForeignKeyOut>): TableDef {
  return { ...def, foreign_keys: def.foreign_keys.map((fk, j) => (j === i ? { ...fk, ...patch } : fk)) };
}

export function removeForeignKey(def: TableDef, i: number): TableDef {
  return { ...def, foreign_keys: def.foreign_keys.filter((_, j) => j !== i) };
}

export const FK_ACTIONS: { value: FkAction; sql: string }[] = [
  { value: "no_action", sql: "NO ACTION" },
  { value: "restrict", sql: "RESTRICT" },
  { value: "cascade", sql: "CASCADE" },
  { value: "set_null", sql: "SET NULL" },
  { value: "set_default", sql: "SET DEFAULT" },
];

/// Empty input = no value: the definition says `null`, not `""`.
export const orNull = (s: string): string | null => (s.trim() === "" ? null : s);
