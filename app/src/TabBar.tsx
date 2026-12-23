// Single tab bar (§9.5): heterogeneous tabs (SQL, table) in the same
// strip, grouped by connection (profile label and colour); inside the group
// a block per database, its SQL on the left and its tables on the right with
// a separator. The label
// selects the connection's list of databases and stays at the left edge while
// the strip scrolls; a marker with the database opens every run of adjacent
// tabs that work on it, and stays beside the label while its run passes under
// it; a click on it selects the database and shows its tables, its × closes
// the database with its tabs. A database opened from the list has its marker
// even with no tab of its own, until it is closed. Preview in
// italics, double click = permanent, middle click = close. Overflow: the
// strip scrolls and the ▾ button lists all the tabs; pin and "close
// others" from the context menu. Drag to reorder, inside the connection
// group.
import { useQuery } from "@tanstack/react-query";
import { CSSProperties, Fragment, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "./i18n";
import { keyHint, TAB_PLACES, withKey } from "./keymap";
import { canSwitchDb, engineShortName } from "./engines";
import { ipc } from "./ipc";
import { ConnUi, isNewTable, pageDatabase, profileDatabase, rootConnId, tabDatabase, tabGroup, TabUi, useStore } from "./store";
import {
  activateTab,
  closable,
  closableInBar,
  closableInGroups,
  closableNear,
  closeSeveral,
  closeTabsGuarded,
  openSessions,
  databaseId,
  makePermanent,
  moveTab,
  newSqlTabFromContext,
  newSqlTabOn,
  openDatabasePage,
  togglePin,
} from "./tabs";
import { openDatabaseList } from "./databases";
import { emptyDbs } from "./dbSlots";
import { revealFile, saveTabFile } from "./sqlFiles";
import { IconChevronDown, IconDb, IconPin, IconPlus, IconX, TabIcon } from "./icons";
import { programTitle } from "./programs";
import { connColor } from "./connColor";
import { ProdTag } from "./ProdTag";
import { scopeFavs, useFavorites } from "./favorites";

// Context menu: on a tab (close / others / to the left / to the right / all,
// across the whole bar; then its table or its file; then pin), on the connection
// label (close its tabs / the other connections' / those of the
// connections to the right or to the left), or on a database
// marker (new query on it / close its tabs, the other databases', those to
// the right or to the left, inside the connection).
type Menu = { x: number; y: number } & ({ tabId: string } | { gid: number } | { dbGid: number; db: string });

function menuAt(e: React.MouseEvent): { x: number; y: number } {
  e.preventDefault();
  e.stopPropagation();
  return { x: e.clientX, y: e.clientY };
}

// Drag to reorder: pointer events, not HTML5 drag and drop — the webview's
// native drop handling (files) would swallow it. `target` is the tab the
// indicator sits next to; empty when the pointer is over no valid slot.
// `same` = the slot is where the tab already is: nothing to show.
type Drag = { id: string; target: string; side: "before" | "after"; same: boolean };
const DRAG_THRESHOLD_PX = 4;

/// Where a tab dragged to `x` would land: among the tabs of its group only,
/// so groups stay contiguous. Across blocks too: the order inside the group
/// is the user's.
/// Before the first tab whose middle is past the pointer, otherwise after
/// the last one.
function dropSlot(strip: HTMLElement, id: string, x: number): Drag {
  const tabs = useStore.getState().tabs;
  const me = tabs.find((t) => t.id === id);
  const none: Drag = { id, target: "", side: "before", same: true };
  if (!me) return none;
  const peers = tabs.filter((t) => tabGroup(t) === tabGroup(me));
  const others = peers.filter((t) => t.id !== id);
  if (others.length === 0) return none;
  const rect = (t: TabUi) =>
    strip.querySelector(`[data-tab-id="${CSS.escape(t.id)}"]`)?.getBoundingClientRect();
  let slot = others.length;
  for (let i = 0; i < others.length; i++) {
    const r = rect(others[i]);
    if (r && x < r.left + r.width / 2) {
      slot = i;
      break;
    }
  }
  // `slot` = index among the others the tab would take; it already has it
  // when it is the one just before that index in the current order.
  const same = peers.indexOf(me) === slot;
  return slot < others.length
    ? { id, target: others[slot].id, side: "before", same }
    : { id, target: others[others.length - 1].id, side: "after", same };
}

/// Sticky by hand for the database markers: the marker of the run passing
/// under the connection label stays beside it until the run's last tab
/// pushes it away. CSS sticky would need a wrapper per run, and a wrapper
/// stops its tabs from shrinking. Measures layout positions, so the
/// marker's own shift is taken out.
function pinMarkers(strip: HTMLElement): void {
  let labelRight = -Infinity;
  let marker: HTMLElement | null = null;
  let markerLeft = 0;
  let runRight = 0;
  const place = () => {
    if (!marker) return;
    const dx = Math.max(0, Math.min(labelRight, runRight - marker.offsetWidth) - markerLeft);
    marker.style.translate = dx > 0 ? `${dx}px` : "";
    marker.classList.toggle("pinned", dx > 0);
    marker = null;
  };
  for (const el of strip.children) {
    if (!(el instanceof HTMLElement) || el.classList.contains("tab-sep")) continue;
    const r = el.getBoundingClientRect();
    if (el.classList.contains("tab")) {
      runRight = r.right;
      continue;
    }
    place();
    if (el.classList.contains("tab-group")) labelRight = r.right;
    if (el.classList.contains("tab-db")) {
      marker = el;
      markerLeft = r.left - (parseFloat(el.style.translate) || 0);
      runRight = r.right;
    }
  }
  place();
}

/// What covers the left part of the strip for a tab: its group's label and,
/// if it is pinned beside it, the marker of the tab's run. For a marker, the
/// label alone.
function coverRight(tab: HTMLElement): number {
  let marker: HTMLElement | null = null;
  let el = tab.previousElementSibling;
  while (el && !el.classList.contains("tab-group")) {
    if (!marker && el.classList.contains("tab-db")) marker = el as HTMLElement;
    el = el.previousElementSibling;
  }
  if (!el) return -Infinity;
  const labelRight = el.getBoundingClientRect().right;
  if (!marker || tab.classList.contains("tab-db")) return labelRight;
  const left = marker.getBoundingClientRect().left - (parseFloat(marker.style.translate) || 0);
  return left < labelRight ? labelRight + marker.offsetWidth : labelRight;
}

export default function TabBar() {
  const tabs = useStore((s) => s.tabs);
  const active = useStore((s) => s.activeTabId);
  const connections = useStore((s) => s.connections);
  // The connection page in front, by profile's connection, and the database
  // each page is on: with none it is the label that is selected.
  const pageRoot = useStore((s) => rootConnId(s.connections, s.connPage));
  const openedDb = useStore((s) => s.openedDb);
  const enteredDb = useStore((s) => s.enteredDb);
  const openDbs = useStore((s) => s.openDbs);
  const dbOrder = useStore((s) => s.dbOrder);
  // Same query key as the connections panel: the profile name (and colour)
  // is needed for the disconnected groups too.
  const profiles = useQuery({ queryKey: ["profiles"], queryFn: ipc.profilesList });
  // Groups in the order they appeared in the bar (store.groupOrder): a
  // connection keeps its place even when it opens the first tab or closes
  // the last — no reordering under the mouse. One that left the bar comes
  // back at the end.
  const groupOrder = useStore((s) => s.groupOrder);
  const groups = groupOrder
    .map((gid) => ({
      gid,
      conn: connections.find((c) => c.parent === null && c.profile.id === gid) as ConnUi | undefined,
      tabs: tabs.filter((tab) => tabGroup(tab) === gid),
    }))
    .filter((g) => g.conn !== undefined || g.tabs.length > 0)
    .map((g) => {
      const profile = g.conn?.profile ?? profiles.data?.find((p) => p.id === g.gid);
      const subs = g.tabs.map((tab) => tabDatabase(tab, canSwitchDb(profile?.dialect), g.conn?.currentDb));
      const pageDb = g.conn ? pageDatabase({ openedDb, enteredDb }, g.conn) : null;
      const opened = (g.conn && openDbs[g.conn.connId]) ?? [];
      const front = g.conn !== undefined && g.conn.connId === pageRoot;
      const empty = emptyDbs(subs, opened, (g.conn && dbOrder[g.conn.connId]) ?? []);
      return { ...g, profile, subs, pageDb, front, empty, short: shortNames([...subs, ...opened]) };
    });
  const frontDb = groups.find((g) => g.front)?.pageDb ?? null;
  // Database of every tab, for the ▾ list: two "gt_events" on different
  // databases must be told apart there too.
  const contextOf = new Map(groups.flatMap((g) => g.tabs.map((tab, i) => [tab.id, g.subs[i]] as const)));
  // An SQL tab that switches database moves to that database's block: the
  // bar follows it as when it is activated.
  const activeIndex = tabs.findIndex((tab) => tab.id === active);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  // Mirror of `drag` for the pointerup handler (closures see stale state).
  const dragRef = useRef<Drag | null>(null);
  // A drag ends with a click on the dragged tab (the pointer is captured):
  // that click must not activate it.
  const justDragged = useRef(false);
  // Closing with the mouse (a × or the middle click) freezes the width of every
  // tab slot until the pointer leaves the bar, as browsers do: the tab that
  // slides into the closed one's place takes its width, so its × lands
  // under the pointer and the next click closes it too. Without it the
  // others grow at once and the × runs away. By position, in DOM order.
  const [frozen, setFrozen] = useState<number[] | null>(null);
  const freezeWidths = () => {
    const strip = stripRef.current;
    if (strip) setFrozen([...strip.querySelectorAll(".tab")].map((el) => el.getBoundingClientRect().width));
  };
  // A tab that arrives meanwhile (shortcut, tree) gets the natural layout
  // back: frozen slots would give it some other tab's width.
  const tabCount = useRef(tabs.length);
  useEffect(() => {
    if (tabs.length > tabCount.current) setFrozen(null);
    tabCount.current = tabs.length;
  }, [tabs.length]);

  const startDrag = (e: React.PointerEvent, id: string) => {
    const strip = stripRef.current;
    if (e.button !== 0 || !strip || (e.target as HTMLElement).closest(".tab-close")) return;
    const el = e.currentTarget as HTMLElement;
    const { pointerId, clientX: x0, clientY: y0 } = e;
    let moving = false;
    const update = (d: Drag | null) => {
      dragRef.current = d;
      setDrag(d);
    };
    const onMove = (ev: PointerEvent) => {
      if (!moving) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_THRESHOLD_PX) return;
        moving = true;
        justDragged.current = true;
        setFrozen(null);
        // Capture: the move goes on even outside the window. Synthetic
        // events (tests) have no active pointer: the capture fails, the
        // drag works anyway.
        try {
          el.setPointerCapture(pointerId);
        } catch {}
      }
      update(dropSlot(strip, id, ev.clientX));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const d = dragRef.current;
      if (d && d.target && !d.same) moveTab(d.id, d.target, d.side);
      update(null);
      // The click fires right after the pointerup, before any timer.
      window.setTimeout(() => (justDragged.current = false), 0);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  // The overflow button only appears when really needed (§9.5): the strip
  // scrolls, or a tab shrank enough to cut its title — the ▾ list is where
  // the full names are.
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const check = () =>
      setOverflowing(
        el.scrollWidth > el.clientWidth + 1 ||
          [...el.querySelectorAll<HTMLElement>(".tab .tab-title > span")].some((t) => t.scrollWidth > t.clientWidth + 1)
      );
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs, openDbs, connections]);

  // The activated tab (from MRU, dropdown, closing), or the database or
  // connection selected in its place, must be visible, and
  // not under its group's label, which stays at the left edge (sticky), nor
  // under the database marker pinned beside it.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const inFront = [
      ...strip.querySelectorAll<HTMLElement>(
        pageRoot === null ? `[data-tab-id="${CSS.escape(active)}"]` : ".tab-db.active, .tab-group.active"
      ),
    ];
    // A database split in several runs has as many markers: one on screen is
    // enough, or the bar would scroll away from the one just clicked.
    const box = strip.getBoundingClientRect();
    const onScreen = (m: HTMLElement) => {
      const r = m.getBoundingClientRect();
      return r.left >= Math.max(box.left, coverRight(m)) - 1 && r.right <= box.right + 1;
    };
    const el = inFront.find(onScreen) ?? inFront[0];
    if (!el) return;
    // A label is sticky: scrolled past, it counts as visible at the left edge
    // while the next group's covers it. Its own place is what must show.
    const label = el.classList.contains("tab-group");
    if (label) el.style.position = "relative";
    el.scrollIntoView({ inline: "nearest", block: "nearest" });
    if (label) {
      el.style.position = "";
      return;
    }
    const covered = coverRight(el) - el.getBoundingClientRect().left;
    if (covered > 0) strip.scrollLeft -= covered;
  }, [active, activeIndex, pageRoot, frontDb]);

  // Markers follow every scroll and every change of the bar.
  useLayoutEffect(() => {
    if (stripRef.current) pinMarkers(stripRef.current);
  });
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const pin = () => pinMarkers(strip);
    strip.addEventListener("scroll", pin, { passive: true });
    const ro = new ResizeObserver(pin);
    ro.observe(strip);
    return () => {
      strip.removeEventListener("scroll", pin);
      ro.disconnect();
    };
  }, []);

  // Any click closes menu and dropdown.
  useEffect(() => {
    if (!menu && !listOpen) return;
    const close = () => {
      setMenu(null);
      setListOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu, listOpen]);

  const menuTab = menu && "tabId" in menu ? tabs.find((t) => t.id === menu.tabId) : undefined;
  const menuTabGroup = menuTab && groups.find((g) => g.gid === tabGroup(menuTab));
  const menuGroup = menu && "gid" in menu ? groups.find((g) => g.gid === menu.gid) : undefined;
  const closeMenu = () => setMenu(null);
  const menuDb = menu && "dbGid" in menu ? menu : undefined;
  const dbGroup = menuDb && groups.find((g) => g.gid === menuDb.dbGid);
  const dbTabs = dbGroup ? tabsOn(dbGroup, menuDb.db) : [];
  // What the marker stands for in the bar: its tabs, or the database alone.
  const dbIds =
    dbTabs.length === 0 && dbGroup?.conn && menuDb
      ? [databaseId(dbGroup.conn.connId, menuDb.db)]
      : dbTabs.map((tab) => tab.id);

  return (
    // On the bar the webview's native menu makes no sense: either ours,
    // or nothing.
    <div
      className="tabbar-row"
      onContextMenu={(e) => e.preventDefault()}
      onPointerLeave={() => setFrozen(null)}
    >
      <div className={"tabbar" + (drag ? " dragging" : "")} role="tablist" ref={stripRef}>
        {groups.map((g, gi) => {
          const { conn, profile, subs, pageDb, front, empty } = g;
          // Slot of the group's first tab in the strip, for `frozen`.
          const firstSlot = groups.slice(0, gi).reduce((n, x) => n + x.tabs.length, 0);
          const style = { "--conn": connColor(profile) } as CSSProperties;
          const marker = (db: string) => {
            const onDb = tabsOn(g, db);
            return (
              <DbMarker
                key={db}
                name={db}
                short={g.short.get(db)}
                style={style}
                prod={profile?.is_production === true}
                tabs={onDb}
                active={front && pageDb === db}
                onOpen={() => (conn ? openDatabasePage(conn.connId, db) : activateTab(onDb[0].id))}
                onClose={() => {
                  freezeWidths();
                  void closeSeveral([...closable(onDb), ...(conn ? [databaseId(conn.connId, db)] : [])]);
                }}
                onMenu={(e) => setMenu({ dbGid: g.gid, db, ...menuAt(e) })}
              />
            );
          };
          return (
            <Fragment key={g.gid}>
              {/* The label is there even without tabs: it is the way to the
                  connection page, and says it is open. */}
              <button
                className={
                  "tab-group" +
                  (conn ? "" : " off") +
                  (profile?.is_production ? " prod" : "") +
                  (front && pageDb === null ? " active" : "")
                }
                style={style}
                aria-current={(front && pageDb === null) || undefined}
                // The label is cut at 220 px: the whole name first.
                title={`${profile?.name ?? t("no profile")}\n${
                  conn
                    ? `${profile ? engineShortName(profile.dialect) : ""} · ${profile?.username}@${profile?.host}:${profile?.port} — ${t("databases of the connection")}`
                    : t("Connection closed: its tabs remain, disconnected")
                }`}
                onClick={() =>
                  conn ? openDatabaseList(conn.connId) : activateTab(g.tabs[0].id)
                }
                onContextMenu={(e) => setMenu({ gid: g.gid, ...menuAt(e) })}
              >
                <span className="tab-group-dot" />
                <span className="tab-title" dir="auto">
                  {profile?.name ?? t("no profile")}
                </span>
                {profile?.is_production && <ProdTag />}
                {!conn && <span className="tab-sub">{t("disconnected")}</span>}
              </button>
              {g.tabs.map((tab, i) => (
                <Fragment key={tab.id}>
                  {empty.get(i)?.map(marker)}
                  {i > 0 && tab.kind !== "sql" && g.tabs[i - 1].kind === "sql" && (
                    <span className="tab-sep" aria-hidden />
                  )}
                  {subs[i] && (subs[i] !== subs[i - 1] || empty.has(i)) && marker(subs[i])}
                  <Tab
                    tab={tab}
                    style={style}
                    context={subs[i]}
                    prod={profile?.is_production === true}
                    active={pageRoot === null && tab.id === active}
                    place={firstSlot + i}
                    width={frozen?.[firstSlot + i]}
                    dragging={drag?.id === tab.id}
                    drop={drag && !drag.same && drag.target === tab.id ? drag.side : null}
                    onMenu={(e) => setMenu({ tabId: tab.id, ...menuAt(e) })}
                    onClose={() => {
                      freezeWidths();
                      void closeTabsGuarded([tab.id]);
                    }}
                    onPointerDown={(e) => startDrag(e, tab.id)}
                    onActivate={() => {
                      if (!justDragged.current) activateTab(tab.id);
                    }}
                  />
                </Fragment>
              ))}
              {empty.get(g.tabs.length)?.map(marker)}
            </Fragment>
          );
        })}
        <button
          className="tab-new"
          title={withKey(t("New SQL tab (from a table tab it inherits the database)"), "tab.new_query")}
          onClick={() => newSqlTabFromContext()}
        >
          <IconPlus />
        </button>
      </div>
      {overflowing && (
        <button
          className="tab-overflow"
          title={t("All tabs")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setListOpen((v) => !v)}
        >
          <IconChevronDown />
        </button>
      )}
      {listOpen && (
        <div className="tab-list" onMouseDown={(e) => e.stopPropagation()}>
          {tabs.map((t) => (
            <button
              key={t.id}
              className={"tab-list-item" + (t.id === active ? " active" : "")}
              onClick={() => {
                activateTab(t.id);
                setListOpen(false);
              }}
            >
              <span className="tab-list-kind"><TabIcon tab={t} /></span>
              <span className={"tab-list-title" + (t.preview ? " preview" : "")} dir="auto">
                {t.title}
              </span>
              {contextOf.get(t.id) && <span className="tab-list-db">{contextOf.get(t.id)}</span>}
              {t.pinned && <span className="tab-pin"><IconPin /></span>}
              {t.running && <span className="tab-running">●</span>}
            </button>
          ))}
        </div>
      )}
      {menu && menuTab && menuTabGroup && (
        <TabMenu
          x={menu.x}
          y={menu.y}
          tab={menuTab}
          profile={menuTabGroup.profile}
          connId={menuTabGroup.conn?.connId ?? null}
          context={contextOf.get(menuTab.id) ?? ""}
          onPick={closeMenu}
        />
      )}
      {menu && menuGroup && (
        <MenuBox x={menu.x} y={menu.y}>
          <button
            className="tab-menu-item"
            disabled={!menuGroup.conn}
            onClick={() => {
              if (menuGroup.conn) openSessions(menuGroup.conn.connId);
              closeMenu();
            }}
          >
            {t("Server sessions")}
          </button>
          <div className="tab-menu-sep" />
          <MenuItem
            label={t("Close this connection's tabs")}
            ids={closableInGroups(menuGroup.gid, "mine")}
            onPick={closeMenu}
          />
          <MenuItem
            label={t("Close the other connections' tabs")}
            ids={closableInGroups(menuGroup.gid, "others")}
            onPick={closeMenu}
          />
          <MenuItem
            label={t("Close the tabs of the connections to the right")}
            ids={closableInGroups(menuGroup.gid, "right")}
            onPick={closeMenu}
          />
          <MenuItem
            label={t("Close the tabs of the connections to the left")}
            ids={closableInGroups(menuGroup.gid, "left")}
            onPick={closeMenu}
          />
        </MenuBox>
      )}
      {menuDb && dbGroup && (
        <MenuBox x={menuDb.x} y={menuDb.y}>
          <div className="tab-menu-label conn" style={{ "--conn": connColor(dbGroup.profile) } as CSSProperties}>
            <span className="tab-group-dot" />
            {dbGroup.profile?.name ?? t("no profile")} · {menuDb.db}
          </div>
          <button
            className="tab-menu-item"
            disabled={!dbGroup.conn}
            onClick={() => {
              if (dbGroup.conn) newSqlTabOn(dbGroup.conn.connId, menuDb.db);
              setMenu(null);
            }}
          >
            {t("New query on this database")}
          </button>
          <div className="tab-menu-sep" />
          <button
            className="tab-menu-item"
            disabled={!closableMarker(dbTabs)}
            onClick={() => {
              void closeSeveral([
                ...closable(dbTabs),
                ...(dbGroup.conn ? [databaseId(dbGroup.conn.connId, menuDb.db)] : []),
              ]);
              closeMenu();
            }}
          >
            {t("Close the database's tabs")}
          </button>
          <MenuItem
            label={t("Close the other databases' tabs")}
            ids={closableNear(dbIds, "others")}
            onPick={closeMenu}
          />
          <MenuItem
            label={t("Close to the right")}
            ids={closableNear(dbIds, "right")}
            onPick={closeMenu}
          />
          <MenuItem
            label={t("Close to the left")}
            ids={closableNear(dbIds, "left")}
            onPick={closeMenu}
          />
        </MenuBox>
      )}
    </div>
  );
}

/// Tabs of a connection group that work on a database, wherever they are in
/// the group: dragging can split them in more than one run.
function tabsOn(group: { tabs: TabUi[]; subs: string[] }, db: string): TabUi[] {
  return group.tabs.filter((_, i) => group.subs[i] === db);
}

/// Whether the × of a marker has something to close: a tab, or the
/// database itself when it has none.
function closableMarker(tabs: TabUi[]): boolean {
  return tabs.length === 0 || closable(tabs).length > 0;
}

/// Marker of a database: like the label one level down, its name selects the
/// database and shows its tables; its × closes the database's tabs, as the
/// entry of its menu does.
function DbMarker({
  name,
  short,
  style,
  prod,
  tabs,
  active,
  onOpen,
  onClose,
  onMenu,
}: {
  name: string;
  /// The part of the name that tells it apart in its group.
  short: string | undefined;
  style: CSSProperties;
  /// On a production connection: red when in front (§9.7).
  prod: boolean;
  /// The database's tabs; none = it is there because it was opened.
  tabs: TabUi[];
  /// Its page is in front.
  active: boolean;
  onOpen: () => void;
  onClose: () => void;
  onMenu: (e: React.MouseEvent) => void;
}) {
  const canClose = closableMarker(tabs);
  return (
    <div
      className={"tab-db" + (prod ? " prod" : "") + (active ? " active" : "")}
      style={style}
      onContextMenu={onMenu}
    >
      <button className="tab-db-open" aria-current={active || undefined} title={`${name} — ${t("tables of the database")}`} onClick={onOpen}>
        <IconDb />
        <span className="tab-db-name" dir="auto">
          {short}
        </span>
      </button>
      {/* Disabled, not left out: its tooltip says why it does nothing. */}
      <button
        className="tab-close"
        disabled={!canClose}
        title={
          !canClose
            ? t("Nothing to close: the tabs are pinned or running")
            : tabs.length === 0
              ? t("Close")
              : t("Close the database's tabs")
        }
        onClick={onClose}
      >
        <IconX />
      </button>
    </div>
  );
}

/// A menu of the bar at the pointer, moved back inside the window when it
/// would cross the right or the bottom edge.
function MenuBox({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState({ x, y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const inside = (v: number, size: number, room: number) => Math.max(4, Math.min(v, room - size - 4));
    setAt({ x: inside(x, el.offsetWidth, window.innerWidth), y: inside(y, el.offsetHeight, window.innerHeight) });
  }, [x, y]);
  return (
    <div className="tab-menu" ref={ref} style={{ left: at.x, top: at.y }} onMouseDown={(e) => e.stopPropagation()}>
      {children}
    </div>
  );
}

/// Menu of a tab: the closing entries, on the whole bar; then what can be
/// done with its table or its query; then the pin.
function TabMenu({
  x,
  y,
  tab,
  profile,
  connId,
  context,
  onPick,
}: {
  x: number;
  y: number;
  tab: TabUi;
  profile: ConnUi["profile"] | undefined;
  /// The profile's connection, `null` when it is closed.
  connId: number | null;
  /// Database/schema of the tab, "" when it has none.
  context: string;
  onPick: () => void;
}) {
  const allFavs = useFavorites(profile?.id ?? null);
  // PG (§3.3): the stars of the server's other databases carry their name.
  const otherDb =
    profile && !canSwitchDb(profile.dialect) && context && context !== profileDatabase({ profile }) ? context : null;
  const favs = scopeFavs(allFavs, otherDb);
  const item = (label: string, run: () => void, opts: { hint?: string; disabled?: boolean } = {}) => (
    <button
      className="tab-menu-item"
      disabled={opts.disabled}
      onClick={() => {
        run();
        onPick();
      }}
    >
      {label}
      {opts.hint && <span className="tab-menu-key">{opts.hint}</span>}
    </button>
  );
  const { table, file } = tab;
  return (
    <MenuBox x={x} y={y}>
      {item(t("Close"), () => void closeTabsGuarded([tab.id]), {
        hint: tab.pinned ? undefined : keyHint("tab.close"),
        disabled: tab.running,
      })}
      <MenuItem label={t("Close others")} ids={closableInBar(tab.id, "others")} onPick={onPick} />
      <MenuItem label={t("Close to the left")} ids={closableInBar(tab.id, "left")} onPick={onPick} />
      <MenuItem label={t("Close to the right")} ids={closableInBar(tab.id, "right")} onPick={onPick} />
      <div className="tab-menu-sep" />
      <MenuItem label={t("Close all")} ids={closableInBar(tab.id, "all")} onPick={onPick} />
      <div className="tab-menu-sep" />
      {tab.kind === "table" && table && (
        <>
          {item(t("Copy table name"), () => void navigator.clipboard.writeText(table.name))}
          {item(
            favs?.has(table.schema, table.name) ? t("Remove from favorites") : t("Add to favorites"),
            () => favs?.toggle(table.schema, table.name),
            // A table being created does not exist yet.
            { disabled: !favs || isNewTable(tab) }
          )}
        </>
      )}
      {tab.program && item(t("Copy name"), () => void navigator.clipboard.writeText(tab.program!.name))}
      {tab.kind === "sql" && (
        <>
          {item(t("New query"), () => connId !== null && newSqlTabOn(connId, context || null), {
            disabled: connId === null,
          })}
          {file && item(t("Show in folder"), () => revealFile(file.path))}
          {file && item(t("Copy file path"), () => void navigator.clipboard.writeText(file.path))}
          {item(t("Save as…"), () => void saveTabFile(tab.id, true), { hint: keyHint("file.save_as") })}
        </>
      )}
      <div className="tab-menu-sep" />
      {item(tab.pinned ? t("Unpin tab") : t("Pin tab (it can't be closed by mistake)"), () => togglePin(tab.id))}
    </MenuBox>
  );
}

/// A closing entry of a context menu: disabled when there is nothing to
/// close, so the user sees at once that it would do nothing.
function MenuItem({ label, ids, onPick }: { label: string; ids: string[]; onPick: () => void }) {
  return (
    <button
      className="tab-menu-item"
      disabled={ids.length === 0}
      onClick={() => {
        void closeSeveral(ids);
        onPick();
      }}
    >
      {label}
    </button>
  );
}

/// Name the marker shows: the "_"-separated words that all the databases of
/// the group share at the start and at the end are dropped
/// (g_transport_brivioevigano_test, g_transport_sacchi_test → brivioevigano,
/// sacchi). With a single database there is nothing to tell apart: full
/// name. The tooltip and the connection page keep the full one.
function shortNames(contexts: string[]): Map<string, string> {
  const uniq = [...new Set(contexts.filter((c) => c))];
  const out = new Map(uniq.map((c) => [c, c]));
  if (uniq.length < 2) return out;
  const words = uniq.map((c) => c.split("_"));
  const min = Math.min(...words.map((w) => w.length));
  const same = (at: (w: string[]) => string) => words.every((w) => at(w) === at(words[0]));
  let pre = 0;
  while (pre < min - 1 && same((w) => w[pre])) pre++;
  let suf = 0;
  while (pre + suf < min - 1 && same((w) => w[w.length - 1 - suf])) suf++;
  uniq.forEach((c, i) => out.set(c, words[i].slice(pre, words[i].length - suf).join("_")));
  return out;
}

// `tab` is NOT destructured as `t`: it would shadow i18n's `t` with the
// tab object — t("…") would become a call on an object and the render crash
// leaves the window black (it really happened).
/// A shrunk tab cuts its title in the middle (gt_…routes): the tables of a
/// database often share a prefix, the end is what tells them apart. The
/// tail is the last "_" word when short, otherwise the last 6 characters —
/// counted in widths: a CJK ideogram is two, and six of them would not fit
/// the tab floor; a head shorter than 3 characters is not worth a cut.
function titleParts(title: string): [string, string] {
  const i = title.lastIndexOf("_");
  const cut = i > 0 && title.length - i - 1 <= 10 ? i + 1 : title.length - tailLength(title);
  return cut < 3 ? ["", title] : [title.slice(0, cut), title.slice(cut)];
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

/// How many trailing characters make about six narrow ones.
function tailLength(title: string): number {
  let width = 0;
  let n = 0;
  while (n < title.length && width < 6) {
    width += WIDE.test(title[title.length - 1 - n]) ? 2 : 1;
    n++;
  }
  return n;
}

function Tab({
  tab,
  active,
  context,
  prod,
  style,
  place,
  width,
  dragging,
  drop,
  onMenu,
  onClose,
  onPointerDown,
  onActivate,
}: {
  tab: TabUi;
  active: boolean;
  /// Database/schema of the tab, for the tooltip (the marker before the run
  /// shows it, maybe shortened).
  context: string;
  /// On a production connection: red when in front (§9.7).
  prod: boolean;
  style: CSSProperties;
  /// Place in the bar from the left: the first ones have a shortcut, in the
  /// tooltip.
  place: number;
  /// Width frozen after a close with the mouse, until the pointer leaves
  /// the bar.
  width: number | undefined;
  dragging: boolean;
  drop: "before" | "after" | null;
  onMenu: (e: React.MouseEvent) => void;
  onClose: () => void;
  onPointerDown: (e: React.PointerEvent) => void;
  onActivate: () => void;
}) {
  const [head, tail] = titleParts(tab.title);
  const goTo = TAB_PLACES[place] && keyHint(TAB_PLACES[place]);
  // A title shorter than the floor of a full bar ("…services"): the tab
  // fits its text instead of leaving slack after the title.
  const short = tab.title.length <= 8 && !WIDE.test(tab.title);
  return (
    <div
      role="tab"
      aria-selected={active}
      data-tab-id={tab.id}
      className={
        "tab" +
        (prod ? " prod" : "") +
        (active ? " active" : "") +
        (short ? " short" : "") +
        (tab.preview ? " preview" : "") +
        (tab.connId === null ? " off" : "") +
        (dragging ? " dragging" : "") +
        (drop ? ` drop-${drop}` : "")
      }
      style={width === undefined ? style : { ...style, flex: "none", boxSizing: "border-box", width, minWidth: width, maxWidth: width }}
      onPointerDown={onPointerDown}
      onClick={onActivate}
      onDoubleClick={() => makePermanent(tab.id)}
      onContextMenu={onMenu}
      onAuxClick={(e) => {
        if (e.button === 1 && !tab.pinned) onClose();
      }}
      title={
        (tab.kind === "table" && tab.table
          ? `${tab.table.schema}.${tab.table.name}`
          : tab.program
          ? programTitle(tab.program)
          : (tab.file ? tab.file.path + (tab.file.dirty ? ` · ${t("unsaved changes")}` : "") : tab.title) +
            (context ? ` · ${context}` : "")) + (goTo ? ` (${goTo})` : "")
      }
    >
      <span className="tab-icon"><TabIcon tab={tab} /></span>
      <span className="tab-text">
        <span className="tab-title" dir="auto">
          {head && <span className="tab-title-head">{head}</span>}
          <span>{tail}</span>
        </span>
      </span>
      {tab.file?.dirty && (
        <span className="file-dirty" aria-label={t("unsaved changes")}>
          ●
        </span>
      )}
      {tab.running ? (
        <span className="tab-running" title={t("running")}>
          ●
        </span>
      ) : tab.pinned ? (
        <span className="tab-pin" title={t("pinned (close from the context menu)")}>
          <IconPin />
        </span>
      ) : (
        <button
          className="tab-close"
          title={withKey(t("Close"), "tab.close")}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <IconX />
        </button>
      )}
    </div>
  );
}
