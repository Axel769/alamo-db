// The databases of a connection: its page on one of them or on their list,
// and the other databases of a PostgreSQL server (§3.3), each one on a
// connection of its own, opened the first time it is used and kept as a
// child of the profile's connection.
import { ipc } from "./ipc";
import { setEffective } from "./settings";
import { openConnFor, rootConnId, useStore } from "./store";

/// Connection on `db` for the profile's connection `rootId`: the open one,
/// or a new one added to the store.
export async function connForDatabase(rootId: number, db: string): Promise<number> {
  const open = openConnFor(useStore.getState().connections, rootId, db);
  if (open !== undefined) return open;
  const out = await ipc.openDatabase(rootId, db);
  setEffective(out.conn_id, out.execution);
  const s = useStore.getState();
  // Opened twice at once (tree and page): the backend gives back the same
  // connection, added once.
  if (!s.connections.some((c) => c.connId === out.conn_id)) {
    s.addConnection({
      connId: out.conn_id,
      profile: out.profile,
      currentDb: db,
      txn: null,
      security: out.security,
      oneDbPerConn: true,
      parent: rootId,
    });
  }
  return out.conn_id;
}

/// Requests of `openDatabasePageOn` so far: only the last one is followed.
let pagesAsked = 0;

/// Connection page on database `db` of the profile's connection `rootId`,
/// what its marker in the tab bar selects: its tables; on PG its schemas, on
/// its connection. That one can take seconds to open: if meanwhile the user
/// went elsewhere, or asked for another database, nothing moves under them.
export async function openDatabasePageOn(rootId: number, db: string): Promise<void> {
  const conn = useStore.getState().connections.find((c) => c.connId === rootId);
  if (conn?.oneDbPerConn) {
    const asked = ++pagesAsked;
    const { connPage, activeTabId } = useStore.getState();
    const waiting = () => {
      const now = useStore.getState();
      return asked === pagesAsked && now.connPage === connPage && now.activeTabId === activeTabId;
    };
    try {
      await connForDatabase(rootId, db);
    } catch (e) {
      if (waiting()) throw e;
      return;
    }
    if (!waiting()) return;
  }
  const s = useStore.getState();
  s.setPageDb(rootId, db);
  s.openConnPage(rootId);
}

/// Connection page on the list of its databases, what the connection's label
/// in the tab bar selects. `connId`: any connection of the profile.
export function openDatabaseList(connId: number): void {
  const s = useStore.getState();
  const rootId = rootConnId(s.connections, connId) ?? connId;
  s.setPageDb(rootId, null);
  s.openConnPage(rootId);
}
