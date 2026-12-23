// Where the databases open without tabs stand in the tab bar (§9.5). The
// tabs have an order of their own (`tabs` in the store); a database that has
// none keeps its place next to the ones it was opened between.
//
// `subs`: database of each tab of a connection group, in bar order ("" when
// it has none). `opened`: databases opened on the connection page, in the
// order their markers had when the last one was opened.

/// Tab of the group before which the marker of `db`, which has no tabs, goes
/// (`subs.length` = after the last one): after the tabs of the database
/// opened before it, otherwise before those of the next one.
export function slotOf(db: string, subs: string[], opened: string[]): number {
  const k = opened.indexOf(db);
  for (let j = k - 1; j >= 0; j--) {
    let at = subs.lastIndexOf(opened[j]) + 1;
    if (at === 0) continue;
    // Tabs without a database have no marker: they stay with the one they follow.
    while (at < subs.length && subs[at] === "") at++;
    return at;
  }
  if (k >= 0) {
    for (const next of opened.slice(k + 1)) {
      const at = subs.indexOf(next);
      if (at >= 0) return at;
    }
  }
  return subs.length;
}

/// The databases open without tabs, by the slot they stand in.
export function emptyDbs(subs: string[], opened: string[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const db of opened) {
    if (subs.includes(db)) continue;
    const at = slotOf(db, subs, opened);
    out.set(at, [...(out.get(at) ?? []), db]);
  }
  return out;
}

/// `opened` in the order of the bar, with `add` too: at its place when it has
/// tabs already, otherwise last. A database split in several runs counts
/// where its last one is.
export function inBarOrder(subs: string[], opened: string[], add?: string): string[] {
  const empty = emptyDbs(subs, opened);
  const all: string[] = [];
  for (let i = 0; i <= subs.length; i++) {
    all.push(...(empty.get(i) ?? []));
    if (i < subs.length && subs.lastIndexOf(subs[i]) === i) all.push(subs[i]);
  }
  if (add !== undefined && !all.includes(add)) all.push(add);
  return all.filter((db) => db === add || opened.includes(db));
}
