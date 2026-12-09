// Function calls in SQL text (§9.5.6): a name followed by its arguments in
// brackets, read from the syntax tree. Shared by the editor and the
// read-only previews, so both color the same names.
import { syntaxTree } from "@codemirror/language";

type Tree = ReturnType<typeof syntaxTree>;

export type Range = { from: number; to: number };

/// Keywords after which a name followed by brackets is a table, an index or
/// a CTE with its column list, not a call: `CREATE TABLE t (…)`,
/// `INSERT INTO t (a, b)`, `REFERENCES t (id)`, `WITH c (x) AS …`.
const NOT_CALL_AFTER = new Set([
  "TABLE", "INTO", "INSERT", "REPLACE", "REFERENCES", "EXISTS", "INDEX", "KEY", "VIEW", "WITH", "RECURSIVE",
]);
/// After ON a name with brackets is a table only in DDL
/// (`CREATE INDEX i ON t (c)`); in a join condition it is a call.
const DDL_HEADS = new Set(["CREATE", "ALTER"]);

/// The names called as functions in `[from, to)`: an identifier (the last
/// part of `schema.fn`) whose next token is a bracket group. `word` reads
/// the text of a node.
export function functionCalls(tree: Tree, word: (from: number, to: number) => string, from: number, to: number): Range[] {
  const out: Range[] = [];
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (n.name === "Script" || n.name === "Statement" || n.name === "Parens") return;
      if (n.name !== "Identifier" && n.name !== "CompositeIdentifier") return false;
      if (n.node.nextSibling?.name !== "Parens") return false;
      const prev = n.node.prevSibling;
      if (prev?.name === "Keyword") {
        const kw = word(prev.from, prev.to).toUpperCase();
        if (NOT_CALL_AFTER.has(kw)) return false;
        if (kw === "ON") {
          const head = n.node.parent?.firstChild;
          if (head?.name === "Keyword" && DDL_HEADS.has(word(head.from, head.to).toUpperCase())) return false;
        }
      }
      const name = n.name === "CompositeIdentifier" ? n.node.lastChild : n.node;
      if (name && name.name === "Identifier") out.push({ from: name.from, to: name.to });
      return false;
    },
  });
  return out;
}
