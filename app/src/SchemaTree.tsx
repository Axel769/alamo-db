// Schema tree (§10): lazy per node, cache and invalidation in TanStack Query
// (§9.2 — introspection does NOT live in the Zustand store). The queries run
// on the dedicated connection (§3): the tree responds even while an
// execution occupies the sticky one.
//
// M3.5: multi-root — one root node per open connection,
// with the profile's color and name. Every query key carries the connId.
//
// Interaction (§9.5): click on a table = preview tab, double click =
// permanent. System schemas stay visible, collapsed at the bottom.
//
// Favorites: star on databases/schemas and tables, per
// profile (not per session: the connId changes at every connection).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ProdTag } from "./ProdTag";
import { memo, useDeferredValue, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import CatalogError from "./CatalogError";
import { t, useLang } from "./i18n";
import { ColumnInfoOut, ipc, ProgramKind, ProgramOut, RelationKind, RelationOut } from "./ipc";
import { connById, ConnUi, hasDbFilter, openConnFor, profileConns, profileDatabase, rootConnId, useStore } from "./store";
import { connForDatabase } from "./databases";
import { programKey, programRef } from "./programs";
import { makePermanent, newSqlTab, newSqlTabOn, newTableDraft, openProgramPreview, openTablePreview } from "./tabs";
import { engineOf } from "./engines";
import {
  createDatabase,
  createSchema,
  dropDatabase,
  dropPgDatabase,
  dropProgram,
  dropSchema,
  dropTable,
  newProgram,
  renameTable,
  runProgram,
  truncateTable,
} from "./schemaActions";
import {
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconDatabase,
  IconPlus,
  IconPlay,
  IconRefresh,
  IconSql,
  IconStar,
  IconTable,
  IconTrash,
  IconX,
  ProgramIcon,
  RelIcon,
} from "./icons";
import { connColor } from "./connColor";
import { dbHasFavs, Favs, FavStar, scopeFavs, useFavorites } from "./favorites";
import { VirtualRows } from "./virtualRows";

/// Height of a tree row before it is measured (`.tree-node`: 12 px font,
/// 1 px of padding each side).
const ROW_HEIGHT = 17;
const relKey = (r: RelationOut) => r.name;
const keyOfProgram = (p: ProgramOut) => programKey(programRef(p));
const PROGRAM_GROUPS: { kind: ProgramKind; label: string; create: string }[] = [
  { kind: "procedure", label: "Procedures", create: "New procedure…" },
  { kind: "function", label: "Functions", create: "New function…" },
  { kind: "event", label: "Events", create: "New event…" },
];

/// "Favorites only": local preference, remembered across launches.
const FAV_ONLY_KEY = "alamo.treeFavOnly";

function savedFavOnly(): boolean {
  try {
    return localStorage.getItem(FAV_ONLY_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberFavOnly(on: boolean): void {
  try {
    localStorage.setItem(FAV_ONLY_KEY, on ? "1" : "0");
  } catch {
    // Storage unavailable: only the memory of it is lost.
  }
}

function fmtRows(n: number | null): string {
  if (n === null) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

/// What was right-clicked in the tree.
type MenuTarget =
  | { kind: "conn"; conn: ConnUi }
  /// PG: a database of the server; `connId` once its connection is open.
  | { kind: "database"; root: ConnUi; name: string; mine: boolean; connId: number | undefined }
  | { kind: "schema"; connId: number; name: string; system: boolean }
  | { kind: "rel"; connId: number; rel: RelationOut }
  | { kind: "program"; connId: number; program: ProgramOut }
  /// The "+ New" button of the tree's head: what to create where one is working.
  | { kind: "new" };

const useTreeMenu = create<{ menu: ({ x: number; y: number } & MenuTarget) | null }>(() => ({ menu: null }));

function openMenu(e: React.MouseEvent, target: MenuTarget): void {
  e.preventDefault();
  e.stopPropagation();
  useTreeMenu.setState({ menu: { x: e.clientX, y: e.clientY, ...target } });
}

type MenuAction = { label: string; run: () => void; disabled?: boolean; icon?: React.ReactNode; danger?: boolean };
type MenuItem = MenuAction | "sep";

/// Where "+ New" creates a table: the database or schema of the connection
/// page in front, or of the active tab. `null`: none is open.
function workingSchema(): { connId: number; schema: string } | null {
  const s = useStore.getState();
  if (s.connPage !== null) {
    const db = s.openedDb[s.connPage];
    return db ? { connId: s.connPage, schema: db } : null;
  }
  const tab = s.tabs.find((x) => x.id === s.activeTabId);
  if (!tab || tab.connId === null) return null;
  const shown = tab.table ?? tab.program;
  if (shown) return { connId: tab.connId, schema: shown.schema };
  const conn = connById(s, tab.connId);
  // A SQL tab names a database, which is the schema only where databases
  // are the tree's schemas (MySQL, MariaDB).
  if (!conn || engineOf(conn.profile.dialect)?.schemas_in_database) return null;
  const db = tab.db ?? conn.currentDb;
  return db ? { connId: tab.connId, schema: db } : null;
}

/// The right-click menu of the tree (and of its "+ New" button): open,
/// refresh, and the structure changes (§9.5.8) the node allows, those that
/// destroy last and in red. On a read-only profile the changes are listed,
/// disabled, with the reason on top.
function TreeMenu() {
  const menu = useTreeMenu((s) => s.menu);
  const qc = useQueryClient();
  const activeConnId = useStore((s) => s.activeConnId);
  const conns = useStore((s) => s.connections);
  const working = menu?.kind === "new" ? workingSchema() : null;
  const connId = !menu
    ? null
    : menu.kind === "conn"
      ? menu.conn.connId
      : menu.kind === "database"
        ? menu.root.connId
        : menu.kind === "new"
          ? (working?.connId ?? rootConnId(conns, activeConnId))
          : menu.connId;
  const profile = useStore((s) => (connId !== null ? (connById(s, connId)?.profile ?? null) : null));
  useEffect(() => {
    if (!menu) return;
    const close = () => useTreeMenu.setState({ menu: null });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  if (!menu || !profile || connId === null) return null;
  const engine = engineOf(profile.dialect);
  const ro = profile.read_only;
  const inDb = !!engine?.schemas_in_database;
  const refresh = (id: number, key?: unknown[]) =>
    void qc.invalidateQueries(key ? { queryKey: key } : { predicate: (q) => q.queryKey[1] === id });
  const newTable = (id: number, schema: string, label = t("New table…")): MenuAction => ({
    label,
    icon: <IconTable />,
    disabled: ro,
    run: () => newTableDraft(id, schema, engine?.column_types[0] ?? ""),
  });
  /// New database (or schema, on PG without the server's databases listed) on a connection.
  const newContainer = (c: ConnUi): MenuItem =>
    c.oneDbPerConn || !inDb
      ? {
          label: t("New database…"),
          icon: <IconDatabase />,
          disabled: ro,
          run: () => createDatabase(qc, c.connId, !!engine?.column_collation, c.oneDbPerConn),
        }
      : { label: t("New schema…"), icon: <IconDatabase />, disabled: ro, run: () => createSchema(qc, c.connId) };
  const refreshItem = (run: () => void): MenuItem => ({ label: t("Refresh"), icon: <IconRefresh />, run });
  const copyItem = (name: string): MenuItem => ({
    label: t("Copy name"),
    icon: <IconCopy />,
    run: () => void navigator.clipboard.writeText(name),
  });

  let head: string;
  const items: MenuItem[] = [];
  if (menu.kind === "new") {
    head = t("New");
    items.push(
      working
        ? newTable(working.connId, working.schema, t("New table in {schema}…", { schema: working.schema }))
        : { label: t("New table… (open a database first)"), icon: <IconTable />, disabled: true, run: () => {} }
    );
    const root = conns.find((c) => c.connId === rootConnId(conns, activeConnId));
    if (root) items.push(newContainer(root));
  } else if (menu.kind === "conn") {
    const c = menu.conn;
    head = c.profile.name;
    items.push(newContainer(c), "sep", refreshItem(() => refresh(c.connId)));
  } else if (menu.kind === "database") {
    const { root, name, mine, connId: live } = menu;
    head = name;
    items.push({
      label: t("New schema…"),
      icon: <IconDatabase />,
      disabled: ro || live === undefined,
      run: () => live !== undefined && createSchema(qc, live),
    });
    if (live !== undefined) items.push("sep", refreshItem(() => refresh(live)));
    items.push(copyItem(name), "sep", {
      label: mine ? t("Drop database (it is the profile's)") : t("Drop database…"),
      icon: <IconTrash />,
      danger: true,
      disabled: ro || mine,
      run: () => dropPgDatabase(qc, root.connId, name),
    });
  } else if (menu.kind === "schema") {
    const { connId: id, name, system } = menu;
    head = name;
    items.push(
      { ...newTable(id, name), disabled: ro || system },
      ...PROGRAM_GROUPS.filter((g) => g.kind !== "event" || engine?.events).map((g) => ({
        label: t(g.create),
        icon: <ProgramIcon kind={g.kind} />,
        disabled: ro || system,
        run: () => void newProgram(id, g.kind, name),
      })),
      {
        label: t("New query here"),
        icon: <IconSql />,
        run: () => {
          if (!inDb) return newSqlTabOn(id, name);
          useStore.setState({ activeConnId: id });
          newSqlTab();
        },
      },
      "sep",
      refreshItem(() => {
        refresh(id, ["relations", id, name]);
        refresh(id, ["programs", id, name]);
      }),
      copyItem(name),
      "sep",
      {
        label: inDb ? t("Drop schema…") : t("Drop database…"),
        icon: <IconTrash />,
        danger: true,
        disabled: ro || system,
        run: () => (inDb ? dropSchema(qc, id, name) : dropDatabase(qc, id, name)),
      }
    );
  } else if (menu.kind === "program") {
    const { connId: id, program: p } = menu;
    head = p.name;
    items.push(
      { label: t("Open"), icon: <ProgramIcon kind={p.kind} />, run: () => makePermanent(openProgramPreview(id, programRef(p))) },
      ...(p.kind === "event"
        ? []
        : [{ label: t("Run…"), icon: <IconPlay />, run: () => void runProgram(id, programRef(p)) }]),
      "sep",
      copyItem(p.name),
      "sep",
      {
        label: t("Drop…"),
        icon: <IconTrash />,
        danger: true,
        disabled: ro,
        run: () => dropProgram(qc, id, programRef(p)),
      }
    );
  } else {
    const { connId: id, rel } = menu;
    head = rel.name;
    const table = rel.kind === "table";
    items.push({ label: t("Open"), icon: <IconTable />, run: () => makePermanent(openTablePreview(id, rel.schema, rel.name)) });
    if (table) items.push({ label: t("Rename…"), icon: <IconCode />, disabled: ro, run: () => renameTable(qc, id, rel.schema, rel.name) });
    items.push("sep", copyItem(rel.name));
    if (table)
      items.push(
        "sep",
        {
          label: t("Empty…"),
          icon: <IconX />,
          danger: true,
          disabled: ro,
          run: () => void truncateTable(qc, id, rel.schema, rel.name, rel.estimated_rows),
        },
        {
          label: t("Drop…"),
          icon: <IconTrash />,
          danger: true,
          disabled: ro,
          run: () => void dropTable(qc, id, rel.schema, rel.name, rel.estimated_rows),
        }
      );
  }
  // Kept inside the window: a node near the bottom opens it upwards.
  const top = Math.min(menu.y, window.innerHeight - 30 * items.length - 60);
  return (
    <div
      className="tab-menu tree-menu"
      role="menu"
      aria-label={head}
      style={{ left: menu.x, top: Math.max(4, top) }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="tab-menu-label">{head}</div>
      {ro && <div className="tree-menu-note">{t("Read-only profile: no changes")}</div>}
      {items.map((it, i) =>
        it === "sep" ? (
          <div key={i} className="tab-menu-sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={"tab-menu-item" + (it.danger ? " danger" : "")}
            disabled={it.disabled}
            onClick={() => {
              useTreeMenu.setState({ menu: null });
              it.run();
            }}
          >
            <span className="tree-menu-icon">{it.icon}</span>
            {it.label}
          </button>
        )
      )}
    </div>
  );
}

export default function SchemaTree() {
  const connections = profileConns(useStore((s) => s.connections));
  const qc = useQueryClient();
  const [filter, setFilter] = useState("");
  const [favOnly, setFavOnly] = useState(savedFavOnly);
  // The input follows the keys right away; the tree (thousands of rows
  // with a big schema) catches up at low priority and skips the steps in
  // between when typing is fast.
  const f = useDeferredValue(filter.trim().toLowerCase());

  if (connections.length === 0) return <aside className="schema-tree" />;

  return (
    <aside className="schema-tree">
      <div className="tree-head">
        <span>{t("Schema")}</span>
        <div className="spacer" />
        <button
          className="btn small tree-new"
          title={t("Create a table, a database or a schema")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            useTreeMenu.setState((st) => ({ menu: st.menu ? null : { kind: "new", x: r.left, y: r.bottom + 4 } }));
          }}
        >
          <IconPlus /> {t("New")}
        </button>
        <button
          className="btn small"
          title={t("Reload the tree (the cache is invalidated, nodes reload on demand)")}
          onClick={() => void qc.invalidateQueries()}
        >
          <IconRefresh />
        </button>
      </div>
      <div className="tree-filter">
        <button
          className={"tree-fav-only" + (favOnly ? " on" : "")}
          title={favOnly ? t("Show everything") : t("Show favorites only")}
          aria-pressed={favOnly}
          onClick={() => {
            rememberFavOnly(!favOnly);
            setFavOnly(!favOnly);
          }}
        >
          <IconStar fill={favOnly ? "currentColor" : "none"} />
        </button>
        <input
          value={filter}
          placeholder={t("filter schemas and tables…")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setFilter("")}
        />
        {filter !== "" && (
          <button className="tree-filter-clear" title={t("Clear the filter")} onClick={() => setFilter("")}>
            <IconX />
          </button>
        )}
      </div>
      <div className="tree-body">
        {connections.map((c) => (
          <ConnRoot
            key={c.connId}
            conn={c}
            filter={f}
            favOnly={favOnly}
            single={connections.length === 1}
          />
        ))}
      </div>
      <TreeMenu />
    </aside>
  );
}

/// Root of a connection (M3.5): name and color of the profile, lazy children:
/// the schemas (MySQL: the databases), or on PG the server's databases (§3.3).
function ConnRoot({
  conn,
  filter,
  favOnly,
  single,
}: {
  conn: ConnUi;
  filter: string;
  favOnly: boolean;
  single: boolean;
}) {
  const [open, setOpen] = useState(true);
  const conns = useStore((s) => s.connections);
  const activeConnId = useStore((s) => s.activeConnId);
  const favs = useFavorites(conn.profile.id);
  return (
    <>
      <button
        className={
          "tree-node conn-root" +
          (conn.connId === rootConnId(conns, activeConnId) ? " active" : "") +
          (conn.profile.is_production ? " prod" : "")
        }
        onClick={() => setOpen(!open)}
        onContextMenu={(e) => openMenu(e, { kind: "conn", conn })}
        title={`${conn.profile.username}@${conn.profile.host}:${conn.profile.port}`}
      >
        <span className="tree-caret">{open ? <IconChevronDown /> : <IconChevronRight />}</span>
        <span className="swatch" style={{ background: connColor(conn.profile) }} />
        <span className="tree-label" dir="auto">
          {conn.profile.name}
        </span>
        {conn.profile.is_production && <ProdTag />}
      </button>
      {open &&
        (conn.oneDbPerConn ? (
          <DatabaseList root={conn} filter={filter} favOnly={favOnly} favs={favs} />
        ) : (
          <SchemaList connId={conn.connId} filter={filter} favOnly={favOnly} single={single} favs={favs} />
        ))}
    </>
  );
}

/// PG (§3.3): the server's databases. The profile's one is
/// open from the start; the others open their connection when expanded.
function DatabaseList({
  root,
  filter,
  favOnly,
  favs,
}: {
  root: ConnUi;
  filter: string;
  favOnly: boolean;
  favs: Favs | null;
}) {
  const dbs = useQuery({
    queryKey: ["databases", root.connId],
    queryFn: () => ipc.serverDatabases(root.connId),
    staleTime: Infinity,
  });
  const mine = profileDatabase(root);
  return (
    <>
      {dbs.isLoading && <div className="tree-note nested">{t("loading…")}</div>}
      {dbs.data?.length === 0 && hasDbFilter(root) && (
        <div className="tree-note nested">{t("The profile's filter hides every database: change it in Profile…")}</div>
      )}
      {dbs.isError && (
        <CatalogError
          className="nested"
          label={t("databases unavailable")}
          error={dbs.error}
          retrying={dbs.isFetching}
          onRetry={() => void dbs.refetch()}
        />
      )}
      {dbs.data?.map((d) => (
        <DatabaseNode
          key={d.name}
          root={root}
          name={d.name}
          mine={d.name === mine}
          filter={filter}
          favOnly={favOnly}
          favs={favs}
        />
      ))}
    </>
  );
}

function DatabaseNode({
  root,
  name,
  mine,
  filter,
  favOnly,
  favs,
}: {
  root: ConnUi;
  name: string;
  /// The profile's database: on the profile's connection, open at start.
  mine: boolean;
  filter: string;
  favOnly: boolean;
  favs: Favs | null;
}) {
  const [open, setOpen] = useState(mine);
  const connId = useStore((s) => openConnFor(s.connections, root.connId, name));
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const dbFavs = useMemo(() => scopeFavs(favs, mine ? null : name), [favs, mine, name]);
  const connect = () => {
    setOpening(true);
    setError(null);
    connForDatabase(root.connId, name)
      .catch(setError)
      .finally(() => setOpening(false));
  };
  // With a filter or "favorites only" a database counts if its name matches,
  // or if it is open (its schemas and tables are searched); the closed ones
  // are never opened by a search: on a server with dozens of databases it
  // would open dozens of connections.
  const live = connId !== undefined;
  if (favOnly && !dbHasFavs(favs, mine ? null : name)) return null;
  if (filter !== "" && !name.toLowerCase().includes(filter) && !live) return null;
  const effOpen = open || ((filter !== "" || favOnly) && live);
  return (
    <>
      <button
        className="tree-node database"
        title={name}
        onContextMenu={(e) => openMenu(e, { kind: "database", root, name, mine, connId })}
        onClick={() => {
          if (!open && !live) connect();
          setOpen(!open);
        }}
      >
        <span className="tree-caret">{effOpen ? <IconChevronDown /> : <IconChevronRight />}</span>
        <span className="tree-label" dir="auto">
          {name}
        </span>
      </button>
      {effOpen && (
        <div className="tree-db">
          {opening && <div className="tree-note nested">{t("connecting…")}</div>}
          {error !== null && !opening && (
            <CatalogError
              className="nested"
              label={t("database unavailable")}
              error={error}
              retrying={false}
              onRetry={connect}
            />
          )}
          {live && <SchemaList connId={connId} filter={filter} favOnly={favOnly} single={mine} favs={dbFavs} />}
        </div>
      )}
    </>
  );
}

/// The rows of a whole-server read, by schema.
function bySchema<T extends { schema: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(r.schema);
    if (list) list.push(r);
    else out.set(r.schema, [r]);
  }
  return out;
}

/// Schemas of a connection (MySQL: the databases), with the system ones
/// folded at the bottom.
function SchemaList({
  connId,
  filter,
  favOnly,
  single,
  favs,
}: {
  connId: number;
  filter: string;
  favOnly: boolean;
  /// The only open connection: a lone user schema opens by itself.
  single: boolean;
  favs: Favs | null;
}) {
  const [systemOpen, setSystemOpen] = useState(false);
  const schemas = useQuery({
    queryKey: ["schemas", connId],
    queryFn: () => ipc.schemaList(connId),
    staleTime: Infinity,
  });

  const user = schemas.data?.filter((s) => !s.is_system) ?? [];
  const system = schemas.data?.filter((s) => s.is_system) ?? [];
  const filtering = filter !== "";
  // With a filter the table names of every schema are searched: one round
  // trip for the whole server (names and kinds only, cheap for the server)
  // instead of one query per schema serialized on the introspection
  // connection — tens of seconds over an SSH tunnel with dozens of
  // databases. Kept apart from the per-schema cache, which holds the full
  // rows (estimates, comments) loaded when a schema is opened. If this
  // query fails, the nodes fall back to their own query.
  const all = useQuery({
    queryKey: ["relations-all", connId],
    queryFn: () => ipc.schemaRelationsAll(connId),
    enabled: filtering,
    staleTime: Infinity,
  });
  const search = useMemo(() => (all.data ? bySchema(all.data) : undefined), [all.data]);
  const searching = filtering && all.isLoading;
  const allPrograms = useQuery({
    queryKey: ["programs-all", connId],
    queryFn: () => ipc.schemaPrograms(connId, null),
    enabled: filtering,
    staleTime: Infinity,
  });
  const programsOf = useMemo(() => bySchema(allPrograms.data ?? []), [allPrograms.data]);
  const EMPTY: RelationOut[] = useMemo(() => [], []);
  /// What the node searches in: the whole-server names once loaded (an
  /// empty list for a schema without tables); nothing while loading or
  /// after a failure (then the node loads its own relations).
  const searchOf = (name: string): RelationOut[] | undefined =>
    search ? (search.get(name) ?? EMPTY) : undefined;
  // Favorites only: the favorite schemas or those with favorite tables,
  // system ones included (no "system" group). Known from the favorites,
  // without loading the relations of all the schemas.
  const favSchemas = favOnly ? [...user, ...system].filter((s) => favs?.touches(s.name)) : [];

  return (
    <>
      {schemas.isLoading && <div className="tree-note nested">{t("loading…")}</div>}
      {schemas.isError && (
        <CatalogError
          className="nested"
          label={t("tree unavailable")}
          error={schemas.error}
          retrying={schemas.isFetching}
          onRetry={() => void schemas.refetch()}
        />
      )}
      {favOnly && schemas.isSuccess && favSchemas.length === 0 && (
        <div className="tree-note nested">{t("no favorites")}</div>
      )}
      {searching && <div className="tree-note nested">{t("searching the tables…")}</div>}
      {filtering && allPrograms.isError && (
        <CatalogError
          className="nested"
          label={t("procedures and functions not searched")}
          error={allPrograms.error}
          retrying={allPrograms.isFetching}
          onRetry={() => void allPrograms.refetch()}
        />
      )}
      {favOnly &&
        favSchemas.map((s) => (
          <SchemaNode
            key={s.name}
            connId={connId}
            name={s.name}
            system={s.is_system}
            filter={filter}
            searching={searching}
            searchRels={searchOf(s.name)}
            searchPrograms={programsOf.get(s.name)}
            favs={favs}
            favOnly
          />
        ))}
      {!favOnly &&
        user.map((s) => (
          <SchemaNode
            key={s.name}
            connId={connId}
            name={s.name}
            system={s.is_system}
            defaultOpen={single && user.length === 1}
            filter={filter}
            searching={searching}
            searchRels={searchOf(s.name)}
            searchPrograms={programsOf.get(s.name)}
            favs={favs}
          />
        ))}
      {system.length > 0 && !filtering && !favOnly && (
        <>
          <button className="tree-node group" onClick={() => setSystemOpen(!systemOpen)}>
            <span className="tree-caret">{systemOpen ? <IconChevronDown /> : <IconChevronRight />}</span>
            <span className="tree-label muted">{t("system")}</span>
          </button>
          {systemOpen &&
            system.map((s) => <SchemaNode key={s.name} connId={connId} name={s.name} system filter="" favs={favs} />)}
        </>
      )}
      {filtering &&
        !favOnly &&
        system.map((s) => (
          <SchemaNode
            key={s.name}
            connId={connId}
            name={s.name}
            system={s.is_system}
            filter={filter}
            searching={searching}
            searchRels={searchOf(s.name)}
            searchPrograms={programsOf.get(s.name)}
            favs={favs}
          />
        ))}
    </>
  );
}

const SchemaNode = memo(function SchemaNode({
  connId,
  name,
  filter,
  searching = false,
  searchRels,
  searchPrograms,
  favs,
  favOnly = false,
  defaultOpen = false,
  system = false,
}: {
  connId: number;
  name: string;
  filter: string;
  /// The whole-server names query of the root is in flight: the node
  /// waits for it instead of loading its own relations.
  searching?: boolean;
  /// Names of this schema's relations from the whole-server query (no
  /// estimates): searched when the full relations are not loaded.
  searchRels?: RelationOut[];
  /// This schema's programs from the whole-server query, like `searchRels`.
  searchPrograms?: ProgramOut[];
  favs: Favs | null;
  favOnly?: boolean;
  defaultOpen?: boolean;
  /// A system schema: no structure changes from its menu.
  system?: boolean;
}) {
  useLang();
  const [open, setOpen] = useState(defaultOpen);
  const filtering = filter !== "";
  // Favorites only: favorite tables win — a schema with favorite tables
  // shows only those (open as with the text filter), even if it is a
  // favorite itself. Whole only if favorite without favorite tables.
  const favLimited = favOnly && !(favs?.has(name) && !favs.hasTables(name));
  const rels = useQuery({
    queryKey: ["relations", connId, name],
    queryFn: () => ipc.schemaRelations(connId, name),
    // With an active filter the table names come from the whole-server
    // query of the root (one round trip); this one runs only if that failed.
    enabled: open || favLimited || (filtering && !searching && searchRels === undefined),
    staleTime: Infinity,
  });
  const loading = rels.isLoading || (searching && rels.data === undefined);
  // After the tables, which are what one opens a schema for: the two reads
  // share one connection.
  const programs = useQuery({
    queryKey: ["programs", connId, name],
    queryFn: () => ipc.schemaPrograms(connId, name),
    enabled: open && !favLimited && rels.data !== undefined,
    staleTime: Infinity,
  });

  // Full rows when loaded (opened schema), else the searched names.
  const data = rels.data ?? (filtering ? searchRels : undefined);
  const base = favLimited ? data?.filter((r) => favs?.has(name, r.name)) : data;
  const selfMatch = name.toLowerCase().includes(filter);
  // If the schema matches, everything inside is shown; otherwise only the
  // matching tables. No match and nothing loading → node hidden.
  const shown =
    filtering && !selfMatch ? base?.filter((r) => r.name.toLowerCase().includes(filter)) : base;
  const allPrograms = favLimited ? undefined : (programs.data ?? (filtering ? searchPrograms : undefined));
  const byName = filtering && !selfMatch;
  const shownPrograms = byName ? allPrograms?.filter((p) => p.name.toLowerCase().includes(filter)) : allPrograms;
  const noPrograms = (shownPrograms?.length ?? 0) === 0;
  if ((byName || favLimited) && !loading && (shown?.length ?? 0) === 0 && noPrograms) return null;

  const effOpen = open || filtering || favLimited;
  return (
    <>
      <button
        className="tree-node schema"
        title={name}
        onClick={() => setOpen(!open)}
        onContextMenu={(e) => openMenu(e, { kind: "schema", connId, name, system })}
      >
        <span className="tree-caret">{effOpen ? <IconChevronDown /> : <IconChevronRight />}</span>
        <span className="tree-label" dir="auto">
          {name}
        </span>
        {shown && <span className="tree-count">{shown.length}</span>}
        <FavStar favs={favs} schema={name} />
      </button>
      {effOpen && loading && <div className="tree-note nested">…</div>}
      {effOpen && shown?.length === 0 && !loading && !programs.isLoading && noPrograms && (
        <div className="tree-note nested">{t("empty")}</div>
      )}
      {effOpen && programs.isError && (
        <CatalogError
          className="nested"
          label={t("procedures and functions unavailable")}
          error={programs.error}
          retrying={programs.isFetching}
          onRetry={() => void programs.refetch()}
        />
      )}
      {/* Above the tables: under thousands of them nobody would find these. */}
      {effOpen &&
        shownPrograms &&
        PROGRAM_GROUPS.map((g) => (
          <ProgramGroup
            key={g.kind}
            connId={connId}
            kind={g.kind}
            label={t(g.label)}
            programs={shownPrograms}
            forceOpen={byName}
          />
        ))}
      {effOpen && shown && (
        <VirtualRows
          items={shown}
          keyOf={relKey}
          rowHeight={ROW_HEIGHT}
          render={(r) => <RelationNode key={r.name} connId={connId} rel={r} favs={favs} />}
        />
      )}
    </>
  );
});

/// The procedures, functions or events of a schema, folded; nothing if it
/// has none.
function ProgramGroup({
  connId,
  kind,
  label,
  programs,
  forceOpen,
}: {
  connId: number;
  kind: ProgramKind;
  label: string;
  programs: ProgramOut[];
  /// The filter matched names in here: they are shown.
  forceOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  const items = useMemo(() => programs.filter((p) => p.kind === kind), [programs, kind]);
  if (items.length === 0) return null;
  const effOpen = open || forceOpen;
  return (
    <>
      <button className="tree-node program-group" aria-expanded={effOpen} onClick={() => setOpen(!open)}>
        <span className="tree-caret">{effOpen ? <IconChevronDown /> : <IconChevronRight />}</span>
        <span className="tree-label muted">{label}</span>
        <span className="tree-count">{items.length}</span>
      </button>
      {effOpen && (
        <VirtualRows
          items={items}
          keyOf={keyOfProgram}
          rowHeight={ROW_HEIGHT}
          render={(p) => <ProgramNode key={keyOfProgram(p)} connId={connId} program={p} />}
        />
      )}
    </>
  );
}

function ProgramNode({ connId, program: p }: { connId: number; program: ProgramOut }) {
  const signature = p.arguments === null ? p.name : `${p.name}(${p.arguments})`;
  const title = signature + (p.returns ? ` → ${p.returns}` : "") + (p.comment ? `\n${p.comment}` : "");
  return (
    <div
      className="tree-node program"
      title={title}
      onClick={() => openProgramPreview(connId, programRef(p))}
      onDoubleClick={() => makePermanent(openProgramPreview(connId, programRef(p)))}
      onContextMenu={(e) => openMenu(e, { kind: "program", connId, program: p })}
    >
      <span className="rel-icon">
        <ProgramIcon kind={p.kind} />
      </span>
      <span className="tree-label" dir="auto">
        {signature}
      </span>
    </div>
  );
}

/// Memoized: with a filter that matches thousands of tables the rows whose
/// props did not change are not rendered again at every keystroke.
const RelationNode = memo(function RelationNode({
  connId,
  rel,
  favs,
}: {
  connId: number;
  rel: RelationOut;
  favs: Favs | null;
}) {
  useLang();
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        className="tree-node rel"
        // A 64-character name is cut by the panel: whole here, then the comment.
        title={rel.comment ? `${rel.name}\n${rel.comment}` : rel.name}
        onClick={() => openTablePreview(connId, rel.schema, rel.name)}
        onContextMenu={(e) => openMenu(e, { kind: "rel", connId, rel })}
        onDoubleClick={() => {
          const id = openTablePreview(connId, rel.schema, rel.name);
          makePermanent(id);
        }}
      >
        <span
          className="tree-caret"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(!open);
          }}
        >
          {open ? <IconChevronDown /> : <IconChevronRight />}
        </span>
        <span className={"rel-icon " + rel.kind}><RelIcon kind={rel.kind} /></span>
        <span className="tree-label" dir="auto">
          {rel.name}
        </span>
        <span className="tree-count">{fmtRows(rel.estimated_rows)}</span>
        <FavStar favs={favs} schema={rel.schema} table={rel.name} />
      </div>
      {open && <RelationColumns connId={connId} rel={rel} />}
    </>
  );
});

/// Tooltip of a column row: the name and the type are cut by the panel (a
/// 450-character enum, a 64-character name), the default only if short — a
/// 2 KB base64 default is not a tooltip.
function columnTitle(c: ColumnInfoOut): string {
  const head = `${c.name} · ${c.type_display}${c.nullable ? "?" : ""}`;
  if (c.default === null) return head;
  if (c.default.length <= 80) return `${head}\n${t("default: {v}", { v: c.default })}`;
  return `${head}\n${t("default: {n} characters", { n: c.default.length.toLocaleString() })}`;
}

/// Columns of an open table. Separate component: the query (and its
/// observer in the TanStack cache) exists only for the open tables, not
/// one per row of the tree.
function RelationColumns({ connId, rel }: { connId: number; rel: RelationOut }) {
  const cols = useQuery({
    queryKey: ["columns", connId, rel.schema, rel.name],
    queryFn: () => ipc.schemaColumns(connId, rel.schema, rel.name),
    staleTime: Infinity,
  });
  return (
    <>
      {cols.isLoading && <div className="tree-note nested">…</div>}
      {cols.data?.map((c) => (
        <div className="tree-node col" key={c.name} title={columnTitle(c)}>
          <span className="col-pk">{c.is_primary_key ? "⚿" : ""}</span>
          <span className="tree-label mono" dir="auto">
            {c.name}
          </span>
          <span className="col-type">
            {c.type_display}
            {c.nullable ? "?" : ""}
          </span>
        </div>
      ))}
    </>
  );
}
