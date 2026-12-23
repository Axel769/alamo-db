# Alamo — Architecture Document

**Status:** decisions consolidated before implementation
**Current phase:** M0 (validation spike) not yet started
**Last updated:** 26 July 2026

Living document. Sections marked `[TBD]` are open decisions; those marked
`[VERIFY M0]` are assumptions to validate with measurements before considering them final.

---

## 0. Goal and scope

Desktop database editor/tool with a modern interface.

**Supported dialects (v1):** PostgreSQL, MySQL, MariaDB.
MySQL and MariaDB share the protocol: they are two dialects on top of a single driver.
PostgreSQL is the second real implementation.

**Dominant project criterion:** performance on large result sets.

**Target platforms (v1):** **Windows and macOS**.
**Linux: not a v1 target**, but the decision can be reopened — see §1.2 for the single check
that must not be postponed.

**Non-goals for v1:** SQLite, SQL Server, Oracle, MongoDB. The `Dialect` abstraction
must nevertheless make them addable without touching the UI.

---

## 1. Technology stack

| Layer | Choice | Short rationale |
|---|---|---|
| Desktop shell | **Tauri 2** | 10–20 MB binaries, modest RAM, Rust backend |
| Backend | **Rust** | No GC, zero-copy columnar layout, real streaming |
| Frontend | **React + TypeScript** | Constraint imposed by Glide Data Grid |
| Grid | **Glide Data Grid** | Canvas rendering, handles millions of cells |
| SQL editor | **CodeMirror 6** | Lightweight, autocomplete API suited to context-aware completion |
| PG driver | **tokio-postgres** | Access to OIDs, binary formats, cancel token |
| MySQL driver | **mysql_async** | Pure Rust protocol (no GPL constraint from libmysqlclient) |
| State mgmt | **Zustand** + **TanStack Query** | The former for UI/tabs, the latter for the schema |
| Local persistence | **rusqlite** (bundled) | History, snippets, profiles, autosave |
| TLS | **rustls** | Explicit handling of sslmode modes |
| SSH tunnel | **russh** | — |
| Credentials | **keyring** (OS keychain) | Never in plain text on file |

### 1.1 Rejected choices and why

- **sqlx** — the abstraction hides exactly what a DB tool needs (cancellation,
  `COPY`, `LISTEN/NOTIFY`, prepared statement metadata, server notices), and
  compile-time checking is useless with fully dynamic SQL.
- **Electron** — protocol parsing in JS, one object per row: 3–5× slower and
  much hungrier for RAM on large datasets.
- **.NET 9 + Avalonia** — excellent runner-up (70–80% of the performance with half
  the complexity); rejected because the dominant criterion is performance.
- **Flutter desktop** — custom rendering, weak text/selection handling and accessibility,
  no mature code editor.
- **Qt** — technically excellent (`QTableView` with a virtual model) but expensive licence
  and low productivity.
- **arrow-rs at MVP** — postponed: painful mapping of exotic PG types. The layout stays
  convertible, though (see §4.2).

### 1.2 Target platforms and the WebKitGTK question

**v1 target: Windows and macOS. Linux out of the v1 scope.**

Tauri does not ship a rendering engine: it uses the system webview.

| OS | Webview | Canvas risk | Status |
|---|---|---|---|
| Windows | WebView2 (Chromium) | low | v1 target |
| macOS | WKWebView | low | v1 target |
| Linux | WebKitGTK | ⚠️ high | **out of v1** |

**Positive consequence:** without Linux, the architecture's number one risk almost
entirely disappears. WebView2 and WKWebView handle canvas well → **Tauri becomes a
safer bet**, and M0 has a very high probability of passing.

#### What can be postponed and what cannot

The Linux work splits into two categories with opposite logic:

| Category | Items | When |
|---|---|---|
| **Expensive but postponable without risk** | .deb/.rpm/AppImage/Flatpak packaging, updater strategy, keychain fallback with master password (§12.1), distro matrix, bundled font | **M5 / never** — does not touch the architecture, doing it tomorrow costs the same as doing it today |
| **Cheap but irreversible** | *"does the Glide canvas hold up on WebKitGTK?"* | **NOW** (§15, M0) |

⚠️ The second item is the only one that cannot be recovered later: if the answer were *no* and
it were discovered at M3, a bet on the stack would have been made with months of code on top.
**Verifying it costs half a day** — an Ubuntu VM, the M0 prototype that gets built
anyway, a frame time measurement. No packaging, no keychain, no distro matrix:
those are needed to *distribute* on Linux, not to *know* whether Linux is possible.

#### If Linux is ever reopened

Plan B, in order of increasing cost:

1. **Controlled degradation** — fewer visible rows, scroll throttling, reduced density.
2. **Alternative renderer** — virtualized DOM grid (TanStack Virtual) instead of the canvas.
   → **One more reason to isolate Glide behind an interface of our own** (`DataSource` +
   replaceable grid component). Worth it regardless of Linux: Glide's
   selection/editing model might not fit.
3. **Stack change** — .NET/Avalonia or Qt, which do not depend on a system webview.

Technical notes to recover if reopened: Tauri 2 requires `webkit2gtk-4.1`
(excludes old distros); the `WEBKIT_DISABLE_COMPOSITING_MODE` /
`WEBKIT_DISABLE_DMABUF_RENDERER` workarounds, often necessary on NVIDIA drivers, **make
canvas performance worse, precisely**; X11 and Wayland have different rendering paths.


---

## 2. Workspace structure

Four crates. **Non-negotiable constraint: `core` does not depend on Tauri.**
This allows running spikes and integration tests from the CLI, without a webview.

```
core/              Value, Column, ColumnSet, schema model, errors,
                   Dialect trait, Capabilities
driver-postgres/   PG implementation
driver-mysql/      MySQL + MariaDB implementation (internal flag)
session/           sticky pool per tab, result set registry, execution,
                   cancellation, memory budget
app/ (src-tauri)   thin commands: serialization and wiring only
```

### 2.1 `Dialect` trait and `Capabilities`

The trait covers: introspection, identifier quoting, type mapping,
pagination, cancellation, execution plans.

**Features specific to a single dialect do NOT go into the trait** with empty
methods in the other implementation. They are exposed via `Capabilities`, which the UI queries:

```
supports_schemas, supports_explain_analyze, supports_listen_notify,
supports_copy, editable_without_pk, can_cancel, can_change_database_in_session, …
```

Goal: zero `if dialect == Postgres` scattered through the frontend.

### 2.2 Driver registry (open core extension point, 2026-10-29)

The session no longer knows the engines by name. `alamo-session::driver`
defines two traits and a registry:

- `Connection`: what a lane can do (execute in streaming, cancel, ping,
  read-only, introspection, …). The session holds `Arc<dyn Connection>`.
- `Driver`: opens connections of one engine and describes it with
  `info()` (`EngineInfo`): the id is the `dialect` saved in the profile
  (`postgres`, `mysql`), then name, default port and user, whether the
  database is required, the `sslmode` values it honours. The connection
  dialog (`engines` command, `app/src/engines.ts`) and the import check are
  built from these, so a registered engine appears in the UI without the
  frontend knowing its name. `conn_string()` writes the string `connect`
  receives from a `ConnectTarget` (host, port, user, password, database,
  TLS mode, tunnel port): libpq key/value on PG, a percent-encoded
  `mysql://` URL on MySQL. The app turns a profile into a target and
  never writes an engine's syntax itself.
  `EngineInfo` also carries the dialect's `Capabilities` and a
  `sql_syntax` id: the frontend reads them from the profile's engine
  (`canSwitchDb`, `transactionalDdl` in `engines.ts`), even with the
  connection closed, and picks the editors' CodeMirror dialect and
  identifier quoting from `sqlSyntax.ts` (standard SQL for a syntax it
  does not know). This is how §2.1's "zero `if dialect ==` in the
  frontend" holds.
- `Drivers`: the drivers of a build. `Drivers::builtin()` has PostgreSQL and
  MySQL/MariaDB; the official Pro build calls `register` with its own
  crates (§13). The app picks the driver by the profile's `dialect` and
  hands it to `Session::connect_opts`, which keeps it to reopen lanes.

**Why trait objects instead of the closed enum.** The enum made the
compiler list every spot when an engine arrived, but only inside this
repository: a Pro engine living in a private crate could not add a variant.
`dyn` costs one indirect call per method, and the hot path calls per chunk,
not per row (`execute_streaming` receives `&mut dyn FnMut(StreamEvent)`).

**No default methods.** Engine-specific behaviour (catalog `search_path`,
read-only transaction, `SHOW WARNINGS`, killing abandoned connections) is
implemented by every driver, as a no-op where it does not apply. A default
would let a new driver skip read-only or the catalog pin without anyone
noticing — the guarantee the enum gave is kept by the trait.

**Differences become capabilities.** The session's last `if driver ==`
became `Capabilities` (§2.1): `read_only_txn` (PG wraps read-only executions
in a `READ ONLY` transaction, MySQL refuses dynamic SQL instead) and
`can_change_database_in_session` (MySQL syncs the `USE` before an
`EXPLAIN`). `as_any` exists only for the M0 bench, which needs the
concrete PG type.

**The traits live in `alamo-session`, not in `alamo-core`:** their
signatures carry tokio types (the control channel) and `alamo-core` has no
dependencies (§2). A Pro driver depends on `alamo-session`.

---

## 3. Connection model

It is not "a pool". It is three distinct things:

1. **Sticky connection per tab/editor** — transactions and session state (`SET`,
   `search_path`, temp tables) live there and cannot migrate between connections.
2. **Dedicated introspection connection** — otherwise browsing the schema during
   an open transaction blocks or reads inconsistent data. **Statistics**
   (sizes and counts per database, only on the user's request) have a
   separate, lazy lane: on servers with many databases the query takes tens of
   seconds and must not make the list and the tree wait. The whole-server
   autocomplete catalog (§10) runs there too: it starts at every connect and
   on a server with 20,000 tables it held the introspection lane for seconds
   (the table list of a database: 6 s instead of 0.1 s). The list of the server's
   sessions (§10.1) has a third one, for the opposite reason: it must answer when a
   catalog query is stuck.
3. **Out-of-band cancellation channel** — by definition outside the connection
   that is executing (see §7).

Also: **heavy fetches run on a dedicated connection**, not on the sticky one,
when there is no open transaction (see §5.1, MySQL trap).

### 3.1 *Lazy* sticky — correction imposed by table tabs

The "one sticky per tab" rule does not hold with table tabs (§9.5): 30 open tabs
would become 30 connections to the server, unacceptable on production.

| Tab type | Connection |
|---|---|
| SQL tab | **sticky from the start** — the user can write `SET` at any moment |
| Read-only table tab | **shared connection** from the pool |
| Table or SQL tab in editing (§9.5.1) or with an open transaction | **acquires a dedicated sticky**, releases it on commit/rollback |

The switch from shared to dedicated is a state transition of the tab, to be modelled
explicitly (and to be shown in the UI: the user must know when a tab "holds"
a connection).

`reset_connection` primitive planned from the start.
Note: in PG `DISCARD ALL` destroys temp tables and prepared statements — do **not** use it
as an automatic reset, only on explicit request.

### 3.2 User connection limit — the tree borrows the sticky

Real servers cap the connections per user (`max_user_connections`, often 3),
and the user's other programs (other database tools, scripts) count against the same cap.
When the server refuses the introspection lane and no other auxiliary lane is
open to reuse, the tree **borrows the sticky** instead of failing:

- only between executions: with one running or a paused fetch the tree fails
  at once with an explanation and Retry, it never queues behind the user's query;
- after a refusal the tree stays on the sticky for 60 s before trying to open its
  own lane again (each attempt is a login and, over SSH, a channel);
- statistics never borrow it: their query can take tens of seconds and the
  editor would wait;
- accepted cost: a catalog read resets the diagnostics of the user's last
  statement (`SHOW WARNINGS`, `ROW_COUNT()`). It changes nothing else: no
  `USE`, no transaction effect (plain `SELECT` on `information_schema`).

MySQL/MariaDB only, because only there the limit is recognised (§6.2). On
PostgreSQL the sticky has no `search_path` pinned to `pg_catalog` and must not
serve catalog reads.

**Connections abandoned after a sleep** (2026-10-29). When the PC sleeps the
network or the SSH tunnel dies and closing a connection never reaches the
server: it keeps it in `Sleep` until `wait_timeout` (8 hours by default),
counted against the cap. Alamo closes them itself with `KILL <id>` from a
new connection of the same user (no privilege needed):

- inside a session, a lane reopened because it was dead closes the old one;
- across sessions, a closed session's server connections (`ServerConnId`:
  server, server start, id) are saved per profile in SQLite and the next
  connect of the profile closes them. Without this, Disconnect + Connect
  after a sleep left 1 seat out of 3, and the next sleep none.

An id is meaningful only within one life of one server, and a proxy that
shares server connections between clients (ProxySQL, RDS Proxy, MaxScale)
could hand it to someone else. So a `KILL` needs all of: same server
(`@@server_uuid`, `@@hostname` on MariaDB, which has no UUID), same server
start (from `Uptime`, ±5 s), the id shown by `PROCESSLIST` as **idle
(`Sleep`) and of the same user**; saved ids are dropped after 24 hours.
A connection running something is never killed. Limit: if the zombies
already fill the cap, no connection opens to close them; only the server's
timeout or an administrator frees them.

### 3.3 PostgreSQL — one connection per database

A PG connection is bound to one database (`can_change_database_in_session`
false), while the user sees the server's databases
(connection → databases → schemas → tables). Each other database is a
**sibling connection**: a full session of its own (sticky, lanes, registry,
transaction), opened lazily with `open_database` the first time it is used.

- Opened from what the profile's connection kept in memory at connect — the
  profile and the password actually used (§12: never on disk) — with the same
  TLS regime, prod/read-only flags and the same SSH tunnel port.
- The tunnel stays owned by the profile's connection: a sibling that finds it
  dropped rebuilds that one. Closing the profile's connection closes its
  siblings; closing a sibling touches nothing else.
- One sibling per (connection, database): opening it again, or twice at once,
  gives back the same one; the profile's database gives back the profile's
  connection.
- Tabs keep their database (`db`, saved in the workspace). After a restart or
  a reconnection they come back detached; the profile's connection takes
  back those on its database, a sibling those on its own when it opens, and
  the active tab opens its database's sibling. Never all at once: restoring
  a workspace must not open one connection per database.
- The profile's database filter (`db_include`/`db_exclude`) applies to the
  server's databases, as the schemas on MySQL; PG schemas are not filtered.
- Rejected: switching the database on the existing sessions. Session state
  (transaction, `SET`, temp tables) would be lost at every switch, and every
  catalog read would have to name its database.

---

## 4. Data model

### 4.1 Entities

An execution does **not** necessarily produce a result set, and it can produce **more than one**
(`CALL` of a MySQL stored procedure). Model `Vec<ExecutionOutcome>` from the start.

```
ExecutionOutcome
 ├─ RowSet(ResultSet)
 ├─ Affected { rows, last_insert_id }   // DML
 └─ Void                                 // DDL, SET, …

ResultSet
 ├─ schema: Arc<[ColumnMeta]>     // once only, NEVER per chunk
 ├─ chunks: Vec<Chunk>
 ├─ row_starts: Vec<u64>          // prefix sum for addressing
 ├─ state: Streaming | Paused | Complete | Truncated | PartialCancelled
 └─ bytes: u64

Chunk
 ├─ rows: u32
 ├─ columns: Vec<Column>          // same order as the schema
 └─ lobs: LobArena

Column
 ├─ validity: Bitmap
 ├─ null_count: u32
 └─ data: ColumnData
```

### 4.2 The three layout rules (Arrow convertibility at ~zero cost)

1. **Validity bitmap separate from the data.** Bits packed LSB-first,
   **1 = valid, 0 = NULL** (the opposite of intuition). Never `Option<T>` per element.
   Explicit `null_count`: allows skipping the check on columns without NULLs.
2. **Varlen as offsets + contiguous buffer.** `offsets: Vec<i32>` of length `rows+1`,
   first element 0, monotonic; `data: Vec<u8>`. Value *i* = `data[offsets[i]..offsets[i+1]]`.
   NULL = repeated offset + validity bit at 0. Never `Vec<String>`.
3. **No enum per cell.** The enum sits at the *column* level (`ColumnData`).
   `Value` exists only as a temporary view built on the fly for the UI, never as storage.

**Alignment:** Arrow prefers 64-byte aligned buffers, `Vec<u8>` does not guarantee it.
A one-off `memcpy` at conversion time is accepted. Not a problem at MVP.

### 4.3 `ColumnMeta` — capture at execution time

It arrives in the `RowDescription` (PG) / column definition (MySQL) **at execution
time**. Afterwards it cannot be reconstructed.

- `name` (output name)
- `native_type` — OID in PG; `ColumnType` + flags in MySQL (`UNSIGNED`, charset to
  distinguish `BINARY` from text, `ZEROFILL`)
- `type_display` — name shown to the user
- `nullable` — MySQL says it, PG does not for computed columns
- `source: Option<…>` — `{table_oid, column_attnum}` in PG,
  `{db, org_table, org_name}` in MySQL
- **`len_p95: Option<u32>`** and **`is_ascii: bool`** — per-column statistics computed in
  Rust **from the offsets already present** (§4.2) while building the chunk. Zero cost.
  They enable automatic column sizing without `measureText` (§9.8).

> **`source` unlocks in-grid editing.** It costs nothing to capture it now; without it,
> editing is not implementable at all. PG populates it only for columns that come
> directly from a table (on `SELECT a+b` it is zero).

> ⚠️ **A column's identity is its POSITION, never its name.**
> `SELECT a.id, b.id FROM …` produces two columns named `id`. Any
> `name → column` map in the UI or in the IPC is already a bug.

#### 4.3.1 Source resolution — `result_source` (2026-11-09)

PG captures `table_oid` + `column_attnum` (and the type modifier) from the prepared
statement's columns: `tokio-postgres` exposes them, the old note that said
`postgres-protocol` was needed was wrong. MySQL captures `db`, `org_table`, `org_name` from
the column definitions. Both stay opaque in `ColumnMeta.source`; the names are the
session's job, through `Connection::resolve_sources` on the catalog lane: MySQL maps the
definition (an empty `db` is a derived table, never the current database's homonym), PG
runs **one** `pg_attribute` query for every `(oid, attnum)` pair, cached per session by
`ColumnSource` and emptied when the sticky is reopened or the app runs DDL (a dropped and
recreated table gets a new oid, a renamed one keeps it).

`result_source(result_id)` resolves the open result's columns, reads the table's PK,
nullability and defaults with `columns()` (never cached) and classifies
(`source::classify`). The result is editable when: one base table; it has a primary key
(`Capabilities::editable_without_pk`, false on both engines); every PK column is in the
result **under its own name** and no other column carries that name. Otherwise the answer
names the reason (`NoSource`, `SeveralTables`, `NoPrimaryKey`, `KeyMissing`, `KeyRenamed`,
`KeyShadowed`) with what the user has to change in the SELECT. Non-key columns may be
aliased; computed columns and later copies of a column already in the result stay
read-only per cell (`columns[i] = null`).

Why the key must keep its name: the session locates the key columns **by name** in the
result schema (`write_table_batch`, `find_rows`, `AppendTo.key_columns`). Positions are
what the UI uses; names are the contract with the SQL the app generates. `SELECT id, id`
is fine (same column, the first copy is the key); `SELECT nome AS id, id` is not.

### 4.4 `ColumnData` variants

Keep them few: every variant is decoding, comparison, formatting and export code.

| Variant | Covers |
|---|---|
| `Bool` | bit-packed |
| `I16` / `I32` / `I64` | smallint, int, bigint, MySQL YEAR |
| `U64` | MySQL `BIGINT UNSIGNED` |
| `F32` / `F64` | real, double |
| `Utf8` | text, JSON/JSONB, UUID, enum/set, **and the whole fallback** |
| `Binary` | bytea, BLOB (same shape as Utf8) |
| `Date32` | days since the epoch |
| `Time64Micros` | time of day |
| `TimestampMicros { tz: bool }` | timestamp / timestamptz |

Everything else (interval, range, array, geometries, domains, bit/varbit, custom types)
→ `Utf8` with the text **exactly as the server sends it**.

Possible future upgrades: `IntervalMonthDayNano` (matches almost perfectly the
PG months/days/microseconds triple), `Decimal128` for MySQL `DECIMAL`.

### 4.5 Text rule: lossless round-trip

Not "always keep the text" (it would double memory for nothing), but:

- **Exact** typed variant and text reproducible by formatting
  (`i64`, `Date32`, `TimestampMicros`) → **the type only**.
- **Lossy** conversion → **the text only**.

Concrete cases:
- **PG `NUMERIC`** → stays `Utf8` permanently (precision/scale may be
  unspecified, values exceed any `Decimal128`). Flag in `ColumnMeta`:
  "right-align, sort numerically".
- **MySQL `DECIMAL`** → precision and scale known in the metadata, promotable to `Decimal128`
  in the future. One more reason to keep the native metadata even if unused.
- **`float8`** → no problem: since PG 12 the default `extra_float_digits` produces
  text with an exact round-trip.

### 4.6 Cases not representable in Arrow

**Strategy: at the first non-representable value the column degrades to `Utf8` and stays there.**
It costs one rewrite of the current chunk, and protects forever.

- **MySQL zero-date `'0000-00-00'`** — legal with certain `sql_mode`s, extremely common in
  old schemas. Does not fit in `Date32`.
- **MySQL `TIME`** — from `-838:59:59` to `838:59:59`: **it is a duration, not a time of day**.
  Does not fit in `Time64`.
- **PG `infinity` / `-infinity`** on dates and timestamps — no integer represents them.

Ignoring them produces a crash or, worse, a wrong value with the face of a right one.

### 4.7 Large values (LOB)

Inline cap per cell: **64 KB**. Beyond the threshold the value does not go into the column
buffer but into the chunk's `LobArena`; the column holds a truncated prefix + handle.

The arena lives **inside the chunk** because a stream does not rewind: "fetch the full
value" cannot mean re-running the query. It is however a separate unit, so it is the
first thing that can be spilled to disk.

IPC sends only the prefix; `get_cell_full` reads from the arena.

**A copy is never cut.** Cmd+C writes the clipboard inside the copy event, from
the row cache, as long as every selected cell is whole there. When one is not
(beyond the 4 KB of the window, or in a row never on screen) the missing values
are read with `get_cells_full` and the text is written from Rust
(`clipboard_write`): after an await the webview refuses its own clipboard. A
later copy overtakes one still reading; a failure shows on the grid.

### 4.8 Addressing, sorting, accounting

- **Global row → (chunk, offset)**: binary search on `row_starts`. Once per
  window, not per cell.
- **Local sort and filter do not move data**: they produce a permutation (`Vec<u32>` of
  global indices) through which the window is read. Zero buffer copies, and the
  future move to DataFusion requires no redesign.
- **Rows inserted from the grid stay where they were added** (table tab):
  unsaved, the grid shows each new row right below the row it was
  added under (`rowLayout.ts`); on save the backend re-reads it, appends it to
  the chunks like any page and moves it in the view to the row the grid showed
  it on (`AppendTo.at`). The unsorted view then becomes an explicit order
  (`Vec<u32>`, the same shape as the sort permutation), built only the first
  time a row is placed: without it the view stays "physical minus hidden",
  no copy. Rejected: re-querying after save (loses scroll and position, the
  server may sort the row anywhere) and appending at the bottom (the row
  vanishes from where the user was working, and a following page pushes it
  further down).
  The next page (`OFFSET`) can then bring a row already on screen: the inserted
  row where the server sorts it, or, when the insert sorts before the rows
  already read, the last of the previous page pushed down by one. Rows of the
  page whose key (PK) is already in the view are hidden but **counted** in the
  `OFFSET` (`dups`): the server sent them and still has them. Only after an
  insert from the grid; inserts by other sessions remain the general limit of
  `OFFSET` paging.
- **Memory**: every `Column` can report its own bytes (capacity of data + offsets + bitmap),
  the `Chunk` sums columns + arena, the `ResultSet` sums the chunks.
  **A property computed from the layout, never a hand-maintained counter** — hand-maintained
  counters always drift.

---

## 5. Memory policy

Premise that dissolves the problem: separate **interactive browsing** (the user will never
read 50M rows: they need the first rows immediately and smooth scrolling) from **operations
on the full set** (export, count: they are **streamed to file**, never materialized).

### Chunking

`Vec<Chunk>` with chunks of ~64k rows. Pays off on five fronts: no giant reallocations,
evict/spill per single chunk, mid-fetch cancellation that keeps the complete chunks,
`fetch_window` that becomes "find the chunk + offset", 1:1 mapping onto
`RecordBatch` for Arrow.

**Closing a chunk is triggered by three conditions:**
1. row count (64k)
2. byte threshold
3. **risk of `i32` offset overflow** — a chunk cannot exceed 2 GB of text,
   and with large TEXT columns you get there sooner than it seems

Chunking is therefore the single mechanism governing both memory and layout validity.

### Thresholds — the budget is in BYTES, never in rows

50 TEXT columns and 3 INT columns have the same number of rows and two orders of magnitude
of difference in RAM.

- **Soft budget per result set** (default 256–512 MB): when reached, the fetch is **paused**,
  not interrupted. Banner: *"1.2M rows loaded, 480 MB —
  Continue / Stop / Export to file"*. The user decides.
- **Global budget** across all open result sets: LRU eviction of the non-visible ones
  (reloadable if the stream is alive) or refusal of new executions.
- **Spill to disk**: not in the MVP, but almost free afterwards — a chunk is already a set of
  contiguous buffers: write it and `mmap` it without serialization.

### 5.1 Dialect traps

**MySQL** — streaming **occupies the connection** until it is fully consumed.
Stopping the fetch halfway leaves two options: drain the rest (waste) or
`COM_RESET_CONNECTION` (clean and cheap, but **loses the open transaction, temp tables
and session variables**).
→ **Decision: large fetches run on a dedicated connection**, not on the sticky one,
when there is no open transaction.
→ **Stopping a stream mid-way fires `KILL QUERY` first, then drains** (keeps
transaction and session state, unlike the reset). Without the KILL the drain
reads the whole rest of the result: minutes for a large table behind SSH,
with the connection — and the next Run — blocked meanwhile. The KILL is
awaited before the drain ends, so it never reaches the next statement.

**PostgreSQL** — `query_raw` uses a portal with batches, which keeps an implicit transaction
open for the whole duration: an active snapshot that **blocks vacuum**. A result set
forgotten in a tab for 20 minutes on a production DB is a behaviour a
DBA forgives only once.
→ **Inactivity timeout on paused fetches.**

**Scripts** (decided 2026-12-01) — the SQL tab pauses a result set after
`sql_pause_rows` rows and waits for a scroll. A paused result set keeps the
connection on both engines, so inside a script that pause held every statement
after it: the script looked stuck at the first large SELECT, while the banner
that restarts it sat in another sub-tab.
→ **Only the last statement of a script pages by rows; the ones before it load
in full.** The byte budget still applies to all of them. Rejected: stopping
each statement at the first page (a `KILL QUERY` per statement, and the full
result needs a second run); keeping the pause and asking for a click per
SELECT.

### 5.2 Two prohibitions

- **No automatic `SELECT COUNT(*)`** (full scan). The grid must live with an unknown
  total: Glide is given the number of rows loaded and "1,000,000+" is shown
  while the stream is open. The exact count is an explicit action.
- **No rewriting of the user's SQL** to inject `LIMIT`. It breaks edge cases
  and — above all — **shifts error positions** (§6). Use protocol-level limits
  (the portal's `max_rows` in PG, stopping the stream in MySQL). If an
  auto-LIMIT is offered, it must be an explicit, visible option. The one
  exception is the query parameters (§9.5.4): the user writes the
  placeholder and types the value, and the positions are mapped back.

### 5.3 Direct export (decided 2026-12-02)

"Run and export to file" is the operation on the full set of the premise:
the statements run like any other execution (same connection, transaction
regime, read-only check, confirmations, cancel — `Session::export_query`
shares `execute`'s path) and the rows of each one are written to disk
chunk by chunk as they arrive, never registered. Memory is one chunk, so
nothing pauses, by rows or by bytes, and there is no result set to show:
the statement's outcome is `Exported { rows, path }`.

- **One statement goes to a file, a script to a folder** with one file per
  statement that returns rows (the names of the script export); the others
  simply run. One file with a section per statement stays an option of the
  export of loaded results only.
- **A file has its name only when complete.** It is written as
  `<name>.part` and renamed at the end: a cancel, a server error or a full
  disk leave the `.part` and a message saying where the rows received are.
  A file with the final name that is half an export would be false data
  with the face of real one (§7.3), and a broken JSON.
- **A destination that cannot be written is refused before anything runs**:
  the check must not cost a query, or its writes.
- The rows are written from the execution's task, between one read of the
  socket and the next. Formatting goes through the same window and
  full-cell reading as the export of a loaded result (one temporary result
  per chunk), so the two exports cannot format differently.

---

## 6. Error model

An error is not a string, it is a **structured record**, complete from the MVP: it costs
little now and a great deal later.

### Fields

- **severity** — errors are not the only thing. PG sends `NOTICE`/`WARNING` **asynchronously**
  during execution: `RAISE NOTICE` in PL/pgSQL is *the* way debugging
  is done. Without it, the tool is unusable for anyone writing stored procedures.
  MySQL instead accumulates warnings and requires an explicit `SHOW WARNINGS` when
  `warning_count > 0` → **run it automatically**, with an option to disable it.
- **code** — SQLSTATE for PG; for MySQL **both errno and SQLSTATE** (MySQL users
  think in numbers: 1062, 1452…).
- **message / detail / hint** — PG has three distinct fields and the hints are often decisive.
  Show them hierarchically, not concatenated on one line.
- **schema / table / column / constraint / datatype** — PG populates them on constraint
  violations. Keep them even if initially unused: they enable "click the constraint
  to open the table".
- **where / context** — PL/pgSQL stack trace.
- **position**, plus `internal_position` + `internal_query` for errors inside functions or
  prepared statements.

### 6.1 Position mapping — the critical detail

PG gives the position **in characters, 1-based, relative to the statement it received**.
The editor buffer is split into statements, so what is needed is:

1. statement start offset — **the splitter returns it in characters**, the unit of PG's
   position and of the editor (a byte offset had no reader and was removed, 2026-12-02)
2. conversion from characters to a position in the full buffer
3. handing it to CodeMirror

With non-ASCII text (comments in Italian, strings with accents) confusing bytes and
characters makes the highlight slide: it is **the** classic bug of this feature.

**MySQL does not give the position.** The message sometimes contains "near '...' at line N":
best-effort parsing, otherwise the whole statement is highlighted.
→ The model has `position: Option<…>` and the UI degrades gracefully.

### 6.2 Taxonomy (the UI reaction differs)

| Category | Reaction |
|---|---|
| Transport / connection | offer reconnection |
| Authentication | reopen the credentials dialog |
| SQL error | highlight, do **not** reconnect |
| **Cancellation** | PG `57014`, MySQL errno `1317` → show "cancelled by the user", **never** as a red error |
| Timeout | — |
| Internal bug | — |

### 6.3 Dedicated case: PG `25P02`

*"current transaction is aborted, commands ignored until end of transaction block"*.
If an error happens inside a transaction, everything that follows fails and the user
gets stuck without understanding. **Banner with a "Rollback" button**: it immediately distinguishes a
serious tool from an amateur one.

### 6.4 Multi-statement

A failed statement with others after it does what Settings → Execution →
"When a statement of a script fails" says (`OnError`): **ask** (the app's
default), **stop** (the rest is Skipped; the session's own default, for a
session with nobody to answer: tests, bench) or **go on**. Ask pauses the
script on `ExecEvent::ErrorPaused` and waits for `ErrorDecision`: Stop, Skip,
Skip all (the next failures of this script go on without asking) or Retry
(the same statement again, for a cause fixed elsewhere meanwhile). Nothing
runs on the server while it waits; the Stop of a paused fetch and Cancel
both answer Stop, so freeing the sticky works the same for both pauses. With
a transaction open the wait has the same limit as a paused fetch (§5.1),
then the script stops by itself with a notice: it holds the transaction.
The last statement of a script, or a single one, just ends the execution.
The execution ends `Failed` when any statement failed, even if it went on.

On PostgreSQL a failed statement aborts the whole open transaction (every
command after it gets `25P02` until a rollback), so going on would be
useless. Where `Capabilities::error_aborts_txn` holds and the script may go
on (policy not Stop, more than one statement), each statement that runs
inside a transaction gets a savepoint first (`SAVEPOINT alamo_stmt`, the
previous one released in the same round trip); a failure rolls back to it
before the question is asked, so the transaction is usable whatever the
answer, Stop included. The user's own transaction control (`BEGIN`,
`COMMIT`, `SAVEPOINT x`, `ROLLBACK TO x`…) runs without ours around it, and
ours is released at the end. Savepoints cost a round trip per statement,
which is why a policy of Stop, a single statement and MySQL (where a failed
statement undoes only itself) do without them. This is a statement of the
app next to the user's SQL, like the implicit BEGIN (§9.7), never a rewrite
of it (§5.2).

Every statement has its own result or its own error — never a single aggregated outcome.
The export of a script follows the same rule: one section (single file) or
one file (new folder, never an existing one) per statement, introduced by
its SQL, never a merged table — the results have different columns.

### 6.5 Statement splitter

It must handle **Postgres dollar-quoting `$$`** and **MySQL `DELIMITER`**:
a classic breaking point.

`DELIMITER x` (2026-12-02) is the mysql client's command, honoured with the MySQL lexical
rules only: the line is never sent, and until the next `DELIMITER` a statement ends at `x`
found in a run of adjacent code tokens (so `END$$` ends, a `$$` in a string or a comment
does not), with the `;` inside a routine body staying in it. The offsets still point into
the editor's text, so errors land on the right line.

Note: `sqlparser-rs` is a *strict* parser and fails on incomplete text → **it is not
suitable for autocomplete while typing**. Two different things are needed: a tolerant
tokenizer on the frontend side for completion, and the robust splitter on the Rust side.

The splitter and the classifier (§9.7.3) share one lexer, `alamo-core/src/lexer.rs`,
with the lexical rules of each dialect (2026-11-18): `#`, `--`, nested comments,
backslash, backtick, dollar-quoting and MySQL executable comments. A second scanner
with its own rules would split one way and classify another.

---

## 7. Cancellation

### Three distinct levels

Confusing them is the cause of the classic *"I pressed Cancel but the server is at 100% CPU"*.

1. **Local abort** — stop reading / drop the future. The server carries on undisturbed.
   On its own it is almost useless and leaves the connection dirty.
2. **Server-side cancel** — the out-of-band request. **The only one that really matters.**
3. **Timeout** — client-side (= level 1) or server-side (`statement_timeout` in PG,
   `MAX_EXECUTION_TIME` hint in MySQL, SELECT only). Server-side ones are far more
   reliable but **change the semantics of the user's queries**: optional per connection
   profile, never a hidden default.

**1 and 2 must both fire, in this order: first the server-side cancel, then stop consuming.**
`tokio-util`'s `CancellationToken` propagated into the task covers level 1.

### 7.1 Mechanics per dialect

**PostgreSQL** — at connect time you receive backend PID + secret key. Cancellation is a
`CancelRequest` packet on **a new connection** (`tokio-postgres` exposes it as
`cancel_token`). It is best-effort and asynchronous: it may arrive after the query has finished.
⚠️ **Behind a pooler (PgBouncer) it may not reach the right backend and simply
not work.**

**MySQL / MariaDB** — no protocol-level cancellation. You need the connection id
(handshake or `CONNECTION_ID()`) and a **second connection** that runs `KILL QUERY <id>`
(kills the statement, not the session). Requires the `PROCESS` privilege or being the same
user. ⚠️ **On managed services (RDS, Aurora, PlanetScale) it may fail silently.**

→ **At connect time, capture and keep the cancellation handle, and verify the capability.**
If it cannot be obtained, a disabled Cancel button with an explanatory tooltip is better than
a button that pretends.

### 7.2 State machine (in the registry)

```
Pending → Running → (Completed | Failed | Cancelling → Cancelled)
```

- Cancel after completion is a **no-op**, not an error: the race is perfectly normal.
- Two clicks = a single action (idempotence).
- **Escalation**: first click → cancel/`KILL QUERY`; if after ~10s nothing happens,
  offer terminating the connection (`pg_terminate_backend`, `KILL CONNECTION`),
  which is destructive and must be chosen deliberately. The Stop of a paused
  MySQL fetch (§11) escalates the same way: its `KILL QUERY` may not get through
  either. Meanwhile the status bar says the query is stopping, not paused.
  Terminating closes Alamo's side of the connection even when the `KILL`
  fails: the stuck stream dies with it.
- **Way out**: Reconnect and Disconnect are never disabled by a running query;
  they say on the first click that it will be stopped, and the second confirms.
  Both drop the execution's task (`Registry::abort_all`): on a server that
  answers nothing, Cancel and Stop never reach the stream, and only dropping
  it frees the lane and the connection. The task's guard still emits
  `Finished` (`cancelled`), so the UI leaves "stopping", and the rows already
  arrived stay, marked partial (§7.3). On a server that cannot be reached
  Reconnect fails at the connect timeout and changes nothing; Disconnect always
  works. mysql_async closes a dropped connection politely in a task of its own
  (reads the rest of the result, then `COM_QUIT`): on a frozen server that
  socket lingers until TCP gives up or the tunnel closes, and the query dies
  with the `KILL` of `kill_abandoned` (Reconnect) or of the next connect.

### 7.3 Partial data

**It is kept**, and the result set is **marked as incomplete** (behaviour
expected from a professional database tool).
⚠️ The flag must propagate to **local sort, filter and export**: otherwise false
results are produced with the face of real ones.

### 7.4 Connection state after cancel

- PG: if in an explicit transaction → aborted state (§6.3).
- MySQL: the connection survives `KILL QUERY`, but if a stream was dropped a reset
  is needed.

---

## 8. IPC surface

**Principle: the full result set stays in Rust, indexed by an id. The frontend
asks only for the visible window.**

| Area | Commands |
|---|---|
| Connections | `test`, `connect`, `disconnect`, `list_sessions` |
| Introspection | `list_databases`, `list_objects` (lazy per level), `describe_object`, `refresh` |
| Execution | `execute` → immediately returns `exec_id`; streaming events on a channel (progress, first rows ready, server notices/warnings, done, error) |
| Results | `fetch_window(result_id, row_range, col_range)`, `get_cell_full`, `result_source` (§4.3.1), `result_patch_cells` (§9.5.1) |
| Lifecycle | `release_result`, `cancel(exec_id)` |
| Export | executed **entirely in Rust to file**, without going through the UI: `export_result`/`export_script` for loaded results, `export_query` for a query straight to disk (§5.3; returns an `exec_id`, events as `execute`) |

### 8.1 Two details discovered late

1. **The window is columnar on the wire too** — one array per column, not an array of
   objects. Less JSON, and Glide works by coordinates anyway.
2. **Large values must be truncated in the window**, with on-demand fetch. Otherwise a
   1 MB TEXT column over 200 visible rows = 200 MB of JSON for a single scroll.

JSON is perfectly fine for ~200-row windows: **do not over-engineer**.

### 8.2 NULL and formatting

- NULLs must remain distinguishable from the string `"NULL"` and from the empty string
  (separate array or compact bitmap), otherwise the grid shows three different things
  the same way.
- **Formatting (locale, display timezone, thousands separator, NULL
  word, binary rendering) is presentation**: the window carries the
  **canonical form** only, which the row cache keeps and copy, export,
  editing, keys and filters read; the grid formats the drawn text of the
  visible cells in one frontend module (`app/src/display.ts`) from the
  Data settings (§16) and the column kind the schema event carries. Whoever
  copies a cell expects the value, not its localized rendering. It is not
  done in Rust because the cache must stay canonical for the synchronous
  paths (Cmd+C, editing, primary keys), a settings change must redraw and
  not refetch, and locale and time zone come from `Intl` with no dependency
  in `alamo-core`. The row card and the cell panel show the canonical value:
  they are where it is edited.

---

## 9. Frontend

**Guiding principle: the frontend is never the source of truth about the data.**
Rust owns connections, sessions, result sets, schema cache. The frontend owns
the UI state (layout, tabs, selection, editor buffer, scroll) and a *mirror* synchronized
via events.

### 9.1 Entities

- **Connection profile** — persisted in SQLite: host, port, user, sslmode, tunnel
  config, reference to the credential in the keychain, **colour/label** (distinguishing
  production from development: a trivial and much-loved feature).
- **Session** — runtime: connected profile + introspection connection + N sticky.
- **Tab** — SQL editor (buffer, sticky connection, current database/schema, execution
  history) | data tab | object editor.
- **Execution** — exec_id, statement, state, timings, result_id or error.
- **Workspace** — set of tabs + layout, persisted.

### 9.2 Where NOT to put things (the decision that matters)

| What | Where | Why |
|---|---|---|
| Sessions, tabs, executions, settings | **Zustand** (separate slices, narrow selectors) | otherwise every backend event redraws the app |
| Schema introspection | **TanStack Query** | cache, invalidation, background refetch, lazy per node |
| **Row window cache** | **outside React**, mutable object + imperative redraw (`updateCells`) | in a store every scroll → cascade of re-renders → dropped frames |
| **CodeMirror document** | **outside React**, `EditorState` in a registry/ref, synced to the store on debounce or blur | in the store on every keystroke = typing lag on large SQL files |

> The last two rows are counterintuitive: they go against the React mental model.
> They are **the single mistake that ruins the performance of a canvas grid**.

### 9.3 Events from the backend

A single subscriber that dispatches into the store.
Non-obvious requirement: events are asynchronous and may arrive **after the tab has
been closed** → the reducer must ignore unknown ids without breaking.

### 9.4 Persistence

**Unsaved SQL in the tabs must survive a crash.** Debounced autosave to
SQLite (not localStorage). It is an implicit expectation for this category of tool.

### 9.5 Interaction model — tabs

**Decision: single bar**. Heterogeneous tabs (SQL, table, object
editor) in the same strip, differentiated by icon.

**Table tab** — contains sub-tabs: **Data / Structure / DDL**; indexes, foreign keys and triggers are sections of Structure.

**Consequences of the single bar** (tabs pile up much faster):

- **Preview tab** mandatory: a single click from the tree opens a provisional tab,
  replaced by the next click; a double click makes it permanent. Without it, after ten
  minutes of exploration there are 40 open tabs.
- **Overflow dropdown**, pin, "close the others".
- Keyboard navigation: `Ctrl+Tab` in MRU order, `Ctrl+PgUp/PgDn` positional, `Mod+1…8` the tab
  at that place counted across the whole bar, `Mod+9` the last one (2026-12-22).
- Closing the active tab goes back along the same MRU, which also records the
  connection page (not a tab): a table opened from the page closes back to the
  page, not to the leftmost tab. `Ctrl+Tab` skips the page entries.
- **The connection colour is on the label, on the markers and on what is in front.** Without
  it, with several connections open, the user loses track of which one a tab points to, and it
  is the point where the "prod" colour (§9.7) really starts to work. Until 2026-12-22 every tab
  had a coloured line on top: a mark repeated on all of them no longer said which one was
  active. Now only the tab, database or connection in front is filled with the colour (red for a
  production connection), one style for the three, and the rest is dimmed. The tabs that are
  not in front are told by their label, which stays at the left edge while the strip scrolls.
- Disambiguated title: `table_name @ profile` when there are homonyms across schemas or
  connections.
- Tabs belong to a *tab group*: in v1 there is a single group (no split panes),
  but the model must not preclude it.
- **Grouping inside the single row**: tabs grouped by connection and, inside the group, in a
  block per database: its SQL tabs on the left, its table tabs on the right, with a visual
  separator. Gives the conceptual separation at zero cost in vertical space, and each database
  shows up once under its marker. A new tab joins its database's block, and so does an SQL
  tab that switches database (picker or an executed `USE`, decided 2026-12-09): left where it
  was, it split the old block in two markers. No other open tab moves on its own. Earlier
  "all SQL left, all tables right" split a database in two as soon as it had both kinds.
  Connection groups keep the order they entered the bar in while they are there (an open
  connection or a tab); one that left it comes back at the end, as a new arrival.
- **Closing from a menu has the scope of what was clicked** (2026-12-22): a tab's menu acts on
  the whole bar (others, left, right, all), a database marker's on its connection, a connection
  label's on whole connections. For five days the tab's menu stayed inside its connection: with
  several connections open, emptying the bar took one menu per connection. The guard against
  closing too much is the unsaved-work question, the pin and the running tabs being spared.
  The × on a database marker is that menu's "Close the database's tabs", in one click.
- **Disconnect closes the connection's tabs** (2026-12-23, `closeConnection`): left in the bar,
  disconnected, they had to be closed one by one. The same guards hold: unsaved work is asked
  about first and Cancel closes nothing, not even the connection; pinned tabs stay,
  disconnected, and attach again at the next connect. So do SQL tabs with a text that is in
  no file: closing deletes its autosave, and a question for each scratch query would come up
  at every disconnect. Only what the user closes: a dropped connection, Reconnect and a
  restart of the app keep every tab.
- **The connection's label and the database markers are selectable, one level each**
  (2026-12-22): the label always shows the list of databases, a marker that database's tables
  (on PostgreSQL its schemas), and the one in front is highlighted. Before, the label brought
  back whichever of the two was seen last, with the label highlighted for both: a click on the
  connection did not say what it would show. A database opened from the list has its marker even
  with no tab, and keeps it until it is closed (×, or a menu entry that closes several things):
  one provisional marker per connection, replaced by the next as for the preview tab, was tried
  and dropped the same day, because the database being compared with another vanished. A marker
  without tabs stays where it was (`dbSlots.ts`), and its first tab opens there: for this the
  store remembers the order of all the databases in the bar (`dbOrder`), apart from which ones
  are open. Derived from the open ones alone, a marker jumped when another was clicked. What
  a connection's page has open lives in the store (`openedDb`, `enteredDb`): bar and page read
  the same state.

##### Rejected alternative: two separate rows

The real problem it would solve: **an SQL tab with unsaved work can end up
in the overflow** while exploring the tree and opening tables.

Rejected for three reasons:

1. **The vertical cost is permanent, the benefit occasional.** ~32px always lost, even
   when one of the two rows is empty — which in practice is often.
2. **It doubles the interaction complexity.** Two overflows, two scopes for `Ctrl+Tab`, and
   "where does a new tab go" becomes ambiguous as soon as the third type (object editor) arrives.
   No tool known to users does this.
3. **The problem is better solved elsewhere**: the preview tab eliminates the churn at the
   source, pinning protects the important tabs, grouping gives the visual separation.

→ If the real need were *seeing query and table together*, the answer is **side-by-side
panels** (each with its own strip), not two fixed bars: two rows are a
worse, uncontrollable version of that. To be evaluated only if the problem persists
in real use.

**Advantage of the table tab:** the SQL rewriting prohibition (§5.2) applies to the
*user's* SQL. In the table tab the query is generated by the app, so the following are legitimate and
recommended: keyset pagination, server-side `ORDER BY` on header click, per-column filters
translated into `WHERE`.

**Hand-written WHERE bar**: the user's text is ANDed with the
chip filters, in parentheses and closed by a line break (a trailing `-- comment` does not eat
`LIMIT`). It is not rewritten, but it is user SQL inside an app SELECT that does not go
through `execute`: before running it the session verifies that it remains **a single statement**
(otherwise `1=1; DELETE ...` would run as a second statement) and, on read-only
profiles, applies `check_read_only` and on PG a READ ONLY transaction also for the following
pages (a function in the WHERE could write).

#### 9.5.1 Editing in SQL tabs (2026-11-09)

The result of a SELECT is editable, like a table tab, when `result_source` (§4.3.1) says
it comes from one table with its primary key in the result. The machinery is the same
(`gridEditing.tsx`: `useGridEditing`, `PendingBar`, `BatchDialog`), parametrised by an
`EditSource` — per result column, the table column it was read from; the key columns by
position; nullability and defaults. The pending changes belong to one result set per tab
(`TabUi.edit`: result id, table, numeric columns), set with the first change and cleared
with the last; saving from the unsaved-changes dialog reads the target from there, so it
works for a disconnected tab too (the writes are by key).

- A strip above the grid says, in words, why the result is read-only (the reasons of
  §4.3.1, a read-only profile, rows still arriving, pending changes on another statement
  of the script) or which table the pending changes write to.
- v1 = cells and deleted rows (UPDATE / DELETE by PK). Inserts are deferred: the append
  re-reads the inserted row and compares it with the result's schema, which needs a
  projection. Deletes only on a complete result: a hidden row under a result that still
  grows would desynchronise the count. On a result paused at a page of rows, Delete says
  so in the strip and offers **Stop here** (the rows loaded stay, the result is then
  complete); editing and saving cells work while paused, the save frees the sticky first.
- **After a clean save the grid keeps what was typed** (the user's choice, 2026-11-09,
  unlike the table tab, which re-reads the saved rows): `result_patch_cells` writes the
  cells into the open result by key, no query, and the strip says that the server's
  values appear only when the query runs again. `Set DEFAULT` is not offered there: the
  value would be unknown. Computed columns stay as they were.
- Guards: a run releases the results, so with pending changes it asks first
  (`guardUnsaved`); switching statement keeps them (the owning statement is marked);
  close, disconnect and quit already go through the same question.
- §5.2 untouched: the user's SQL is never rewritten; the app's SQL is only the UPDATE /
  DELETE by key, and re-running is the user's SELECT verbatim.

#### 9.5.2 SQL files (2026-12-02)

A SQL tab can be bound to a `.sql` file (`TabUi.file`: path, BOM, CRLF, the
modification time last seen, unsaved mark). Reading and writing are Rust's
(`sqlfile.rs`); the editor only ever holds "\n" text, and the save gives the file
back its BOM and line endings.

- **The autosave stays the source of the text** (§9.4): a file tab is a query tab whose
  text also has a home on disk. Quitting asks nothing ("hot exit"): the tab comes back
  with its path and its unsaved mark. Only closing the tab asks Save / Discard / Cancel,
  through the same `guardUnsaved` question as the grid edits (with `files`), since that
  is the one action that drops the text.
- **A save never overwrites someone else's change unseen**: it sends the modification
  time the tab last saw; if the file has another one, nothing is written and the banner
  offers Overwrite or Save as.
- Written in place, not through a temporary file and a rename: the file keeps its
  permissions, owner and links; the text is safe in the autosave meanwhile.
- UTF-8 only (with or without BOM); another encoding is refused with what to do. Up to
  10 MB: past that the editor and the per-tab autosave slow down.
- **⌘S** (the user's choice, 2026-12-02): it saves the grid when the grid
  has changes to save or the focus, otherwise the file; a tab without a file asks where
  (Save as).
- A file already open comes to the front instead of opening twice: two tabs saving the
  same file would overwrite each other.
- **The file is checked when its tab comes to the front** (tab switch, window focus,
  startup): changed and the tab has no edits = read again silently, the tab only mirrors
  the file; changed under unsaved edits, or gone = a banner, once per change (Reload drops
  the edits; Save would then ask before overwriting). No file watcher: a check on a
  `stat` is enough and costs nothing while the tab is in the back.
- Files dropped on the window come from Rust (`WindowEvent::DragDrop`, the webview never
  sees the paths) as DOM events, like the other signals; recent files live in
  localStorage like the query history.

#### 9.5.3 Formatting SQL (2026-12-02)

"Format SQL" (⇧⌘F) rewrites only the layout of the user's text, on request, so §5.2 is
not touched: what runs is still exactly what the editor shows. `sql-formatter` (MIT),
loaded on first use (its own chunk), in the language of the engine's `SqlSyntax`.

- **Statement by statement**, with the boundaries of the Rust splitter (§6.5): what lies
  between statements (`DELIMITER` lines, comments, blank lines) stays as written, and a
  statement the formatter cannot read is left alone and named by its line. Without
  boundaries (disconnected tab) the text goes as one piece, unless it has `DELIMITER`.
- **MySQL routines with a BEGIN … END body are left as written**: the formatter takes
  the `;` inside the body for statement ends and breaks it apart. Written without
  `DELIMITER` the splitter cuts such a routine at its `;` too, so it is followed from its
  head to the END closing the last BEGIN; `DELIMITER` lines on a disconnected tab (no
  splitter) stay as written as well. PostgreSQL bodies are `$$` strings, which both leave
  alone.
- Keyword case follows "uppercase keywords" (upper, else preserved), indent the editor's
  width. One change set, so one undo.

#### 9.5.4 Query parameters (decided 2026-12-02)

`:name`, `${name}` and, when the setting asks, `?` (off by default: a jsonb operator on
PostgreSQL) are found by the dialect's lexer (`alamo_core::params`), so never inside
strings, quoted names, comments or `$$` bodies; a `:` after `:`, `]` or a name is not
one (the `::` cast, `a[1:n]` slices). Before a run a dialog asks each value once,
remembered per tab: Text (a literal quoted by `Dialect::quote_string_literal`), Number
(checked, bare), NULL, or SQL as written (a table name, a list).

- **Textual substitution, not bound parameters.** The MySQL driver reads
  results with the text protocol only; bound parameters need prepared statements and
  the binary protocol, a second decoding path, and still cannot stand for a table name
  or appear in DDL, and some MySQL statements cannot be prepared. Substitution works on
  every engine and statement. It is the one exception to §5.2: asked for by the user,
  who wrote the placeholder and typed the value.
- **Before every check**: `run` binds first, so the production gates, the read-only
  check, the export and the classifier judge the text that will run (a value of kind
  SQL can be anything). The history keeps the text as written, to run again with
  other values.
- **Positions**: the backend returns where each value sits (`BoundSpan`, code points);
  error positions, relative to the text sent, go back to the editor through them, a
  position inside a value landing on its placeholder. The Script tab shows the text
  sent, values included: it is what ran.
- **Highlighting**: the editor colours the placeholders as the user types. They come with
  the statement boundaries in one call (`editor_outline`), from the same `find_params`
  that binds them, so what is coloured is what the dialog will ask; between an edit and
  the next outline they move with the text, and one edited away loses its colour at once.

#### 9.5.5 Execution plan (decided 2026-12-03)

"Explain plan" (⇧⌘E) takes the statement at the cursor (or the selection) through the
ordinary execution path on the sticky (`Session::explain`): cancel, status, the tab's
database, the read-only transaction of PG all as for a run. The connection picks the form
its server understands (`Connection::plan_format`), the statement runs behind that prefix
(an app statement in front, never a rewrite, §5.2) and `plan.rs` reads the answer into one
shape for the UI: nodes in pre-order with their depth, estimated rows and cost, with
ANALYZE actual rows, loops and time, and the share of the whole each node takes by itself
(its measure minus its children's), so the UI draws a tree and tints the expensive steps
without knowing the engine.

- PostgreSQL: `EXPLAIN (FORMAT JSON)`, ANALYZE with BUFFERS. MySQL 8.0.16+: `FORMAT=TREE`,
  `EXPLAIN ANALYZE` from 8.0.18 (the same tree, with actual figures). MariaDB and older
  MySQL: the classic table, one node per table, the share by rows; MariaDB's `ANALYZE`
  adds the actual rows. The tree format of MySQL is preferred to its JSON: it is the one
  ANALYZE speaks, so one reader serves both.
- **ANALYZE only for reads.** It executes the statement: a statement the classifier does
  not see as a read is refused before anything runs, on every profile, with the advice to
  measure it by hand inside a transaction. Plain EXPLAIN runs nothing, so it is allowed
  on read-only profiles too and opens no transaction (no `TxnCtx`).
- Error positions count from the statement again (the prefix is subtracted). An explain
  does not go into the history: it is not a query the user ran.
- Own cost is the node's total minus its children's. PostgreSQL gives the cost of the
  inner side of a nested loop per loop and no planned loop count, so in an estimated
  plan the loop itself looks more expensive than it is; ANALYZE (time × loops) does not
  have this error.
- The rows the server returned stay as the statement's result: "Rows" shows them, "Copy
  plan" copies the engine's own text.

#### 9.5.6 Names in the editor (decided 2026-12-03)

The editor reads table and column names against the autocomplete catalog already loaded
(§10), never with a query of its own: on the real server (tens of thousands of tables) a
lookup per name would cost more than it gives.

- **⌘-click (Ctrl-click) on a table opens its table tab**: qualified, or unqualified in
  the default schema (current database, "public") first and then in a single schema.
- **Unknown names are underlined** (`unknownNames.ts`): tables after FROM, JOIN, UPDATE and
  INSERT/REPLACE INTO, columns written `qualifier.column` and the column list of an INSERT.
  The names come from the syntax tree (never strings or comments) in brackets that hold a
  query, not the arguments of a function (`EXTRACT(YEAR FROM d)`).
- **Judged only where the catalog is whole.** The catalog is capped (`AUTOCOMPLETE_CAP`, in
  `alamo-core` so the drivers and the app share it); the command says when it may be cut,
  and the schema it was cut in is not judged, nor one it does not hold (system schemas).
  An unqualified table is unknown on MySQL when the current database does not have it, on
  PostgreSQL when no schema has it (search path) and the catalog holds every schema. What
  the server finds outside the catalog comes from `SqlSyntax` (`pg_*`, `DUAL`, system
  columns), not from `if dialect` (§2.1).
- **Every doubt is silence**: CTEs and subquery aliases, a qualifier bound to two tables,
  a table created, altered or renamed anywhere in the text (its columns may be new), a
  `USE` in the text, statements whose FROM is not a table (`REVOKE`, `SHOW`, `COPY`). A
  false alarm costs more trust than a missed one.
- **When**: the marks are redone with the statement boundaries (§6.5), so a name half
  typed is not flagged while the user types; an edit drops the marks it touches. Only the
  statements on screen are read. After a run that contained DDL the catalog is read again.
- Bare columns are not judged: a select alias, an outer reference or a function without
  brackets would look the same, and telling them apart needs a real resolver.
- **Function calls are colored by syntax, not by a list** (`sqlFunctions.ts`, decided
  2026-12-09): a name followed by brackets, except after the keywords that put a table or a
  CTE there (`CREATE TABLE t (…)`, `INSERT INTO t (a)`, DDL `ON t (c)`). It covers the
  user's own functions, and a column named like a function (`date`, `position`) stays a
  column. lang-sql knows no functions: its MySQL keywords hold a few by chance.
- **Built-in functions are a list per syntax** (`SqlSyntax.functions`): MySQL has no catalog
  of its native functions to read, and a list costs the server nothing and works on a
  disconnected tab. They are suggested as `name()` with the cursor inside, in the case of
  what is typed; those lang-sql already offers as keywords are left to it (no double
  entry). The list also colors as calls the built-ins the parser reads as keywords or types
  (`COUNT(`, `DATE(`), except in DDL and after `AS`, where `CHAR(10)` is a type.
- **Suggestions are ranked by us** (`completionRank.ts`, decided 2026-12-09): CodeMirror's
  fuzzy matcher scores a match inside a word (`template` for "lat") like one at a snake_case
  word start (`destination_lat`) and then prefers the shorter name. Every source (tables,
  columns, functions, keywords) is merged into one list ranked: name start,
  word start, inside, word initials (`dl`). After `qualifier.` keywords are not offered.
  Measured: 25,000 names ranked in 13 ms on the first letter, under 5 ms after.
- **A table picked after FROM or JOIN gets an alias** (`tableAlias.ts`, decided 2026-12-09):
  the initials of its words (ASCII letters only) without the prefix more than half of its
  database's tables share, at least 3 of them (`gt_services` → `s`; a majority, so one stray
  `migrations` does not cancel `gt_`). A word already in the statement (subquery and CTE
  aliases included) or a keyword of the dialect gets a number (`s2`). Not after UPDATE or
  INTO, not in a DELETE (MySQL before 8.0.16 rejects an alias there, a multi-table DELETE
  names its targets by alias) nor in the statements whose FROM names no table (the
  `SKIP_HEADS` of the unknown names: `SHOW COLUMNS FROM t`), not when the text already has
  one, not on a name the catalog does not hold as a table. Added in the completion's
  transaction: one undo removes it with the table. Setting `editor.table_alias`.

#### 9.5.7 Pinned results (decided 2026-12-03)

"Pin result" (at the right of the Results handle, always in view)
marks the result on screen; the next run of the tab keeps it, as a tab with a pin at the
head of the statements strip, and the new results come next to it. A kept result is
read-only (its statement, its source and its pending edits belong to a run that is
over) and says when it ran. Its result set stays alive in the session until it is
unpinned (× on its tab, "Unpin result") or the tab closes; a disconnect drops it with
the others. It counts against memory like any result set, so nothing is pinned without
the user asking, and pins are not saved in the workspace: the rows live in the session.

#### 9.5.8 Structure editing (decided 2026-12-09)

Tables and databases are created, changed and dropped from the interface. The
structure is changed where it is read: the Structure sub-tab of the table tab, with
the same flow as row edits (changes pending, the SQL shown, then run). A dialog
over the data was the alternative; it hides the rows while the user decides and
adds a second way of saving to learn.

- **One model, read and written** (`alamo-core::schema_edit::TableDef`): the
  driver reads the table into it (`table_structure`), the editor changes a copy,
  the SQL comes from comparing the two. A field the user did not touch comes back
  as the server described it, so MySQL's full-definition `CHANGE COLUMN` does not
  lose an `ON UPDATE`, a comment or a collation.
- **Columns are matched by position as read** (`origin`), never by name (§4.3): a
  rename is the same column, a new column has no origin.
- **Defaults are SQL expressions** (`'abc'`, `0`, `CURRENT_TIMESTAMP`), the same on
  every engine. PostgreSQL's catalog already gives them so, MariaDB too; MySQL
  gives the bare value and marks expressions with `DEFAULT_GENERATED`, and the
  driver rebuilds the SQL.
- **Indexes the column list cannot describe** (expressions, prefixes, descending
  parts, `WHERE`, `INCLUDE`) are `advanced`: shown with their definition and
  droppable, never rebuilt.
- **SQL per dialect** (`Dialect::ddl`, from a `DdlRequest`): the compare and the
  checks (names, keys on existing columns) are shared in `schema_edit`, each driver
  writes the statements. A changed index, primary key or foreign key is dropped and
  added again. The changes of a table go into **one `ALTER TABLE`** where the
  engine allows it, so a large table is rebuilt once, not once per column:
  - PostgreSQL: `DROP INDEX`, the `RENAME COLUMN`s (they cannot share an `ALTER
    TABLE`), one `ALTER TABLE` with the rest (a type change adds `USING col::type`),
    `CREATE INDEX`, `COMMENT ON`, the table rename last. Columns cannot be
    reordered: new ones go at the end (`Capabilities::column_order` false).
  - MySQL/MariaDB: `CHANGE COLUMN` with the whole definition and `FIRST`/`AFTER`
    only where the column is not already in place. Foreign keys dropped in an
    `ALTER TABLE` before the main one and added in one after it: dropping and
    adding a key with the same name in one statement is refused. MariaDB's JSON
    (`longtext` plus a `json_valid` check named after the column) is read as
    `json`, or a `CHANGE COLUMN` would drop the check.
- **Running it** (`Session::apply_ddl`): on the shared lane, like the grid's
  writes; where DDL is transactional (PG) inside `BEGIN`…`COMMIT`, all or nothing;
  on MySQL/MariaDB, and for `CREATE/DROP DATABASE` on PG (refused inside a
  transaction), one statement after the other, and the outcome says how many went
  through (`rolled_back` false, unless a stored program was put back, §10). Refused on read-only profiles and while the main
  connection holds a transaction: the change would wait behind its locks, with
  nothing on screen saying why. Each generated statement is checked to stay one
  statement: a `;` typed into a type or a default does not run a second one. The
  code of a stored program has `;` of its own, so there the server is what refuses a
  second statement: PostgreSQL's extended protocol takes one, and the MySQL driver
  prepares any text with a `;` first (`ensure_single_statement`).
- What the editor may show per engine comes from `Capabilities` (`column_order`,
  `table_options`, `column_collation`, `schemas_in_database`, `drop_cascade`) and
  the type suggestions from `Dialect::column_types`, both sent with the engine list.
- **In the UI** the change is a draft on the table tab (`TabUi.structEdit`: the
  table as read and the edited copy), edited in the Structure sub-tab with the SQL
  written live under it by the same `ddl_sql` that Save runs. Back to what was read,
  the draft is gone. It is saved only from its tab, after the SQL is shown
  (`DdlDialog`): the "unsaved changes" question on close, quit or disconnect offers
  Discard for it, never a blind Save. Reloading the data or changing the sort keeps
  it (the structure is not at stake). A run that changed something, even in part,
  ends the draft and the structure is read again; one that changed nothing (refused,
  rolled back) keeps it to be fixed. Views and read-only profiles show the structure
  without inputs.
- **From the tree** (right click): new table (a table tab holding only the draft,
  `before` empty, not saved in the workspace until it exists), rename, empty, drop;
  new/drop schema (PG) and database. All go through the same dialog, which also
  asks the name to type and CASCADE where `drop_cascade`. What destroys data runs
  only after its name is typed. PG: the profile's database cannot be dropped (the
  profile is connected to it); another one is dropped from the profile's
  connection after Alamo's own connection to it is closed, or the server refuses.

#### 9.5.9 Refreshing a result (decided 2026-12-23)

F5 (or Mod+R) on a SQL tab reads again the result on screen: its statement alone, as it
ran (parameter values included), not the one at the cursor and not the rest of the
script, whose results stay. Run is for what the editor says now; refresh is for what
the grid shows.

- **Only reads** (`classify_sql`, §9.7.3): a key pressed to look again must not insert
  twice or commit. Anything else, unknown statements included, is refused with a
  message that points to Run. That is also why it needs no production confirmation. A
  plan (§9.5.5) is explained again, with ANALYZE if it had it.
- **The old rows stay until the first new ones** (`TabUi.refresh`), read-only and with
  the time they were read; an error takes their place, a cancel leaves them (unless edits
  on them were saved just before: they would show the old values). Not until
  the columns: servers send those before a slow query has any row. A pinned
  result is kept as in a run (§9.5.7); a kept one on screen is not refreshed.
- **On the database it was read from** (`TabUi.execDb`, and the `USE`s before the
  statement in its script), even if the tab has moved to another one since: with
  databases that share a schema the rows would change without a sign. The tab stays on
  its own database, and the next Run goes back to it. The rest of the session (`SET`,
  temporary tables) is as it is now.
- **Not while its script is unfinished** (waiting on an error, or with statements still
  to run): freeing the connection would end it. A single query paused on its pages is
  stopped, as by a Run.
- It is not recorded in the history: the query is already there.
- The key is always handled on a SQL tab: the webview would reload the app.

### 9.6 Colouring by data type

**Decision: text tint**, not background.

Rust exposes a **`semantic_class`** field in `ColumnMeta`; the frontend maps class →
colour. The colour is resolved **once per column**, never per cell (the type is already in
`ColumnData`: zero cost).

**Five classes**, deliberately few:
`Numeric` · `Temporal` · `Text` (default, no tint) · `Boolean` · `Structured` (JSON/array/binary)

Rules:

1. **The type colour must not collide with the state colour.**
   Separate channels: **type = text tint, state = background/border**.
   State (modified uncommitted cell, PK, error, selection) **always wins** over type.
2. **NULL is a state, not a type.** Identical rendering in every column — italic, grey,
   `NULL` text — regardless of the class. Otherwise you get NULLs in five
   different colours.
3. **Low saturation.** The strongest signal for numbers remains
   **right alignment + tabular digits** (`font-feature-settings: "tnum"` or monospace);
   colour is reinforcement, not the main vehicle.
4. **Type icon in the header**, so the information does not travel by colour alone (colour blindness).

**Glide implementation:** the tint is applied via per-cell `themeOverride`, but the
overrides must be **precomputed once** (five frozen objects, indexed by
column) and **never allocated inside `getCellContent`**, which runs for every cell on every frame.

**Single tokens:** Glide is canvas and lives outside CSS. Colours must be defined as shared
tokens and passed both to the design system and to the Glide theme, otherwise dark mode and
grid diverge. Every class must be contrast-checked on: normal background, alternate
row, selection, modified cell, error cell — in both themes.

#### 9.6.1 Colour tokens — ✅ `[APPROVED — iter. 4]` · "Forest" palette (2026-11-09)

Verified with `scripts/check_tokens.py` (it reads `app/src/tokens.css`, checks gamut and
contrast, and prints the hex table for `theme.ts`). **Re-run it on every future change.**

##### Forest palette (2026-11-09)

The app icon (a poplar under an arch on green hills) sets the hue of the interface. The
budget stays per layer, the type colours did not move:

- **data** (`--type-*`, `--state-*`, `--cell-*`): neutral surfaces with a hint of green
  (hue 150–165, chroma ≤ 0.02), so the grid and the editor stay quiet.
- **accent** (`--cell-selection-border`, `--state-selection`, focus, primary button): pine
  green in light (`oklch(42% 0.085 165)`), meadow green in dark (`oklch(76% 0.1 152)`).
  The blue of the 2026-10-02 mock is gone.
- **chrome** (`--chrome-*`): activity bar, toolbar and status bar in the deep green of the
  icon in **both** themes, text in its cream. The connection colour no longer tints the
  frame: it lives in the profile pill, the tab labels and the avatars, where it is read.
- **signals**: `--cell-prod` moves from magenta (340°) to red (28°). Production is an
  alarm and red is the colour every tool uses for it; errors (`--ui-danger`, 25°) are
  never shown next to a prod marker on the same surface, so the two do not compete.

| Check | Light | Dark |
|---|---|---|
| Text × backgrounds (AA 4.5:1), worst | 4.83 | 4.65 |
| SQL syntax × editor backgrounds (4.5:1), worst | 4.95 | 4.83 |
| UI (accent, chrome text, 3:1 / 4.5:1), worst | 5.73 | 8.06 |
| Focus ring `max(inner, outer)` | 19.74 | 17.35 |
| Selection vs alt | 1.112 | 1.307 |

`--cell-divider` is decorative since the 2026-10-02 mock (1.7–1.9:1): the script reports
it and does not fail. The ≥3:1 separator of the high-contrast grid option is the Glide
`cellDivider`, raised there.

##### Outcome

| Check | Outcome |
|---|---|
| sRGB gamut, both themes | ✅ **no token out of gamut** |
| Text × 7 backgrounds (AA 4.5:1) | ✅ PASS — worst **4.77** |
| UI components (3:1) | ✅ PASS — worst **3.04** |
| Double focus ring, `max(inner,outer)` ≥ 3:1 | ✅ PASS — worst **10.84** |
| Range selection (`selection vs alt`) | ✅ 1.193 light / 1.327 dark |

##### Setup

- **4 coloured classes at identical lightness** (L 44% light / 76% dark): only the hue varies,
  no false hierarchy between types. `text` is achromatic = `cell-fg`.
- **Separate channels**: type = text tint · state = background · state always wins.
- **Selection**: jade tint on neutral backgrounds (`normal`, `alt`), **border only** on
  chromatic backgrounds (`modified`, `error`). Mixing jade and red produced a mud that failed
  contrast and lost the error identity.
- **Focus ring = achromatic double ring**, identical in both themes. In light the dark
  outer ring does the work (13.9–19.7), in dark the light inner one (10.8–18.0):
  **it adapts by itself to any background, with no conditional logic**, and competes with
  no hue. Requirement: `max(inner, outer)` ≥ 3:1.
- **Primary key = icon** in `cell-muted-fg`, not a colour.
- `cell-border` decorative (1.02–1.35:1) and **not** subject to 1.4.11: the structure is carried
  by alignment, spacing and zebra striping. Raising it would give a lattice that dominates the data.
  → Plan a **"high-contrast grid"** option in the settings.
- `cell-divider` (≥3:1) is the token for separators **that carry meaning**: header
  underline, divider of pinned columns, panel borders.
- `state-match` (240°, the free hue of the states layer) tints the cells equal to the
  single selected cell, **in its column only** (an id `1` and a quantity `1` are not the
  same thing). It compares the canonical value (pending if edited) of the cells Glide
  draws, never the whole result; NULL, DEFAULT and truncated values never match, and an
  edited cell keeps its `state-modified` fill. Off with `appearance.highlight_equal_values`.

##### Hue map

```
 25°  state-error              -> 35°
 60°  type-structured          -> 25°   (accepted: different channels)
 85°  state-modified           -> 70°
155°  cell-selection-border    -> 60°
215°  type-boolean             -> 35°
250°  type-numeric             -> 50°
300°  type-temporal            -> 40°
340°  cell-prod                -> 45°
```

> **Durable rule: the hue budget is allocated per layer** — types / states / chrome —
> not by assigning every new token to the free slot nearest to the conceptually
> related one. A previous round had produced 10 signals in two neighbourhoods with 155° unused.

##### Final values

```css
:root {
  --type-numeric: oklch(44.0% 0.120 250);
  --type-temporal: oklch(44.0% 0.120 300);
  --type-text: oklch(24.0% 0.014 95);
  --type-boolean: oklch(44.0% 0.078 215);
  --type-structured: oklch(44.0% 0.103 60);
  --state-normal: oklch(97.5% 0.005 95);
  --state-alt: oklch(93.0% 0.007 95);
  --state-selection: rgb(188 221 201);
  --state-modified: oklch(90.0% 0.075 85);
  --state-error: oklch(90.0% 0.052 25);
  --cell-fg: oklch(24.0% 0.014 95);
  --cell-muted-fg: oklch(46.0% 0.012 95);
  --cell-null-fg: oklch(46.0% 0.015 95);
  --cell-border: oklch(88.0% 0.006 95);
  --cell-divider: oklch(57.0% 0.010 95);
  --cell-selection-border: oklch(50.0% 0.124 155);
  --cell-panel-bg: oklch(99.0% 0.003 95);
  --cell-header-bg: oklch(95.5% 0.004 95);
  --cell-focus-ring-inner: oklch(97.0% 0.000 0);
  --cell-focus-ring-outer: oklch(12.0% 0.000 0);
  --cell-prod: oklch(50.0% 0.180 340);
}

[data-theme="dark"] {
  --type-numeric: oklch(76.0% 0.100 250);
  --type-temporal: oklch(76.0% 0.130 300);
  --type-text: oklch(92.0% 0.008 250);
  --type-boolean: oklch(76.0% 0.130 215);
  --type-structured: oklch(76.0% 0.130 60);
  --state-normal: oklch(20.0% 0.010 250);
  --state-alt: oklch(25.0% 0.011 250);
  --state-selection: rgb(13 62 44);
  --state-modified: oklch(34.0% 0.070 85);
  --state-error: oklch(32.0% 0.100 25);
  --cell-fg: oklch(92.0% 0.008 250);
  --cell-muted-fg: oklch(72.0% 0.012 250);
  --cell-null-fg: oklch(72.0% 0.020 250);
  --cell-border: oklch(28.0% 0.012 250);
  --cell-divider: oklch(60.5% 0.012 250);
  --cell-selection-border: oklch(62.0% 0.150 155);
  --cell-panel-bg: oklch(17.0% 0.009 250);
  --cell-header-bg: oklch(15.0% 0.009 250);
  --cell-focus-ring-inner: oklch(97.0% 0.000 0);
  --cell-focus-ring-outer: oklch(12.0% 0.000 0);
  --cell-prod: oklch(72.0% 0.160 340);
}
```

##### sRGB hex for the Glide theme

⚠️ Glide is canvas: `fillStyle` is not reliable with `oklch()` on all webviews.
`oklch` for the CSS, hexadecimal for Glide, **conversion as a build step** (not runtime).

| Token | Light | Dark |
|---|---|---|
| `type-numeric` | `#085491` | `#7FB6EE` |
| `type-temporal` | `#5D408A` | `#BE9DF7` |
| `type-text` | `#211F18` | `#E1E5EA` |
| `type-boolean` | `#005D6D` | `#1EC5E4` |
| `type-structured` | `#7B4200` | `#ED9C55` |
| `state-normal` | `#F8F7F3` | `#13161A` |
| `state-alt` | `#E9E8E3` | `#1E2227` |
| `state-selection` | `#BCDDC9` | `#0D3E2C` |
| `state-modified` | `#F5DBA5` | `#483400` |
| `state-error` | `#FFD1CD` | `#5C1717` |
| `cell-fg` | `#211F18` | `#E1E5EA` |
| `cell-muted-fg` | `#5A5851` | `#9FA5AC` |
| `cell-null-fg` | `#5A584F` | `#9BA6B1` |
| `cell-border` | `#D8D7D3` | `#25292F` |
| `cell-divider` | `#797771` | `#7C8289` |
| `cell-selection-border` | `#007742` | `#0FA05C` |
| `cell-panel-bg` | `#FCFCF9` | `#0C1013` |
| `cell-header-bg` | `#F1F0ED` | `#080B0F` |
| `cell-focus-ring-inner` | `#F5F5F5` | `#F5F5F5` |
| `cell-focus-ring-outer` | `#060606` | `#060606` |
| `cell-prod` | `#A02A83` | `#E579C4` |

##### To validate by eye, not with numbers

WCAG ratios measure text against background. They do **not** measure how well two classes
are distinguished from each other, nor the fatigue in aggregate. These remain to be judged in the
**real-density mock** (30 rows × 8 columns, mixed types, 28–30px):

1. **`numeric` / `boolean` at 35°** — the tightest pair among the types, and the two that
   appear side by side most often (ids, counters, flags). In light they also differ by
   0.042 in chroma: risk that `boolean` reads as *"faded numeric"*, i.e. as a
   state instead of a type. Asymmetric between themes (in dark the chroma is equal).
2. **`structured` (60°) on `state-modified` (85°)** — amber on amber. It passes contrast
   (5.94 / 5.34), but it is a matter of legibility.
3. **Saturation in aggregate** — isolated swatches deceive; 240 coloured cells do not.
4. **`cell-prod` magenta on the tab bar** — does not read as "danger" the way red does.
   Choice deemed correct (it is a marker of **persistent identity**, not an alarm: danger
   is communicated by the confirmations of §9.7), but to be confirmed visually.

#### 9.6.2 Typography — ✅ `[APPROVED]`

##### Decisions

| | Choice |
|---|---|
| Grid and SQL editor | **Monospace on all cells** |
| Chrome (tabs, tree, dialogs, menus) | **Bundled Inter** — identical rendering on Windows and macOS |
| Default density | **Dense 22px** (presets: 22 / 26 / 30), header 2px more — 26px until 2026-12-22 |
| Cell text size | **12px, independent of density and adjustable** — 13px until 2026-12-22 |
| SQL editor text size | 13px — 14px until 2026-12-22 |

**Interface text** (2026-12-22): one setting, `appearance.ui_font_size` (12px, 11–16), and five
sizes derived from it in `tokens.css` (`--text-xs` … `--text-xl`: whole pixels, never under 10).
The style sheet had 14 different pixel sizes, which no setting could move. No size is written in
pixels any more, except for the two 9px glyphs, which are marks and not text. The page zoom of
the webview was rejected: it scales the canvas grid and the editor too, which have their own
settings, and gives back in padding what it saves in text.

**Denser by default** (2026-12-22, real use): people who work in this kind of tool all day
want more rows and more names on screen, and find the larger sizes in Settings if they need
them. The tab bar went from 40 to 28px with the connection label on one line (name, then prod
or disconnected when it applies; the engine is in the tooltip). Most of a tab's width was the
padding around its name: icon, × and gaps are as small as they stay clickable. The × shows on
the tab in front, and on the others under the pointer; its room is always there, so a tab does
not change width when it is activated. Putting the × in the place of the type icon saved 14px
more and was tried for a day: the icon is what tells a table from a query, and a click on it
closed the tab.

**Why the text size is separate from density:** density serves those who want more rows on
screen, text size serves those who do not see well. Two different needs, two different controls.

##### Why monospace everywhere: automatic sizing for free

In §4.2 varlen columns are `offsets: Vec<i32>` + contiguous buffer → the length of
element *i* is `offsets[i+1] - offsets[i]`. **Rust already knows the length of every
cell at zero cost.**

With a monospace font: `column width = len_p95 × advance + padding`. One
multiplication, **no `measureText` on any cell**. With a proportional font you would have to
sample and measure, with an approximate outcome anyway.

The header counts for its name alone: the sort arrow gets its room when the column is sorted
(2026-12-22). Kept free in every header, it made `error` or `source` half as wide again as
their content.

→ Statistics in `ColumnMeta` (§4.3): **`len_p95`** (percentile, not maximum: a single
5000-character cell would produce an absurd column) and **`is_ascii`**.

⚠️ **Two limits to handle:**
- length in **bytes ≠ length in characters** with non-ASCII UTF-8;
- **CJK and emoji occupy two cells** even in monospace.

→ When `is_ascii == false`, fall back to sampling with `measureText`.

Database content is in any case mostly identifiers, codes,
timestamps, UUIDs and enums: distinguishing `0` from `O` and `1` from `l` matters more than prose
reading speed. Long descriptive columns are read in the inspection panel
(`get_cell_full`), not in the grid.

**Collateral simplification:** §9.6 asked for "right alignment + tabular digits".
With monospace, tabular digits are automatic → only the alignment remains.

##### ⚠️ Canvas constraint: no OpenType features

`ctx.font` accepts the CSS shorthand but **not** `font-feature-settings`. In the canvas you
cannot enable `zero`, `ss01`, `tnum` nor disable ligatures.

→ **The font must have the right characteristics by default**, not behind a flag:

1. **Dotted or slashed zero as standard** — if it is an optional stylistic set, for us it does not exist.
2. **No ligatures.** A coding font would render `!=` as `≠` and `->` as `→`:
   in code it is pleasant, **in data it is falsification**. A font without ligatures or an
   "NL" variant is needed.
3. **True italic** — rule 2 of §9.6 renders NULLs in italic; many monospace fonts have only
   a synthetic oblique.
4. **OFL licence** for bundling (§14.19).

##### Choice of monospace — `[TO VALIDATE IN THE MOCK]`

Having chosen the compact density, horizontal space is the scarce resource: **the advance
width determines how many characters fit in a column.** Between a 0.6em font and a 0.5em one
about 20% of content swings at equal width.

| Candidate | Notes |
|---|---|
| **JetBrains Mono NL** | Safe choice: high x-height (excellent at 13px), true italic, official no-ligature variant, OFL. **But it is wide.** |
| **Iosevka** | Noticeably narrower advance, OFL, builds without ligatures. More pronounced condensed aesthetic, a build variant must be chosen. |
| **IBM Plex Mono** | No ligatures by default, true italic, OFL. Middle ground. |

→ Generate the mock with **two candidates on the same table** and compare them. A choice
reversible at almost zero cost now, expensive later.
→ **Verify the zero by rendering it**, not by trusting the spec sheets: on this
point they are often imprecise.

##### Implementation traps

1. **Wait for `document.fonts.ready` before the first canvas paint.** Otherwise the
   first frame uses the fallback font, the metrics are wrong and the columns "jump".
2. **Do not use `textBaseline = 'middle'`** to centre vertically: use the alphabetic
   baseline plus the measured cap height. The canvas `middle` uses the centre of the em box,
   optically unbalanced towards the bottom in almost all fonts.
3. **Font licences go in the attribution**: `cargo-about` covers Rust crates, not
   assets.

##### ⚠️ Intersection with §9.6.1: 26px density and weak zebra striping

Zebra striping at **1.143:1** and `cell-border` at **1.03:1** are both almost imperceptible
(consciously accepted). At 30px it held; **at 26px with 8–12 columns the risk of the eye
skipping a row increases**, because the height shrinks without any horizontal
anchor.

→ The real-density mock must be done **at 26px, not 30**, with a specific evaluation
criterion: *can I follow a row from left to right across 10 columns without losing it?*
→ If not, the lever to raise is **the zebra striping, not the border** (raising the border would give the
spreadsheet lattice that §9.6.1 rules out).

---

### 9.9 Component library — ✅ `[APPROVED]`

**Decision: Radix UI + Tailwind, with shadcn/ui components adopted selectively.**

##### What it really covers

The grid is Glide, i.e. canvas: **outside the library by definition**. What is left to the library
is the chrome, and not even all of it.

| Needed | Covered? |
|---|---|
| Dialogs, context menus, dropdowns, selects, tooltips, toasts, forms, sub-tabs, accordions | ✅ |
| **Connection tree** (thousands of nodes, lazy, virtualized) | ❌ → `react-arborist` or TanStack Virtual |
| **Tab bar** with overflow, pin, preview, drag-reorder (§9.5) | ❌ → to be built |
| **Split pane / resizable layout** | ❌ → `react-resizable-panels`; **Dockview** if IDE-style docking is ever needed, but it brings its own tab rendering and would conflict with §9.5 |
| **Command palette** | ❌ → `cmdk` |
| Status bar, toolbar | partial |

##### Why this combination

1. The tokens are already CSS custom properties (§9.6.1) → the Tailwind config maps onto them directly.
2. Radix provides **focus management, keyboard navigation and ARIA**: for a
   keyboard-first tool it is the tedious and treacherous part to write by hand.
3. shadcn **is not a dependency**: it copies the source into the repo. Restyling towards our own
   tokens is a direct edit, not a fight with a theming API. No version lock: if tomorrow
   Radix slows down, the primitive is replaced under a component we already own.
4. It is the format the ecosystem — Claude Design and Claude Code included — knows best.

##### Honesty

shadcn components come with a recognizable aesthetic. Having our own design system
they will need substantial restyling: **the speed advantage is smaller than
is claimed**. The architectural one stands.

##### Rejected

- **Mantine** — more complete out of the box (it even has the tree), excellent TS, but brings its own
  styling system that would conflict with the tokens in CSS custom properties. Rejected for
  this, not for quality.
- **React Aria (Adobe)** — the most rigorous accessibility around, but hook-based:
  more work for the same result. Oversized here.
- **Base UI** (MUI primitives) — ecosystem still small.

---

### 9.10 Visual validation protocol — ✅ `[EXECUTED — 2026-07-30]`

> **Outcome** (mock `mock-visivi.html`, kept outside the repository, iter. 4 tokens, both themes, macOS):
> **A** ✅ numeric/boolean distinguishable when adjacent, structured legible on modified ·
> **B** ✅ row tracking held across 12 full columns at 26px with 1.143:1 zebra striping ·
> **D** ✅ prod magenta recognizable without reading · **C** no longer blocking (font already
> chosen, §9.6.2). Confirmation of canvas text rendering: deferred to the Glide prototype (M0, existing).

The six open checks **do not fit in one screen**. A single mock always produces the
same outcome: it looks nice, it gets approved, the defects surface at M2.
→ **Different constructions for different questions, each adversarial** (worst case, not
representative case).

| Mock | Construction | Question |
|---|---|---|
| **A — types** | `numeric` and `boolean` columns **alternating and adjacent** (`id`, `is_active`, `count`, `is_deleted`, `parent_id`, `is_locked`); a `structured` column next to cells in `modified` state | Are `numeric`/`boolean` at 35° distinguishable? Is amber on amber legible? |
| **B — row tracking** | 10–12 full-width columns, 40 rows, **26px** | *I start from the first column, I reach the last one: am I still on the same row?* The only test of the 1.143:1 zebra striping |
| **C — font** | Exactly the same data twice, one below the other | Monospace comparison. Any other variable invalidates the test |
| **D — chrome** | Tab bar with mixed profiles | `cell-prod` magenta as an identity marker |

##### The data must be realistic

Full UUIDs · timestamps with microseconds · negative and many-digit numbers · NULLs scattered
across columns of **different types** · long truncated text · nested JSON · booleans.

⚠️ **Saturation in aggregate is judged only on ~300 realistic cells**, never on isolated
samples. `123` and *lorem ipsum* test nothing.

##### Order

**A and B first** — they are the only ones that can invalidate the tokens of §9.6.1. Choosing a font
on a palette that then changes is wasted work.

##### ⚠️ Limit of the mock

The mock is HTML, the grid is canvas: **text rendering is not identical** (antialiasing and
hinting differ, on Windows in particular). For colour and layout the mock is reliable;
**for the legibility of a 13px font it is less so**.

→ **The mock selects the candidates, the M0 Tauri + Glide prototype confirms** — it draws
real canvas text at real density, and gets built anyway.

##### Choice of monospace — ✅ CLOSED

**JetBrains Mono NL** (details in §9.6.2). Mock C remains useful only as an after-the-fact
confirmation, it is no longer blocking.

---

##### Chosen font — ✅ **JetBrains Mono NL**

NL variant (no ligatures), OFL. **Three files**: Regular 400 (cells), Medium 500
(headers), **Italic** (NULL, rule 2 of §9.6).

**Advance 0.6em → 7.8px at 13px.** Sizing formula:

```
column width = len_p95 × 7.8 + padding
```

(timestamp with microseconds = 26 characters → 203px + padding)

⚠️ **Do not subset the grid font.** For Inter the Latin subset makes sense: the
UI strings are known. For the grid **no**: the content is arbitrary user data, and
if a cell contains Cyrillic it falls back **with a different advance** → the monospace
alignment breaks exactly where it is needed.

The fallback will exist anyway for CJK, Arabic and emoji (not covered). This is why the
`is_ascii` flag of §4.3 distinguishes *"width computable exactly"* from *"sampling needed"*.

⚠️ **Silent canvas fallback.** If the family in `ctx.font` does not match a loaded font,
the canvas **reports nothing**: it draws with the default, with different metrics → all
the computed widths are wrong with no apparent cause.

→ **Assertion at startup**: measure a known string of N characters and verify that
`measureText().width` is within tolerance of `N × 7.8`. Better an explicit error than
crooked columns.

→ **To verify by rendering**: that the zero is dotted by default (in the canvas it cannot be
enabled as an OpenType feature).

##### Alternative evaluated

**Iosevka** — advance ~0.5em, hence denser. Rejected because it requires choosing or
compiling a build (extra work and maintenance) against a real gain smaller than the
per-character calculation: the ~20% **materializes only on the columns whose width is
dictated by long content** (timestamps, UUIDs, hashes); a column of small integers or
sized by its header is identical with both fonts.

It remains a token: replaceable if mock C were to overturn the judgement.

---

#### 9.6.1-bis History of the iterations

Superseded values, kept only as a trace of the reasoning. **Do not use.**

| Iter. | Problems found | Correction |
|---|---|---|
| 1 | 5 tokens out of sRGB gamut; `null-fg` at 4.23 on dark normal background; combined `*-selected` states below 4:1 | — |
| 2 | Selection rendered by mixing jade into the chromatic backgrounds: red + jade = mud that failed contrast **and lost the error identity** | Removed the 3 `*-selected` tokens; selection via border |
| 3 | `selection vs alt` at 1.015:1 → the interior of a multiple selection was invisible on alternate rows, the range read **as stripes** | Jade tint on neutrals, border on chromatics |
| 3 | `cell-border` below 3:1 | Accepted (decorative) + introduced `cell-divider` ≥3:1 for separators that carry meaning |
| 4 | 10 chromatic signals in 2 neighbourhoods with 155° unused: `focus-ring` **5°** from `boolean`, `prod` **15°** from `error`, `pk-marker` 25° from `selection-border` | Focus ring → achromatic double ring; `prod` → 340°; PK → icon |

**Transferable lesson:** WCAG ratios check one pair at a time and see neither
the composition of states nor the crowding of hues. Both structural defects
emerged only by looking at the palette **as a whole**.

---

### 9.7 Production profiles and operational safety

**`is_production`** flag on the connection profile, with an associated colour that pervades the tab
strip, the editor border and the grid header.

**On a prod profile:**

1. **Auto-commit OFF.** Commit and rollback are explicit buttons. The implicit
   `BEGIN` goes right before the first statement that needs it (smart commit, below).
2. **Confirmation at the first write of every transaction** `[to confirm: transaction
   scope, not session]`. Per session it would be a single confirmation and then hours of
   unsupervised writes; per transaction it coincides with the logical unit of change and
   pairs with the manual commit — two gates per transaction, unobtrusive.
3. **`[RECOMMENDED]` Irreversible operations always stay confirmed**, even if they
   are not the first write: DDL on MySQL, `TRUNCATE`, `DROP`, `UPDATE`/`DELETE`
   without `WHERE`. Reason in §9.7.1: if they slip through an already open gate there is no
   safety net.
4. **Read-only mode** available as a separate, complementary flag: the manual
   commit protects from distraction, read-only protects from the case where nothing
   should have been written at all.

**Manual commit outside prod** (2026-10-28): a toolbar switch per connection
turns on the same regime (implicit BEGIN, grid edits in the
transaction, Commit/Rollback, log, idle rollback) without the gates. It
cannot change with a transaction open — switching would leave it neither
committed nor rolled back — nor on prod (always manual) or read-only.
Isolation level is left out until asked for.

**Smart commit** (2026-11-26): in manual commit the implicit `BEGIN`
is sent right before the first statement of the batch that writes, is DDL or
unknown (§9.7.3), or locks rows (`FOR UPDATE`/`FOR SHARE`/`LOCK IN SHARE MODE`, or
a MySQL executable comment), never before a plain read or a control statement
(`classify::needs_transaction`). Reason: a `BEGIN` before every SELECT froze the
data under REPEATABLE READ (MySQL's default) — a second SELECT showed the snapshot
of the first and missed what another program had committed in between, which on a
production server is wrong data on screen. Once the transaction is open the reads
stay inside it, as they must to see its uncommitted writes. Accepted risk: a
SELECT calling a function with side effects (§9.7.3, an open gap of
`SELECT` itself) now runs in auto-commit, and Rollback does not undo it.

**On every other profile** (2026-10-28): only `UPDATE`/`DELETE` without `WHERE`
are confirmed — DDL stays free on development
servers, where tables are dropped and recreated all day.

**In the confirmation dialog**: profile name and colour, statement, and — if available —
**the estimate of affected rows derived from `EXPLAIN`**, which is free and does not require the
`COUNT(*)` forbidden in §5.2.

The dialog says why each statement is there, truthfully (2026-11-18): `UPDATE`/`DELETE`
without `WHERE` are listed as such ("they change every row"), also on prod, because inside
the prod transaction a Rollback undoes them; "can NOT be undone with Rollback" is kept for
the dialects without transactional DDL, with the implicit-commit note only when one of the
statements is DDL; on PG `DROP`/`TRUNCATE` read "always confirmed, even with this
transaction already open", which is what point 3 does.

#### 9.7.1 Trap 1 — in MySQL the manual commit is partly a fiction

MySQL **has no transactional DDL**. `CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`,
`TRUNCATE` cause an **implicit commit**: they also commit everything that was
pending, and cannot be undone.

⚠️ On MySQL prod the Rollback button **does not save** you from a `DROP TABLE`. If the user believes
otherwise, the tool has given them a false sense of security — worse than no security.
→ DDL must be intercepted with a confirmation that explicitly says *"operation cannot be undone"*.

In PostgreSQL DDL is transactional and rollback really works, with the exceptions that
cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`, `VACUUM`,
`CREATE/DROP DATABASE`, `REINDEX CONCURRENTLY`, `ALTER SYSTEM`) which must be handled separately.

→ New capability: **`transactional_ddl`**.

#### 9.7.2 Trap 2 — auto-commit off is itself a risk on production

With auto-commit disabled a naive client opens a transaction **even for a simple
`SELECT`** (Alamo did until the smart commit above). Query launched, result read,
user off to lunch → *idle in transaction* connection on a
production database: in PG it holds a snapshot and **blocks vacuum**, in MySQL it grows
the history list and holds locks. The safety measure becomes the problem.

Mitigations, all necessary:

- **Distinguish a read-only transaction from a transaction with writes.** The Commit
  button "lights up" only after an actual write; otherwise the user sees a
  pending commit after every SELECT and stops giving it weight.
- **Visible timer** on the open transaction, with progressive warning
  ("open for 4 minutes").
- **Automatic rollback when the tab is closed**, prompt when the app is closed.
- **Transaction log** (2026-10-28): the tracker keeps the
  successful writes of the open transaction (editor and grid Save, rows
  affected), at most 500 of them and each cut at 2,000 characters — the count
  stays exact. Commit shows the count; on prod it opens the list first, since
  Commit makes permanent statements the user may no longer have on screen.
  Elsewhere Commit is immediate and the badge opens the list.
- **If the connection drops with an open transaction the work is lost**: it must be said
  explicitly, not discovered.
- **Automatic rollback of the idle transaction** (2026-10-28): after 15 minutes
  without statements on the sticky the client sends `ROLLBACK`, on every
  connection with an open transaction (prod or a hand-written `BEGIN`). The
  badge counts down the last 2 minutes; the UI says whether writes were lost.
  Client-side because MySQL has no server variable for it (and RDS MySQL is the
  team's real server); idleness counts from the last
  statement, so a running or paused query never triggers it. Rollback, never
  commit: what nobody confirmed is not applied.
- Server-side `idle_in_transaction_session_timeout` (PG) / `idle_transaction_timeout`
  (MariaDB) as an additional net, at 20 minutes: after the client's rollback,
  for when the app cannot do it (frozen, network gone).

#### 9.7.3 Read/write classification — do not look at the first word

⚠️ In PostgreSQL `WITH x AS (DELETE FROM … RETURNING *) SELECT * FROM x` **starts with
`WITH` and writes**. `CALL` and functions are opaque. `SELECT … FOR UPDATE` takes locks.

**Conservative rule: if the statement cannot be classified with certainty, on a prod profile
it counts as a write.**

**`WITH` is followed, not guessed** (2026-11-18). A query written with CTEs is a read
like any other, and treating every `WITH` as unknown asked to confirm a write before
plain reports on prod and lit up Commit afterwards. The classifier reads the `WITH`
list: name, optional columns, `AS [NOT] MATERIALIZED`, the body in parentheses, PG's
`SEARCH`/`CYCLE`, then the final statement, and classifies each body and the final
statement on their own.

- All reads → read. The same `SELECT` without `WITH` was already a read, so nothing
  that a plain `SELECT` could not already do gets through: functions with side
  effects and `FOR UPDATE` are open gaps of `SELECT` itself.
- A DML body (PG: `INSERT`/`UPDATE`/`DELETE`/`MERGE … RETURNING`) or DML final
  statement (MySQL 8: `WITH … UPDATE`/`DELETE`) → write, with the `WHERE` checked
  on each one: `WITH a AS (…) DELETE FROM t` is unfiltered and irreversible.
  PG rejects data-modifying `WITH` below the top level, and neither dialect
  accepts `(DELETE …)`, so a body or subquery that starts with a read cannot
  hide a write.
- Any other shape, any other kind of statement inside, nesting beyond 32 levels
  and **any MySQL executable comment** (`WITH a AS (SELECT 1) /*! DELETE FROM t */`
  deletes every row) → unknown.

**A query with `INTO` at the top level is not a read** (2026-11-18), wherever the
`INTO` sits (MySQL takes it after the select list, at the end, after a parenthesized
query and after `TABLE t`). `INTO OUTFILE`/`DUMPFILE` is a write and irreversible:
it leaves a file on the server that no Rollback removes, and a read-only session
(`transaction_read_only`) does not stop it. `INTO @v` only assigns session variables
and stays a read. Anything else is PG's `SELECT … INTO [TEMP|UNLOGGED] name`, a
`CREATE TABLE AS`: DDL. Verified on the three servers, like the `WITH` cases.

The text is read with the server's lexical rules (§6.5). Verified on PG 18, MySQL 8.0
and MariaDB 11.8: `WITH a AS (SELECT 1 # 2), d AS (DELETE …` on PG and
`WITH a AS (SELECT 1 --1) DELETE … /*` on MySQL delete every row, and with the other
dialect's rules both would look like reads.

---

## 10. Introspection

- **PostgreSQL**: use `pg_catalog`, **not** `information_schema` — richer and much faster.
- **MySQL**: `information_schema` becomes extremely slow on instances with thousands of tables →
  consider the `SHOW` commands as a fallback.
- **Lazy** loading of the tree + cache invalidation strategy.
- **Autocomplete catalog past the cap** (decided 2026-12-04): the whole-server catalog stops
  at `AUTOCOMPLETE_CAP` columns in name order, so on a large server the last databases were
  missing from the suggestions, names included. The editor always gets every database name
  (the schema list the tree already reads); a database the catalog does not hold whole is
  read on its own (`autocomplete_catalog` with the schema, same cache as the current
  database) when the text points into it, `db.` or `FROM db.t`. Never the whole server
  again: one query per database the user actually names.
- **Stored programs** (decided 2026-12-23): procedures, functions and events are a list of
  their own (`programs`), not relations: they have no rows, no columns and, on PostgreSQL,
  are identified by name **and** arguments. The tree reads them once a schema is open and
  its tables have arrived (same lane), and shows a folded group only for the kinds that
  exist, **above** the tables: under thousands of them nobody would reach it. The filter
  reads the whole server in one go, like the tables (PostgreSQL: each open database); there without the system
  schemas, whose thousands of functions would bury the user's. Triggers belong to a table
  and are read with its Structure, outside `TableDef`: they are not part of its draft.
  MySQL and MariaDB hide without a word what the user has no privilege on, so an empty
  trigger list says "that this user can see". The code opens in a tab of its own kind
  (`program`), not in an SQL tab: there ⌘Enter would run pieces of a routine's body. Its
  text is the server's own `CREATE` (`SHOW CREATE …`, `pg_get_functiondef`), never rebuilt
  from the catalog; MySQL answers NULL to a user that may run a routine but not read it,
  and that becomes an error naming the privilege.
- **Saving a stored program** (decided 2026-12-23): the edited code goes through the same
  preview and confirmation as every structure change (`DdlRequest::ReplaceProgram`), after
  reading the server's code again: if it is no longer the one the user opened, nothing is
  written. The name cannot change there: it would leave, or drop, a program without the
  user having asked; it is always sent with its schema, or it would go wherever the
  connection is. A new program starts from a script in an SQL tab (`Dialect::new_program`).
  - **PostgreSQL**: `CREATE OR REPLACE` when arguments and result are the same and no
    default is lost, else `DROP` + a plain `CREATE` in one transaction: with `OR REPLACE`
    it would take the place of another function with those arguments. What the `CREATE`
    does not say comes back after it (`ProgramSource::after`): owner, permissions and
    comment of a function, comment and disabled state of a trigger, one by one on its
    partitions. The permissions are written whole, `PUBLIC` included, after a `REVOKE`: a new
    function is born with the default privileges of today, which may give more or less than
    the old one had. The `search_path` of that transaction starts from the program's schema.
  - An **event** has `ALTER EVENT` on both engines, one statement. It keeps the clauses it
    does not find, so one the user took out is written with its default.
  - **MySQL** has nothing like `OR REPLACE` and its DDL commits at once: the new code is
    created **under a temporary name first**, so a syntax error, a missing privilege or the
    binary log's rules stop it with the old program still there. A trigger does it with its
    table under `LOCK TABLES`, or a write in between would run both or none.
  - **MariaDB** has `CREATE OR REPLACE`, which keeps the permissions but is not all or
    nothing: for a procedure or a function it drops the old one, then makes some checks
    (error 1418 or 1419 of the binary log, a comment too long), and failing there leaves
    none (2026-12-23, seen on 10.11 and 11.8). So there too the temporary name comes first.
    A trigger is replaced in one statement. The matrix runs MariaDB with the binary log.
  - If a later statement fails, `Dialect::ddl_undo` says how to put things back, but the
    session looks at the server first: when the connection falls, whether the `DROP` ran is
    not known, and the temporary one may be the last copy. Only an answer that the program
    does not exist counts as missing (`Dialect::is_missing`); a server that does not answer
    leaves the state unknown, and the message says that.
  - The program is written under the `sql_mode`, `collation_connection` and (event)
    `time_zone` it was created with. With that collation comes its character set, and a
    string with a character it does not have would run as `?` with no error: the new strings
    are tried on the server first, and refused with the way out (`_utf8mb4'…'`). Not given
    back on MySQL: the permissions on that program alone and a trigger's place (the dialog
    says so before), and the database's default collation of the time, if it changed since.
  - The table of a trigger, like the name, cannot change there.
- **Running a stored program** (decided 2026-12-23): "Run…" writes the call in an SQL tab,
  its values as query parameters (§9.5.4), and starts it: the dialog that asks for them is
  the one every query has, with the same gates after it. A program without parameters is
  written and not started, since a click on a menu must not run a procedure. The values go
  in the program's order, `OUT` parameters come back through variables read at the end
  (MySQL) or as the row of the `CALL` (PostgreSQL), arguments with a default are left to it
  and listed in the comment on top.

### 10.1 Server sessions (decided 2026-12-23)

A tab (`sessions`) lists who is connected to the server, what they run and since when. One
per profile's connection, placed before its databases: it belongs to none of them.

- **A lane of its own** (`monitor`), not introspection: the list is needed most when a
  catalog query hangs on a lock, and would hang behind it. Lazy, and shared with another
  auxiliary lane when the user has few connections (§3.2). The connection that reads the
  list is left out of it.
- **Read on request**, or every few seconds if the user says so, and only while the tab is in
  front: reading takes locks on the server too.
- **MySQL/MariaDB**: `information_schema.PROCESSLIST`, with the open transactions of
  `INNODB_TRX`: an idle session holding one is the usual reason why others wait. The two
  ask for the same privilege, `PROCESS`, but only the second says when it is missing; the
  first silently lists the user's own sessions. That is how the tab knows it is not showing
  them all, and says it: `SHOW GRANTS` would have to be parsed, roles included.
- **PostgreSQL**: `pg_stat_activity`. Without `pg_read_all_stats` the others are listed, not
  what they do.
- **Alamo's own connections are marked**, those of every profile open in this app: by server,
  its start and id on MySQL, by process id and start time on PostgreSQL, where ids are used again.
- **Texts are read as bytes on PostgreSQL**: `pg_stat_activity` gives those of every database in
  the encoding of each, unconverted. What is not UTF-8 is shown as `U+FFFD`.
- The query text is cut at 60,000 characters, before that by the server itself (64 KB on
  MySQL, `track_activity_query_size` on PostgreSQL, 1 KB by default): the tab says when it is.

**Stopping a query and closing a connection, also of other users** (decided 2026-12-23).
§7.2 stops what Alamo runs; here it is anybody's. Limiting it to the user's own sessions was
rejected: the session that holds up the others is usually somebody else's, and who has the
privilege would do the same with a `KILL` in the editor, seeing less.

- **The server decides who may.** Alamo does not guess the privileges beforehand: it tries, and
  a refusal says which permission is missing.
- **The confirmation shows whose it is**: user, origin, database, how long, the transaction and
  the query. Closing says that an open transaction is rolled back. The focus is on Cancel: Enter
  pressed without reading stops nothing.
- **Read again right before acting.** A query is stopped only while it is the one confirmed; if
  the session went on to something else nothing is stopped, and the dialog shows what it does
  now. The same text run again is told by how long it has been going on (to about two seconds:
  MySQL gives no better). Nor is a connection closed with a transaction the user was not told of.
  Closing a connection may be confirmed whatever it runs by then: a busy one would change under
  every question. Between the reading and the `KILL` a few milliseconds remain: MySQL has
  no `KILL` that names the query.
- **A read-only profile only watches**, in the backend too: closing a connection undoes the work
  of others. The processes of the server have no buttons.
- **Amazon RDS** gives nobody the privilege to `KILL` the sessions of others; its procedures
  `mysql.rds_kill` and `mysql.rds_kill_query` do it. They are tried after a refusal (1095, 1227):
  no server has to be recognised, and where they are missing the answer is the first refusal.
  MySQL 8 refuses the procedures too for the sessions of a system account (`SYSTEM_USER`).

**Who waits for whom** ("Locks" in the tab): the sessions that wait for a lock, each under the
one it waits for, with whoever starts the queue on top. Read only when that view is open.

- **MySQL 8**: the row locks from `performance_schema.data_lock_waits`, the table ones from
  `metadata_locks`. The second lists locks, not waits: pairing every pending lock with every one
  held on the same table, as is often done, accuses sessions that hold nothing up. The driver
  applies the server's compatibility rules (`locks.rs`), also between two that both wait: new
  reads queue behind an `ALTER TABLE` that has not started yet, and it is the one to stop.
- **MariaDB and MySQL 5.7**: the row locks from `information_schema.INNODB_LOCK_WAITS`. Who holds
  a table is known only with `performance_schema` on, by default off in MariaDB.
- **Nobody who waits is left out**: whoever is in `LOCK WAIT` in `INNODB_TRX`, or says so in
  `PROCESSLIST`, is listed even if the server does not name the holder, for a missing permission
  or because `performance_schema` is off (on RDS it can be). The tab says which of the two.
- **PostgreSQL**: `pg_blocking_pids`, which knows its own rules. A wait for a row is a wait for a
  transaction: the table is named only where the server lets it be known.
- On one row every session waits for all those before it: a session with several blockers is
  shown once, under the last of them to go. At most 20,000 pairs are read, and the tab says when
  there were more: a thousand sessions on one row make half a million.

---

## 11. Dialect divergences — summary

| Aspect | PostgreSQL | MySQL / MariaDB |
|---|---|---|
| Cancellation | `CancelRequest` on a new connection; ⚠️ pooler | `KILL QUERY <id>` from a 2nd connection; ⚠️ privileges on managed |
| Error position | yes (characters, 1-based) | no (best-effort from the message) |
| Warnings | asynchronous `NOTICE`/`WARNING` | explicit `SHOW WARNINGS` |
| Error code | SQLSTATE | errno **+** SQLSTATE |
| Half-consumed stream | portal, blocks vacuum | **occupies the connection** |
| Several result sets from one statement | no | `CALL`: one per SELECT of the procedure, then an OK or the error that stopped it. Only the first is shown; the driver reads the rest before the statement ends, so a late error is the CALL's, a notice says how many there were, and the warning count is the last one (the next command would read them otherwise) |
| Database change within session | **impossible** (needs a new connection) | `USE db` |
| Binary format | per single column (Bind) | only with prepared statements |
| Column source metadata | `table_oid` + `attnum` | `db` + `org_table` + `org_name` |
| Aborted transaction | `25P02`, blocks everything | no equivalent |
| **Transactional DDL** | **yes** (except `CREATE INDEX CONCURRENTLY`, `VACUUM`, …) | **no** — implicit commit, cannot be undone |

⚠️ **Impact on the data model**: "change database in this tab" in PG means opening a
new connection and **losing the session state**. It must be represented in `Capabilities`
and the UI must warn, not silently make an open transaction disappear.

---

## 12. Security

- TLS via `rustls`, with explicit handling of the `sslmode` modes
  (`alamo_core::tls`); what the user sees of it is §12.2.
- SSH tunnel via `russh`. **One SSH session per forwarded connection**
  (decided 2026-11-13), not one channel each on a shared session: russh
  grants a channel's window on receipt, not on consumption, and delivers
  every channel from one read loop, so a connection that stops reading — a
  paused MySQL result, which the server keeps sending (§11) — stalled the
  whole tunnel, the `KILL QUERY` that would stop it included. Cost: one
  bastion login per database connection, paid once per lane. Key file,
  known_hosts and saved fingerprint are read once when the tunnel opens.
  **The channel window is 8 MiB** (decided 2026-12-01), not russh's 2 MiB:
  russh reopens the window only below half, so one to two MiB crossed per
  round trip and a large result on an 80 ms link ran at 12 MiB/s, half of
  the system `ssh -L`. Of the sizes measured there (4, 8, 16, 32 MiB),
  8 MiB is the smallest at which the window is no longer the limit
  (31 MiB/s, direct 41); a longer round trip would bring the limit back
  to the window. It costs no memory: what is buffered is bounded by
  russh's message queue, not by the window.
  Packet size, `TCP_NODELAY` and the copy buffer were measured and left
  alone (docs/benchmarks.md).
- **MySQL/MariaDB connections are TCP only** (decided 2026-12-01). By
  default on macOS and Linux `mysql_async` asks the server for `@@socket`
  and reconnects to that path on the local machine: no check that the
  server is local, no error if it fails. With a server that reports a path
  existing here (behind an SSH tunnel or not), a local server accepting the
  same credentials answered in place of the remote one, and whoever
  listened on that path was sent the password in clear. `tcp_opts`
  (`alamo-driver-mysql`) turns it off for the session and for the
  connection that fires `KILL`, whatever the URL says. Cost: a server on
  this machine is reached over loopback TCP, as it always was on Windows.
- **SSH profiles are a shared entity** (`ssh_profiles`, referenced by
  `profiles.ssh_profile_id`): a bastion is saved once and used by several
  connections, and so is its credential in the keychain. They are created,
  edited and deleted in their own manager (`SshProfilesDialog`), which shows
  who goes through each bastion, its confirmed host key and whether a
  credential is saved; the connection's SSH tab only picks one.
  Rationale: a change to a bastion applies to every connection that
  uses it, so it is made where that is visible, and deletion asks for
  confirmation listing the connections that fall back to a direct
  connection. "Test tunnel" (`alamo_tunnel::probe`) saves the profile first
  and logs into the bastion without forwarding anything; the typed credential
  reaches the keychain only once the bastion has accepted it, and only if
  asked.
- **Credentials in the system keychain** (`keyring` crate) — never in plain text in the
  configuration file. The Connections setting "Passwords" (§16) can turn
  the offer off altogether ("always ask, never save"): the save box
  disappears and a connect clears what was saved, the same path as "do not
  save it".

### 12.1 Linux caveat `[DEFERRED — outside v1 target]`

To be picked up only if Linux comes back into scope:

⚠️ On Linux `keyring` uses the **Secret Service via D-Bus** (gnome-keyring, KWallet).
On minimal desktops, lightweight window managers, headless sessions or some distros
**it is not available** → a fallback with an encrypted file and master password would be needed.

⚠️ **Flatpak is sandboxed**: access to `~/.ssh` and to the Secret Service must be declared
explicitly in the manifest. It would affect SSH tunnels and credentials.

On Windows (Credential Manager) and macOS (Keychain) the problem does not arise: they are always
available.


### 12.2 What the user sees about TLS (decided 2026-11-04)

**The facts are measured on the open session, never inferred from the
profile.** `Connection::tls_info` returns `None` for a plaintext channel
(`prefer` that fell back) or protocol, cipher, the server certificate and
whether the chain was verified; the app serialises it as `Security` for
"Test connection", `connect_profile` and `open_database`, and the UI
shows it after the test and on the connection page. `verified` means the
handshake succeeded under a chain-verifying mode: a `prefer`/`require`
channel is encrypted and *not* verified, and the page says so in words.

Sources, per engine, because neither driver exposes the rustls session:

- **PG**: every mode goes through a `ServerCertVerifier` of ours, so the
  connector wraps it in one that keeps the end-entity certificate it saw
  (`alamo_driver_postgres::tls::Capture`); protocol and cipher come from
  the `pg_stat_ssl` row of the backend, the query that already told
  whether the channel was encrypted. The cancel/terminate connections reuse
  the connector against the same server: their overwrite of the slot is
  harmless.
- **MySQL/MariaDB**: `mysql_async` hides stream and certificate.
  `SHOW SESSION STATUS` gives `Ssl_version`, `Ssl_cipher` and the
  certificate's validity (`Ssl_server_not_before/after`, OpenSSL date
  format); subject and issuer are not available and are reported as such.

**A datum an engine cannot give is said, not hidden**: `Option` fields in
`TlsInfo`/`CertSummary`, "not available" in the UI. Hiding the row would
make MySQL look as inspected as PG.

**The root CA is inspected before connecting** (`alamo_session::x509`,
`inspect_root_cert`): subject, issuer and validity under the field as soon
as a path is there, or why the file is wrong (missing, unreadable, no PEM
certificate). `x509-cert` and `rustls-pki-types` were already in the tree
through tokio-postgres-rustls: no new dependency for parsing. The modes
themselves are explained in the dialog (`app/src/tlsModes.ts`): label, one
line on what each protects, padlock by level, technical id next to it; the
list still comes from `EngineInfo::tls_modes` (§2.1). A new production
profile starts from `verify-full` when the engine has it.

**Automatic coverage**: the only servers with a CA the profile can verify
are the `+tls` targets of `cargo xtask test-matrix` (CA and server
certificate generated by `xtask/src/tls.rs` at every run), also kept alive
by `cargo xtask tls-lab` for the e2e app; the plain matrix cannot test a
verifying mode succeeding.

### 12.3 Client certificate (mTLS, decided 2026-11-11)

Servers that authenticate the client by certificate (PG `cert` in
`pg_hba.conf`, MySQL/MariaDB users `REQUIRE X509`) get the profile's
certificate and key, two PEM paths (the same file if both are in it).
**They are read once, before connecting** (`alamo_session::client_cert`),
and the drivers receive bytes (`TlsOptions::client_cert`): every lane,
cancel and KILL presents the same identity, the passphrase is not kept for
them, and the decryption needs a crate `alamo-core` cannot have.

Encrypted keys: PKCS#8 with PBES2 (what OpenSSL 3 writes), through
`pkcs8`, already in the tree for russh. The legacy OpenSSL format
(`Proc-Type: 4,ENCRYPTED`) and PKCS#12 are refused with the `openssl`
command that converts them: OpenSSL itself deprecated the first, and a
`.p12` reader would be a second parser for one conversion. The two
passphrase cases (missing, wrong) are typed apart so the app asks instead
of failing. Coverage: the `+tls` targets of the matrix create a user
`alamo_mtls` that gets in only with the lab's client certificate.

In the app the two paths are profile fields (migration 13), used only when
the mode wants TLS; one without the other is refused before connecting.
The key passphrase is a third keychain entry of the profile
(`tlskey-<tag>`), saved and forgotten with the password under the same
checkbox and dropped with it when the server changes. The keychain is read
only for an encrypted key, and the dialog shows the passphrase field only
then (`client_key_encrypted`). The certificate read at connect is kept for
the other databases of a PG server (§3.3), so they do not ask again.
Export carries the paths, never the passphrase: the key file does not
travel either.

---

## 13. Licence and legal aspects

### Dependencies — no constraint

The stack is entirely permissive: Tauri, tokio-postgres, mysql_async, rusqlite, rustls,
arrow-rs, russh, Glide Data Grid, CodeMirror 6 (MIT and/or Apache-2.0).
*To be re-verified precisely before release.*

> **Non-obvious note:** the official MySQL C client (`libmysqlclient`) is **GPL**,
> MariaDB Connector/C is **LGPL**. Whoever uses C bindings carries the constraint, often
> without noticing. `mysql_async`, a pure Rust reimplementation of the protocol,
> avoids it completely. A concrete advantage of the stack choice already made.

### Project licence

**Decision: Apache-2.0, open core model.**

**The model:**
- **Community** — this repository, Apache-2.0: a complete tool for the
  individual developer. Everything there is up to M5 (editing, export, transactions,
  TLS, SSH, keychain, multi-connection, prod/read-only protections) stays
  here: paid safety features cost trust.
- **Pro** — separate code in a private repo, hooking into the Community
  through extension points (driver registry, IPC commands, UI panels).
- The public repo **never contains** references to Pro code
  (`#[cfg(feature = "pro")]` towards private crates): it must compile on its own.

**How an extension build hooks in** (decided 2026-10-30):
- *Backend:* `alamo_app_lib::run(context, extensions)` (`app/src-tauri/src/lib.rs`);
  the Community binary passes none, the Pro binary (private repo) passes
  its Tauri plugin (own commands, own namespace) and its drivers (§2.2). A
  plugin reaches the open connections through `AppState::session`, and
  reads what the catalog methods do not cover with `Session::catalog_rows`
  (statistics lane, so the tree does not wait; per-engine queries stay
  in the extension). A
  single generic command or a `pro` feature were discarded: the first
  reinvents Tauri's plugins without types, the second is forbidden above.
  `context` comes from the calling binary because `generate_context!`
  embeds that crate's configuration and assets. The extension's binary
  therefore has its own `tauri.conf.json` (with a `plugins.updater`
  section: `run` initialises the updater, and without it the app does not
  start), `serde_json` as a dependency (the macro's output needs it),
  and declares its plugin's commands in `build.rs` and in a capability:
  plugin commands, unlike the app's, go through Tauri's ACL. An extension
  keeps its own files in `alamo_app_lib::config_dir`, next to
  `settings.json` (§16): the test data folder in an e2e build, so a test
  never writes into the real app's folder.
- *Frontend:* registries of extension points composed at build time. The
  Pro repo imports the Community sources from a sibling checkout, registers
  its parts before `main.tsx` and builds one bundle (one React, typed).
  Loading a separate bundle at
  runtime was discarded: shared React versions, CSP, errors only at
  runtime — and the official build comes from the Pro repo anyway.
- *Release* (decided 2026-11-11): the official app is the extension build,
  with this app's identifier, version and update channel (one app: same
  data, keychain entries and updates). `scripts/release-alpha.sh --app DIR
  --config FILE` builds it instead of `app/` and publishes it here like the
  Community build; the extension repo writes FILE from this repo's
  configuration, so identity and channel cannot drift. Its own development
  builds keep a separate identifier and no update endpoint.
- First registry: sidebar panels (`app/src/panels.ts`). The panels that
  need nothing from the Studio go through it, the Community History
  included, so the mechanism is used and tested in this repository. A
  panel gets `done()` to close the floating sidebar after a pick.

**Why Apache-2.0 and not GPL-3.0.** Apache is consistent with the stack (all
permissive) and allows using contributions in the Pro as well without a CLA (the
inbound licence is the outbound one, section 5). GPL-3.0 would prevent closed
forks, but would require a CLA to bring contributions into the Pro and discourages
some corporate contributors. The protection against forks lies in the trademark.

**DCO from the first external contribution, no CLA.** ⚠️ The DCO certifies the *origin*
of the code, it does **not** grant rights to relicense. With Apache they are not needed: Apache
code can already end up in non-open-source products. A CLA would be needed
only to relicense the existing code in a way Apache does not allow, and
it would have to be introduced **before** the first external contribution.

**Trademark** (`TRADEMARK.md`): Apache-2.0 does not grant the name (section 6). Whoever
publishes a modified version must change name and icon.

### Operational obligations

- Distribute licence texts and copyright notices of the dependencies →
  **`cargo-about`** (Rust) + npm equivalent, automatic generation.
- **`cargo-deny` in CI from day one**, with a **deny-list on GPL/AGPL**: it serves to block
  a transitive dependency that comes in six months later without anyone noticing.

### Trademarks

"MySQL" belongs to Oracle; "PostgreSQL" and "MariaDB" have their own policies.
- Nominative use ("supports MySQL") normally allowed.
- Do **not** call the product "MySQL Studio" or similar, do **not** use their logos in a way
  that suggests endorsement — beware of the icons in the connection tree.

### 13.1 Application identifier

The product is **Alamo DB**; it contains neither "SQL", "MySQL", "Postgres" nor "Maria".

#### Identifiers to fix NOW

| What | Value | Why now |
|---|---|---|
| **Bundle identifier** | **`io.github.axel769.alamo`** (final) | See below |
| **Data directory** | `%APPDATA%\Alamo` · `~/Library/Application Support/Alamo` | Hosts the SQLite with profiles, history and autosave (§9.4) |
| **Crate names** | `alamo-core`, `alamo-driver-postgres`, `alamo-driver-mysql`, `alamo-session`, `alamo-app` | §2 |

#### Bundle identifier — placeholder and deadline

⚠️ **The real deadline is the first signed and distributed build (M5)**, not the first line of
code: before that moment no user exists with saved credentials to
orphan, so changing it is free.

**Resolved (2026-10-01): `io.github.axel769.alamo`** — GitHub namespace of the repository
(`github.com/Axel769/alamo-db`), demonstrably controlled and compatible with
Flatpak.

**The change must be a single edit:**
- define it **only** in `tauri.conf.json`;
- **derive** the keychain service name and the data path from there, never rewrite them elsewhere;
- a single constant in the core, not scattered through the commands.

Consequence worth knowing: **Tauri derives the data directory from the identifier**, so
changing it moves the folder and the development data seem to have vanished. Irrelevant before
release, but knowing why saves half an hour of confusion. *(Verify the exact behaviour
against the current Tauri 2 documentation.)*

Form constraints: lowercase only, alphanumerics and dots, no underscores.

⚠️ **Keychain**: the service name must be derived from the identifier as a stable constant. On
macOS the mechanism goes through the ACL tied to the signature more than through the literal bundle id, but the
practical consequence is the same: **if the app's identity changes, the saved credentials
become unreachable**.

---

## 14. Open decisions

| # | Decision | Impact | Priority |
|---|---|---|---|
| 1 | **Target operating systems** — Linux first-class or "nice to have"? | Determines how much weight to give the WebKitGTK result in M0 | **Before M0** |
| ~~1~~ | ~~Target operating systems~~ | **RESOLVED**: v1 = Windows + macOS. Linux out of scope, can be reopened (§1.2) | ✅ |
| ~~2~~ | ~~DB version matrix~~ | **RESOLVED**: §15.1 — CI on 6 containers, best effort further back. **Does not block M0**, which requires a single PG instance | ✅ |
| 3 | **PG transport format** — hybrid binary/text for whitelisted OIDs? How much control does `tokio-postgres` expose, is it necessary to go down to `postgres-protocol`? | Decoding performance | `[VERIFY M0]` |
| 4 | Workspace **global or per profile** | Persistence model | Medium |
| ~~5~~ | ~~Project name~~ | **RESOLVED**: **Alamo** (§13.1) | ✅ |
| 5b | **Final bundle identifier** — ✅ resolved: `io.github.axel769.alamo` | §13.1. Fixed on 2026-10-01 (replaces the provisional id of 2026-08-07), before any signed build | **Closed** |
| ~~6~~ | ~~Editing without PK~~ | **RESOLVED** (2026-08-06, confirmed 2026-11-09): blocked, in table and SQL tabs alike; `result_source` tells the user why and what to change (§4.3.1) | ✅ |
| 7 | Final constants (64k rows/chunk, 256–512 MB, 64 KB LOB) | To be confirmed with the M0 measurements, now that the thresholds are fixed (§15, M0). The thresholds a DBA tunes (pause rows 200, table page 500, memory budget 384 MB, idle rollback 15 min, query timeout off) are no longer constants but settings (§16), each with its former value as the default; the chunk and LOB limits stay constants | `[VERIFY M0]` |
| 8 | **Scope of the "first write" confirmation** — transaction (recommended) or session? | §9.7 | **High** |
| 9a | ~~Colour tokens~~ | **CLOSED**: §9.6.1 approved (iter. 4, all thresholds pass) | ✅ |
| 9b | ~~Typography~~ | **CLOSED**: §9.6.2 — mono on all cells, Inter for the chrome, 26px, 13px. The choice of the specific monospace remains, to be validated in the mock | ✅ |
| 9c | ~~Component library~~ | **CLOSED**: §9.9 — Radix + Tailwind + selective shadcn | ✅ |
| 9d | ~~Visual validation~~ | **CLOSED** (2026-07-30): §9.10 executed, mocks A/B/D approved — iter. 4 tokens confirmed | ✅ |
| 10 | ~~Sort and filter: local or re-query?~~ | **CLOSED** (2026-07-30): staged. **M2**: local only on a permutation (§4.8), header click; on a truncated result set an explicit badge "only the N downloaded rows are sorted" (§7.3). **M3+**: server re-query as a separate action in the context menu, never the same gesture as the local sort. **Revised 2026-10-15** (real use): in the **table tab** the header click sorts **on the server** (Shift+click adds the column: multi-column `ORDER BY`, priority shown in the header), the local sort stays in the header menu ("Sort only the downloaded rows", ⇡/⇣ mark). The local sort on click led to sorting 1,000 rows out of 17,000 without noticing. In **SQL tabs** the click remains the local sort (the user's SQL is not rewritten, §5.2). The two gestures stay distinct per tab. **Revised 2026-12-02**: in both tabs the sort zone (and the right click) opens the header menu instead of sorting: a click must not re-query a large table by itself, and the gesture is the same everywhere, and the local sort is removed from the table tab: two sorts with different meanings on the same grid were confusing and the server one already covers it | ✅ |
| 11 | **Copy formats** — TSV for Excel, CSV, JSON, `INSERT`; with or without header | Grid semantics | Medium |
| 12 | ~~Selection model~~ | **CLOSED** (2026-12-22): cells, rows, columns, several rectangles. ⌘/Ctrl+press on an unselected cell adds a rectangle; on a selected one it takes out the cells up to the release, always computed from the selection at the press. Rectangles and whole rows are split into the rectangles that remain (`rects.ts`), so copy, paste and edits need no exceptions; columns from the header stay columns with a list of cells taken out, because rows loaded later belong to them and Delete must not touch the rows | ✅ |
| 13 | **Split panes in v1?** (side-by-side comparison of two tables) | The tab group model allows it, the implementation does not | Low |
| 14 | **UI language** — IT, EN, both? If i18n is planned it must be set up from the start | Touches every string if added later | Medium |
| 15 | **Telemetry yes/no** | For a tool that connects to corporate DBs, "no telemetry" is a marketing feature | Medium |
| ~~16~~ | ~~Linux distro baseline~~ | `[DEFERRED]` Needed only if Linux comes back. For the M0 smoke test an Ubuntu LTS VM is enough | — |
| ~~17~~ | ~~Linux package formats~~ | `[DEFERRED]` M5, only if Linux comes back | — |
| ~~18~~ | ~~Updater strategy on Linux~~ | `[DEFERRED]` M5, only if Linux comes back | — |
| 19 | ~~Bundled font~~ | **RESOLVED**: §9.6.2 — Inter (chrome) + an OFL monospace (grid), both bundled. Which mono remains to be chosen, in the mock | ✅ |
| ~~21~~ | ~~AI features~~ | **RESOLVED** (2026-10-26): the user's own API key. No recurring cost for us, no proxy server, prompts and schema go straight from the app to the provider the user chose | ✅ |

---

## 15. Roadmap

### M0 — Validation spike ⚠️ *before everything else*

#### What is really needed

The spike requires **a single PostgreSQL instance** (the latest). The version matrix of §15.1
is an M1 and M3 problem: **it does not block M0**.

#### Phases

1. **Rust CLI** (no webview): query on the canonical tables → columnar → measurements.
2. **Minimal Tauri + Glide** scrolling over the dataset.
3. **Windows and macOS** — the real gates.
4. **Linux/WebKitGTK smoke test** `[INFORMATIVE, NOT BLOCKING]` — §1.2.

#### Method — without this the numbers mean nothing

**1. "1M rows" is not a benchmark.** Six integer columns and fourteen with JSON and long
text differ by an order of magnitude. Fixed canonical schema, below.

**2. Measure the ceiling first.** Run a *"read and discard"* that builds nothing: it
says how much socket + server can deliver on that machine. If local PG delivers
250 MB/s, the decoder will never go beyond.
→ **The real metric is the distance from the ceiling, not the absolute value.**

**3. Fixed environment.** Release build with LTO, same machine, local server, no
other load, 5 repetitions, **median**.

#### Canonical dataset

**T1 — narrow** (~60 B/row), best case, measures the per-field overhead:

```sql
CREATE TABLE bench_narrow (
  id         bigint,
  parent_id  bigint,
  qty        integer,
  ratio      double precision,
  is_active  boolean,
  created_at timestamptz
);
```

**T2 — wide** (~500 B/row), realistic case, exercises the fallback paths:

```sql
CREATE TABLE bench_wide (
  id          bigint,
  parent_id   bigint,
  uid         uuid,
  code        varchar(16),
  name        text,               -- ~24 char
  description text,               -- ~120 char, 15% NULL
  amount      numeric(14,2),      -- -> Utf8 (lossy, §4.5)
  ratio       double precision,
  qty         integer,
  is_active   boolean,
  created_at  timestamptz,
  updated_at  timestamptz,
  payload     jsonb,              -- ~180 B -> Utf8
  tags        text[]              -- -> Utf8 fallback (§4.4)
);
```

1M rows each. ⚠️ T2 at 1M rows exceeds the soft budget of §5 (~494 MB): **this is intended**,
it exercises the pause mechanism. For the pure throughput measurement, disable the budget.

Also useful **T3 — 60 integer columns**, to isolate the per-column overhead.

#### Thresholds — three bands

A binary pass/fail is not enough: you need to know **what to do**.

| Metric | 🟢 Green | 🟡 Yellow | 🔴 Red |
|---|---|---|---|
| First row on screen (end-to-end, local) | < 250 ms | 250–600 | > 600 |
| Pipeline overhead after the first bytes | < 30 ms | 30–80 | > 80 |
| T1 throughput | ≥ 1M rows/s | 400k–1M | < 400k |
| T2 throughput | ≥ 300k rows/s | 120k–300k | < 120k |
| RAM / logical size | ≤ 1.3× | 1.3–1.8× | > 1.8× |
| Peak RSS / steady-state RSS | ≤ 1.3× | — | ≥ 2× |
| `fetch_window` (100 rows × 20 cols) | p99 < 10 ms | 10–25 | > 25 |
| **Frame time, continuous scroll over 20k rows** | **p95 ≤ 16.6 ms and ZERO frames > 50 ms** | p95 ≤ 25 ms, max 3 frames > 50 ms | worse |
| Cold start | < 1.2 s | 1.2–2.5 | > 2.5 |

**Frame time is the headline metric**, and "zero frames above 50 ms" weighs more than the average:
a single 200 ms stutter is noticed far more than a constant 20 ms.

**Below 400k rows/s on T1 you are in Node territory** and the choice of Rust stops paying off.

#### What to do per band

| Outcome | Action |
|---|---|
| All green | → M1 |
| Isolated yellow | Proceed, but the item enters an **optimization backlog** with the recorded measurement |
| **Red on frame time** | **Architectural decision: plan B of §1.2** (degradation / DOM grid / stack change) |
| Red on throughput or memory | **Profile before concluding**: it is almost always a hidden per-cell allocation, not a limit of the stack |

⚠️ **The thresholds must be fixed before running the spike** — otherwise you look at the
results and rationalize them. This table is that pre-commitment.

---

### Next phases

| Phase | Content |
|---|---|
| **M1** | Single connection + editor + read-only grid + cancel |
| **M2** | Lazy schema tree + autocomplete + multi-tab |
| **M3** | MySQL / MariaDB dialect |
| **M4** | In-grid editing, export, transactions |
| **M5** | SSH / TLS, keychain, updater, code signing |

**Not to forget in M5**: Tauri updater, Apple notarization (~$99/year),
Windows certificate, CI on Windows + macOS.
*(The Linux packaging work is deferred with §1.2 — items 16–18 of §14.)*

**Integration tests**: `testcontainers-rs` against real servers, from M1 onwards.

---

### 15.1 DB version matrix — ✅ `[APPROVED]`

**Principle: support what is *installed*, not what is *supported*.**
MySQL 8.0 has been EOL since April 2026 and is still everywhere; a database tool that
refuses to connect would be unusable.

| Level | Versions |
|---|---|
| **Tested in CI** (`testcontainers-rs`, 6 containers) | PG **15** and **18** · MySQL **8.0** and **8.4 LTS** · MariaDB **10.11** and **11.8 LTS** |
| **Best effort** (must work, not tested on every commit) | PG from **12** · MySQL **5.7** · MariaDB **10.5** |

Context (July 2026): supported PG lines 14–18, 14 EOL on 12/11/2026, latest stable
18.4, 19 in beta. MySQL 8.0 EOL in April 2026 with 8.0.46. MariaDB 10.6 LTS out of
support since 6/7/2026; 11.8 LTS is the latest, until June 2028. ⚠️ MariaDB LTS releases now last
**3 years**, no longer 5 as up to 11.4.

#### The three divergences that cost code

**1. Authentication.** MySQL 8.4 removed `mysql_native_password` from the defaults; since 8.0.4
the default is `caching_sha2_password`, which at the first handshake requires TLS or an RSA exchange —
by far the most common cause of "I can't connect". MariaDB **does not implement**
`caching_sha2_password` **at all**: it uses native or ed25519.
→ This is why MySQL 8.0 **and** 8.4 are both in CI.

**2. ⚠️ In MariaDB `JSON` is not a native type.** It is an alias of `LONGTEXT` with a
`JSON_VALID()` constraint. The type code from the protocol is **TEXT, not JSON** → the semantic class
`Structured` (§9.6) would not fire and those columns would be coloured as text.
→ Detect it from the constraint during introspection, or accept it consciously.
**First case in which a dialect difference falls back onto the design.**

**3. Dialect identification.** MariaDB historically prefixes `5.5.5-` to the version
string. **The MariaDB flag must be taken from the handshake, never from parsing the version.**

---

## 16. Settings (decided 2026-11-05)

What the user tunes about the tool, as opposed to a connection profile
(§9.1) or the workspace (tabs, panel sizes, last database: UI state, which
stays in the webview or in the `kv` table). Until alpha.13 the only two
settings (language, theme) lived in `localStorage` and every change reloaded
the app; the thresholds that matter to a DBA (pause rows, page size, budget,
idle rollback, timeouts) were constants.

**One `settings.json`, owned by Rust**, in the app's config directory
(`app_config_dir`: the data folder on macOS and Windows, `~/.config` on
Linux; the test folder in the e2e build). Rust owns it because the session
consumes most of the values and because the native menu needs the language
before the webview exists. Rejected: the `kv` table of the SQLite database —
already there, but not readable, editable or copyable by hand, which a
configuration file of a professional tool must be.

- **Only non-default values are written**, plus `version`. A default can
  change in a later build without touching anybody's file; "Reset" is the
  removal of keys.
- **A value that does not validate falls back to the default and is reported
  once** in the Settings window, with the value found: never silently. A key
  this build does not know is kept and written back untouched, so a newer
  build's settings survive a downgrade. An unreadable file is renamed to
  `settings.json.invalid` and reported: a typo in a hand edit must not wipe
  the user's choices.
- **Every setting is declared once**, in the `settings!` block of
  `app/src-tauri/src/settings.rs`: the typed structs the code reads, the
  `DEFS` table (key, kind with its range or values, category, label, help)
  that drives validation and the window, and the keys of the file all come
  from it. The frontend's copy of the table is a generated
  `app/src/settingsSchema.ts`, produced by a test of the app crate (`cargo
  xtask gen-settings` wraps it; `xtask` is a separate workspace and cannot
  link the app crate), so `cargo test` fails when the two drift. Labels and
  help are English strings and therefore i18n keys (decision 14); a test
  fails when one has no Italian entry.
- **Validation lives in Rust**, for the file, the IPC patch and the
  per-profile overrides alike, through the same table. Errors are in the
  user's words ("Theme must be one of system, light, dark"), translated by
  `tMsg`. The window validates with the same ranges before calling, so the
  backend error is a safety net, not the UX.
- **Changes apply at once, without reload**: language and theme through a
  store the components subscribe to, the editor through CodeMirror
  compartments, the grid through props; execution values are pushed into
  the open sessions (`Session::set_limits`). Network timeouts and keep-alive
  apply to the next connections, and the window says so under the setting:
  they travel as `alamo_core::NetOptions` (drivers, keep-alive) and
  `alamo_tunnel::TunnelNet` (bastion), fixed in the session and in the
  tunnel slot at connect, so a rebuild of the tunnel is the same
  connection. The connect timeout is one `tokio::time::timeout` around the
  whole lane open in `Session::open_lane` (TCP, TLS, handshake, the driver's
  first queries), never in the drivers, and a Transport error so the UI
  offers the reconnection. With automatic reconnection off,
  `ensure_connected` reports the dead connection (`ReconnectOut::dead`)
  and the user presses Reconnect.
- **Per-connection overrides** of the execution settings live on the
  profile (`profiles.settings_json`, a partial object of the overridable
  keys only) and are merged over the global values in Rust at connect and on
  every settings change (each open session gets its own profile's merge,
  read from the profile store, never the global values); the frontend never
  merges. It needs some of them (page size, idle-rollback message, DDL
  confirmation), so the answers of the commands that change them carry the
  values in force per connection: `connect_profile` and `open_database`
  for the new connection, `settings_set`/`settings_reset`/`settings_get` and
  `profile_save` for every open one. No Tauri event: the app has none, and a
  reply reaches the one caller that must react.
- **Actions in a section** (`app/src/settingsActions.ts`: check for
  updates now, copy diagnostics, open the settings folder) are buttons
  with a label and a help line like a setting, found by the search, that
  answer on their own row with a line or with the backend's message. They
  are not values and never touch settings.json.
- **Keyboard shortcuts** (decided 2026-11-06). One registry in
  `app/src/keymap.ts`: every action a key can trigger has an id, an English
  label (i18n key), a context (`global`, `editor`, `table`, `grid`) and
  Alamo's default combos. Only actions the app really has are listed (a
  button or a key today); dialog Enter/Esc, the palette's arrows and
  CodeMirror's own editing keys stay where they are. One notation,
  CodeMirror's (`Shift-Mod-Enter`, `Alt-Insert`, `F5`; `Mod` is ⌘ on macOS
  and Ctrl elsewhere), serves the editor keymap and the DOM alike, so a
  binding is parsed once and shown once (`formatCombo`: glyphs on macOS,
  `Ctrl+Shift+Enter` elsewhere). Rejected: a second notation for the DOM, and
  per-platform defaults in the registry (`Mod` covers Alamo's; only the
  presets need a macOS form, where the other tool itself differs).
  - **One dispatcher** on the window replaces the `keydown` listeners that
    were spread over the components. Components register handlers for the
    actions they serve while mounted (`useAction`); the last registered is
    tried first and a handler keeps its own guards (focus in the grid, the
    data sub-tab, no dialog open). Grid actions run in the capture phase,
    before Glide's own keys; the others in the bubble phase, after CodeMirror
    and the dialogs, which stop what they handle. The editor actions are a
    CodeMirror keymap in a `Compartment` at the highest precedence, rebuilt on
    a change of the bindings and on a tab switch (compartments are per state);
    the keys the registry owns leave the fixed CodeMirror keymaps, so a
    remapping leaves nothing behind.
  - **The combo in force** is the user's override (`shortcuts.overrides`, a
    map action id → combo, `""` = no shortcut), else the preset's
    (`shortcuts.preset`), else Alamo's default. Overrides are a `Kind::Map`
    of the settings macro: Rust validates the shape and the combo grammar
    with the same table as every other setting, and an action id this build
    does not know is kept and ignored, the same policy as an unknown key of
    the file (a newer build's shortcuts survive a downgrade). A recorded key
    is saved with `Mod` for the primary modifier, so the file reads the same
    on every OS. The presets (DBeaver, DataGrip) hold only the actions the
    two tools document with a default key; the rest keep Alamo's. Two
    actions on one key in the same context, or one of them global, are shown
    in red and both kept: the user decides.
- **What is not a setting**: anything that rewrites the user's SQL or adds a
  `COUNT(*)` (§5.2); the confirmation of irreversible operations on
  production (§9.7 point 3), which no setting can turn off; telemetry.

Phases: structure with Appearance, Editor and Execution first; then Data,
Export, Connections, Updates; keyboard shortcuts last. Phase one is in
(alpha.14): the window with search and per-section reset; Appearance (fonts,
sizes, grid density, high-contrast grid); Editor (completion, keyword case,
indent, wrap, run target, write confirmations, history size); Execution
(pause rows, table page, memory budget, manual commit, idle rollback, DDL
confirmation) pushed into the open sessions; the server-side query timeout
per dialect (§6.2); and per-connection overrides of the Execution settings.
Phase two is in too: Data (NULL word, date format and time zone, thousands
separator, characters per cell, binary rendering: §8.2), Copy (separator,
header line, quotes), Export defaults (format, CSV delimiter, byte order
mark, line ending, INSERT batch), Connections (connect timeout, TCP and SSH
keep-alive, automatic reconnection, password policy) and Updates (check at
startup, check now, diagnostics, settings folder). Phase three closes the
plan: the keymap registry and the editable shortcuts with the DBeaver and
DataGrip presets.

---
