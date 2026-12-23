//! Who waits for whose lock (§10.1): the row locks of InnoDB and the
//! metadata locks of the server (a table being altered while in use).

use std::collections::HashMap;

use alamo_core::server_session::{LockWait, LockWaits, LocksUnread, SessionKey};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row};

use crate::error::{rows_as, MyError};
use crate::sessions::server_errno;

/// `ER_SPECIFIC_ACCESS_DENIED_ERROR`, `ER_TABLEACCESS_DENIED_ERROR`.
const DENIED: [u16; 2] = [1227, 1142];
/// `ER_NO_SUCH_TABLE`, `ER_UNKNOWN_TABLE`.
const NO_TABLE: [u16; 2] = [1146, 1109];

/// Where MySQL 8 tells the row lock waits, and where MariaDB and MySQL 5.7
/// do. Waiting id, blocking id, table, index, mode. Limited: on one row each
/// session waits for all those before it, a thousand make half a million.
const ROW_WAITS: &str = "SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID,
        CONCAT(l.OBJECT_SCHEMA, '.', l.OBJECT_NAME), l.INDEX_NAME, l.LOCK_MODE
     FROM performance_schema.data_lock_waits w
     JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID
     LEFT JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID
     LEFT JOIN performance_schema.data_locks l
          ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID AND l.ENGINE = w.ENGINE
     WHERE r.PROCESSLIST_ID IS NOT NULL
     LIMIT 20000";
const ROW_WAITS_BEFORE_8: &str = "SELECT r.trx_mysql_thread_id, NULLIF(b.trx_mysql_thread_id, 0),
        REPLACE(l.lock_table, '`', ''), l.lock_index, l.lock_mode
     FROM information_schema.INNODB_LOCK_WAITS w
     JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id
     LEFT JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id
     LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id = w.requested_lock_id
     LIMIT 20000";

/// Every metadata lock on the objects somebody waits for.
const METADATA: &str = "SELECT t.PROCESSLIST_ID, m.LOCK_STATUS = 'PENDING', m.LOCK_TYPE,
        m.OBJECT_TYPE, m.OBJECT_SCHEMA, m.OBJECT_NAME
     FROM performance_schema.metadata_locks m
     JOIN (SELECT DISTINCT OBJECT_TYPE, OBJECT_SCHEMA, OBJECT_NAME
           FROM performance_schema.metadata_locks WHERE LOCK_STATUS = 'PENDING') p
          ON p.OBJECT_TYPE = m.OBJECT_TYPE
         AND p.OBJECT_SCHEMA <=> m.OBJECT_SCHEMA
         AND p.OBJECT_NAME <=> m.OBJECT_NAME
     JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID
     WHERE m.LOCK_STATUS IN ('PENDING', 'GRANTED')";

/// The sessions that say they wait for a lock.
const WAITING: &str = "SELECT ID FROM information_schema.PROCESSLIST
     WHERE STATE LIKE 'Waiting for % lock' AND COMMAND <> 'Daemon'";

type RowWait = (
    u64,
    Option<u64>,
    Option<String>,
    Option<String>,
    Option<String>,
);
type MetadataRow = (
    Option<u64>,
    bool,
    String,
    String,
    Option<String>,
    Option<String>,
);

pub async fn lock_waits(conn: &mut Conn) -> Result<LockWaits, MyError> {
    let mut unread = None;
    let rows = match read::<RowWait>(conn, ROW_WAITS).await? {
        Read::Rows(rows) => rows,
        Read::Denied => {
            unread = Some(LocksUnread::PerformanceSchema);
            Vec::new()
        }
        Read::NoTable => match read(conn, ROW_WAITS_BEFORE_8).await? {
            Read::Rows(rows) => rows,
            Read::Denied => {
                unread = Some(LocksUnread::Process);
                Vec::new()
            }
            Read::NoTable => Vec::new(),
        },
    };
    let mut waits: Vec<LockWait> = rows
        .into_iter()
        .map(|(waiting, blocking, table, index, mode)| LockWait {
            waiting: key(waiting),
            blocking: blocking.map(key),
            object: table.map(|t| match index {
                Some(i) => format!("{t} ({i})"),
                None => t,
            }),
            mode,
        })
        .collect();
    match read::<MetadataRow>(conn, METADATA).await? {
        Read::Rows(rows) => waits.extend(metadata_waits(&rows)),
        Read::Denied => unread = unread.or(Some(LocksUnread::PerformanceSchema)),
        Read::NoTable => {}
    }
    // Waiting, but for whom the server does not say: MariaDB with its
    // performance_schema off, the default.
    if let Read::Rows(ids) = read::<(u64,)>(conn, WAITING).await? {
        for (id,) in ids {
            if !waits.iter().any(|w| w.waiting.id == id) {
                waits.push(LockWait {
                    waiting: key(id),
                    blocking: None,
                    object: None,
                    mode: None,
                });
            }
        }
    }
    Ok(LockWaits { waits, unread })
}

fn key(id: u64) -> SessionKey {
    SessionKey { id, started: None }
}

enum Read<T> {
    Rows(Vec<T>),
    Denied,
    NoTable,
}

async fn read<T: mysql_async::prelude::FromRow>(
    conn: &mut Conn,
    sql: &str,
) -> Result<Read<T>, MyError> {
    match conn.query::<Row, _>(sql).await {
        Ok(rows) => Ok(Read::Rows(rows_as(rows)?)),
        Err(e) => match server_errno(&e) {
            Some(n) if DENIED.contains(&n) => Ok(Read::Denied),
            Some(n) if NO_TABLE.contains(&n) => Ok(Read::NoTable),
            _ => Err(e.into()),
        },
    }
}

/// Of the locks on one object, who really stops whom: a lock that is held
/// next to the one asked for is nobody's fault, and one still asked for may
/// be (new reads queue behind an `ALTER TABLE` that waits).
fn metadata_waits(rows: &[MetadataRow]) -> Vec<LockWait> {
    let mut objects: HashMap<_, Vec<&MetadataRow>> = HashMap::new();
    for row in rows {
        objects
            .entry((&row.3, &row.4, &row.5))
            .or_default()
            .push(row);
    }
    let mut waits: Vec<LockWait> = Vec::new();
    for ((kind, schema, name), locks) in objects {
        let object = match (schema, name) {
            (Some(s), Some(n)) => format!("{s}.{n}"),
            (Some(one), None) | (None, Some(one)) => one.clone(),
            (None, None) => kind.clone(),
        };
        for w in locks.iter().filter(|l| l.1) {
            let Some(waiting) = w.0 else { continue };
            for b in &locks {
                let stops = if b.1 {
                    goes_first(&b.2, &w.2)
                } else {
                    excludes(&b.2, &w.2)
                };
                if b.0 == w.0 || !stops {
                    continue;
                }
                let wait = LockWait {
                    waiting: key(waiting),
                    blocking: b.0.map(key),
                    object: Some(object.clone()),
                    mode: Some(w.2.clone()),
                };
                if !waits.contains(&wait) {
                    waits.push(wait);
                }
            }
        }
    }
    waits.sort_by_key(|w| (w.waiting.id, w.blocking.as_ref().map(|b| b.id)));
    waits
}

/// A lock `held` by one session keeps `asked` from being given to another:
/// the compatibility matrix of the server (`mdl.cc`).
fn excludes(held: &str, asked: &str) -> bool {
    let against: &[&str] = match asked {
        "INTENTION_EXCLUSIVE" => &["SHARED", "EXCLUSIVE"],
        "SHARED" | "SHARED_HIGH_PRIO" => &["INTENTION_EXCLUSIVE", "EXCLUSIVE"],
        "SHARED_READ" => &["SHARED_NO_READ_WRITE", "EXCLUSIVE"],
        "SHARED_WRITE" | "SHARED_WRITE_LOW_PRIO" => &[
            "SHARED_READ_ONLY",
            "SHARED_NO_WRITE",
            "SHARED_NO_READ_WRITE",
            "EXCLUSIVE",
        ],
        "SHARED_UPGRADABLE" => &[
            "SHARED_UPGRADABLE",
            "SHARED_NO_WRITE",
            "SHARED_NO_READ_WRITE",
            "EXCLUSIVE",
        ],
        "SHARED_READ_ONLY" => &[
            "SHARED_WRITE",
            "SHARED_WRITE_LOW_PRIO",
            "SHARED_NO_READ_WRITE",
            "EXCLUSIVE",
        ],
        "SHARED_NO_WRITE" => &[
            "SHARED_WRITE",
            "SHARED_WRITE_LOW_PRIO",
            "SHARED_UPGRADABLE",
            "SHARED_NO_WRITE",
            "SHARED_NO_READ_WRITE",
            "EXCLUSIVE",
        ],
        "SHARED_NO_READ_WRITE" => return !matches!(held, "SHARED" | "SHARED_HIGH_PRIO"),
        // EXCLUSIVE, or a kind this version does not know.
        _ => return true,
    };
    against.contains(&held)
}

/// `first`, still waiting, is served before `asked`.
fn goes_first(first: &str, asked: &str) -> bool {
    match first {
        "EXCLUSIVE" => !matches!(asked, "EXCLUSIVE" | "SHARED_HIGH_PRIO"),
        "SHARED_NO_READ_WRITE" => matches!(
            asked,
            "SHARED_READ" | "SHARED_WRITE" | "SHARED_WRITE_LOW_PRIO" | "SHARED_READ_ONLY"
        ),
        "SHARED_NO_WRITE" => matches!(asked, "SHARED_WRITE" | "SHARED_WRITE_LOW_PRIO"),
        "SHARED_READ_ONLY" => asked == "SHARED_WRITE_LOW_PRIO",
        "SHARED_WRITE" => asked == "SHARED_READ_ONLY",
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock(id: u64, pending: bool, kind: &str) -> MetadataRow {
        (
            Some(id),
            pending,
            kind.into(),
            "TABLE".into(),
            Some("shop".into()),
            Some("t".into()),
        )
    }

    fn pairs(rows: &[MetadataRow]) -> Vec<(u64, u64)> {
        metadata_waits(rows)
            .into_iter()
            .map(|w| (w.waiting.id, w.blocking.unwrap().id))
            .collect()
    }

    #[test]
    fn a_read_behind_an_alter_waits_for_it_not_for_who_holds_it_up() {
        let rows = [
            lock(1, false, "SHARED_WRITE"),
            lock(2, false, "SHARED_UPGRADABLE"),
            lock(2, true, "EXCLUSIVE"),
            lock(3, true, "SHARED_READ"),
        ];
        assert_eq!(pairs(&rows), [(2, 1), (3, 2)]);
        assert_eq!(metadata_waits(&rows)[0].object.as_deref(), Some("shop.t"));
    }

    #[test]
    fn two_alters_wait_for_the_reader_and_not_for_each_other() {
        let rows = [
            lock(1, false, "SHARED_READ"),
            lock(2, true, "EXCLUSIVE"),
            lock(3, true, "EXCLUSIVE"),
        ];
        assert_eq!(pairs(&rows), [(2, 1), (3, 1)]);
    }

    #[test]
    fn global_read_lock_stops_the_writers() {
        assert!(excludes("SHARED", "INTENTION_EXCLUSIVE"));
        assert!(!excludes("INTENTION_EXCLUSIVE", "INTENTION_EXCLUSIVE"));
    }
}
