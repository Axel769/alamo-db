//! The sessions of the server (§10.1), as the UI sees them.

use alamo_core::error::DbError;
use alamo_core::server_session::{
    LockWaits, OwnSession, ServerSession, ServerSessions, SessionKey, SessionState,
};
use serde::{Deserialize, Serialize};

use crate::Session;

#[derive(Debug, Clone, Serialize)]
pub struct ServerSessionsOut {
    pub sessions: Vec<ServerSessionOut>,
    /// `all | own_only | others_hidden`.
    pub seen: &'static str,
    /// Only if asked for.
    pub locks: Option<LocksOut>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocksOut {
    pub waits: Vec<LockWaitOut>,
    /// The missing permission: `performance_schema | process`.
    pub unread: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LockWaitOut {
    pub waiting: SessionKeyOut,
    pub blocking: Option<SessionKeyOut>,
    pub object: Option<String>,
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionKeyOut {
    pub id: u64,
    pub started: Option<String>,
}

impl From<SessionKey> for SessionKeyOut {
    fn from(key: SessionKey) -> Self {
        SessionKeyOut {
            id: key.id,
            started: key.started,
        }
    }
}

impl From<LockWaits> for LocksOut {
    fn from(locks: LockWaits) -> Self {
        LocksOut {
            unread: locks.unread.map(|u| u.as_str()),
            waits: locks
                .waits
                .into_iter()
                .map(|w| LockWaitOut {
                    waiting: w.waiting.into(),
                    blocking: w.blocking.map(Into::into),
                    object: w.object,
                    mode: w.mode,
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerSessionOut {
    pub id: u64,
    pub started: Option<String>,
    pub user: Option<String>,
    pub client: Option<String>,
    pub program: Option<String>,
    pub database: Option<String>,
    /// `active | idle | idle_in_transaction | background | hidden`.
    pub state: &'static str,
    pub detail: Option<String>,
    pub seconds: Option<u64>,
    pub transaction_seconds: Option<u64>,
    pub query: Option<String>,
    pub query_cut: bool,
    /// Opened by this Alamo.
    pub own: bool,
}

/// `own`: the connections of this Alamo, on any server; `server`: the one
/// the list is of.
fn sessions_out(
    list: ServerSessions,
    locks: Option<LockWaits>,
    own: &[OwnSession],
    server: Option<&str>,
) -> ServerSessionsOut {
    ServerSessionsOut {
        seen: list.seen.as_str(),
        locks: locks.map(Into::into),
        sessions: list
            .sessions
            .into_iter()
            .map(|s| {
                let own = own
                    .iter()
                    .any(|o| o.server.as_deref() == server && o.key == s.key);
                session_out(s, own)
            })
            .collect(),
    }
}

fn session_out(s: ServerSession, own: bool) -> ServerSessionOut {
    ServerSessionOut {
        id: s.key.id,
        started: s.key.started,
        user: s.user,
        client: s.client,
        program: s.program,
        database: s.database,
        state: s.state.as_str(),
        detail: s.detail,
        seconds: s.seconds,
        transaction_seconds: s.transaction_seconds,
        query: s.query,
        query_cut: s.query_cut,
        own,
    }
}

/// What to stop, as the user saw it when confirming.
#[derive(Debug, Clone, Deserialize)]
pub struct StopSession {
    pub id: u64,
    pub started: Option<String>,
    pub query: Option<String>,
    /// Its whole connection, not only what it runs.
    pub whole: bool,
    /// Whatever it runs by now (only with `whole`): the user has already been
    /// told that it changes, and a busy connection always would.
    pub anyway: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StopSessionOut {
    /// `done | gone | changed`: in the last two nothing was stopped.
    pub outcome: &'static str,
    /// The session as it is now, if `changed`.
    pub now: Option<ServerSessionOut>,
}

/// Does the session still do what the user confirmed? A query is stopped only
/// while it is that one; a connection may be closed also once its query is
/// over.
fn as_confirmed(stop: &StopSession, now: &ServerSessionOut) -> bool {
    let same = now.query == stop.query;
    if stop.whole {
        stop.anyway || same || now.query.is_none()
    } else {
        now.state == SessionState::Active.as_str() && same
    }
}

impl Session {
    /// This session's connections on the server, to tell them in the list of
    /// `server_sessions`.
    pub fn own_sessions(&self) -> Vec<OwnSession> {
        self.opened.lock().unwrap().own.clone()
    }

    /// The sessions open on the server (§10.1). `own`: Alamo's connections,
    /// of every profile: those on this server are marked. `locks`: also who
    /// waits for whom.
    pub async fn server_sessions(
        &self,
        own: &[OwnSession],
        locks: bool,
    ) -> Result<ServerSessionsOut, Box<DbError>> {
        let lane = self.monitor_session().await?;
        // The locks first: whoever waits is then in the list too, unless it
        // has just got what it wanted.
        let locks = match locks {
            true => Some(lane.lock_waits().await?),
            false => None,
        };
        let list = lane.server_sessions().await?;
        let server = lane.own_session().and_then(|o| o.server);
        Ok(sessions_out(list, locks, own, server.as_deref()))
    }

    /// Stops a query or closes a connection of the server, anybody's: the
    /// server decides who may (§10.1). The session is read again first, what
    /// was confirmed may be over.
    pub async fn stop_server_session(
        &self,
        stop: &StopSession,
        own: &[OwnSession],
    ) -> Result<StopSessionOut, Box<DbError>> {
        if self.read_only {
            return Err(Box::new(DbError::internal(
                "read-only profile: the sessions of the server can only be watched (§10.1)",
            )));
        }
        let gone = StopSessionOut {
            outcome: "gone",
            now: None,
        };
        let now = self
            .server_sessions(own, false)
            .await?
            .sessions
            .into_iter()
            .find(|s| s.id == stop.id && s.started == stop.started);
        let Some(now) = now else {
            return Ok(gone);
        };
        if !as_confirmed(stop, &now) {
            return Ok(StopSessionOut {
                outcome: "changed",
                now: Some(now),
            });
        }
        let key = SessionKey {
            id: stop.id,
            started: stop.started.clone(),
        };
        let lane = self.monitor_session().await?;
        if !lane.stop_server_session(&key, stop.whole).await? {
            return Ok(gone);
        }
        Ok(StopSessionOut {
            outcome: "done",
            now: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now(state: SessionState, query: Option<&str>) -> ServerSessionOut {
        ServerSessionOut {
            id: 7,
            started: None,
            user: None,
            client: None,
            program: None,
            database: None,
            state: state.as_str(),
            detail: None,
            seconds: None,
            transaction_seconds: None,
            query: query.map(str::to_owned),
            query_cut: false,
            own: false,
        }
    }

    fn stop(query: Option<&str>, whole: bool, anyway: bool) -> StopSession {
        StopSession {
            id: 7,
            started: None,
            query: query.map(str::to_owned),
            whole,
            anyway,
        }
    }

    #[test]
    fn a_query_is_stopped_only_while_it_is_the_one_confirmed() {
        let ask = stop(Some("SELECT 1"), false, false);
        use SessionState::*;
        assert!(as_confirmed(&ask, &now(Active, Some("SELECT 1"))));
        assert!(!as_confirmed(&ask, &now(Active, Some("SELECT 2"))));
        // PG keeps showing the last query of an idle session.
        assert!(!as_confirmed(&ask, &now(Idle, Some("SELECT 1"))));
        assert!(!as_confirmed(&ask, &now(Idle, None)));
        // "Anyway" is for connections: another query is never the one asked.
        let anyway = stop(Some("SELECT 1"), false, true);
        assert!(!as_confirmed(&anyway, &now(Active, Some("SELECT 2"))));
    }

    #[test]
    fn a_connection_is_closed_as_seen_or_idle_or_anyway() {
        use SessionState::*;
        let ask = stop(Some("SELECT 1"), true, false);
        assert!(as_confirmed(&ask, &now(Idle, None)));
        assert!(as_confirmed(&ask, &now(Idle, Some("SELECT 1"))));
        assert!(!as_confirmed(&ask, &now(Active, Some("SELECT 2"))));
        let idle = stop(None, true, false);
        assert!(!as_confirmed(&idle, &now(Active, Some("SELECT 2"))));
        assert!(as_confirmed(
            &stop(None, true, true),
            &now(Active, Some("SELECT 2"))
        ));
    }
}
