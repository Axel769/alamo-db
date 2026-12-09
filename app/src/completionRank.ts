// Order of the editor's suggestions (§9.5.6). CodeMirror's fuzzy matcher
// scores a match inside a word (`template` for "lat") like one at the start
// of a snake_case word (`destination_lat`), and then the shorter name wins.
// SQL names are snake_case: a word start is what the user means. The
// sources are merged here and ranked as DataGrip does: name start, then a
// word start, then anywhere inside, then word initials (`dl` →
// `destination_lat`).
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";

const Tier = { Prefix: 0, WordStart: 1, Inside: 2, Letters: 3 } as const;
type Tier = (typeof Tier)[keyof typeof Tier];

type Ranked = { option: Completion; tier: Tier; at: number; ranges: number[] };

const alnum = (c: string) => /[\p{L}\p{N}]/u.test(c);

/// `i` starts a word of `label`: after a non-letter (`_`, `.`, quote) or at
/// a lower-to-upper change (`lastName`).
function wordStart(label: string, i: number): boolean {
  const prev = label[i - 1];
  const cur = label[i];
  return !alnum(prev) || (prev === prev.toLowerCase() && cur !== cur.toLowerCase());
}

/// A name typed with its opening quote (`` `la ``) is matched without it,
/// against the name inside the label's quotes.
function rank(option: Completion, typed: string): Ranked | null {
  const q = /^[`"[]/.test(typed) && option.label[0] === typed[0] ? 1 : 0;
  const m = match(option.label.slice(q), typed.slice(q));
  return m && { option, tier: m.tier, at: m.at, ranges: m.ranges.map((r) => r + q) };
}

function match(original: string, typed: string): Omit<Ranked, "option"> | null {
  const label = original.toLowerCase();
  const n = typed.length;
  if (n === 0) return { tier: Tier.Prefix, at: 0, ranges: [] };
  if (label.startsWith(typed)) return { tier: Tier.Prefix, at: 0, ranges: [0, n] };
  let inside = -1;
  for (let i = label.indexOf(typed, 1); i >= 0; i = label.indexOf(typed, i + 1)) {
    if (wordStart(original, i)) return { tier: Tier.WordStart, at: i, ranges: [i, i + n] };
    if (inside < 0) inside = i;
  }
  if (inside >= 0) return { tier: Tier.Inside, at: inside, ranges: [inside, inside + n] };
  // Letters at word starts, each run going on inside its word: `dl`,
  // `deslat` → `destination_lat`; not any scattered letter.
  const ranges: number[] = [];
  let j = 0;
  for (let i = 0; i < label.length && j < n; i++) {
    const goesOn = ranges.length > 0 && ranges[ranges.length - 1] === i;
    if (label[i] !== typed[j] || !(goesOn || i === 0 || wordStart(original, i))) continue;
    if (goesOn) ranges[ranges.length - 1] = i + 1;
    else ranges.push(i, i + 1);
    j++;
  }
  return j === n ? { tier: Tier.Letters, at: ranges[0], ranges } : null;
}

/// Better first: tier, then the source's boost (the statement's columns),
/// then the earlier match, the shorter name, the alphabet.
function compare(a: Ranked, b: Ranked): number {
  return (
    a.tier - b.tier ||
    (b.option.boost ?? 0) - (a.option.boost ?? 0) ||
    a.at - b.at ||
    a.option.label.length - b.option.label.length ||
    a.option.label.localeCompare(b.option.label)
  );
}

/// One source out of several, ranked as above. The results must start at
/// the same place (the name under the cursor); one that starts elsewhere
/// is left out. No `validFor`: the sources are asked again at every key,
/// so the order follows what is typed.
export function rankedSource(sources: CompletionSource[]): CompletionSource {
  return async (context: CompletionContext) => {
    const results = (await Promise.all(sources.map((s) => s(context)))).filter((r): r is CompletionResult => !!r);
    if (results.length === 0) return null;
    const { from } = results[0];
    const same = results.filter((r) => r.from === from);
    const typed = context.state.sliceDoc(from, context.pos).toLowerCase();
    const ranked: Ranked[] = [];
    // The same name from two sources (a column lang-sql also offers) once.
    const seen = new Set<string>();
    for (const r of same) {
      for (const option of r.options) {
        const id = option.label + "\u0000" + (option.type ?? "");
        if (seen.has(id)) continue;
        seen.add(id);
        const m = rank(option, typed);
        if (m) ranked.push(m);
      }
    }
    if (ranked.length === 0) return null;
    ranked.sort(compare);
    const matches = new Map(ranked.map((m) => [m.option, m.ranges]));
    return {
      from,
      to: same.find((r) => r.to !== undefined)?.to,
      options: ranked.map((m) => m.option),
      filter: false,
      getMatch: (option) => matches.get(option) ?? [],
    };
  };
}
