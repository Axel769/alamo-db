// Where the databases open without tabs stand in the tab bar (§9.5). The
// tabs have an order of their own (`tabs` in the store); a database that has
// none keeps its place next to the ones it had around.
//
// `subs`: database of each tab of a connection group, in bar order ("" when
// it has none). `opened`: databases opened on the connection page. `order`:
// all the group's databases, with tabs or opened, as the bar last had them.

/// Tab of the group before which the marker of `db`, which has no tabs, goes
/// (`subs.length` = after the last one): after the tabs of the database
/// before it, otherwise before those of the next one.
export function slotOf(db: string, subs: string[], order: string[]): number {
  const k = order.indexOf(db);
  for (let j = k - 1; j >= 0; j--) {
    let at = subs.lastIndexOf(order[j]) + 1;
    if (at === 0) continue;
    // Tabs without a database have no marker: they stay with the one they follow.
    while (at < subs.length && subs[at] === "") at++;
    return at;
  }
  if (k >= 0) {
    for (const next of order.slice(k + 1)) {
      const at = subs.indexOf(next);
      if (at >= 0) return at;
    }
  }
  return subs.length;
}

/// The databases open without tabs, by the slot they stand in. One just
/// opened, not in `order` yet, goes last.
export function emptyDbs(subs: string[], opened: string[], order: string[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const db of [...order.filter((o) => opened.includes(o)), ...opened.filter((o) => !order.includes(o))]) {
    if (subs.includes(db)) continue;
    const at = slotOf(db, subs, order);
    out.set(at, [...(out.get(at) ?? []), db]);
  }
  return out;
}

/// The tabs of a group with the databases without any (`emptyDbs`) at their
/// place among them.
export function withMarkers<T>(tabs: T[], empty: Map<number, string[]>, marker: (db: string) => T): T[] {
  const at = (i: number) => (empty.get(i) ?? []).map(marker);
  return [...tabs.flatMap((tab, i) => [...at(i), tab]), ...at(tabs.length)];
}

/// Each database once. One split in several runs counts where its last one is.
export function distinctDbs(dbs: string[]): string[] {
  return dbs.filter((db, i) => db !== "" && dbs.lastIndexOf(db) === i);
}

/// `order` brought up to date with the tabs and the databases opened.
export function barOrder(subs: string[], opened: string[], order: string[]): string[] {
  return distinctDbs(withMarkers(subs, emptyDbs(subs, opened, order), (db) => db));
}
