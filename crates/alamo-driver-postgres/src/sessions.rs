//! The sessions of the server (§10.1).

use alamo_core::server_session::{
    LockWait, LockWaits, ServerSession, ServerSessions, SessionKey, SessionState, SessionsSeen,
    LOCK_WAITS_CAP, QUERY_CAP,
};
use tokio_postgres::types::FromSql;
use tokio_postgres::{Client, Row};

use crate::error::PgError;

/// `backend_start` as part of a `SessionKey`: a number, because the text of a
/// timestamp follows the time zone and date style of who reads it.
pub(crate) const STARTED_SQL: &str = "extract(epoch from backend_start)::text";

pub async fn sessions(client: &Client) -> Result<ServerSessions, PgError> {
    let sees_all: bool = client
        .query_one(
            "SELECT pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE')",
            &[],
        )
        .await
        .map_err(PgError::from)?
        .get(0);
    // As bytes, and cut as bytes: they are in the encoding of the database of
    // each session, which nobody converts to that of this one. Read as text,
    // one accent typed elsewhere would lose the whole list.
    let sql = format!(
        "SELECT pid, {STARTED_SQL}, textsend(usename::text),
                textsend(coalesce(client_hostname, host(client_addr))),
                textsend(application_name), textsend(datname::text), backend_type, state,
                CASE WHEN wait_event_type NOT IN ('Client', 'Activity')
                     THEN wait_event_type || ': ' || wait_event END,
                extract(epoch FROM clock_timestamp()
                        - CASE WHEN state = 'active' THEN query_start ELSE state_change END)::int8,
                extract(epoch FROM clock_timestamp() - xact_start)::int8,
                substring(textsend(query) FOR {QUERY_CAP}),
                octet_length(query) > least({QUERY_CAP},
                    (SELECT setting::int - 5 FROM pg_catalog.pg_settings
                     WHERE name = 'track_activity_query_size'))
         FROM pg_catalog.pg_stat_activity
         WHERE pid <> pg_catalog.pg_backend_pid()
         ORDER BY pid"
    );
    let rows = client.query(&sql, &[]).await.map_err(PgError::from)?;
    Ok(ServerSessions {
        sessions: rows.iter().map(session).collect::<Result<_, _>>()?,
        seen: if sees_all {
            SessionsSeen::All
        } else {
            SessionsSeen::OthersHidden
        },
    })
}

/// Stops what session `key` runs, or with `whole` closes its connection.
/// `false` = it no longer exists: the start time is checked in the same
/// statement, a process id is used again. Of a session the user may not look
/// into the server hides the start time too: there both are NULL.
pub async fn stop_session(client: &Client, key: &SessionKey, whole: bool) -> Result<bool, PgError> {
    let stop = if whole {
        "pg_terminate_backend"
    } else {
        "pg_cancel_backend"
    };
    let Ok(pid) = i32::try_from(key.id) else {
        return Ok(false);
    };
    let row = client
        .query_opt(
            &format!(
                "SELECT pg_catalog.{stop}(pid) FROM pg_catalog.pg_stat_activity
                 WHERE pid = $1 AND {STARTED_SQL} IS NOT DISTINCT FROM $2"
            ),
            &[&pid, &key.started],
        )
        .await
        .map_err(PgError::from)?;
    row.map_or(Ok(false), |r| column(&r, 0))
}

/// Who waits for whose lock. A wait for a row is a wait for the transaction
/// that changed it: the table is then known only from the lock on the row the
/// first in line holds.
pub async fn lock_waits(client: &Client) -> Result<LockWaits, PgError> {
    // Of each session its first blockers, those that hold the lock before
    // those that only come first: over the cap nobody disappears.
    let sql = format!(
        "SELECT p.pid, w.started, b.pid, b.started, l.object, p.cut
         FROM (SELECT pid, blockers[1:most] AS blockers, cardinality(blockers) > most AS cut
               FROM (SELECT pid, pg_catalog.pg_blocking_pids(pid) AS blockers,
                            greatest(1, {LOCK_WAITS_CAP} / count(*) OVER ())::int AS most
                     FROM (SELECT DISTINCT pid FROM pg_catalog.pg_locks WHERE NOT granted) q) q) p
         JOIN (SELECT pid, {STARTED_SQL} AS started FROM pg_catalog.pg_stat_activity) w
              ON w.pid = p.pid
         CROSS JOIN LATERAL (SELECT DISTINCT unnest(p.blockers) AS pid) x
         LEFT JOIN (SELECT pid, {STARTED_SQL} AS started FROM pg_catalog.pg_stat_activity) b
              ON b.pid = x.pid
         LEFT JOIN (SELECT k.pid, textsend(max(k.relation::regclass::text)) AS object
                    FROM pg_catalog.pg_locks k
                    JOIN pg_catalog.pg_database d
                         ON d.oid = k.database AND d.datname = current_database()
                    WHERE NOT k.granted OR k.locktype = 'tuple'
                    GROUP BY k.pid) l ON l.pid = p.pid
         ORDER BY p.pid, b.pid"
    );
    let rows = client.query(&sql, &[]).await.map_err(PgError::from)?;
    let mut waits = Vec::with_capacity(rows.len());
    let mut cut = false;
    for row in &rows {
        let blocking = match column::<Option<i32>>(row, 2)? {
            Some(_) => Some(key(row, 2)?),
            // A prepared transaction, which has no session.
            None => None,
        };
        waits.push(LockWait {
            waiting: key(row, 0)?,
            blocking,
            object: text(row, 4)?,
        });
        cut |= column::<bool>(row, 5)?;
    }
    Ok(LockWaits {
        waits,
        cut,
        unread: None,
    })
}

/// An error where `Row::get` would panic, which closes the app.
fn column<'a, T: FromSql<'a>>(row: &'a Row, i: usize) -> Result<T, PgError> {
    row.try_get(i).map_err(PgError::from)
}

/// A text column read as bytes, `None` if it says nothing.
fn text(row: &Row, i: usize) -> Result<Option<String>, PgError> {
    Ok(column::<Option<&[u8]>>(row, i)?.and_then(readable))
}

/// What cannot be read in UTF-8 becomes `U+FFFD`; a character cut in half at
/// the end goes away.
fn readable(bytes: &[u8]) -> Option<String> {
    let end = match std::str::from_utf8(bytes) {
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        _ => bytes.len(),
    };
    let text = String::from_utf8_lossy(&bytes[..end]).into_owned();
    (!text.trim().is_empty()).then_some(text)
}

/// The session of columns `i`, its process id, and `i + 1`, its start.
fn key(row: &Row, i: usize) -> Result<SessionKey, PgError> {
    Ok(SessionKey {
        id: u64::try_from(column::<i32>(row, i)?).unwrap_or(0),
        started: column(row, i + 1)?,
    })
}

fn session(row: &Row) -> Result<ServerSession, PgError> {
    let backend_type: Option<String> = column(row, 6)?;
    let state = state_of(
        backend_type.as_deref(),
        column::<Option<&str>>(row, 7)?.unwrap_or_default(),
    );
    let seconds = |i: usize| -> Result<Option<u64>, PgError> {
        Ok(column::<Option<i64>>(row, i)?.map(|s| u64::try_from(s).unwrap_or(0)))
    };
    let hidden = state == SessionState::Hidden;
    Ok(ServerSession {
        key: key(row, 0)?,
        user: text(row, 2)?,
        client: text(row, 3)?,
        program: text(row, 4)?,
        database: text(row, 5)?,
        state,
        detail: match state {
            SessionState::Background => backend_type,
            _ => column(row, 8)?,
        },
        seconds: seconds(9)?,
        transaction_seconds: seconds(10)?,
        // To a user that may not see it the column says
        // "<insufficient privilege>".
        query: text(row, 11)?.filter(|_| !hidden),
        query_cut: !hidden && column::<Option<bool>>(row, 12)?.unwrap_or(false),
    })
}

fn state_of(backend_type: Option<&str>, state: &str) -> SessionState {
    match (backend_type, state) {
        (Some("client backend"), "idle") => SessionState::Idle,
        // "disabled": the server is told not to keep track (`track_activities`).
        (Some("client backend"), "" | "disabled") => SessionState::Hidden,
        (Some("client backend"), s) if s.starts_with("idle in transaction") => {
            SessionState::IdleInTransaction
        }
        (Some("client backend"), _) => SessionState::Active,
        (Some(_), _) => SessionState::Background,
        (None, _) => SessionState::Hidden,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_from_the_kind_of_process() {
        let client = Some("client backend");
        assert_eq!(state_of(client, "active"), SessionState::Active);
        assert_eq!(state_of(client, "idle"), SessionState::Idle);
        assert_eq!(
            state_of(client, "idle in transaction (aborted)"),
            SessionState::IdleInTransaction
        );
        assert_eq!(state_of(client, ""), SessionState::Hidden);
        assert_eq!(state_of(client, "disabled"), SessionState::Hidden);
        assert_eq!(state_of(None, ""), SessionState::Hidden);
        assert_eq!(state_of(Some("walwriter"), ""), SessionState::Background);
        assert_eq!(
            state_of(Some("autovacuum worker"), "active"),
            SessionState::Background
        );
    }

    #[test]
    fn text_in_another_encoding_or_cut_in_half() {
        assert_eq!(
            readable(b"/* caff\xe8 */").as_deref(),
            Some("/* caff\u{fffd} */")
        );
        assert_eq!(readable("perché".as_bytes()).as_deref(), Some("perché"));
        assert_eq!(
            readable(&"perché".as_bytes()[..6]).as_deref(),
            Some("perch")
        );
        assert_eq!(readable(b" "), None);
    }
}
