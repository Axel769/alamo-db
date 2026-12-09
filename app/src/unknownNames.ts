// Unknown tables and columns (§9.5.6): names the schema cache does not know,
// read from the editor's syntax tree and judged only where the cache is
// whole. No query is added: the catalog is the autocomplete's, already
// loaded. Every doubt (a schema not loaded, a name created in the same
// text, an alias bound twice) means "not judged": a false alarm costs more
// trust than a missed one.
import { EditorState, Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { SqlSyntax } from "./sqlSyntax";

/// schema → table → columns, as the autocomplete has it.
export type Catalog = Record<string, Record<string, readonly string[]>>;
/// How much of the server the catalog covers: the schemas with every table
/// and column in it, and whether every (non-system) schema is there.
export type CatalogCover = { schemas: ReadonlySet<string>; whole: boolean };

export type NameFacts = {
  catalog: Catalog;
  cover: CatalogCover;
  /// Schema of unqualified names (current database, "public"); null = none.
  defaultSchema: string | null;
  syntax: Pick<SqlSyntax, "bareTables" | "builtinTables" | "systemColumns">;
};

export type UnknownName = { from: number; to: number; kind: "table" | "column"; table?: string };

/// The catalog's own spelling of `key`: exact, otherwise ignoring case.
export function findKey(obj: Record<string, unknown>, key: string): string | undefined {
  if (key in obj) return key;
  const lower = key.toLowerCase();
  return Object.keys(obj).find((k) => k.toLowerCase() === lower);
}

const hasColumn = (cols: readonly string[], name: string) => {
  const lower = name.toLowerCase();
  return cols.some((c) => c === name || c.toLowerCase() === lower);
};

// ------------------------------------------------------------------ tokens

type Part = { name: string; from: number; to: number };
/// A token of one bracket level; a `Parens` carries the level inside it.
type Tok = { type: string; from: number; to: number; up: string; parts: Part[]; inner?: Level };
/// `query`: the brackets hold a query (`(SELECT …)`), not the arguments of
/// a function or a list, so a FROM in it names tables.
type Level = { query: boolean; toks: Tok[] };

const QUERY_HEADS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);
const NAME_TYPES = new Set(["Identifier", "QuotedIdentifier", "CompositeIdentifier"]);

const unquote = (s: string) => (/^[`"]/.test(s) ? s.slice(1, -1) : s);

function part(doc: Text, n: { from: number; to: number }): Part {
  return { name: unquote(doc.sliceString(n.from, n.to)), from: n.from, to: n.to };
}

/// The tokens of `[from, to)` by bracket level. Comments are not tokens.
function levels(state: EditorState, from: number, to: number): Level {
  const doc = state.doc;
  const root: Level = { query: true, toks: [] };
  const stack = [root];
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      if (n.name === "Script" || n.name === "Statement") return;
      if (n.from < from || n.to > to || /Comment/.test(n.name) || n.name === "(" || n.name === ")") return false;
      const top = stack[stack.length - 1];
      if (n.name === "Parens") {
        const head = n.node.firstChild?.nextSibling;
        const word = head?.name === "Keyword" ? doc.sliceString(head.from, head.to).toUpperCase() : "";
        const inner: Level = { query: QUERY_HEADS.has(word), toks: [] };
        top.toks.push({ type: "Parens", from: n.from, to: n.to, up: "", parts: [], inner });
        stack.push(inner);
        return;
      }
      const parts: Part[] = [];
      if (n.name === "CompositeIdentifier") {
        for (let c = n.node.firstChild; c; c = c.nextSibling) {
          if (c.name === "Identifier" || c.name === "QuotedIdentifier") parts.push(part(doc, c));
        }
      } else if (n.name === "Identifier" || n.name === "QuotedIdentifier") {
        parts.push(part(doc, n.node));
      }
      top.toks.push({ type: n.name, from: n.from, to: n.to, up: doc.sliceString(n.from, n.to).toUpperCase(), parts });
      return false;
    },
    leave: (n) => {
      if (n.name === "Parens") stack.pop();
    },
  });
  return root;
}

// ------------------------------------------------------------ the document

/// Statements whose FROM or INTO does not name a table (`REVOKE … FROM
/// user`, `SHOW TABLES FROM db`, `COPY t FROM STDIN`): not judged.
export const SKIP_HEADS = new Set([
  "SHOW", "REVOKE", "GRANT", "LOAD", "HANDLER", "DESCRIBE", "DESC", "USE", "SET", "CALL", "LOCK", "UNLOCK",
  "PURGE", "RESET", "FLUSH", "KILL", "CHECKSUM", "OPTIMIZE", "ANALYZE", "REPAIR", "CHECK", "CACHE", "COMMENT",
  "COPY", "IMPORT", "PREPARE", "EXECUTE", "DEALLOCATE", "SECURITY", "BINLOG", "CHANGE", "INSTALL", "UNINSTALL",
  "CLONE", "HELP",
]);

/// Tables created, altered or renamed anywhere in the text: the cache does
/// not know them yet (or no longer knows their columns) until it is read
/// again. `switchesDb`: a `USE` moves unqualified names elsewhere.
type DocFacts = { touched: Set<string>; switchesDb: boolean };

const TOUCHED =
  /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?|RENAME\s+(?:TABLE\s+)?(?:[`"]?[\w$]+[`"]?\s*\.\s*)?[`"]?[\w$]+[`"]?\s+TO\s+|RENAME\s+TO\s+)(?:[`"]?[\w$]+[`"]?\s*\.\s*)?[`"]?([\w$]+)/gi;

const docFactsCache = new WeakMap<Text, DocFacts>();

function docFacts(doc: Text): DocFacts {
  let f = docFactsCache.get(doc);
  if (f) return f;
  const text = doc.toString();
  const touched = new Set<string>();
  for (const m of text.matchAll(TOUCHED)) touched.add(m[1].toLowerCase());
  f = { touched, switchesDb: /^\s*USE\s/im.test(text) };
  docFactsCache.set(doc, f);
  return f;
}

// ---------------------------------------------------------------- judging

type Ref = { tok: Tok; alias?: Tok; columns?: Level };

/// The table references of a level that holds a query: after FROM, JOIN,
/// UPDATE and INSERT/REPLACE INTO, with their aliases; `FROM a, b` too.
function refsOf(level: Level, out: Ref[]) {
  const toks = level.toks;
  for (let i = 0; i < toks.length; i++) {
    const kw = toks[i];
    if (kw.type !== "Keyword") continue;
    const prev = toks[i - 1]?.up ?? "";
    let list = false;
    if (kw.up === "FROM") {
      if (prev === "DISTINCT") continue; // IS DISTINCT FROM
      list = true;
    } else if (kw.up === "UPDATE") {
      if (prev === "KEY" || prev === "FOR" || prev === "ON") continue; // ON DUPLICATE KEY UPDATE, FOR UPDATE, ON UPDATE
      list = true;
    } else if (kw.up === "INTO") {
      if (!["INSERT", "REPLACE", "IGNORE", "MERGE", "LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY"].includes(prev)) continue;
    } else if (kw.up !== "JOIN") continue;
    const into = kw.up === "INTO";
    let j = i + 1;
    for (;;) {
      const tok = toks[j];
      if (!tok || !NAME_TYPES.has(tok.type) || tok.parts.length === 0 || tok.parts.length > 2) break;
      const next = toks[j + 1];
      // `FROM generate_series(…)`: a function, not a table. After INTO the
      // brackets are the column list.
      if (next?.type === "Parens" && !into) break;
      const ref: Ref = { tok };
      out.push(ref);
      j++;
      if (into && next?.type === "Parens") {
        ref.columns = next.inner;
        j++;
      }
      if (toks[j]?.up === "AS") j++;
      if (toks[j] && (toks[j].type === "Identifier" || toks[j].type === "QuotedIdentifier")) ref.alias = toks[j++];
      if (!list || toks[j]?.up !== ",") break;
      j++;
    }
  }
}

/// Every level of a statement, depth first.
function* allLevels(level: Level): Generator<Level> {
  yield level;
  for (const t of level.toks) if (t.inner) yield* allLevels(t.inner);
}

/// Names that are not tables of the catalog: CTEs (`name AS (`, `name (a,
/// b) AS (`) and the aliases of subqueries (`(SELECT …) AS x`).
function localNames(level: Level, out: Set<string>) {
  const toks = level.toks;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "Identifier" || t.type === "QuotedIdentifier") {
      let j = i + 1;
      if (toks[j]?.type === "Parens") j++;
      if (toks[j]?.up === "AS" && toks[j + 1]?.type === "Parens") out.add(t.parts[0].name.toLowerCase());
    }
    if (t.type === "Parens" && t.inner?.query) {
      let j = i + 1;
      if (toks[j]?.up === "AS") j++;
      const a = toks[j];
      if (a && (a.type === "Identifier" || a.type === "QuotedIdentifier")) out.add(a.parts[0].name.toLowerCase());
    }
  }
}

type Resolved = { verdict: "known"; schema: string; table: string } | { verdict: "unknown" } | { verdict: "unsure" };

function resolve(parts: Part[], f: NameFacts, local: Set<string>, doc: DocFacts): Resolved {
  const { catalog, cover } = f;
  const name = parts[parts.length - 1].name;
  if (doc.touched.has(name.toLowerCase())) return { verdict: "unsure" };
  if (parts.length === 2) {
    const schema = findKey(catalog, parts[0].name);
    // A schema the cache does not hold (system, not loaded): not judged.
    if (schema === undefined) return { verdict: "unsure" };
    const table = findKey(catalog[schema], name);
    if (table !== undefined) return { verdict: "known", schema, table };
    return cover.schemas.has(schema) ? { verdict: "unknown" } : { verdict: "unsure" };
  }
  if (local.has(name.toLowerCase()) || f.syntax.builtinTables?.test(name)) return { verdict: "unsure" };
  const def = f.defaultSchema !== null ? findKey(catalog, f.defaultSchema) : undefined;
  const inDef = def !== undefined ? findKey(catalog[def], name) : undefined;
  if (def !== undefined && inDef !== undefined) return { verdict: "known", schema: def, table: inDef };
  if (f.syntax.bareTables === "current") {
    // The server looks only in the current database.
    if (f.defaultSchema === null || doc.switchesDb) return { verdict: "unsure" };
    return cover.schemas.has(f.defaultSchema) ? { verdict: "unknown" } : { verdict: "unsure" };
  }
  // Search path: any schema may hold it.
  const hits = Object.keys(catalog).flatMap((s) => {
    const t = findKey(catalog[s], name);
    return t !== undefined ? [{ schema: s, table: t }] : [];
  });
  if (hits.length === 1) return { verdict: "known", ...hits[0] };
  if (hits.length > 1) return { verdict: "unsure" };
  return cover.whole ? { verdict: "unknown" } : { verdict: "unsure" };
}

/// The unknown names of the statement `[from, to)`.
export function unknownNames(state: EditorState, from: number, to: number, f: NameFacts): UnknownName[] {
  const root = levels(state, from, to);
  const head = root.toks[0]?.up ?? "";
  if (SKIP_HEADS.has(head)) return [];
  const doc = docFacts(state.doc);
  const levelsOf = [...allLevels(root)];
  const refs: Ref[] = [];
  const local = new Set<string>();
  for (const l of levelsOf) {
    if (l.query) refsOf(l, refs);
    localNames(l, local);
  }
  const out: UnknownName[] = [];
  // Qualifier (alias, or the table's own name) → the tables it stands for;
  // "?" = something that is not a table of the catalog.
  const bound = new Map<string, Set<string>>();
  const bind = (name: string, key: string) => {
    const k = name.toLowerCase();
    if (!bound.has(k)) bound.set(k, new Set());
    bound.get(k)!.add(key);
  };
  for (const name of local) bind(name, "?");
  const refToks = new Set<Tok>();
  for (const r of refs) {
    refToks.add(r.tok);
    const res = resolve(r.tok.parts, f, local, doc);
    const last = r.tok.parts[r.tok.parts.length - 1];
    if (res.verdict === "unknown") out.push({ from: last.from, to: last.to, kind: "table" });
    const key = res.verdict === "known" ? `${res.schema}\u0000${res.table}` : "?";
    bind(r.alias ? r.alias.parts[0].name : last.name, key);
    // INSERT INTO t (a, b): the columns of t.
    if (res.verdict === "known" && r.columns && f.cover.schemas.has(res.schema)) {
      const cols = f.catalog[res.schema][res.table];
      for (const c of r.columns.toks) {
        if ((c.type === "Identifier" || c.type === "QuotedIdentifier") && !hasColumn(cols, c.parts[0].name)) {
          out.push({ from: c.from, to: c.to, kind: "column", table: res.table });
        }
      }
    }
  }
  // `q.col`: q must stand for one table of the catalog, in a whole schema.
  for (const l of levelsOf) {
    l.toks.forEach((t, i) => {
      if (t.type !== "CompositeIdentifier" || t.parts.length !== 2 || refToks.has(t)) return;
      if (l.toks[i + 1]?.type === "Parens") return; // schema.function(…)
      const keys = bound.get(t.parts[0].name.toLowerCase());
      if (!keys || keys.size !== 1) return;
      const key = [...keys][0];
      if (key === "?") return;
      const [schema, table] = key.split("\u0000");
      if (!f.cover.schemas.has(schema)) return;
      const col = t.parts[1];
      if (f.syntax.systemColumns?.test(col.name)) return;
      if (!hasColumn(f.catalog[schema][table], col.name)) out.push({ from: col.from, to: col.to, kind: "column", table });
    });
  }
  return out;
}
