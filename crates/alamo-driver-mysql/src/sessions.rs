//! The sessions of the server (§10.1).

use std::collections::HashMap;

use alamo_core::server_session::{
    ServerSession, ServerSessions, SessionKey, SessionState, SessionsSeen, QUERY_CAP,
};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row};

use crate::error::{rows_as, MyError};

/// `ER_SPECIFIC_ACCESS_DENIED_ERROR`: a named privilege is missing.
const PRIVILEGE_MISSING: u16 = 1227;

/// `ER_NO_SUCH_THREAD`.
const NO_SUCH_THREAD: u16 = 1094;
/// `ER_KILL_DENIED_ERROR`: somebody else's thread.
const KILL_DENIED: u16 = 1095;
/// `ER_SP_DOES_NOT_EXIST`, `ER_PROCACCESS_DENIED_ERROR`.
const PROCEDURE_UNUSABLE: [u16; 2] = [1305, 1370];

/// Row of `PROCESSLIST`: id, user, host, database, command, seconds, state,
/// query, whether it was cut.
type ProcessRow = (
    u64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<bool>,
);

pub async fn sessions(conn: &mut Conn) -> Result<ServerSessions, MyError> {
    let transactions = transactions(conn).await?;
    // MySQL itself stops the column at 65,535 bytes, or at the last whole
    // character before, without saying so.
    let rows: Vec<ProcessRow> = conn
        .query::<Row, _>(format!(
            "SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, {QUERY_CAP}),
                    CHAR_LENGTH(INFO) > {QUERY_CAP} OR LENGTH(INFO) >= 65532
             FROM information_schema.PROCESSLIST
             WHERE ID <> CONNECTION_ID()
             ORDER BY ID"
        ))
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let seen = match transactions {
        Some(_) => SessionsSeen::All,
        None => SessionsSeen::OwnOnly,
    };
    let transactions = transactions.unwrap_or_default();
    Ok(ServerSessions {
        sessions: rows
            .into_iter()
            .map(|row| session(row, &transactions))
            .collect(),
        seen,
    })
}

/// Stops what session `id` runs, or with `whole` closes its connection.
/// `false` = it no longer exists.
///
/// Amazon RDS gives nobody the privilege to `KILL` the sessions of others:
/// its own procedures do it, for who may execute them. They are tried after
/// a refusal, so that no server has to be recognised beforehand.
pub async fn stop_session(conn: &mut Conn, id: u64, whole: bool) -> Result<bool, StopError> {
    let (kill, procedure) = if whole {
        ("KILL", "mysql.rds_kill")
    } else {
        ("KILL QUERY", "mysql.rds_kill_query")
    };
    let refused = match conn.query_drop(format!("{kill} {id}")).await {
        Ok(()) => return Ok(true),
        Err(e) => match server_errno(&e) {
            Some(NO_SUCH_THREAD) => return Ok(false),
            Some(KILL_DENIED | PRIVILEGE_MISSING) => e,
            _ => return Err(StopError::Other(e.into())),
        },
    };
    match conn.query_drop(format!("CALL {procedure}({id})")).await {
        Ok(()) => Ok(true),
        Err(e) => match server_errno(&e) {
            Some(NO_SUCH_THREAD) => Ok(false),
            // The procedure itself is refused the sessions of a system account.
            Some(KILL_DENIED | PRIVILEGE_MISSING) => Err(StopError::NotAllowed(e.into())),
            Some(n) if PROCEDURE_UNUSABLE.contains(&n) => {
                Err(StopError::NotAllowed(refused.into()))
            }
            _ => Err(StopError::Other(e.into())),
        },
    }
}

#[derive(Debug)]
pub enum StopError {
    /// This user may not stop the sessions of others: the server's refusal.
    NotAllowed(MyError),
    Other(MyError),
}

pub(crate) fn server_errno(e: &mysql_async::Error) -> Option<u16> {
    match e {
        mysql_async::Error::Server(e) => Some(e.code),
        _ => None,
    }
}

/// Seconds since the open transactions began, by connection. `None`: the user
/// has no `PROCESS`, the same privilege `PROCESSLIST` asks to show the
/// others' sessions, but without a word when it is missing.
///
/// `trx_started` is in the server machine's time zone, `NOW()` in the
/// session's. InnoDB answers from a copy up to 100 ms old.
async fn transactions(conn: &mut Conn) -> Result<Option<HashMap<u64, u64>>, MyError> {
    let rows = conn
        .query::<Row, _>(
            "SELECT trx_mysql_thread_id,
                    TIMESTAMPDIFF(SECOND, trx_started,
                                  CONVERT_TZ(NOW(), @@session.time_zone, 'SYSTEM'))
             FROM information_schema.INNODB_TRX",
        )
        .await
        .map_err(MyError::from);
    let rows: Vec<(u64, Option<i64>)> = match rows {
        Ok(rows) => rows_as(rows)?,
        Err(MyError(mysql_async::Error::Server(e))) if e.code == PRIVILEGE_MISSING => {
            return Ok(None)
        }
        Err(e) => return Err(e),
    };
    Ok(Some(
        rows.into_iter()
            .map(|(id, secs)| (id, seconds(secs).unwrap_or(0)))
            .collect(),
    ))
}

/// The server's clock may have moved back: never a negative duration.
fn seconds(s: Option<i64>) -> Option<u64> {
    s.map(|s| u64::try_from(s).unwrap_or(0))
}

fn session(row: ProcessRow, transactions: &HashMap<u64, u64>) -> ServerSession {
    let (id, user, host, database, command, time, state, query, cut) = row;
    let command = command.unwrap_or_default();
    let transaction_seconds = transactions.get(&id).copied();
    let kind = state_of(
        &command,
        user.as_deref().unwrap_or_default(),
        transaction_seconds.is_some(),
    );
    let text = |s: Option<String>| s.filter(|s| !s.trim().is_empty());
    ServerSession {
        key: SessionKey { id, started: None },
        user,
        // `host:port`: the port changes at every connection.
        client: text(host).map(|h| match h.rsplit_once(':') {
            Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name.to_owned(),
            _ => h,
        }),
        program: None,
        database,
        state: kind,
        // Without a state the command says something ("Prepare", "Killed"),
        // unless it only repeats what `state` already is.
        detail: text(state)
            .or_else(|| Some(command).filter(|c| !matches!(c.as_str(), "Sleep" | "Query" | ""))),
        seconds: seconds(time),
        transaction_seconds,
        query: text(query),
        query_cut: cut.unwrap_or(false),
    }
}

fn state_of(command: &str, user: &str, in_transaction: bool) -> SessionState {
    match command {
        "Daemon" | "Binlog Dump" | "Binlog Dump GTID" | "Slave_IO" | "Slave_SQL"
        | "Slave_worker" => SessionState::Background,
        _ if matches!(user, "system user" | "event_scheduler") => SessionState::Background,
        "Sleep" if in_transaction => SessionState::IdleInTransaction,
        "Sleep" => SessionState::Idle,
        _ => SessionState::Active,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(host: &str, command: &str, state: &str) -> ProcessRow {
        (
            7,
            Some("app".into()),
            Some(host.into()),
            None,
            Some(command.into()),
            Some(-3),
            Some(state.into()),
            None,
            None,
        )
    }

    #[test]
    fn state_from_command_user_and_transaction() {
        assert_eq!(state_of("Sleep", "app", false), SessionState::Idle);
        assert_eq!(
            state_of("Sleep", "app", true),
            SessionState::IdleInTransaction
        );
        assert_eq!(state_of("Query", "app", true), SessionState::Active);
        assert_eq!(state_of("Killed", "app", false), SessionState::Active);
        assert_eq!(
            state_of("Daemon", "event_scheduler", false),
            SessionState::Background
        );
        assert_eq!(
            state_of("Query", "system user", false),
            SessionState::Background
        );
        assert_eq!(
            state_of("Binlog Dump", "repl", false),
            SessionState::Background
        );
    }

    #[test]
    fn client_without_port_and_no_negative_time() {
        let none = HashMap::new();
        let of = |h: &str| session(row(h, "Query", ""), &none).client;
        assert_eq!(of("10.0.3.12:51234").as_deref(), Some("10.0.3.12"));
        assert_eq!(of("localhost").as_deref(), Some("localhost"));
        assert_eq!(of("2001:db8::1:51234").as_deref(), Some("2001:db8::1"));
        assert_eq!(of("").as_deref(), None);
        assert_eq!(session(row("h", "Query", ""), &none).seconds, Some(0));
    }

    #[test]
    fn detail_is_the_state_or_a_telling_command() {
        let none = HashMap::new();
        let of = |c: &str, s: &str| session(row("h", c, s), &none).detail;
        assert_eq!(of("Query", "updating").as_deref(), Some("updating"));
        assert_eq!(of("Killed", "").as_deref(), Some("Killed"));
        assert_eq!(of("Sleep", ""), None);
        assert_eq!(of("Query", ""), None);
    }
}
