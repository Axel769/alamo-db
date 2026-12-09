// Changes to a table definition in the structure editor (§9.5.8). Pure
// functions on `TableDef`: the store keeps the table as read and the edited
// copy, the backend compares them and writes the SQL.
import type { ColumnDef, DdlRequest, FkAction, ForeignKeyOut, IndexDef, TableDef } from "./ipc";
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

/// One place up (-1) or down (+1).
export function moveColumn(def: TableDef, i: number, delta: -1 | 1): TableDef {
  const j = i + delta;
  if (j < 0 || j >= def.columns.length) return def;
  const columns = [...def.columns];
  [columns[i], columns[j]] = [columns[j], columns[i]];
  return { ...def, columns };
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
