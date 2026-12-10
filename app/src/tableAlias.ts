// The alias suggested for a table picked after FROM or JOIN (§9.5.6): the
// initials of its words, without the prefix most tables of its database
// share (`gt_services` → `s`, `gt_order_items` → `oi`).

/// A name's words: split at `_` and other non-letters, and at a
/// lower-to-upper change (`orderItems`).
function words(name: string): string[] {
  return name
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/// The first word (with its `_`) that more than half of `tables` start
/// with, at least 3 of them, or null. A majority, not all: one stray table
/// (`migrations`) must not cancel the `gt_` of the other hundred; at least 3:
/// in a small schema two `user_` tables are a coincidence, not a convention.
export function sharedPrefix(tables: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const t of tables) {
    const m = /^[^_]+_/.exec(t.toLowerCase());
    if (m) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
  }
  for (const [prefix, n] of counts) if (n >= 3 && n * 2 > tables.length) return prefix;
  return null;
}

/// The alias for `table`: initials of its words past `prefix`, lower case,
/// ASCII letters only: the editor reads `x.` as a qualifier only when `x` is
/// plain ASCII, and an accented alias would need quotes.
/// One already in `taken` (lower case) or a keyword gets a number: `s2`.
export function aliasFor(table: string, prefix: string | null, taken: ReadonlySet<string>, isKeyword: (word: string) => boolean): string {
  const rest = prefix && table.toLowerCase().startsWith(prefix) && table.length > prefix.length ? table.slice(prefix.length) : table;
  const initials = words(rest)
    .map((w) => w[0])
    .filter((c) => /[a-z]/i.test(c))
    .join("")
    .toLowerCase();
  const base = initials || "t";
  if (!taken.has(base) && !isKeyword(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(base + n)) return base + n;
}
