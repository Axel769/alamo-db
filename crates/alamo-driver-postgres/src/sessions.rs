//! The sessions of the server (§10.1).

use alamo_core::server_session::{
    LockWait, LockWaits, ServerSession, ServerSessions, SessionKey, SessionState, SessionsSeen,
    QUERY_CAP,
};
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
    let sql = format!(
        "SELECT pid, {STARTED_SQL}, usename::text,
                coalesce(client_hostname, host(client_addr)), application_name,
                datname::text, backend_type, state,
                CASE WHEN wait_event_type NOT IN ('Client', 'Activity')
                     THEN wait_event_type || ': ' || wait_event END,
                extract(epoch FROM clock_timestamp()
                        - CASE WHEN state = 'active' THEN query_start ELSE state_change END)::int8,
                extract(epoch FROM clock_timestamp() - xact_start)::int8,
                left(query, {QUERY_CAP}),
                char_length(query) > {QUERY_CAP} OR octet_length(query)
                    >= pg_size_bytes(current_setting('track_activity_query_size')) - 1
         FROM pg_catalog.pg_stat_activity
         WHERE pid <> pg_catalog.pg_backend_pid()
         ORDER BY pid"
    );
    let rows = client.query(&sql, &[]).await.map_err(PgError::from)?;
    Ok(ServerSessions {
        sessions: rows.iter().map(session).collect(),
        seen: if sees_all {
            SessionsSeen::All
        } else {
            SessionsSeen::OthersHidden
        },
    })
}

/// Stops what session `key` runs, or with `whole` closes its connection.
/// `false` = it no longer exists: the start time is checked in the same
/// statement, a process id is used again.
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
                 WHERE pid = $1 AND {STARTED_SQL} = $2"
            ),
            &[&pid, &key.started],
        )
        .await
        .map_err(PgError::from)?;
    Ok(row.is_some_and(|r| r.get(0)))
}

/// Who waits for whose lock. A wait for a row is a wait for the transaction
/// that changed it: the table is then known only from the lock on the row the
/// first in line holds.
pub async fn lock_waits(client: &Client) -> Result<LockWaits, PgError> {
    let sql = format!(
        "SELECT w.pid, w.started, b.pid, b.started, l.object, l.mode
         FROM (SELECT DISTINCT pid FROM pg_catalog.pg_locks WHERE NOT granted) p
         JOIN (SELECT pid, {STARTED_SQL} AS started FROM pg_catalog.pg_stat_activity) w
              ON w.pid = p.pid
         CROSS JOIN LATERAL
              (SELECT DISTINCT unnest(pg_catalog.pg_blocking_pids(p.pid)) AS pid) x
         LEFT JOIN (SELECT pid, {STARTED_SQL} AS started FROM pg_catalog.pg_stat_activity) b
              ON b.pid = x.pid
         LEFT JOIN LATERAL
              (SELECT max(k.relation::regclass::text)
                          FILTER (WHERE k.database = d.oid) AS object,
                      max(k.mode) FILTER (WHERE NOT k.granted) AS mode
               FROM pg_catalog.pg_locks k, pg_catalog.pg_database d
               WHERE k.pid = p.pid AND d.datname = current_database()
                     AND (NOT k.granted OR k.locktype = 'tuple')) l ON true
         ORDER BY w.pid, b.pid"
    );
    let rows = client.query(&sql, &[]).await.map_err(PgError::from)?;
    let key = |row: &Row, i: usize| {
        Some(SessionKey {
            id: u64::try_from(row.get::<_, Option<i32>>(i)?).ok()?,
            started: row.get(i + 1),
        })
    };
    Ok(LockWaits {
        waits: rows
            .iter()
            .filter_map(|row| {
                Some(LockWait {
                    waiting: key(row, 0)?,
                    // None: a prepared transaction, which has no session.
                    blocking: key(row, 2),
                    object: row.get(4),
                    mode: row.get(5),
                })
            })
            .collect(),
        unread: None,
    })
}

fn session(row: &Row) -> ServerSession {
    let text = |i: usize| {
        row.get::<_, Option<String>>(i)
            .filter(|s| !s.trim().is_empty())
    };
    let backend_type = text(6);
    let state = state_of(
        backend_type.as_deref(),
        row.get::<_, Option<&str>>(7).unwrap_or_default(),
    );
    let seconds = |i: usize| {
        row.get::<_, Option<i64>>(i)
            .map(|s| u64::try_from(s).unwrap_or(0))
    };
    let hidden = state == SessionState::Hidden;
    ServerSession {
        key: SessionKey {
            id: u64::try_from(row.get::<_, i32>(0)).unwrap_or(0),
            started: row.get(1),
        },
        user: text(2),
        client: text(3),
        program: text(4),
        database: text(5),
        state,
        detail: match state {
            SessionState::Background => backend_type,
            _ => text(8),
        },
        seconds: seconds(9),
        transaction_seconds: seconds(10),
        // To a user that may not see it the column says
        // "<insufficient privilege>".
        query: text(11).filter(|_| !hidden),
        query_cut: !hidden && row.get::<_, Option<bool>>(12).unwrap_or(false),
    }
}

fn state_of(backend_type: Option<&str>, state: &str) -> SessionState {
    match (backend_type, state) {
        (Some("client backend"), "idle") => SessionState::Idle,
        (Some("client backend"), "") => SessionState::Hidden,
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
        assert_eq!(state_of(None, ""), SessionState::Hidden);
        assert_eq!(state_of(Some("walwriter"), ""), SessionState::Background);
        assert_eq!(
            state_of(Some("autovacuum worker"), "active"),
            SessionState::Background
        );
    }
}
