//! The sessions of the server (§10.1), as the UI sees them.

use alamo_core::server_session::{OwnSession, ServerSession, ServerSessions};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct ServerSessionsOut {
    pub sessions: Vec<ServerSessionOut>,
    /// `all | own_only | others_hidden`.
    pub seen: &'static str,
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
pub(crate) fn sessions_out(
    list: ServerSessions,
    own: &[OwnSession],
    server: Option<&str>,
) -> ServerSessionsOut {
    ServerSessionsOut {
        seen: list.seen.as_str(),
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
