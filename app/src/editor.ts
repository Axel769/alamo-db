// CodeMirror 6 editor — the document lives HERE, outside React (§9.2): in the
// store on every keystroke = typing lag on large SQL files.
//
// M2: a single EditorView, one `EditorState` per tab kept in a map outside
// React (§9.2): switching tabs is `setState`, which preserves each tab's
// undo history and cursor.
import {
  autocompletion,
  completionKeymap,
  pickedCompletion,
  completionStatus,
  startCompletion,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyField, historyKeymap, indentLess, indentMore, toggleComment } from "@codemirror/commands";
import { keywordCompletionSource, PostgreSQL, schemaCompletionSource, SQLNamespace } from "@codemirror/lang-sql";
import {
  ensureSyntaxTree,
  getIndentUnit,
  HighlightStyle,
  indentUnit,
  LanguageSupport,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { highlightTree, tags } from "@lezer/highlight";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { completionSpace } from "./completionSpace";
import { aliasFor, sharedPrefix } from "./tableAlias";
import { SqlSyntax, sqlSyntax } from "./sqlSyntax";
import { CatalogCover, findKey, NameFacts, SKIP_HEADS, unknownNames } from "./unknownNames";
import { statementOf } from "./sqlTree";
import { functionCalls, functionSource } from "./sqlFunctions";
import { rankedSource } from "./completionRank";
import { lang, t } from "./i18n";
import { setting, useSettings } from "./settings";
import { Settings, SettingValues } from "./settingsSchema";
import { editorFont } from "./appearance";
import { ActionId, bindings, isMac } from "./keymap";
import {
  Compartment,
  countColumn,
  EditorSelection,
  EditorState,
  Extension,
  Prec,
  RangeSet,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Command,
  Decoration,
  DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
  KeyBinding,
  keymap,
  lineNumbers,
  ViewPlugin,
  ViewUpdate,
} from "@codemirror/view";

/// Tab: spaces up to the next indent stop at the cursor; with a
/// selection, the selected lines are indented. Without it the browser moves
/// focus out of the editor (to the result grid).
const insertIndent: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (state.selection.ranges.some((r) => !r.empty)) return indentMore(view);
  const unit = getIndentUnit(state);
  view.dispatch(
    state.changeByRange((r) => {
      const line = state.doc.lineAt(r.head);
      const col = countColumn(line.text.slice(0, r.head - line.from), state.tabSize);
      const insert = " ".repeat(unit - (col % unit));
      return { changes: { from: r.head, insert }, range: EditorSelection.cursor(r.head + insert.length) };
    }),
    { scrollIntoView: true, userEvent: "input.indent" }
  );
  return true;
};

/// Syntax colors: CSS variables only (tokens.css, --syn-*), so the
/// light/dark theme changes them without reconfiguring the editor. Names
/// (tables, columns, aliases) keep the text color: the lang-sql parser
/// does not tell a column from a table, and coloring them all the same
/// and bright would take emphasis away from the keywords.
export const sqlHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--syn-keyword)", fontWeight: "600" },
  { tag: tags.typeName, color: "var(--syn-type)" },
  { tag: tags.standard(tags.name), color: "var(--syn-builtin)" },
  // Not from the parser: the names called as functions (sqlFunctions.ts).
  { tag: tags.function(tags.variableName), color: "var(--syn-builtin)", fontWeight: "normal" },
  { tag: [tags.bool, tags.null], color: "var(--syn-keyword)" },
  { tag: tags.number, color: "var(--syn-number)" },
  { tag: tags.string, color: "var(--syn-string)" },
  { tag: tags.special(tags.string), color: "var(--syn-quoted)" },
  { tag: tags.special(tags.name), color: "var(--syn-builtin)" },
  { tag: tags.comment, color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: tags.operator, color: "var(--syn-operator)" },
  { tag: [tags.punctuation, tags.paren, tags.brace, tags.squareBracket], color: "var(--cell-muted-fg)" },
]);

const FUNCTION_CLASS = sqlHighlight.style([tags.function(tags.variableName)]) ?? "";

/// Function calls in the color of the highlighter's function tag, over the
/// part of the text on screen; redone when the tree or the viewport moves.
const functionCallPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.compute(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = this.compute(u.view);
      }
    }
    compute(view: EditorView): DecorationSet {
      const tree = syntaxTree(view.state);
      const word = (from: number, to: number) => view.state.doc.sliceString(from, to);
      const mark = Decoration.mark({ class: FUNCTION_CLASS });
      return Decoration.set(
        view.visibleRanges.flatMap((v) =>
          functionCalls(tree, word, v.from, v.to, nameSyntax.functions).map((r) => mark.range(r.from, r.to))
        ),
        true
      );
    }
  },
  { decorations: (v) => v.decorations }
);

/// Highlighted SQL outside the editor (read-only previews): pieces of
/// text with the classes of `sqlHighlight`. CodeMirror mounts those classes
/// with the first EditorView; if none has been born yet they are mounted
/// here, once.
let highlightMounted = false;
export function sqlPieces(text: string, dialect: string): { text: string; cls: string }[] {
  if (!highlightMounted && sqlHighlight.module) {
    const style = document.createElement("style");
    style.textContent = sqlHighlight.module.getRules();
    document.head.appendChild(style);
    highlightMounted = true;
  }
  const syntax = sqlSyntax(dialect);
  const tree = syntax.lang.language.parser.parse(text);
  const calls = functionCalls(tree, (from, to) => text.slice(from, to), 0, text.length, syntax.functions);
  // A call is a whole token: it replaces the keyword or type mark it may
  // have had (`COUNT`).
  const marks: { from: number; to: number; cls: string }[] = [];
  highlightTree(tree, sqlHighlight, (from, to, cls) => {
    if (!calls.some((c) => c.from < to && from < c.to)) marks.push({ from, to, cls });
  });
  marks.push(...calls.map((r) => ({ ...r, cls: FUNCTION_CLASS })));
  marks.sort((a, b) => a.from - b.from);
  const out: { text: string; cls: string }[] = [];
  let at = 0;
  for (const m of marks) {
    if (m.from > at) out.push({ text: text.slice(at, m.from), cls: "" });
    out.push({ text: text.slice(m.from, m.to), cls: m.cls });
    at = m.to;
  }
  if (at < text.length) out.push({ text: text.slice(at), cls: "" });
  return out;
}

/// Texts of the CodeMirror search panel (Cmd+F) in Italian; in English
/// its own remain (`phrasesExt`).
const SEARCH_PHRASES_IT: Record<string, string> = {
  Find: "Cerca",
  Replace: "Sostituisci",
  next: "successivo",
  previous: "precedente",
  all: "tutti",
  "match case": "maiuscole/minuscole",
  "by word": "parola intera",
  regexp: "regex",
  replace: "sostituisci",
  "replace all": "sostituisci tutti",
  close: "chiudi",
  "current match": "corrispondenza corrente",
  "replaced $ matches": "sostituite $ corrispondenze",
  "replaced match on line $": "sostituita la corrispondenza alla riga $",
  "on line": "alla riga",
};

function phrasesExt(): Extension {
  return lang() === "it" ? EditorState.phrases.of(SEARCH_PHRASES_IT) : [];
}

const setErrorRange = StateEffect.define<{ from: number; to: number } | null>();

// ------------------------------------------------------- current statement

/// What an execution covers: "current" = the selection or the statement
/// under the cursor, "selection" = the selection or everything, "all" =
/// everything. ⌘↵ follows the setting, ⇧⌘↵ is always "all".
export type RunMode = SettingValues["editor.run_shortcut"];
export type Range = { from: number; to: number };
/// What "Format SQL" did: statements rewritten, those left as written (line
/// where they start) and why; `needsSplitter`: nothing done, a DELIMITER
/// script on a disconnected tab cannot be split.
export type FormatOutcome = {
  formatted: number;
  skipped: { line: number; reason: "routine" | "delimiter" | "unreadable"; message?: string }[];
  needsSplitter: boolean;
};

/// MySQL routines, triggers and events with a compound body: the formatter
/// reads the `;` inside BEGIN … END as statement ends and breaks the body
/// apart. (On PostgreSQL the body is a `$$` string, which it leaves alone.)
/// Written without `DELIMITER` the splitter cuts such a routine at its `;`
/// too, so it is followed from its head to the END that closes its last
/// BEGIN; `DELIMITER` lines (in a text with no boundaries) stay as written.
const ROUTINE_HEAD = /\bCREATE\b[\s\S]*?\b(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b[\s\S]*\bBEGIN\b/i;
const DELIMITER_LINE = /^\s*DELIMITER\s/im;
/// BEGIN … END depth a piece of a routine adds: END IF, END LOOP and the
/// like close something else.
const blockDepth = (text: string) =>
  (text.match(/\bBEGIN\b/gi)?.length ?? 0) - (text.match(/\bEND\b(?!\s+(?:IF|LOOP|WHILE|REPEAT|CASE)\b)/gi)?.length ?? 0);
/// What ⌘↩ would do now: the Run button needs it to say so in its label.
export type RunContext = { hasSelection: boolean; statements: number };

/// Statement boundaries (UTF-16 offsets) computed by the Rust splitter —
/// the same one used for execution, so "the query under the cursor" is the
/// one that actually runs. After an edit the boundaries move with the text
/// (`stale`) until the recomputation arrives.
/// The query parameters (§9.5.4) come with them, found by the same lexer
/// that binds them.
export type Outline = { ranges: Range[]; params: Range[] };
const setRanges = StateEffect.define<Outline>();

const rangesField = StateField.define<Outline & { stale: boolean }>({
  create: () => ({ ranges: [], params: [], stale: true }),
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setRanges)) return { ...e.value, stale: false };
    }
    if (!tr.docChanged) return v;
    const map = (r: Range) => ({ from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) });
    return {
      ranges: v.ranges.map(map),
      // A parameter edited away disappears at once, not at the next outline.
      params: v.params.map(map).filter((r) => r.to > r.from),
      stale: true,
    };
  },
});

/// Parameters in their own color: what the dialog will ask before the run.
const paramHighlight = EditorView.decorations.compute([rangesField], (state) => {
  const { params } = state.field(rangesField);
  return Decoration.set(params.map((r) => Decoration.mark({ class: "cm-sql-param" }).range(r.from, r.to)));
});

/// The statement "under the cursor": the one containing it, or the one
/// just before if between its end and the cursor there is only whitespace
/// (cursor on the empty line after the `;`), otherwise the first one after the cursor.
function currentStatement(state: EditorState): Range | null {
  const { ranges } = state.field(rangesField);
  if (ranges.length === 0) return null;
  const head = state.selection.main.head;
  let before: Range | null = null;
  for (const r of ranges) {
    if (head >= r.from && head <= r.to) return r;
    if (r.to < head) before = r;
  }
  if (before && /^[\s;]*$/.test(state.doc.sliceString(before.to, head))) return before;
  return ranges.find((r) => r.from > head) ?? before;
}

/// Light background on the lines of the current statement — only when the
/// text has more than one: with a single query it would be noise.
const currentStatementHighlight = EditorView.decorations.compute([rangesField, "selection"], (state) => {
  const { ranges } = state.field(rangesField);
  if (ranges.length < 2 || !state.selection.main.empty) return Decoration.none;
  const cur = currentStatement(state);
  if (!cur) return Decoration.none;
  const decos = [];
  const first = state.doc.lineAt(cur.from).number;
  const last = state.doc.lineAt(cur.to).number;
  for (let n = first; n <= last; n++) {
    decos.push(Decoration.line({ class: "cm-stmt-current" }).range(state.doc.line(n).from));
  }
  return Decoration.set(decos);
});

/// ▶ in the margin on the first line of every statement: a click runs that
/// one, whatever the selection and the Run setting. The current statement's
/// stands out. Statements that start on the same line share the first's.
class RunMarker extends GutterMarker {
  constructor(readonly current: boolean) {
    super();
  }
  eq(other: RunMarker) {
    return other.current === this.current;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = this.current ? "cm-run-marker current" : "cm-run-marker";
    el.textContent = "▶";
    el.title = t("Run this statement");
    return el;
  }
}

function runGutter(onRunAt: (at: number) => void): Extension {
  return gutter({
    class: "cm-run-gutter",
    markers: (view) => {
      const { state } = view;
      const { ranges } = state.field(rangesField);
      const cur = state.selection.main.empty ? currentStatement(state) : null;
      const out = [];
      let lastLine = -1;
      for (const r of ranges) {
        const line = state.doc.lineAt(r.from);
        if (line.number === lastLine) continue;
        lastLine = line.number;
        out.push(new RunMarker(r === cur).range(line.from));
      }
      return RangeSet.of(out);
    },
    initialSpacer: () => new RunMarker(false),
    domEventHandlers: {
      mousedown(view, line) {
        const r = view.state.field(rangesField).ranges.find((x) => x.from >= line.from && x.from <= line.to);
        if (!r) return false;
        onRunAt(r.from);
        return true;
      },
    },
  });
}

/// Unknown tables and columns (§9.5.6), wavy-underlined in the statements
/// on screen. Redone when the outline arrives (not at every key: a name
/// half typed is not an error yet), on scroll and on a new catalog; between
/// them the marks move with the text.
const MAX_JUDGED_STATEMENT = 100_000;

const unknownNamesPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none;
    version = -1;
    enabled = false;
    constructor(view: EditorView) {
      this.decorations = this.compute(view);
    }
    update(u: ViewUpdate) {
      const enabled = setting("editor.unknown_names");
      const outlined = u.transactions.some((tr) => tr.effects.some((e) => e.is(setRanges)));
      const stale = u.state.field(rangesField).stale;
      const parsed = !u.docChanged && syntaxTree(u.state) !== syntaxTree(u.startState);
      if (outlined || enabled !== this.enabled || this.version !== catalogVersion || (!stale && (u.viewportChanged || parsed))) {
        this.decorations = this.compute(u.view);
      } else if (u.docChanged) {
        // A mark the edit touched goes: the name is being rewritten.
        const touched: Range[] = [];
        u.changes.iterChangedRanges((from, to) => touched.push({ from, to }));
        this.decorations = this.decorations
          .map(u.changes)
          .update({ filter: (from, to) => !touched.some((r) => r.from <= to && r.to >= from) });
      }
    }
    compute(view: EditorView): DecorationSet {
      this.version = catalogVersion;
      this.enabled = setting("editor.unknown_names");
      const { state } = view;
      const { ranges, stale } = state.field(rangesField);
      if (!this.enabled || !catalogNs || stale) return Decoration.none;
      const facts: NameFacts = {
        catalog: catalogNs,
        cover: catalogCover,
        defaultSchema: langDefaultSchema ?? null,
        syntax: nameSyntax,
      };
      const marks = [];
      for (const r of ranges) {
        if (r.to - r.from > MAX_JUDGED_STATEMENT) continue;
        if (!view.visibleRanges.some((v) => v.from <= r.to && v.to >= r.from)) continue;
        for (const u of unknownNames(state, r.from, r.to, facts)) {
          const title = u.kind === "table" ? t("Unknown table: not in the schema cache") : t("{table} has no such column in the schema cache", { table: u.table ?? "" });
          marks.push(Decoration.mark({ class: "cm-unknown-name", attributes: { title } }).range(u.from, u.to));
        }
      }
      return Decoration.set(marks, true);
    }
  },
  { decorations: (v) => v.decorations }
);

/// UTF-16 offset → code point (the backend counts in characters).
function utf16ToCodePoint(text: string, u16: number): number {
  return Array.from(text.slice(0, u16)).length;
}

const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setErrorRange)) {
        deco = e.value
          ? Decoration.set([
              Decoration.mark({ class: "cm-sql-error" }).range(e.value.from, e.value.to),
            ])
          : Decoration.none;
      }
    }
    // Any change to the text turns the highlight off: the position is no
    // longer reliable.
    if (tr.docChanged) deco = Decoration.none;
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/// PG reports the position in **characters** (code points); CodeMirror
/// indexes in UTF-16. Converting is mandatory or the highlight slides on
/// non-ASCII text (§6.1 — *the* classic bug of this feature).
function codePointToUtf16(text: string, cpIndex: number): number {
  let cp = 0;
  let u16 = 0;
  for (const ch of text) {
    if (cp >= cpIndex) break;
    cp += 1;
    u16 += ch.length;
  }
  return u16;
}

/// Schema for autocomplete, at module level: applies to every tab of the
/// session (a single connection at M2) and to states created later.
let schemaNs: SQLNamespace | undefined;

/// Dialect context (§2.1): keyword/quoting of the connected engine and the
/// schema in which unqualified names are resolved. On PG it is "public"; on
/// MySQL it is the sticky's current database (the toolbar select), which can
/// change with a USE — without this, autocomplete only offers keywords (the
/// tables live under `<database>`, not under "public").
let langDialect = PostgreSQL;
let langDefaultSchema: string | undefined = "public";
let formatLang: SqlSyntax["formatter"] = "postgresql";
let nameSyntax: SqlSyntax = sqlSyntax("postgres");
/// How much of the server the catalog covers (unknownNames.ts); bumped
/// with every change of catalog or dialect, so the marks are redone.
let catalogCover: CatalogCover = { schemas: new Set(), whole: false };
let catalogVersion = 0;

function langExt(): Extension {
  // lang-sql's parts, not `sql()`: its keyword source stays quiet only right
  // after the dot, so `s.lat` ranked LATERAL and COLLATE above the columns
  // of `s`. After `qualifier.` only names of that qualifier make sense.
  const language = langDialect.language;
  const keywords = keywordCompletionSource(langDialect);
  // The "bare" columns (see columnSource) and the functions join lang-sql's
  // tables and keywords in one ranked list (completionRank.ts).
  return [
    new LanguageSupport(language),
    language.data.of({
      autocomplete: rankedSource([
        schemaCompletionSource({ dialect: langDialect, schema: schemaNs, defaultSchema: langDefaultSchema }),
        (context: CompletionContext) => (qualifierAt(context.state, context.pos) === null ? keywords(context) : null),
        columnSource,
        tablesSource,
        functionSource(() => nameSyntax),
      ]),
    }),
  ];
}

// ------------------------------------------------- tables loaded on demand
// The whole-server catalog stops at a cap (§10): the databases past it are
// known by name only. When the text points into one (`db.`, `FROM db.t`)
// the Studio loads its tables, and the popup is asked again.

let wantSchema: ((schema: string) => void) | null = null;
/// The last schema asked for: when its tables arrive, `setSchema` asks the
/// popup again.
let wantedLast: string | null = null;

/// A schema the catalog does not hold whole: ask for its tables.
function wantTables(schema: string): void {
  if (!catalogNs || !wantSchema) return;
  const key = findKey(catalogNs, schema);
  if (key === undefined || catalogCover.schemas.has(key)) return;
  wantedLast = key;
  wantSchema(key);
}

/// The qualifier of `db.` or `db.ta` before the cursor.
function qualifierAt(state: EditorState, pos: number): string | null {
  const before = state.sliceDoc(Math.max(0, pos - 200), pos);
  const m = /(`[^`]+`|"[^"]+"|[\w$]+)\s*\.\s*[`"]?[\w$]*$/.exec(before);
  return m ? unquote(m[1]) : null;
}

/// No options of its own: it only asks for the tables of the qualifier
/// (lang-sql offers them once they are there).
function tablesSource(context: CompletionContext): CompletionResult | null {
  const q = qualifierAt(context.state, context.pos);
  if (q !== null) wantTables(q);
  return null;
}

// ------------------------------------------------- columns from FROM tables
// lang-sql offers columns only after "table." — never bare. Moreover a
// backtick just opened swallows the rest of the line (unclosed token): the
// parser no longer even sees the FROM. This source adds the columns of the
// tables named in the statement (FROM/JOIN/UPDATE/INTO), even inside
// quotes — and precisely because the open quote breaks the tree, the
// references are extracted from the statement TEXT, not from the nodes.

/// Raw catalog schema → table → columns (the same shape Studio passes
/// to setSchema).
let catalogNs: Record<string, Record<string, readonly string[]>> | undefined;

/// `FROM x`, `JOIN x`, `UPDATE x`, `INTO x`, with `x` = name, `sch.name`,
/// quoted or not, and its alias. `start`/`end` = range of the reference in
/// the text, alias included; `head` = the keyword before it, lower case.
type TableRef = { parts: string[]; alias?: string; start: number; end: number; head: string };

/// Words that follow a table without being its alias.
const NOT_ALIAS = new Set(
  "where join inner left right full outer cross natural straight_join on using set group order having limit window union except intersect for lock into values select partition use force ignore as returning".split(" ")
);
const REF_ALIAS = /\s+(?:as\s+)?(`[^`]+`|"[^"]+"|[\w$]+)/iy;

const REF_HEAD = /\b(from|join|update|into)\s+/gi;
const REF_PART = /(`[^`]+`|"[^"]+"|[\w$]+)/y;

function unquote(s: string): string {
  return /^[`"]/.test(s) ? s.slice(1, /[`"]$/.test(s) ? -1 : undefined) : s;
}

/// A table reference starting at `at` (after the keyword or a comma):
/// part, optional `.part`. `null` if there is no name there.
function readRef(text: string, at: number, head: string): TableRef | null {
  REF_PART.lastIndex = at;
  const first = REF_PART.exec(text);
  if (!first) return null;
  const parts = [unquote(first[1])];
  let end = REF_PART.lastIndex;
  const dot = /\s*\.\s*/y;
  dot.lastIndex = end;
  if (dot.exec(text)) {
    REF_PART.lastIndex = dot.lastIndex;
    const second = REF_PART.exec(text);
    if (second) {
      parts.push(unquote(second[1]));
      end = REF_PART.lastIndex;
    }
  }
  REF_ALIAS.lastIndex = end;
  const alias = REF_ALIAS.exec(text);
  if (alias && !NOT_ALIAS.has(alias[1].toLowerCase())) {
    return { parts, alias: unquote(alias[1]), start: at, end: REF_ALIAS.lastIndex, head };
  }
  return { parts, start: at, end, head };
}

function collectRefs(text: string): TableRef[] {
  const out: TableRef[] = [];
  REF_HEAD.lastIndex = 0;
  for (let m = REF_HEAD.exec(text); m; m = REF_HEAD.exec(text)) {
    const head = m[1].toLowerCase();
    let ref = readRef(text, m.index + m[0].length, head);
    while (ref) {
      out.push(ref);
      // `FROM a, b`: after a reference, the comma introduces another one.
      const comma = /\s*,\s*/y;
      comma.lastIndex = ref.end;
      ref = comma.exec(text) ? readRef(text, comma.lastIndex, head) : null;
    }
  }
  return out;
}

/// Columns of a reference in the catalog. Unqualified: first the current
/// database, then (single match) the others. Case-insensitive names like
/// MySQL on macOS and typical catalogs.
function refColumns(ref: TableRef): readonly string[] {
  if (!catalogNs) return [];
  const lookup = (schema: string, table: string): readonly string[] => {
    const tables = pickKey(catalogNs!, schema);
    return tables ? (pickKey(tables, table) ?? []) : [];
  };
  if (ref.parts.length >= 2) return lookup(ref.parts[0], ref.parts[1]);
  const table = ref.parts[0];
  if (langDefaultSchema) {
    const cols = lookup(langDefaultSchema, table);
    if (cols.length) return cols;
  }
  // Without a current database (or a same-named table in several databases)
  // the resolution is ambiguous: the union of the columns beats silence — an
  // extra suggestion is ignored, a missing one is typed by hand.
  const hits = Object.keys(catalogNs).filter((s) => pickKey(catalogNs![s], table));
  const out = new Set<string>();
  for (const s of hits) for (const c of lookup(s, table)) out.add(c);
  return [...out];
}

function pickKey<T>(obj: Record<string, T>, key: string): T | undefined {
  const hit = findKey(obj, key);
  return hit !== undefined ? obj[hit] : undefined;
}

// ------------------------------------------------- table names as links
// ⌘-click (Ctrl-click on Windows and Linux) on a table name opens its table
// tab; with the key held, the name under the mouse is
// underlined first. Only the catalog already loaded is read (§10): a name
// it does not know is not a link.

/// A name as written, with its qualifiers: `sch.tbl` clicked on `tbl` gives
/// both parts and its range, clicked on `sch` only `sch`.
const NAME_CHAIN = /(?:`[^`\n]+`|"[^"\n]+"|[\p{L}_$][\p{L}\p{N}_$]*)(?:\s*\.\s*(?:`[^`\n]+`|"[^"\n]+"|[\p{L}_$][\p{L}\p{N}_$]*))*/gu;
const NAME_PART = /`[^`\n]+`|"[^"\n]+"|[\p{L}_$][\p{L}\p{N}_$]*/gu;

function nameAt(state: EditorState, pos: number): { parts: string[]; from: number; to: number } | null {
  const node = syntaxTree(state).resolveInner(pos, 1);
  if (/String|Comment/.test(node.name)) return null;
  const line = state.doc.lineAt(pos);
  const at = pos - line.from;
  NAME_CHAIN.lastIndex = 0;
  for (let m = NAME_CHAIN.exec(line.text); m; m = NAME_CHAIN.exec(line.text)) {
    if (m.index > at) break;
    if (m.index + m[0].length < at) continue;
    const parts: string[] = [];
    NAME_PART.lastIndex = 0;
    for (let p = NAME_PART.exec(m[0]); p; p = NAME_PART.exec(m[0])) {
      const from = m.index + p.index;
      parts.push(unquote(p[0]));
      if (at <= from + p[0].length) {
        return at < from ? null : { parts, from: line.from + from, to: line.from + from + p[0].length };
      }
    }
  }
  return null;
}

/// Schema and table of the catalog a name points at. Unqualified: the
/// current database (MySQL) or "public" (PostgreSQL) first, then a table of
/// that name in a single schema.
function resolveTable(parts: string[]): { schema: string; table: string } | null {
  if (!catalogNs || parts.length === 0 || parts.length > 2) return null;
  const inSchema = (schema: string, table: string) => {
    const sch = findKey(catalogNs!, schema);
    const tbl = sch !== undefined ? findKey(catalogNs![sch], table) : undefined;
    return sch !== undefined && tbl !== undefined ? { schema: sch, table: tbl } : null;
  };
  if (parts.length === 2) return inSchema(parts[0], parts[1]);
  const def = langDefaultSchema ? inSchema(langDefaultSchema, parts[0]) : null;
  if (def) return def;
  const hits = Object.keys(catalogNs).flatMap((sch) => inSchema(sch, parts[0]) ?? []);
  return hits.length === 1 ? hits[0] : null;
}

const isLinkKey = (e: MouseEvent | KeyboardEvent) => (isMac ? e.metaKey : e.ctrlKey);

const setTableLink = StateEffect.define<Range | null>();

const tableLinkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setTableLink)) {
        return e.value ? Decoration.set([Decoration.mark({ class: "cm-table-link" }).range(e.value.from, e.value.to)]) : Decoration.none;
      }
    }
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/// Follows the mouse and the link key, and opens the table on click.
function tableLinks(open: (schema: string, table: string) => void): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      x = 0;
      y = 0;
      shown: Range | null = null;
      constructor(readonly view: EditorView) {
        window.addEventListener("keydown", this.onKey);
        window.addEventListener("keyup", this.onKey);
        window.addEventListener("blur", this.clear);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) this.shown = null;
      }
      destroy() {
        window.removeEventListener("keydown", this.onKey);
        window.removeEventListener("keyup", this.onKey);
        window.removeEventListener("blur", this.clear);
      }
      onKey = (e: KeyboardEvent) => this.refresh(isLinkKey(e));
      clear = () => this.refresh(false);
      move(e: MouseEvent) {
        this.x = e.clientX;
        this.y = e.clientY;
        this.refresh(isLinkKey(e));
      }
      /// The table under the mouse, if the link key is held.
      target(): { range: Range; schema: string; table: string } | null {
        const pos = this.view.posAtCoords({ x: this.x, y: this.y });
        if (pos === null) return null;
        const name = nameAt(this.view.state, pos);
        const hit = name && resolveTable(name.parts);
        return hit ? { range: { from: name.from, to: name.to }, ...hit } : null;
      }
      refresh(held: boolean) {
        const range = held ? (this.target()?.range ?? null) : null;
        if (range?.from === this.shown?.from && range?.to === this.shown?.to) return;
        this.shown = range;
        this.view.dispatch({ effects: setTableLink.of(range) });
      }
    },
    {
      eventHandlers: {
        mousemove(e) {
          this.move(e);
        },
        mouseleave() {
          this.refresh(false);
        },
        mousedown(e) {
          if (!isLinkKey(e) || e.button !== 0) return false;
          this.x = e.clientX;
          this.y = e.clientY;
          const hit = this.target();
          if (!hit) return false;
          e.preventDefault();
          this.refresh(false);
          open(hit.schema, hit.table);
          return true;
        },
      },
    }
  );
  return [tableLinkField, plugin];
}

function columnSource(context: CompletionContext): CompletionResult | null {
  if (!catalogNs) return null;
  const { state, pos } = context;
  const node = syntaxTree(state).resolveInner(pos, -1);
  if (node.name === "String" || node.name === "LineComment" || node.name === "BlockComment") {
    return null;
  }
  const quoted = node.name === "QuotedIdentifier";
  const ident = quoted || node.name === "Identifier" || node.name === "Keyword";
  if (!ident && !context.explicit) return null;
  const from = ident ? node.from : pos;
  // After "table." qualified columns are lang-sql's job, except in an open
  // quote (`` s.`la ``): it swallows the rest of the text, FROM included,
  // and lang-sql no longer sees the alias.
  const qualifier = /\.\s*$/.test(state.sliceDoc(Math.max(0, from - 30), from)) ? qualifierAt(state, pos) : null;
  if (qualifier !== null && !quoted) return null;
  // Current statement from the tree; with a broken parse (open quote) the
  // Statement node is there anyway, to be safe degrade to the whole document.
  const stmt = statementOf(node);
  const stmtFrom = stmt?.from ?? 0;
  const text = state.sliceDoc(stmtFrom, stmt?.to ?? state.doc.length);
  const refs = collectRefs(text);
  for (const r of refs) if (r.parts.length >= 2) wantTables(r.parts[0]);
  // The name AFTER the FROM is a table: columns have no place there.
  if (refs.some((r) => stmtFrom + r.start <= from && from <= stmtFrom + r.end)) return null;
  const named = (r: TableRef) => (r.alias ?? r.parts[r.parts.length - 1]).toLowerCase() === qualifier!.toLowerCase();
  const cols = new Set<string>();
  for (const r of qualifier === null ? refs : refs.filter(named)) for (const c of refColumns(r)) cols.add(c);
  if (cols.size === 0) return null;
  // boost: the statement's columns above tables and keywords.
  const options = [...cols].map((label) => ({
    label: quoted ? state.sliceDoc(node.from, node.from + 1) + label + state.sliceDoc(node.from, node.from + 1) : label,
    type: "property",
    boost: 2,
  }));
  if (quoted) {
    const close = state.sliceDoc(node.from, node.from + 1);
    const quoteAfter = state.sliceDoc(pos, pos + 1) === close;
    return {
      from: node.from,
      to: quoteAfter ? pos + 1 : undefined,
      options,
      validFor: /^[`'"[]?[\w$]*[`'"\]]?$/,
    };
  }
  return { from, options, validFor: /^[\w$]*$/ };
}

// ------------------------------------------------- alias of a picked table
// A table picked from the suggestions after FROM or JOIN gets an alias
// (tableAlias.ts), in the same transaction: one undo removes both. Not after
// UPDATE or INTO, nor in a DELETE (older MySQL versions reject one, and a
// multi-table DELETE must name its targets by alias) or a statement whose
// FROM names no table (`SHOW COLUMNS FROM t`).

/// The shared prefix of each schema's tables, redone with the catalog.
const prefixes = new Map<string, string | null>();
let prefixesVersion = -1;

function schemaPrefix(schema: string): string | null {
  if (prefixesVersion !== catalogVersion) {
    prefixes.clear();
    prefixesVersion = catalogVersion;
  }
  let prefix = prefixes.get(schema);
  if (prefix === undefined) {
    prefix = sharedPrefix(Object.keys(catalogNs?.[schema] ?? {}));
    prefixes.set(schema, prefix);
  }
  return prefix;
}

function isAliasKeyword(word: string): boolean {
  return NOT_ALIAS.has(word) || ` ${langDialect.spec.keywords ?? ""} `.includes(` ${word} `);
}

/// Registered after `completionSpace` (CodeMirror runs the filters last to
/// first): the alias goes in first, then the soft space after it.
const tableAlias = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(pickedCompletion)?.type !== "type" || !catalogNs) return tr;
  if (!setting("editor.table_alias")) return tr;
  const sel = tr.newSelection.main;
  if (!sel.empty) return tr;
  // The statement around the pick, from the tree before it, mapped.
  const stmt = statementOf(syntaxTree(tr.startState).resolveInner(tr.startState.selection.main.head, -1));
  const first = stmt?.firstChild;
  const verb = first?.name === "Keyword" ? tr.startState.sliceDoc(first.from, first.to).toUpperCase() : "";
  if (verb === "DELETE" || SKIP_HEADS.has(verb)) return tr;
  const from = stmt ? tr.changes.mapPos(stmt.from, -1) : 0;
  const to = stmt ? tr.changes.mapPos(stmt.to, 1) : tr.newDoc.length;
  const text = tr.newDoc.sliceString(from, to);
  const ref = collectRefs(text).find((r) => from + r.end === sel.head);
  if (!ref || ref.alias || (ref.head !== "from" && ref.head !== "join")) return tr;
  // `FROM db` before its `.`: a database, not a table.
  if (ref.parts.length === 1 && findKey(catalogNs, ref.parts[0]) !== undefined) return tr;
  const hit = resolveTable(ref.parts);
  if (!hit) return tr;
  // Every word of the statement counts as taken: the aliases of subqueries
  // and CTEs are not in `collectRefs`. A needless number costs less than a
  // duplicate alias, which the server rejects.
  const taken = new Set(Array.from(text.matchAll(/[\p{L}\p{N}_$]+/gu), (m) => m[0].toLowerCase()));
  const alias = aliasFor(hit.table, schemaPrefix(hit.schema), taken, isAliasKeyword);
  return [tr, { changes: { from: sel.head, insert: ` ${alias}` }, selection: { anchor: sel.head + alias.length + 1 }, sequential: true }];
});

/// Keywords (and type names) in upper case as they are typed, when a
/// space or a bracket closes the word. The syntax tree says what the word
/// is: a `Keyword` inside a string, a comment or a quoted name is not one.
const uppercaseKeywords = EditorView.inputHandler.of((view, from, to, text) => {
  if (from !== to || !/^[\s(),;]$/.test(text)) return false;
  // The parse runs in idle time and may lag behind fast typing: a few ms
  // bring it up to the word just closed.
  const tree = ensureSyntaxTree(view.state, from, 20);
  if (!tree) return false;
  const node = tree.resolveInner(from, -1);
  if ((node.name !== "Keyword" && node.name !== "Type") || node.to !== from) return false;
  const word = view.state.doc.sliceString(node.from, node.to);
  const upper = word.toUpperCase();
  if (upper === word) return false;
  view.dispatch({
    changes: [
      { from: node.from, to: node.to, insert: upper },
      { from, insert: text },
    ],
    selection: { anchor: from + text.length },
    userEvent: "input.type",
    scrollIntoView: true,
  });
  return true;
});

/// The Editor settings (§16) as extensions: completion, indent, wrap and
/// keyword case. Rebuilt on a change of the section.
function editorSettingsExt(): Extension {
  const e = useSettings.getState().settings.editor;
  return [
    autocompletion({
      defaultKeymap: false,
      activateOnTyping: e.autocomplete,
      activateOnTypingDelay: e.autocomplete_delay_ms,
    }),
    EditorState.tabSize.of(e.tab_size),
    indentUnit.of(" ".repeat(e.tab_size)),
    e.line_wrap ? EditorView.lineWrapping : [],
    e.uppercase_keywords ? uppercaseKeywords : [],
  ];
}

const editorSection = (s: Settings) => JSON.stringify(s.editor);
const shortcutsSection = (s: Settings) => JSON.stringify(s.shortcuts);

/// The editor actions of the registry (keymap.ts) as a CodeMirror keymap:
/// Run follows the setting at the moment of the key, Run all is always
/// "all". Highest precedence: a shortcut the user chose beats the built-in
/// bindings. Rebuilt when the bindings change.
function actionKeymap(onRun: (mode: RunMode) => void, onFormat: () => void): Extension {
  const commands: Partial<Record<ActionId, Command>> = {
    run: () => (onRun(setting("editor.run_shortcut")), true),
    "editor.format": () => (onFormat(), true),
    "run.all": () => (onRun("all"), true),
    "editor.complete": startCompletion,
    "editor.search": openSearchPanel,
    "editor.toggle_comment": toggleComment,
  };
  const out: KeyBinding[] = [];
  for (const [id, run] of Object.entries(commands) as [ActionId, Command][]) {
    for (const key of bindings().get(id) ?? []) out.push({ key, run });
  }
  return Prec.highest(keymap.of(out));
}

/// The keys the registry owns, taken out of CodeMirror's fixed keymaps so a
/// remapping leaves nothing behind.
const REGISTRY_KEYS = new Set(["Mod-f", "Mod-/"]);
const fixedKeymap = (...maps: readonly (readonly KeyBinding[])[]) => maps.flat().filter((b) => !b.key || !REGISTRY_KEYS.has(b.key));

/// Font and text size of the editor from the settings.
function appearanceExt(): Extension {
  const s = useSettings.getState().settings;
  return EditorView.theme({
    "&": { fontSize: `${s.appearance.editor_font_size}px` },
    ".cm-scroller": { fontFamily: editorFont(s) },
  });
}

const editorTheme = EditorView.theme({
  "&": { height: "100%" },
  // The default caret is black: in dark mode it disappears (black on black).
  ".cm-content": { caretColor: "var(--cell-fg)" },
  // Line-number gutter: CodeMirror's default is a fixed light gray,
  // a white strip in the dark theme.
  ".cm-gutters": {
    backgroundColor: "var(--cell-header-bg)",
    color: "var(--cell-muted-fg)",
    borderRight: "1px solid var(--cell-border)",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--state-alt)", color: "var(--cell-fg)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in oklab, var(--state-alt) 55%, transparent)" },
  ".cm-cursor": { borderLeftColor: "var(--cell-fg)" },
  ".cm-run-gutter .cm-gutterElement": {
    width: "16px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  ".cm-run-marker": { fontSize: "9px", color: "var(--cell-muted-fg)", opacity: "0.55", cursor: "pointer" },
  ".cm-run-marker.current": { color: "var(--cell-selection-border)", opacity: "1" },
  ".cm-run-marker:hover": { color: "var(--cell-selection-border)", opacity: "1" },
  ".cm-unknown-name": { textDecoration: "underline wavy var(--chrome-warn)", textDecorationSkipInk: "none", textUnderlineOffset: "2px" },
  ".cm-table-link": { textDecoration: "underline", cursor: "pointer", color: "var(--cell-selection-border)" },
  ".cm-sql-param": {
    color: "var(--syn-quoted)",
    fontWeight: "600",
    backgroundColor: "color-mix(in oklab, var(--syn-quoted) 12%, transparent)",
    borderRadius: "3px",
  },
  ".cm-stmt-current": { backgroundColor: "color-mix(in oklab, var(--state-selection) 40%, transparent)" },
  ".cm-sql-error": {
    textDecoration: "underline wavy var(--cell-prod, #a02a83)",
    textDecorationColor: "oklch(55% 0.2 25)",
    backgroundColor: "var(--state-error)",
  },
  // Autocomplete tooltip: CodeMirror's defaults are light and in
  // dark mode the text (light --cell-fg) ended up light on white.
  ".cm-tooltip": {
    backgroundColor: "var(--cell-panel-bg)",
    color: "var(--cell-fg)",
    border: "1px solid var(--cell-border)",
    borderRadius: "6px",
    overflow: "hidden",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    color: "var(--cell-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--state-selection)",
    color: "var(--cell-fg)",
  },
  ".cm-completionIcon": {
    color: "var(--cell-muted-fg)",
  },
  // Search panel: CodeMirror's defaults are fixed light colors.
  ".cm-panels": {
    backgroundColor: "var(--cell-header-bg)",
    color: "var(--cell-fg)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--cell-border)" },
  ".cm-panel.cm-search": { padding: "6px 8px", fontSize: "var(--text-md)" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": {
    font: "inherit",
    fontSize: "var(--text-md)",
    color: "var(--cell-fg)",
    backgroundColor: "var(--cell-panel-bg)",
    border: "1px solid var(--cell-border)",
    borderRadius: "4px",
    padding: "2px 6px",
    margin: "0 4px 0 0",
  },
  ".cm-panel.cm-search button": { backgroundImage: "none", cursor: "pointer" },
  ".cm-panel.cm-search button:hover": { backgroundColor: "var(--state-alt)" },
  ".cm-panel.cm-search label": { fontSize: "var(--text-sm)", color: "var(--cell-muted-fg)", marginRight: "6px" },
  ".cm-panel.cm-search [name=close]": {
    color: "var(--cell-muted-fg)",
    border: "none",
    backgroundColor: "transparent",
    fontSize: "var(--text-xl)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklab, var(--state-modified) 70%, transparent)",
    outline: "1px solid color-mix(in oklab, var(--state-modified) 90%, var(--cell-fg))",
  },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--state-modified)" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in oklab, var(--state-selection) 70%, transparent)" },
});

/// An editor of its own for one text (the code of a stored program): the
/// look and the keys of the SQL tabs, without running, autosave and
/// completion. `from`: the text, or a state whose text, cursor and undo go
/// on. `onChange`: null = read-only.
export function codeEditorState(
  from: string | EditorState,
  dialect: string,
  onChange: ((state: EditorState) => void) | null
): EditorState {
  const of = (id: ActionId, run: Command) => (bindings().get(id) ?? []).map((key) => ({ key, run }));
  const keys: KeyBinding[] = [
    ...of("editor.search", openSearchPanel),
    ...of("editor.toggle_comment", toggleComment),
    { key: "Tab", run: insertIndent, shift: indentLess },
    ...fixedKeymap(defaultKeymap, historyKeymap, searchKeymap),
  ];
  const config = {
    extensions: [
      lineNumbers(),
      new LanguageSupport(sqlSyntax(dialect).lang.language),
      syntaxHighlighting(sqlHighlight),
      Prec.highest(functionCallPlugin),
      search({ top: true }),
      highlightSelectionMatches(),
      phrasesExt(),
      appearanceExt(),
      history(),
      editorSettingsExt(),
      keymap.of(keys),
      EditorState.readOnly.of(onChange === null),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onChange?.(u.state);
      }),
      editorTheme,
    ],
  };
  return typeof from === "string"
    ? EditorState.create({ ...config, doc: from })
    : EditorState.fromJSON(from.toJSON({ history: historyField }), config, { history: historyField });
}

export class SqlEditor {
  view: EditorView;
  private themeCompartment = new Compartment();
  private langCompartment = new Compartment();
  /// Search-panel texts in the UI language (§16): reconfigured on a
  /// language change, and on a tab switch (per-state, like the schema).
  private phrasesCompartment = new Compartment();
  /// Font and text size from the settings (§16), applied at once.
  private appearanceCompartment = new Compartment();
  /// The Editor section of the settings (§16): completion, indent, wrap,
  /// keyword case.
  private editorSettingsCompartment = new Compartment();
  /// The shortcuts of the editor actions (keymap.ts), from the registry.
  private keymapCompartment = new Compartment();
  private onRun: (mode: RunMode) => void = () => {};

  /// Who computes the statement boundaries and the parameters (the Studio,
  /// via IPC on the tab's connection); null = not available (disconnected tab).
  outline: ((sql: string) => Promise<Outline | null>) | null = null;
  private splitTimer: number | undefined;
  /// Notification (only on changes) of selection and statement count.
  onContext: ((ctx: RunContext) => void) | null = null;
  /// ⌘-click on a table name: the Studio opens its table tab.
  onOpenTable: ((schema: string, table: string) => void) | null = null;
  /// "Format SQL" from the editor's shortcut: the Studio runs `format` and
  /// says what was left as written.
  onFormat: (() => void) | null = null;
  /// A database known by name only is used in the text: the Studio loads
  /// its tables for the autocomplete (then `setSchema` again).
  set onWantSchema(f: ((schema: string) => void) | null) {
    wantSchema = f;
  }
  private lastContext: RunContext = { hasSelection: false, statements: 0 };

  constructor(parent: HTMLElement, onRun: (mode: RunMode) => void, initialDoc = "", onDocChanged?: () => void) {
    this.view = new EditorView({
      parent,
      state: this.newState(initialDoc, onRun, onDocChanged),
    });
    useSettings.subscribe((s, prev) => {
      if (s.settings.appearance.language !== prev.settings.appearance.language) this.applyPhrases();
      if (
        s.settings.appearance.editor_font !== prev.settings.appearance.editor_font ||
        s.settings.appearance.editor_font_size !== prev.settings.appearance.editor_font_size
      ) {
        this.view.dispatch({ effects: this.appearanceCompartment.reconfigure(appearanceExt()) });
      }
      if (editorSection(s.settings) !== editorSection(prev.settings)) {
        this.view.dispatch({ effects: this.editorSettingsCompartment.reconfigure(editorSettingsExt()) });
        // The parameter syntax may have changed.
        this.scheduleSplit(0);
      }
      if (shortcutsSection(s.settings) !== shortcutsSection(prev.settings)) this.applyKeymap();
    });
  }

  /// New state for a tab: same extensions as the view (the `Compartment`s
  /// are per-state: after a `setState` the current schema must be reapplied).
  newState(doc: string, onRun: (mode: RunMode) => void, onDocChanged?: () => void): EditorState {
    this.onRun = onRun;
    return EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        runGutter((at) => this.runAt(at)),
        history(),
        // Autosave (§9.4): the notification fires on every change, the
        // debounce is in the caller — the editor knows nothing of persistence.
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            onDocChanged?.();
            this.scheduleSplit();
          }
          this.emitContext();
        }),
        rangesField,
        currentStatementHighlight,
        paramHighlight,
        tableLinks((schema, table) => this.onOpenTable?.(schema, table)),
        unknownNamesPlugin,
        this.langCompartment.of(langExt()),
        syntaxHighlighting(sqlHighlight),
        // Above the highlighter (itself `Prec.high`): the call's span goes
        // inside the keyword's, so `COUNT(` takes the call's color.
        Prec.highest(functionCallPlugin),
        // Cmd+F: search (and replace) panel above the editor; the other
        // occurrences of the selected text highlight themselves.
        search({ top: true }),
        highlightSelectionMatches(),
        this.phrasesCompartment.of(phrasesExt()),
        this.appearanceCompartment.of(appearanceExt()),
        // Completion keymap without the mac shortcuts `Alt-\`` and `Alt-i`:
        // on non-US layouts `Alt-\`` IS how you type the backtick (MySQL
        // quoting) and CodeMirror would eat it. Ctrl-Space remains — which
        // however on macOS belongs to the system by default (input source
        // switch) and never reaches the editor: the registry's "Autocomplete"
        // (Ctrl-. by default) is the alternative nobody steals.
        this.editorSettingsCompartment.of(editorSettingsExt()),
        completionSpace(),
        tableAlias,
        Prec.highest(keymap.of(completionKeymap.filter((b) => !b.mac?.startsWith("Alt-")))),
        // Run, Run all, Autocomplete, Find, Comment: from the registry.
        this.keymapCompartment.of(actionKeymap(onRun, () => this.onFormat?.())),
        errorField,
        keymap.of([{ key: "Tab", run: insertIndent, shift: indentLess }, ...fixedKeymap(defaultKeymap, historyKeymap, searchKeymap)]),
        editorTheme,
        this.themeCompartment.of([]),
      ],
    });
  }

  getState(): EditorState {
    return this.view.state;
  }

  /// Tab switch: mount the other tab's state and realign the autocomplete
  /// schema (the state may have been born before the catalog data).
  setState(state: EditorState): void {
    this.view.setState(state);
    this.applySchema();
    this.applyPhrases();
    this.applyKeymap();
    if (state.field(rangesField).stale) this.scheduleSplit(0);
    this.emitContext();
  }

  private emitContext(): void {
    const st = this.view.state;
    const ctx = { hasSelection: !st.selection.main.empty, statements: st.field(rangesField).ranges.length };
    if (ctx.hasSelection === this.lastContext.hasSelection && ctx.statements === this.lastContext.statements) return;
    this.lastContext = ctx;
    this.onContext?.(ctx);
  }

  /// Recompute the statement boundaries, debounced on typing.
  /// The result is valid only if the document has not changed meanwhile.
  private scheduleSplit(delay = 250): void {
    window.clearTimeout(this.splitTimer);
    this.splitTimer = window.setTimeout(() => void this.refreshRanges(), delay);
  }

  private async refreshRanges(): Promise<void> {
    if (!this.outline) return;
    const doc = this.view.state.doc;
    const text = doc.toString();
    let outline: Outline | null = null;
    try {
      outline = await this.outline(text);
    } catch (e) {
      console.error(e);
      return;
    }
    if (!outline || this.view.state.doc !== doc) return;
    this.view.dispatch({ effects: setRanges.of(outline) });
  }

  /// What to run (§6.5): everything, the selection if any, otherwise the
  /// statement under the cursor. `offset` is in code points (like the
  /// backend's error offsets, which are then added to it).
  async sqlToRun(mode: RunMode): Promise<{ sql: string; offset: number } | null> {
    const state = this.view.state;
    const text = state.doc.toString();
    if (mode === "all") return { sql: text, offset: 0 };
    const sel = state.selection.main;
    if (!sel.empty) {
      return { sql: state.doc.sliceString(sel.from, sel.to), offset: utf16ToCodePoint(text, sel.from) };
    }
    if (mode === "selection") return { sql: text, offset: 0 };
    if (state.field(rangesField).stale) {
      window.clearTimeout(this.splitTimer);
      await this.refreshRanges();
    }
    // Boundaries not available (disconnected tab, silent backend): everything,
    // as before — better to run than to do nothing without saying so.
    if (this.view.state.doc !== state.doc) return null;
    if (this.view.state.field(rangesField).stale) return { sql: text, offset: 0 };
    const cur = currentStatement(this.view.state);
    if (!cur) return null;
    return { sql: state.doc.sliceString(cur.from, cur.to), offset: utf16ToCodePoint(text, cur.from) };
  }

  /// New catalog data (§10): reconfigure the view's autocomplete.
  /// `undefined` = no catalog (disconnected tab, M3.5): keywords remain.
  /// The shape is the flat record schema → table → columns: it must be
  /// identical for both lang-sql (SQLNamespace) and columnSource (columns from FROM).
  /// `cover`: how much of the server it holds, for the unknown names.
  setSchema(ns: Record<string, Record<string, string[]>> | undefined, cover?: CatalogCover): void {
    schemaNs = ns;
    catalogNs = ns;
    catalogCover = cover ?? { schemas: new Set(), whole: false };
    catalogVersion++;
    this.applySchema();
    // Tables of a database loaded on demand: ask again while the popup is
    // open (columns of `FROM db.t`) or the cursor is still after `db.` (the
    // popup closed for lack of options), so they show without another key.
    const tables = wantedLast !== null ? ns?.[wantedLast] : undefined;
    if (tables && Object.keys(tables).length > 0) {
      const { state } = this.view;
      const q = qualifierAt(state, state.selection.main.head);
      const after = q !== null && q.toLowerCase() === wantedLast!.toLowerCase();
      wantedLast = null;
      // The focus in the page, not `hasFocus`: that also wants the window
      // in front, and the tables may arrive while it is not.
      const focused = document.activeElement === this.view.contentDOM;
      if (focused && (after || completionStatus(state) !== null)) startCompletion(this.view);
    }
  }

  /// Connection or current-database change: reconfigure the autocomplete's
  /// dialect and default schema.
  setDialectContext(dialect: string, currentDb: string | null): void {
    const syntax = sqlSyntax(dialect);
    langDialect = syntax.lang;
    formatLang = syntax.formatter;
    nameSyntax = syntax;
    langDefaultSchema = syntax.defaultSchema ?? currentDb ?? undefined;
    catalogVersion++;
    this.applySchema();
  }

  private applySchema(): void {
    this.view.dispatch({ effects: this.langCompartment.reconfigure(langExt()) });
  }

  private applyPhrases(): void {
    this.view.dispatch({ effects: this.phrasesCompartment.reconfigure(phrasesExt()) });
  }

  /// The shortcuts in force (keymap.ts): on a change of the Shortcuts
  /// section, and on a tab switch (the state may have been born under
  /// other bindings).
  private applyKeymap(): void {
    this.view.dispatch({ effects: this.keymapCompartment.reconfigure(actionKeymap(this.onRun, () => this.onFormat?.())) });
  }

  sql(): string {
    return this.view.state.doc.toString();
  }

  clearError(): void {
    this.view.dispatch({ effects: setErrorRange.of(null) });
  }

  /// Highlight the error. `statementCharOffset` and `positionChar` (1-based)
  /// are in characters; if the position is missing the statement's line is
  /// highlighted (degradation of §6.1).
  showError(statementCharOffset: number, positionChar: number | null): void {
    const text = this.sql();
    const startCp = statementCharOffset + (positionChar !== null ? positionChar - 1 : 0);
    const from = codePointToUtf16(text, startCp);
    let to = from;
    if (positionChar !== null) {
      // Up to the end of the word, at least one character.
      const rest = text.slice(from);
      const m = rest.match(/^[\p{L}\p{N}_."']+/u);
      to = from + Math.max(1, m ? m[0].length : 1);
    } else {
      const line = this.view.state.doc.lineAt(Math.min(from, this.view.state.doc.length));
      to = line.to;
    }
    const clamp = (n: number) => Math.min(n, this.view.state.doc.length);
    this.view.dispatch({
      effects: setErrorRange.of({ from: clamp(from), to: clamp(Math.max(to, from + 1)) }),
      selection: { anchor: clamp(from) },
      scrollIntoView: true,
    });
    this.view.focus();
  }

  focus(): void {
    this.view.focus();
  }

  /// The ▶ of a statement: the cursor goes to its start and it runs, as
  /// the statement under the cursor.
  private runAt(at: number): void {
    this.view.dispatch({ selection: { anchor: at } });
    this.view.focus();
    this.onRun("current");
  }

  /// Cmd+F from outside the editor (e.g. focus on the grid): opens the
  /// search in the SQL tab's text anyway.
  /// Formats the selection, otherwise every statement of the text one by
  /// one with the splitter's boundaries (§6.5): what lies between them
  /// (`DELIMITER` lines, comments, blank lines) stays as written, and so do
  /// the statements the formatter cannot read and the MySQL routines with a
  /// BEGIN … END body, which it would break apart. One undo step. `null` =
  /// the text changed meanwhile, nothing done.
  async format(): Promise<FormatOutcome | null> {
    const { format } = await import("sql-formatter");
    const state = this.view.state;
    const sel = state.selection.main;
    let targets: Range[];
    if (!sel.empty) targets = [{ from: sel.from, to: sel.to }];
    else {
      if (state.field(rangesField).stale) {
        window.clearTimeout(this.splitTimer);
        await this.refreshRanges();
      }
      if (this.view.state.doc !== state.doc) return null;
      const f = this.view.state.field(rangesField);
      // No boundaries (disconnected tab): the whole text as one, unless a
      // DELIMITER needs the splitter to be read right.
      if (f.stale && /^\s*DELIMITER\s/im.test(state.doc.toString())) return { formatted: 0, skipped: [], needsSplitter: true };
      targets = f.stale ? [{ from: 0, to: state.doc.length }] : f.ranges;
    }
    const e = useSettings.getState().settings.editor;
    const opts = { language: formatLang, tabWidth: e.tab_size, keywordCase: e.uppercase_keywords ? "upper" : "preserve" } as const;
    const changes: { from: number; to: number; insert: string }[] = [];
    const skipped: FormatOutcome["skipped"] = [];
    let depth = 0;
    for (const r of targets) {
      const text = state.doc.sliceString(r.from, r.to);
      const line = state.doc.lineAt(r.from).number;
      if (formatLang === "mysql" && (depth > 0 || DELIMITER_LINE.test(text) || ROUTINE_HEAD.test(text))) {
        if (depth === 0) skipped.push({ line, reason: ROUTINE_HEAD.test(text) ? "routine" : "delimiter" });
        depth = Math.max(0, depth + blockDepth(text));
        continue;
      }
      try {
        const out = format(text, opts);
        if (out !== text) changes.push({ from: r.from, to: r.to, insert: out });
      } catch (err) {
        skipped.push({ line, reason: "unreadable", message: String(err instanceof Error ? err.message : err).split("\n")[0] });
      }
    }
    if (this.view.state.doc !== state.doc) return null;
    if (changes.length > 0) this.view.dispatch({ changes, userEvent: "input.format" });
    return { formatted: changes.length, skipped, needsSplitter: false };
  }

  openSearch(): void {
    openSearchPanel(this.view);
  }

  destroy(): void {
    this.view.destroy();
  }
}
