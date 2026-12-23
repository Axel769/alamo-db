// Types mirroring the IPC surface of §8 (serde in alamo-session/events.rs).
import { Channel, invoke } from "@tauri-apps/api/core";
import { Settings, SettingValues } from "./settingsSchema";

/// A value of settings.json this build could not take (§16): default used.
export type SettingsIssue = { key: string; found: string; message: string };
/// The Execution settings in force on one open connection (§16): the
/// global ones with its profile's overrides, merged by the backend.
export type EffectiveExecution = { conn_id: number; execution: Settings["execution"] };
export type SettingsOut = { settings: Settings; issues: SettingsIssue[]; effective: EffectiveExecution[] };

export type SemanticClass = "numeric" | "temporal" | "text" | "boolean" | "structured";

/// Columnar kind of a column (§4.4), as the driver chose it: what the
/// display formatting (§8.2) keys on.
export type ColumnKind =
  | "bool"
  | "i16"
  | "i32"
  | "i64"
  | "u64"
  | "f32"
  | "f64"
  | "utf8"
  | "binary"
  | "date"
  | "time"
  | "timestamp"
  | "timestamptz";

export type ColumnOut = {
  name: string;
  type_display: string;
  kind: ColumnKind;
  semantic_class: SemanticClass;
  nullable: boolean | null;
  numeric_text: boolean;
  undecoded: boolean;
  /// Source `db.table` (MySQL); null = computed or unknown.
  source_table: string | null;
};

export type ErrorOut = {
  severity: string;
  category: string;
  code: string | null;
  message: string;
  detail: string | null;
  hint: string | null;
  context: string | null;
  position_char: number | null;
  internal_query: string | null;
  statement_char_offset: number | null;
  statement_index: number | null;
};

export type OutcomeOut =
  | { kind: "row_set"; result_id: number; rows: number; state: string }
  | { kind: "affected"; rows: number }
  | { kind: "void" }
  | { kind: "failed"; error: ErrorOut }
  | { kind: "cancelled"; result_id: number | null; rows: number }
  /// Direct export (§5): the rows went to this file, there is no result set.
  | { kind: "exported"; rows: number; path: string }
  | { kind: "skipped" };

/// One node of a plan, in pre-order with its depth (§9.5.5).
export type PlanNodeOut = {
  depth: number;
  title: string;
  details: string[];
  est_rows: number | null;
  cost: number | null;
  actual_rows: number | null;
  loops: number | null;
  time_ms: number | null;
  /// What the node takes by itself, 0..1 of the whole, in `share_of`.
  share: number | null;
  misestimate: boolean;
  never_executed: boolean;
};
export type PlanOut = {
  analyzed: boolean;
  nodes: PlanNodeOut[];
  planning_ms: number | null;
  execution_ms: number | null;
  share_of: "time" | "cost" | "rows";
  raw: string;
};

/// A query parameter's value (§9.5.4): NULL, a string literal, a checked
/// number, or SQL written as is.
export type ParamValue =
  | { kind: "null" }
  | { kind: "text"; value: string }
  | { kind: "number"; value: string }
  | { kind: "sql"; value: string };

/// Where a value sits in the text sent and where its placeholder was in the
/// text written, in code points.
export type BoundSpan = { sent_start: number; sent_len: number; written_start: number; written_len: number };
export type BoundSql = { sql: string; spans: BoundSpan[] };

export type ExecEvent =
  | { type: "started"; exec_id: number; char_offsets: number[] }
  | { type: "statement_started"; exec_id: number; index: number }
  | {
      type: "schema";
      exec_id: number;
      index: number;
      result_id: number;
      columns: ColumnOut[];
    }
  | {
      type: "rows";
      exec_id: number;
      result_id: number;
      rows: number;
      layout_bytes: number;
    }
  | {
      type: "budget_paused";
      exec_id: number;
      result_id: number;
      rows: number;
      layout_bytes: number;
      /// Precautionary pause at N rows (SQL tab), not the memory budget.
      by_rows: boolean;
    }
  /// "Explain plan": the statement's plan as a tree (§9.5.5).
  | { type: "plan"; exec_id: number; index: number; plan: PlanOut }
  /// A statement of the script failed: the script waits for `errorDecision` (§6.4).
  | { type: "error_paused"; exec_id: number; index: number }
  /// Progress of a direct export: rows written to the file so far.
  | { type: "exported"; exec_id: number; index: number; rows: number }
  | { type: "notice"; exec_id: number; index: number; notice: ErrorOut }
  | {
      type: "statement_finished";
      exec_id: number;
      index: number;
      outcome: OutcomeOut;
      elapsed_ms: number;
    }
  | { type: "finished"; exec_id: number; state: string };

/// Connection profile (§9.1). Never a password in here: it lives in the
/// system keychain or in memory only, and never crosses the IPC
/// towards the frontend (§12).
export type Profile = {
  id: number | null;
  name: string;
  /// Engine id (`engines.ts`): "postgres" or "mysql" (MariaDB included:
  /// recognized at handshake) in this build.
  dialect: string;
  host: string;
  port: number;
  database: string;
  username: string;
  sslmode: string;
  /// Custom root CA (PEM path) for verify-ca/verify-full (§12).
  ssl_root_cert: string | null;
  /// Client certificate and its key (PEM paths, may be the same file) for
  /// servers that authenticate by certificate (mTLS, §12.3).
  ssl_client_cert: string | null;
  ssl_client_key: string | null;
  color: string | null;
  is_production: boolean;
  /// §9.7 point 4: read-only — writes rejected by the classifier and by
  /// the server (session read-only transactions), grid editing off.
  read_only: boolean;
  /// SSH tunnel (§12): reference to a saved SSH profile — the bastion
  /// is an entity of its own, shared by several database profiles. null = direct.
  ssh_profile_id: number | null;
  /// Filter of the databases/schemas shown: comma-separated
  /// masks, `*` = any text. Empty = all. Display only: everything stays
  /// reachable from SQL.
  db_include: string;
  db_exclude: string;
  /// Per-connection overrides of the overridable settings (§16): a partial
  /// `category.field` → value object. Empty = the global settings.
  settings: Record<string, unknown>;
};

/// SSH profile (§12): bastion saved once, reused by several database
/// profiles. The credential lives in the keychain, tied to this id.
export type SshProfile = {
  id: number | null;
  name: string;
  host: string;
  port: number;
  username: string;
  /// "agent" | "password" | "key"
  auth: string;
  key_path: string | null;
};

/// SSH profile as the manager shows it (see `SshProfileOut` in the backend).
export type SshProfileOut = SshProfile & {
  /// Database profiles that go through this bastion, by name.
  used_by: string[];
  /// Bastion key confirmed by the user, as a fingerprint; null = never seen.
  host_fingerprint: string | null;
  /// Its credential is in the keychain (the credential never arrives).
  secret_saved: boolean;
};

export type SortOut = { rows: number; incomplete: boolean };

/// Result of `tableDataMore`: total rows now in the result set, rows and
/// bytes added, and whether the page was full (there may be another one).
export type TableMoreOut = {
  rows: number;
  added: number;
  layout_bytes: number;
  more: boolean;
};

export type WindowOut = {
  row_start: number;
  row_end: number;
  columns: { index: number; values: string[]; nulls: boolean[]; truncated: boolean[] }[];
};

// Introspection (§10): mirroring alamo-session/introspect.rs.

export type SchemaOut = { name: string; is_system: boolean };
/// Tree favorite (per profile): `table` null = the whole database/schema.
export type Favorite = { schema: string; table: string | null };

/// Numbers per schema/database (connection page).
export type SchemaStatsOut = {
  name: string;
  is_system: boolean;
  tables: number;
  size_bytes: number | null;
  charset: string | null;
  collation: string | null;
};

export type RelationKind =
  | "table"
  | "view"
  | "materialized_view"
  | "foreign_table"
  | "partitioned_table";

export type RelationOut = {
  schema: string;
  name: string;
  kind: RelationKind;
  estimated_rows: number | null;
  comment: string | null;
};

export type ProgramKind = "procedure" | "function" | "event";

/// A stored program. `arguments` tells apart those with the same name (PG
/// overloads); null where the name is enough.
export type ProgramOut = {
  schema: string;
  name: string;
  kind: ProgramKind;
  arguments: string | null;
  returns: string | null;
  comment: string | null;
};

/// One program or trigger on the server. `arguments` is part of the name on
/// PG; `table` is a trigger's.
export type ProgramRef = {
  schema: string;
  name: string;
  kind: ProgramKind | "trigger";
  arguments: string | null;
  table: string | null;
};
/// The code, and what goes back to the server with a change of it: the
/// session variables it was created under and what its `CREATE` leaves out.
export type ProgramSource = { code: string; settings: [string, string][]; after: string[] };

/// A trigger of a table; `function` is what it calls (PG), null where the
/// body is in the trigger.
export type TriggerOut = {
  name: string;
  timing: string;
  events: string[];
  per_row: boolean;
  enabled: boolean;
  function: string | null;
};

/// A session open on the server (§10.1). `id` with `started` is which one.
export type ServerSessionOut = {
  id: number;
  started: string | null;
  user: string | null;
  client: string | null;
  program: string | null;
  database: string | null;
  state: "active" | "idle" | "idle_in_transaction" | "background" | "hidden";
  /// What it does or waits for, in the server's words.
  detail: string | null;
  seconds: number | null;
  transaction_seconds: number | null;
  /// Of an idle session, the last one it ran (where the server keeps it).
  query: string | null;
  query_cut: boolean;
  /// Opened by this Alamo.
  own: boolean;
};

/// `seen`: whether the user may see everybody's sessions, only their own, or
/// everybody's without what they run.
export type ServerSessionsOut = {
  sessions: ServerSessionOut[];
  seen: "all" | "own_only" | "others_hidden";
  /// Only if asked for.
  locks: LocksOut | null;
};

export type SessionKeyOut = { id: number; started: string | null };

/// `blocking` null: the server does not say who holds the lock.
export type LockWaitOut = {
  waiting: SessionKeyOut;
  blocking: SessionKeyOut | null;
  object: string | null;
};

/// `unread`: why some are missing, the server does not keep them or the user
/// lacks a permission. `cut`: too many, only
/// some were read.
export type LocksOut = { waits: LockWaitOut[]; cut: boolean; unread: "not_kept" | "performance_schema" | "process" | null };

/// What to stop, as the user saw it: the backend compares it with the session
/// as it is now, unless `anyway` for what it runs. `seconds`: how long that
/// has been going on by now. `whole` = the connection too.
export type StopSession = {
  id: number;
  started: string | null;
  user: string | null;
  client: string | null;
  query: string | null;
  seconds: number | null;
  transaction: boolean;
  whole: boolean;
  anyway: boolean;
};

/// `changed`: it does something else (`now`), nothing was stopped.
export type StopSessionOut = { outcome: "done" | "gone" | "changed"; now: ServerSessionOut | null };

/// Why a result set stays read-only (§4.3.1), with what the user needs to
/// fix the query.
export type NotEditable =
  | { kind: "no_source" }
  | { kind: "several_tables"; tables: string[] }
  | { kind: "no_primary_key"; table: string }
  | { kind: "key_missing"; table: string; columns: string[] }
  | { kind: "key_renamed"; table: string; columns: string[] }
  | { kind: "key_shadowed"; table: string; columns: string[] };

/// The table a result set can be written to (§4.3.1). Arrays are by result
/// column position; `columns[i]` is the source column name, null for a
/// computed column or a later duplicate.
export type ResultSourceOut = {
  schema: string | null;
  table: string | null;
  columns: (string | null)[];
  key: { col: number; name: string }[];
  nullable: (boolean | null)[];
  defaults: (string | null)[];
  editable: boolean;
  reason: NotEditable | null;
};

export type ColumnInfoOut = {
  name: string;
  type_display: string;
  nullable: boolean;
  default: string | null;
  is_primary_key: boolean;
  ordinal: number;
};

/// Foreign key: `schema.table(columns)` → `ref_schema.ref_table(ref_columns)`.
export type ForeignKeyOut = {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  ref_schema: string;
  ref_table: string;
  ref_columns: string[];
  on_delete: FkAction;
  on_update: FkAction;
};

export type FkAction = "no_action" | "restrict" | "cascade" | "set_null" | "set_default";

/// A table as the structure editor reads it and sends it back (§9.5.8).
/// `origin`: the column's position as read, null for a new one; changes are
/// matched by it, never by name.
export type ColumnDef = {
  origin: number | null;
  name: string;
  data_type: string;
  nullable: boolean;
  /// SQL expression: a string default comes quoted.
  default: string | null;
  auto_increment: boolean;
  generated: { expression: string; stored: boolean } | null;
  on_update: string | null;
  comment: string | null;
  collation: string | null;
};

/// `advanced`: expressions, prefixes, descending parts or a WHERE that the
/// column list cannot say; `definition` shows it.
export type IndexDef = {
  name: string;
  columns: string[];
  unique: boolean;
  method: string | null;
  constraint: boolean;
  advanced: boolean;
  definition: string;
};

/// The statements of a structure change, and the script to copy or open.
export type DdlSql = { statements: string[]; script: string };

/// A structure change (§9.5.8): `ddlSql` shows its statements, `ddlApply`
/// runs the same ones.
export type DdlRequest =
  | { kind: "create_table"; table: TableDef }
  | { kind: "alter_table"; before: TableDef; after: TableDef }
  | { kind: "rename_table"; schema: string; from: string; to: string }
  | { kind: "truncate_table"; schema: string; name: string }
  | { kind: "drop_table"; schema: string; name: string; cascade: boolean }
  | { kind: "create_database"; name: string; charset: string | null; collation: string | null }
  | { kind: "drop_database"; name: string }
  | { kind: "create_schema"; name: string }
  | { kind: "drop_schema"; name: string; cascade: boolean }
  | { kind: "replace_program"; program: ProgramRef; before: ProgramSource; code: string }
  | { kind: "drop_program"; program: ProgramRef; cascade: boolean };

export type TableDef = {
  schema: string;
  name: string;
  columns: ColumnDef[];
  primary_key: { name: string; columns: string[] } | null;
  indexes: IndexDef[];
  /// Outgoing only.
  foreign_keys: ForeignKeyOut[];
  comment: string | null;
  engine: string | null;
  collation: string | null;
};

export type AutocompleteOut = { schema: string; table: string; column: string };
/// The autocomplete catalog; `truncated`: the cap may have cut it short.
export type AutocompleteCatalog = { entries: AutocompleteOut[]; truncated: boolean };

// Server-side re-query of the table tab (decision 10, second half):
// mirroring alamo-session/table.rs. snake_case keys: they cross serde.

export type FilterOp =
  | "eq"
  | "ne"
  | "lt"
  | "le"
  | "gt"
  | "ge"
  | "like"
  | "not_like"
  | "is_null"
  | "is_not_null";

export type ColumnFilter = { column: string; op: FilterOp; value: string };

export type OrderBy = { column: string; desc: boolean };

export type TableQuery = {
  /// ORDER BY columns in priority order; [] = no ordering.
  order_by: OrderBy[];
  filters: ColumnFilter[];
  /// Hand-written condition (WHERE bar), ANDed with the filters. "" = none.
  where_sql: string;
};

export function emptyTableQuery(): TableQuery {
  return { order_by: [], filters: [], where_sql: "" };
}

/// Query read from the saved workspace: missing fields (WHERE bar) and
/// `order_by` in the old shape (an object or null, before multi-column
/// sort) come back in the current shape.
export function normalizeTableQuery(raw: unknown): TableQuery {
  const q = (raw ?? {}) as Partial<TableQuery> & { order_by?: unknown };
  const ob = q.order_by;
  return {
    ...emptyTableQuery(),
    ...q,
    order_by: Array.isArray(ob) ? (ob as OrderBy[]) : ob && typeof ob === "object" ? [ob as OrderBy] : [],
  };
}

/// Column → value for the grid-editing UPDATE (M4). `null` = SQL
/// NULL. Mirrors alamo-session/table.rs.
/// `default: true` = `SET col = DEFAULT` (only in the SET, `value` ignored).
/// `numeric`: the column holds numbers, the value is sent bare in SET /
/// VALUES (MySQL BIT rejects the quoted form). See alamo-session/table.rs.
export type CellAssign = { column: string; value: string | null; default?: boolean; numeric?: boolean };

/// The "column default" value in pending edits: the server decides it
/// on save. Single object, compared by identity.
export const DEFAULT_CELL = Object.freeze({ default: true as const });
/// Pending value of a cell: text, NULL or DEFAULT.
export type PendingValue = string | null | typeof DEFAULT_CELL;

export function isDefaultCell(v: PendingValue | undefined): v is typeof DEFAULT_CELL {
  return v === DEFAULT_CELL;
}

/// One row of the multi-cell batch (decision 12): SET + PK key.
export type RowUpdate = { set: CellAssign[]; key: CellAssign[] };
/// New row ("+ Row" / "Duplicate"): the columns not listed are filled by
/// the server with their default.
export type RowInsert = { values: CellAssign[] };
/// One write of the table tab's mixed batch. The backend runs the UPDATEs
/// first, then the INSERTs: `applied` and `error_index` follow that order.
export type TableWrite =
  | ({ kind: "update" } & RowUpdate)
  | ({ kind: "insert" } & RowInsert)
  | { kind: "delete"; key: CellAssign[] };

/// Result of the table tab's batch: statement errors live here, not in the
/// command's reject. Mirrors alamo-session/lib.rs.
export type BatchUpdateOut = {
  /// Affected rows per successful UPDATE (expected: all 1).
  applied: number[];
  error_index: number | null;
  error: ErrorOut | null;
  /// Prod §9.7: the batch is in the sticky's transaction, the user closes it.
  in_transaction: boolean;
  /// Error on the shared connection, and the database is as it was before.
  rolled_back: boolean;
  /// Inserted rows re-read and appended to the result set of `AppendTo`: the
  /// grid shows them without reloading. Fewer than the INSERTs = reload.
  appended: number;
  /// Deleted rows removed from the view of the result set of `AppendTo`.
  removed: number;
  /// Rows of the view after the batch (`null` without `AppendTo`).
  rows: number | null;
};

/// Where to append the just-inserted rows: the open result set, the PK
/// columns (to re-read them on MySQL, which has no RETURNING) and `at`, the
/// screen row of each one, where it stays after the save (empty = bottom).
export type AppendTo = { result_id: number; key_columns: string[]; at: number[] };

// Explicit transactions (§9.7) — mirroring alamo-session/txn.rs.

export type TxnState = {
  open: boolean;
  has_writes: boolean;
  writes: number;
  open_for_ms: number | null;
  idle_for_ms: number | null;
  idle_rollback_ms: number;
};

/// Writes of the open transaction (§9.7.2): at most 500, `total` counts all.
export type TxnLog = {
  writes: { sql: string; truncated: boolean; rows: number | null; at_ms: number }[];
  total: number;
};

export type StatementClass = "read" | "write" | "ddl" | "control" | "unknown";

export type StatementClassOut = {
  index: number;
  char_offset: number;
  class: StatementClass;
  /// For the prod gates (§9.7.3): unknown counts as a write.
  is_write: boolean;
  irreversible: boolean;
  /// UPDATE/DELETE without WHERE: confirmed on every profile.
  unfiltered: boolean;
  /// MySQL `USE`: the database it moves to.
  use_database: string | null;
};

/// Boundaries of a statement in the editor text, in characters (code points).
export type StatementRangeOut = { index: number; char_offset: number; char_len: number };

/// An engine of this build (alamo-session `EngineInfo`, §2.2).
export type EngineOut = {
  id: string;
  name: string;
  short_name: string;
  default_port: number;
  default_user: string;
  database_required: boolean;
  tls_modes: string[];
  sql_syntax: string;
  can_change_database_in_session: boolean;
  transactional_ddl: boolean;
  /// Structure editor (§9.5.8): columns can be placed anywhere (AFTER/FIRST).
  column_order: boolean;
  /// Engine and default collation per table.
  table_options: boolean;
  column_collation: boolean;
  /// Schemas are created inside a database, apart from it (PG).
  schemas_in_database: boolean;
  /// DROP … CASCADE exists.
  drop_cascade: boolean;
  /// Scheduled events exist.
  events: boolean;
  /// Saving a program by DROP + CREATE gives back its permissions and place.
  replace_keeps_all: boolean;
  /// Common column types offered while typing one.
  column_types: string[];
};

// Export and formatted copy (decision 11) — mirroring alamo-session/export.rs.

export type ExportFormat = "tsv" | "csv" | "json" | "insert";

export type ExportOptions = {
  format: ExportFormat;
  /// Header row (TSV/CSV only).
  headers: boolean;
  /// Table name for the INSERT format ("schema.table" allowed).
  table_name: string;
  /// TSV/CSV: `'` in front of values Excel would read as a formula.
  /// Absent = on (backend default).
  neutralize_formulas?: boolean;
  /// TSV/CSV: every field between quotes (the Copy setting). Absent = off.
  quote_all?: boolean;
  /// CSV: the character between fields. Absent = ",".
  delimiter?: string;
  /// Absent = "lf".
  line_ending?: "lf" | "crlf";
  /// TSV/CSV files: UTF-8 byte order mark in front. Absent = off.
  bom?: boolean;
  /// Rows per INSERT statement. Absent = 500.
  insert_batch?: number;
};

export type ExportOut = { path: string; rows: number };

/// One result of a script export (serde `export::ScriptItem`).
export type ScriptItem = { result_id: number; position: number; sql: string; table_name: string };
/// Where the results of a script go: one file with a section per statement,
/// or a new folder with one file per statement.
export type ScriptExportTarget = "file" | "folder";

/// Response of the connect from profile (M3.5): the id of the open connection —
/// every later command carries it — and the profile.
/// What really protects the open connection (§12.2), measured on the
/// session: `prefer` may have fallen back to plaintext. `null` = the engine
/// cannot tell (shown as "not available").
export type ConnSecurity = {
  encrypted: boolean;
  verified: boolean;
  protocol: string | null;
  cipher: string | null;
  cert: CertOut | null;
};

/// A certificate as the backend summarises it: the server's, or the
/// profile's root CA. Dates in unix seconds.
export type CertOut = {
  subject: string | null;
  issuer: string | null;
  not_before: number | null;
  not_after: number | null;
};

/// Outcome of "Test connection".
export type TestOut = { database: string | null; elapsed_ms: number; security: ConnSecurity };

export type ConnectOut = {
  conn_id: number;
  profile: Profile;
  security: ConnSecurity;
  /// PG (§3.3): one database per connection, the others via `openDatabase`.
  one_db_per_conn: boolean;
  /// Execution settings in force on this connection (§16).
  execution: Settings["execution"];
  /// Per-connection overrides this build could not apply (§16): shown once.
  warnings?: SettingsIssue[];
};

/// Connections export file (serde `transfer::ExportDoc`). The frontend
/// shows it and sends it back as is.
export type ExportDoc = {
  format: string;
  version: number;
  exported_at: string | null;
  ssh_profiles: { ref: string; name: string; host: string; port: number; username: string; auth: string; key_path?: string }[];
  profiles: {
    name: string;
    dialect: string;
    host: string;
    port: number;
    database: string;
    username: string;
    sslmode: string;
    color?: string;
    is_production: boolean;
    read_only: boolean;
    ssh?: string;
  }[];
  /// Encrypted passwords (opaque blob): present = the import asks for the file password.
  secrets?: unknown;
};

/// Preview row, aligned by index to `doc.profiles`.
export type ImportRow = { name: string; renamed: boolean; existing: boolean; warnings: string[] };
export type ImportPreview = { file_name: string; doc: ExportDoc; rows: ImportRow[] };
export type ImportOutcome = {
  imported: number;
  ssh_created: number;
  ssh_reused: number;
  passwords_saved: number;
  warnings: string[];
};

// M3.5: several connections open at once. Every command that
// touches a session carries `connId`: exec_id and result_id are PER-session
// counters, without the id the connections collide.
/// A SQL file as a tab holds it (`sqlfile.rs`): "\n" endings, the
/// encoding details kept for the save.
export type SqlFileOut = { path: string; name: string; text: string; bom: boolean; crlf: boolean; mtime: number };
/// `changed_on_disk`: another program changed the file, nothing written.
export type SqlFileSaved = { kind: "written"; mtime: number } | { kind: "changed_on_disk" };

export const ipc = {
  engines: () => invoke<EngineOut[]>("engines"),
  connect: (url: string | null) => invoke<number>("connect", { url }),
  /// password/sshSecret/tlsPassphrase null or empty = use the keychain
  /// entries, if any. savePassword is the desired state of the keychain
  /// entries (§12). sshSecret = bastion password or key passphrase;
  /// tlsPassphrase = passphrase of the client certificate key (§12.3).
  connectProfile: (
    id: number,
    password: string | null,
    savePassword: boolean,
    sshSecret: string | null,
    tlsPassphrase: string | null,
  ) =>
    invoke<ConnectOut>("connect_profile", {
      id,
      savePassword,
      typed: { password, ssh_secret: sshSecret, tls_passphrase: tlsPassphrase },
    }),
  /// Credentials never cross the IPC towards the frontend: only the flags.
  /// "Test connection": opens, runs a query, closes. Does not touch the keychain.
  testProfile: (id: number, password: string | null, sshSecret: string | null, tlsPassphrase: string | null) =>
    invoke<TestOut>("test_profile", { id, typed: { password, ssh_secret: sshSecret, tls_passphrase: tlsPassphrase } }),
  /// Native picker for the profile's TLS files: a certificate (root CA,
  /// client certificate) or, with `key`, a private key. `null` = cancelled.
  pickPemFile: (key: boolean) => invoke<string | null>("pick_pem_file", { key }),
  /// Native picker for an SSH private key, from ~/.ssh, any file.
  pickSshKey: () => invoke<string | null>("pick_ssh_key"),
  /// Subject, issuer and validity of the root CA file; rejects with the
  /// reason (missing, unreadable, not a PEM certificate).
  inspectRootCert: (path: string) => invoke<CertOut>("inspect_root_cert", { path }),
  /// The same for the client certificate (§12.3): the identity presented.
  inspectClientCert: (path: string) => invoke<CertOut>("inspect_client_cert", { path }),
  /// The client key is encrypted: the dialog asks for its passphrase.
  clientKeyEncrypted: (path: string) => invoke<boolean>("client_key_encrypted", { path }),
  profilePasswordPresent: (id: number) =>
    invoke<{ db: boolean; ssh: boolean; tls_key: boolean }>("profile_password_present", { id }),
  sshProfilesList: () => invoke<SshProfileOut[]>("ssh_profiles_list"),
  /// Only the profile's own fields cross: a `SshProfileOut` is fine as input.
  sshProfileSave: ({ id, name, host, port, username, auth, key_path }: SshProfile) =>
    invoke<number>("ssh_profile_save", { profile: { id, name, host, port, username, auth, key_path } }),
  sshProfileDelete: (id: number) => invoke<void>("ssh_profile_delete", { id }),
  /// "Test tunnel" on a SAVED SSH profile: bastion, host key, credential —
  /// nothing forwarded. Empty secret = the keychain's; with saveSecret a typed
  /// one is saved once accepted.
  sshProfileTest: (id: number, secret: string | null, saveSecret: boolean) =>
    invoke<{ elapsed_ms: number }>("ssh_profile_test", { id, secret, saveSecret }),
  /// As `sshHostKeyTrust`, but `id` is the SSH profile (from the manager).
  sshProfileHostKeyTrust: (id: number, fingerprint: string) =>
    invoke<void>("ssh_profile_host_key_trust", { id, fingerprint }),
  sshHostKeyForget: (id: number) => invoke<void>("ssh_host_key_forget", { id }),
  sshSecretForget: (id: number) => invoke<void>("ssh_secret_forget", { id }),
  /// Never-seen bastion (error `ssh_host_key_unknown`): the user trusts
  /// the fingerprint shown. The backend saves the key it saw itself,
  /// only if the fingerprint matches; then the connection is retried.
  sshHostKeyTrust: (id: number, fingerprint: string) =>
    invoke<void>("ssh_host_key_trust", { id, fingerprint }),
  profilesList: () => invoke<Profile[]>("profiles_list"),
  /// `effective`: the profile's open connections with their Execution
  /// settings after the save (§16), its overrides may have changed.
  profileSave: (profile: Profile) =>
    invoke<{ id: number; effective: EffectiveExecution[] }>("profile_save", { profile }),
  /// Databases of the server (PG: each one opened with `openDatabase`).
  serverDatabases: (connId: number) => invoke<SchemaOut[]>("server_databases", { connId }),
  /// Another database of the profile's PG server, on a connection of its
  /// own (§3.3): the profile's database gives back the profile's connection.
  openDatabase: (connId: number, db: string) => invoke<ConnectOut>("open_database", { connId, db }),
  profileDelete: (id: number) => invoke<void>("profile_delete", { id }),
  /// Export of the chosen connections to a JSON file: native dialog on the Rust side.
  /// With `passphrase` the keychain passwords go into the file, encrypted.
  /// `null` = cancelled.
  connectionsExport: (profileIds: number[], passphrase: string | null, suggestedName: string) =>
    invoke<{ path: string; count: number; passwords: number } | null>("connections_export", {
      profileIds,
      passphrase,
      suggestedName,
    }),
  /// Import, first half: native open dialog + preview, writes
  /// nothing. `null` = cancelled.
  connectionsImportOpen: () => invoke<ImportPreview | null>("connections_import_open"),
  /// Import, second half: the preview document goes back with the
  /// chosen indices; all in one transaction. `passphrase` = file
  /// password for the encrypted passwords (null = import without).
  connectionsImportApply: (doc: ExportDoc, selected: number[], passphrase: string | null) =>
    invoke<ImportOutcome>("connections_import_apply", { doc, selected, passphrase }),
  autosaveGet: (tabId: string) => invoke<string | null>("autosave_get", { tabId }),
  autosaveSet: (tabId: string, sql: string) => invoke<void>("autosave_set", { tabId, sql }),
  autosaveDelete: (tabId: string) => invoke<void>("autosave_delete", { tabId }),
  workspaceGet: () => invoke<string | null>("workspace_get"),
  workspaceSet: (json: string) => invoke<void>("workspace_set", { json }),
  tableDefaultSortGet: (profileId: number, schema: string, table: string) =>
    invoke<OrderBy[] | null>("table_default_sort_get", { profileId, schema, table }),
  /// Empty `order` = removes the default.
  tableDefaultSortSet: (profileId: number, schema: string, table: string, order: OrderBy[]) =>
    invoke<void>("table_default_sort_set", { profileId, schema, table, order }),
  favoritesList: (profileId: number) => invoke<Favorite[]>("favorites_list", { profileId }),
  /// `table` null = the whole database/schema.
  favoriteSet: (profileId: number, schema: string, table: string | null, on: boolean) =>
    invoke<void>("favorite_set", { profileId, schema, table, on }),
  schemaList: (connId: number) => invoke<SchemaOut[]>("schema_list", { connId }),
  schemaStats: (connId: number) => invoke<SchemaStatsOut[]>("schema_stats", { connId }),
  stopServerSession: (connId: number, stop: StopSession) =>
    invoke<StopSessionOut>("stop_server_session", { connId, stop }),
  serverSessions: (connId: number, locks: boolean) => invoke<ServerSessionsOut>("server_sessions", { connId, locks }),
  schemaRelations: (connId: number, schema: string) =>
    invoke<RelationOut[]>("schema_relations", { connId, schema }),
  /// Names of every relation of the server in one round trip (tree
  /// filter): `estimated_rows` and `comment` are always null here.
  schemaRelationsAll: (connId: number) =>
    invoke<RelationOut[]>("schema_relations_all", { connId }),
  /// Procedures, functions and events; `schema` null = the whole server
  /// (tree filter).
  schemaPrograms: (connId: number, schema: string | null) =>
    invoke<ProgramOut[]>("schema_programs", { connId, schema }),
  tableTriggers: (connId: number, schema: string, table: string) =>
    invoke<TriggerOut[]>("table_triggers", { connId, schema, table }),
  programSource: (connId: number, program: ProgramRef) => invoke<ProgramSource>("program_source", { connId, program }),
  /// The script that runs a procedure or function; `ask`: its values as
  /// query parameters (§9.5.4), else NULL to write over.
  programCallSql: (connId: number, program: ProgramRef, ask: boolean) =>
    invoke<string>("program_call_sql", { connId, program, ask }),
  /// The script a new program starts from.
  newProgramSql: (connId: number, kind: ProgramRef["kind"], schema: string, table: string | null) =>
    invoke<string>("new_program_sql", { connId, kind, schema, table }),
  schemaColumns: (connId: number, schema: string, table: string) =>
    invoke<ColumnInfoOut[]>("schema_columns", { connId, schema, table }),
  /// Foreign keys touching the table, outgoing and incoming.
  schemaForeignKeys: (connId: number, schema: string, table: string) =>
    invoke<ForeignKeyOut[]>("schema_foreign_keys", { connId, schema, table }),
  /// `schema` = only that database/schema (fast, never truncated); without,
  /// the whole server up to the cap.
  autocompleteCatalog: (connId: number, schema: string | null = null) =>
    invoke<AutocompleteCatalog>("autocomplete_catalog", { connId, schema }),
  terminateConnection: (connId: number) => invoke<boolean>("terminate_connection", { connId }),
  disconnect: (connId: number) => invoke<void>("disconnect", { connId }),
  execute(connId: number, sql: string, onEvent: (ev: ExecEvent) => void): Promise<number> {
    const channel = new Channel<ExecEvent>();
    channel.onmessage = onEvent;
    return invoke<number>("execute", { connId, sql, onEvent: channel });
  },
  /// "Explain plan" (§9.5.5): the events of `execute`, plus `plan`.
  explain(connId: number, sql: string, analyze: boolean, onEvent: (ev: ExecEvent) => void): Promise<number> {
    const channel = new Channel<ExecEvent>();
    channel.onmessage = onEvent;
    return invoke<number>("explain", { connId, sql, analyze, onEvent: channel });
  },
  /// Data for the table tab (§9.5): SQL generated by the app, shared
  /// connection (§3.1). Same events as execute. `query` carries server-side
  /// sort and filters (decision 10, second half).
  tableData(
    connId: number,
    schema: string,
    table: string,
    query: TableQuery,
    onEvent: (ev: ExecEvent) => void
  ): Promise<number> {
    const channel = new Channel<ExecEvent>();
    channel.onmessage = onEvent;
    return invoke<number>("table_data", { connId, schema, table, query, onEvent: channel });
  },
  /// Next page of the table tab, appended to the same result set
  /// (the grid asks for it when reaching the bottom). Responds once the page has arrived.
  tableDataMore: (
    connId: number,
    schema: string,
    table: string,
    query: TableQuery,
    resultId: number
  ) => invoke<TableMoreOut>("table_data_more", { connId, schema, table, query, resultId }),
  /// The SELECT that `tableData` runs for that query (same generator).
  tableDataSql: (connId: number, schema: string, table: string, query: TableQuery) =>
    invoke<string>("table_data_sql", { connId, schema, table, query }),
  /// Transaction state of the sticky (§9.7): requested at the end of execution and
  /// after commit/rollback, never polled.
  txnState: (connId: number) => invoke<TxnState>("txn_state", { connId }),
  /// Before using the editor's connection: if it dropped, reopen it.
  /// `dead`: lost and not reopened (automatic reconnection off, §16).
  ensureConnected: (connId: number) =>
    invoke<{ reconnected: boolean; dead: boolean; lost_txn: boolean; lost_writes: boolean }>("ensure_connected", {
      connId,
    }),
  /// "Reconnect": tunnel and connections rebuilt right away, without checking.
  reconnect: (connId: number) =>
    invoke<{ reconnected: boolean; dead: boolean; lost_txn: boolean; lost_writes: boolean }>("reconnect", { connId }),
  txnLog: (connId: number) => invoke<TxnLog>("txn_log", { connId }),
  setManualCommit: (connId: number, on: boolean) => invoke<void>("set_manual_commit", { connId, on }),
  txnCommit: (connId: number) => invoke<TxnState>("txn_commit", { connId }),
  txnRollback: (connId: number) => invoke<TxnState>("txn_rollback", { connId }),
  /// Conservative classification of the batch (§9.7.3) for the prod gates.
  classifySql: (connId: number, sql: string) =>
    invoke<StatementClassOut[]>("classify_sql", { connId, sql }),
  /// Same splitter as execution: for "run the query under the cursor".
  /// Query parameters to ask for (§9.5.4), once each, in order.
  sqlParams: (connId: number, sql: string, positional: boolean) =>
    invoke<string[]>("sql_params", { connId, sql, positional }),
  /// `sql` with the parameters replaced by their values: the text to run.
  bindSqlParams: (connId: number, sql: string, positional: boolean, values: Record<string, ParamValue>) =>
    invoke<BoundSql>("bind_sql_params", { connId, sql, positional, values }),
  splitSql: (connId: number, sql: string) =>
    invoke<StatementRangeOut[]>("split_sql", { connId, sql }),
  /// What the editor marks as the user types: statements and parameters
  /// (`params` as the `editor.query_parameters` setting).
  editorOutline: (connId: number, sql: string, params: "off" | "named" | "all") =>
    invoke<{ statements: StatementRangeOut[]; params: { char_offset: number; char_len: number }[] }>("editor_outline", {
      connId,
      sql,
      params,
    }),
  /// Row estimate from EXPLAIN for the confirmation dialogs (§9.7): best-effort,
  /// null = not available (batch, unexplainable statement, error).
  explainEstimate: (connId: number, sql: string) =>
    invoke<number | null>("explain_estimate", { connId, sql }),
  /// Preview of the grid-editing UPDATE (M4): generated from the same
  /// parameters tableUpdate then runs — the preview cannot lie.
  tableUpdateSql: (
    connId: number,
    schema: string,
    table: string,
    set: CellAssign[],
    key: CellAssign[]
  ) => invoke<string>("table_update_sql", { connId, schema, table, set, key }),
  /// UPDATE of one row (M4): shared lane in auto-commit, same events
  /// as execute — the outcome arrives as `affected`.
  tableUpdate(
    connId: number,
    schema: string,
    table: string,
    set: CellAssign[],
    key: CellAssign[],
    onEvent: (ev: ExecEvent) => void
  ): Promise<number> {
    const channel = new Channel<ExecEvent>();
    channel.onmessage = onEvent;
    return invoke<number>("table_update", { connId, schema, table, set, key, onEvent: channel });
  },
  /// Preview of the multi-cell batch (decision 12).
  tableUpdateSqlBatch: (connId: number, schema: string, table: string, updates: RowUpdate[]) =>
    invoke<string>("table_update_sql_batch", { connId, schema, table, updates }),
  /// Multi-cell/paste batch: blocking, outcome in the return value.
  tableUpdateBatch: (connId: number, schema: string, table: string, updates: RowUpdate[]) =>
    invoke<BatchUpdateOut>("table_update_batch", { connId, schema, table, updates }),
  tableWriteSqlBatch: (connId: number, schema: string, table: string, writes: TableWrite[]) =>
    invoke<string>("table_write_sql_batch", { connId, schema, table, writes }),
  tableWriteBatch: (
    connId: number,
    schema: string,
    table: string,
    writes: TableWrite[],
    append: AppendTo | null = null
  ) => invoke<BatchUpdateOut>("table_write_batch", { connId, schema, table, writes, append }),
  /// §4.3.1: can this result set be edited, and on which table.
  resultSource: (connId: number, resultId: number) =>
    invoke<ResultSourceOut>("result_source", { connId, resultId }),
  /// §9.5.1: after a save from a SQL tab, writes the typed values into the
  /// open result set by key, no query. `rows[i].set` pairs a result column
  /// index with the value. Returns the rows not found.
  resultPatchCells: (
    connId: number,
    resultId: number,
    keyCols: number[],
    rows: { key: (string | null)[]; set: [number, string | null][] }[]
  ) => invoke<number>("result_patch_cells", { connId, resultId, keyCols, rows }),
  /// After a save: re-reads the saved rows and replaces them in the
  /// result set. `missing > 0` = some not found, better to reload.
  tableRefreshRows: (
    connId: number,
    schema: string,
    table: string,
    resultId: number,
    updates: RowUpdate[]
  ) =>
    invoke<{ refreshed: number; missing: number }>("table_refresh_rows", {
      connId,
      schema,
      table,
      resultId,
      updates,
    }),
  ddlSql: (connId: number, request: DdlRequest) => invoke<DdlSql>("ddl_sql", { connId, request }),
  /// Statement errors are in the outcome, with how many went through.
  ddlApply: (connId: number, request: DdlRequest) => invoke<BatchUpdateOut>("ddl_apply", { connId, request }),
  /// Null if the table no longer exists.
  tableStructure: (connId: number, schema: string, table: string) =>
    invoke<TableDef | null>("table_structure", { connId, schema, table }),
  tableDdl: (connId: number, schema: string, table: string) =>
    invoke<string>("table_ddl", { connId, schema, table }),
  /// Close confirmed by the "pending writes" dialog (§9.7.2): exits
  /// without going through the close gates again.
  appQuit: () => invoke<void>("app_quit"),
  /// SQL files of the tabs (§9.5.2). Open and Save as go through the
  /// native dialog: `null` = cancelled.
  sqlFileOpen: () => invoke<SqlFileOut | null>("sql_file_open"),
  sqlFileRead: (path: string) => invoke<SqlFileOut>("sql_file_read", { path }),
  /// Modification time of the file, `null` if it is gone.
  sqlFileStat: (path: string) => invoke<number | null>("sql_file_stat", { path }),
  sqlFileSave: (path: string, text: string, bom: boolean, crlf: boolean, expectedMtime: number | null) =>
    invoke<SqlFileSaved>("sql_file_save", { path, text, bom, crlf, expectedMtime }),
  sqlFileSaveAs: (suggestedName: string, text: string, bom: boolean, crlf: boolean) =>
    invoke<{ path: string; name: string; mtime: number } | null>("sql_file_save_as", { suggestedName, text, bom, crlf }),
  sqlFileReveal: (path: string) => invoke<void>("sql_file_reveal", { path }),
  /// Unsaved grid edits: they too stop the close.
  setUnsavedEdits: (on: boolean) => invoke<void>("set_unsaved_edits", { on }),
  /// Settings (§16): the file is Rust's; `issues` only on the first read.
  settingsGet: () => invoke<SettingsOut>("settings_get"),
  settingsSet: (patch: Partial<SettingValues>) => invoke<SettingsOut>("settings_set", { patch }),
  /// Back to the defaults of one category, or of everything with `null`.
  settingsReset: (category: string | null) => invoke<SettingsOut>("settings_reset", { category }),
  /// Alpha updates: new version published (null = none). Rejects in
  /// development builds, where the check is off.
  updateCheck: () => invoke<{ version: string; current_version: string; notes: string | null } | null>("update_check"),
  /// "Copy diagnostics" (§16): version, system, engines, changed settings.
  diagnosticsText: () => invoke<string>("diagnostics_text"),
  /// settings.json shown in the file manager.
  settingsReveal: () => invoke<void>("settings_reveal"),
  /// Downloads, installs and restarts: if it succeeds it does not return.
  updateInstall: () => invoke<void>("update_install"),
  /// Integrated title bar: drag / maximize the window.
  windowStartDrag: () => invoke<void>("window_start_drag"),
  windowToggleMaximize: () => invoke<void>("window_toggle_maximize"),
  /// Current database of the sticky (on MySQL reflects the last USE).
  currentDatabase: (connId: number) => invoke<string | null>("current_database", { connId }),
  /// USE on the sticky (MySQL only): the database select in the toolbar.
  useDatabase: (connId: number, db: string) => invoke<void>("use_database", { connId, db }),
  cancel: (connId: number, execId: number) => invoke<void>("cancel", { connId, execId }),
  budgetResume: (connId: number, execId: number) =>
    invoke<void>("budget_resume", { connId, execId }),
  /// Paged SQL tab: the next page (scroll to the bottom), then pause again.
  budgetMore: (connId: number, execId: number) => invoke<void>("budget_more", { connId, execId }),
  budgetStop: (connId: number, execId: number) => invoke<void>("budget_stop", { connId, execId }),
  errorDecision: (connId: number, execId: number, decision: "stop" | "skip" | "skip_all" | "retry") =>
    invoke<void>("exec_error_decision", { connId, execId, decision }),
  fetchWindow: (
    connId: number,
    resultId: number,
    rowStart: number,
    rowEnd: number,
    colStart: number,
    colEnd: number
  ) => invoke<WindowOut>("fetch_window", { connId, resultId, rowStart, rowEnd, colStart, colEnd }),
  /// Local sort on a permutation (§4.8, decision 10). `col: null` removes the view.
  sortResult: (connId: number, resultId: number, col: number | null, desc: boolean) =>
    invoke<SortOut>("sort_result", { connId, resultId, col, desc }),
  /// Export to file (decision 11): native dialog on the Rust side, streaming
  /// write with the full values. `null` = cancelled.
  exportResult: (
    connId: number,
    resultId: number,
    opts: ExportOptions,
    suggestedName: string
  ) => invoke<ExportOut | null>("export_result", { connId, resultId, opts, suggestedName }),
  /// Export of all the results of a script: native dialog (file or folder)
  /// on the Rust side; `suggestedName` without extension. null = cancelled.
  exportScript: (
    connId: number,
    items: ScriptItem[],
    opts: ExportOptions,
    target: ScriptExportTarget,
    suggestedName: string
  ) => invoke<ExportOut | null>("export_script", { connId, items, opts, target, suggestedName }),
  /// Direct export (§5): runs `sql` like `execute` and writes the rows to
  /// disk as they arrive, never to a grid. Native dialog on the Rust side:
  /// a file for one statement, a folder for a script. null = cancelled
  /// there, nothing ran; otherwise the execId, with the events of `execute`.
  exportQuery(
    connId: number,
    sql: string,
    opts: ExportOptions,
    suggestedName: string,
    onEvent: (ev: ExecEvent) => void
  ): Promise<number | null> {
    const channel = new Channel<ExecEvent>();
    channel.onmessage = onEvent;
    return invoke<number | null>("export_query", { connId, sql, opts, suggestedName, onEvent: channel });
  },
  /// Formatted copy of the selection: the clipboard is written in Rust
  /// (navigator.clipboard dies silently in the WKWebView).
  copyResultCells: (
    connId: number,
    resultId: number,
    range: { row_start: number; row_end: number; col_start: number; col_end: number },
    opts: ExportOptions
  ) => invoke<number>("copy_result_cells", { connId, resultId, range, opts }),
  getCellFull: (connId: number, resultId: number, row: number, col: number) =>
    invoke<string | null>("get_cell_full", { connId, resultId, row, col }),
  /// Whole values of the cells `[row, col]`, in the same order.
  getCellsFull: (connId: number, resultId: number, cells: [number, number][]) =>
    invoke<(string | null)[]>("get_cells_full", { connId, resultId, cells }),
  clipboardWrite: (text: string) => invoke<void>("clipboard_write", { text }),
  releaseResult: (connId: number, resultId: number) =>
    invoke<void>("release_result", { connId, resultId }),
};
