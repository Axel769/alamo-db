//! Who waits for whose lock (§10.1): the row locks of InnoDB and the
//! metadata locks of the server (a table being altered while in use).

use std::collections::{HashMap, HashSet};

use alamo_core::server_session::{LockWait, LockWaits, LocksUnread, SessionKey, LOCK_WAITS_CAP};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row};

use crate::error::{row_as, rows_as, MyError};
use crate::sessions::server_errno;

/// `ER_SPECIFIC_ACCESS_DENIED_ERROR`, `ER_TABLEACCESS_DENIED_ERROR`.
const DENIED: [u16; 2] = [1227, 1142];
/// `ER_NO_SUCH_TABLE`, `ER_UNKNOWN_TABLE`.
const NO_TABLE: [u16; 2] = [1146, 1109];

/// Where MySQL 8 tells the row lock waits, and where MariaDB and MySQL 5.7
/// do. Waiting id, blocking id, table, index.
const ROW_WAITS: &str = "SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID,
        CONCAT(l.OBJECT_SCHEMA, '.', l.OBJECT_NAME), l.INDEX_NAME
     FROM performance_schema.data_lock_waits w
     JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID
     LEFT JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID
     LEFT JOIN performance_schema.data_locks l
          ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID AND l.ENGINE = w.ENGINE
     WHERE r.PROCESSLIST_ID IS NOT NULL";
const ROW_WAITS_BEFORE_8: &str = "SELECT r.trx_mysql_thread_id, NULLIF(b.trx_mysql_thread_id, 0),
        REPLACE(l.lock_table, '`', ''), l.lock_index
     FROM information_schema.INNODB_LOCK_WAITS w
     JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id
     LEFT JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id
     LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id = w.requested_lock_id";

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

/// The sessions that say they wait for one, whoever has it: of a row (those
/// are "updating" like any other for `PROCESSLIST`), and of the rest.
const WAITING_ROW: &str =
    "SELECT trx_mysql_thread_id FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'";
const WAITING_OTHER: &str = "SELECT ID FROM information_schema.PROCESSLIST
     WHERE COMMAND <> 'Daemon'
       AND (STATE LIKE 'Waiting for % lock' OR STATE IN ('Waiting for table flush', 'User lock'))";

type RowWait = (u64, Option<u64>, Option<String>, Option<String>);
type MetadataRow = (
    Option<u64>,
    bool,
    String,
    String,
    Option<String>,
    Option<String>,
);

pub async fn lock_waits(conn: &mut Conn) -> Result<LockWaits, MyError> {
    // One more than the cap, to know that there were more.
    let limit = format!(" LIMIT {}", LOCK_WAITS_CAP + 1);
    let mut denied = None;
    // Who may not read `performance_schema` is denied also the tables it does
    // not have: only the old ones tell which server this is.
    let mut rows = match read::<RowWait>(conn, &format!("{ROW_WAITS}{limit}")).await? {
        Read::Rows(rows) => rows,
        first => match read(conn, &format!("{ROW_WAITS_BEFORE_8}{limit}")).await? {
            Read::Rows(rows) => rows,
            Read::Denied => {
                denied = Some(LocksUnread::Process);
                Vec::new()
            }
            Read::NoTable => {
                if matches!(first, Read::Denied) {
                    denied = Some(LocksUnread::PerformanceSchema);
                }
                Vec::new()
            }
        },
    };
    let cut = rows.len() > LOCK_WAITS_CAP;
    rows.truncate(LOCK_WAITS_CAP);
    let mut waits: Vec<LockWait> = rows
        .into_iter()
        .map(|(waiting, blocking, table, index)| LockWait {
            waiting: key(waiting),
            blocking: blocking.map(key),
            object: table.map(|t| match index {
                Some(i) => format!("{t} ({i})"),
                None => t,
            }),
        })
        .collect();
    match read::<MetadataRow>(conn, METADATA).await? {
        Read::Rows(rows) => waits.extend(metadata_waits(&rows)),
        Read::Denied => denied = denied.or(Some(LocksUnread::PerformanceSchema)),
        Read::NoTable => {}
    }
    let unnamed = add_unnamed(conn, &mut waits).await?;
    let unread = match unnamed {
        Unnamed::None => None,
        Unnamed::Some if !performance_schema_on(conn).await? => Some(LocksUnread::NotKept),
        Unnamed::Some => denied,
        Unnamed::Unknown => Some(LocksUnread::Process),
    };
    Ok(LockWaits { waits, cut, unread })
}

/// Sessions that wait for somebody the queries did not name.
enum Unnamed {
    None,
    Some,
    /// Without `PROCESS` the server does not say who waits for a row.
    Unknown,
}

async fn add_unnamed(conn: &mut Conn, waits: &mut Vec<LockWait>) -> Result<Unnamed, MyError> {
    let named: HashSet<u64> = waits.iter().map(|w| w.waiting.id).collect();
    let mut unnamed = Unnamed::None;
    let mut add = |ids: Vec<(u64,)>| {
        for (id,) in ids {
            if !named.contains(&id) {
                waits.push(LockWait {
                    waiting: key(id),
                    blocking: None,
                    object: None,
                });
                unnamed = Unnamed::Some;
            }
        }
    };
    if let Read::Rows(ids) = read(conn, WAITING_OTHER).await? {
        add(ids);
    }
    match read(conn, WAITING_ROW).await? {
        Read::Rows(ids) => add(ids),
        _ => unnamed = Unnamed::Unknown,
    }
    Ok(unnamed)
}

async fn performance_schema_on(conn: &mut Conn) -> Result<bool, MyError> {
    let on = conn
        .query_first::<Row, _>("SELECT @@performance_schema")
        .await
        .map_err(MyError::from)?
        .map(row_as::<(i64,)>)
        .transpose()?;
    Ok(on.is_some_and(|(on,)| on != 0))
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
                waits.push(LockWait {
                    waiting: key(waiting),
                    blocking: b.0.map(key),
                    object: Some(object.clone()),
                });
            }
        }
    }
    waits.sort_by_key(|w| {
        let blocking = w.blocking.as_ref().map(|b| b.id);
        (w.waiting.id, blocking, w.object.clone())
    });
    // Two locks of one session on the same object are one reason to wait.
    waits.dedup();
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
        // MariaDB's: the changes to tables go together, only a backup and the
        // global read lock stop them.
        _ if backup_change(asked) => return !backup_change(held),
        // EXCLUSIVE, or a kind this version does not know.
        _ => return true,
    };
    against.contains(&held)
}

fn backup_change(kind: &str) -> bool {
    matches!(
        kind,
        "BACKUP_DML"
            | "BACKUP_TRANS_DML"
            | "BACKUP_SYS_DML"
            | "BACKUP_DDL"
            | "BACKUP_ALTER_COPY"
            | "BACKUP_COMMIT"
    )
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
        // A global read lock or a backup, before new changes.
        "SHARED" => asked == "INTENTION_EXCLUSIVE",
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
        // Also while it still waits: the new writers queue behind it.
        assert!(goes_first("SHARED", "INTENTION_EXCLUSIVE"));
        // MariaDB's own names for the same.
        assert!(excludes("BACKUP_FTWRL2", "BACKUP_DML"));
        assert!(!excludes("BACKUP_TRANS_DML", "BACKUP_DML"));
        assert!(excludes("BACKUP_DML", "BACKUP_FTWRL1"));
    }
}
