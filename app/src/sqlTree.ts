// Reading lang-sql's syntax tree.

/// The `Statement` node around `node`; null when the parse has none (the
/// caller falls back to the whole document).
export function statementOf<N extends { name: string; parent: N | null }>(node: N): N | null {
  let n: N | null = node;
  while (n && n.name !== "Statement") n = n.parent;
  return n;
}
