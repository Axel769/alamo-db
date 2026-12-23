//! The sessions open on a server (§10.1), as every engine can tell them:
//! whose they are, what they run and since when.

/// Longest query text read for one session, in characters (bytes on PG): the list is read
/// again every few seconds and an `INSERT` may carry megabytes.
pub const QUERY_CAP: usize = 60_000;

/// Most pairs of sessions read to tell who waits for whom: on one row each
/// waits for all those before it, a thousand make half a million.
pub const LOCK_WAITS_CAP: usize = 20_000;

/// Which session: the id alone is not enough where the server gives it to
/// another one later (PG, a process id).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SessionKey {
    pub id: u64,
    /// When it was opened, as the server writes it. `None` where an id is
    /// never used twice in one life of the server (MySQL).
    pub started: Option<String>,
}

/// A connection of Alamo's own, to tell it in the list. The key means
/// something on its server only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnSession {
    /// `None` = the server has no id of its own (PG): there `started`, to
    /// the microsecond, is enough.
    pub server: Option<String>,
    /// When the server started, Unix seconds, give or take a few: after a
    /// restart the ids begin again (MySQL).
    pub server_start: Option<i64>,
    pub key: SessionKey,
}

impl OwnSession {
    pub fn same_server(&self, other: &OwnSession) -> bool {
        self.server == other.server
            && match (self.server_start, other.server_start) {
                (Some(a), Some(b)) => same_start(a, b),
                (a, b) => a == b,
            }
    }
}

/// Two start times of a server, in Unix seconds, are the same start: they
/// come from its uptime, read with some latency.
pub fn same_start(a: i64, b: i64) -> bool {
    (a - b).abs() <= 5
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Active,
    Idle,
    /// Runs nothing but holds a transaction, with its locks.
    IdleInTransaction,
    /// A process of the server itself, or a replica reading from it.
    Background,
    /// The server does not say it to this user.
    Hidden,
}

impl SessionState {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionState::Active => "active",
            SessionState::Idle => "idle",
            SessionState::IdleInTransaction => "idle_in_transaction",
            SessionState::Background => "background",
            SessionState::Hidden => "hidden",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSession {
    pub key: SessionKey,
    pub user: Option<String>,
    /// Address it comes from. `None` = the server's own machine, or hidden.
    pub client: Option<String>,
    /// Name the program gave itself (PG `application_name`).
    pub program: Option<String>,
    pub database: Option<String>,
    pub state: SessionState,
    /// What it is doing or waiting for, in the server's words.
    pub detail: Option<String>,
    /// How long it has been in this state.
    pub seconds: Option<u64>,
    /// How long its transaction has been open.
    pub transaction_seconds: Option<u64>,
    /// What it runs; of an idle one, the last thing it ran where the server
    /// remembers it (PG).
    pub query: Option<String>,
    /// The text ends before the query does (`QUERY_CAP` or the server's own
    /// limit).
    pub query_cut: bool,
}

/// How much of the others' sessions the user may see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionsSeen {
    All,
    /// Only the user's own are listed (MySQL without `PROCESS`).
    OwnOnly,
    /// All are listed, the others' without what they do (PG without
    /// `pg_read_all_stats`).
    OthersHidden,
}

impl SessionsSeen {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionsSeen::All => "all",
            SessionsSeen::OwnOnly => "own_only",
            SessionsSeen::OthersHidden => "others_hidden",
        }
    }
}

/// The list, without the connection that read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSessions {
    pub sessions: Vec<ServerSession>,
    pub seen: SessionsSeen,
}

/// One session waits for a lock another one holds, or will get first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockWait {
    pub waiting: SessionKey,
    /// `None` = the server does not say who.
    pub blocking: Option<SessionKey>,
    /// What is locked: "shop.orders (PRIMARY)".
    pub object: Option<String>,
}

/// Why some locks are missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocksUnread {
    /// The server does not keep them: `performance_schema` is off.
    NotKept,
    /// The user needs `SELECT` on `performance_schema`.
    PerformanceSchema,
    /// The user needs `PROCESS`.
    Process,
}

impl LocksUnread {
    pub fn as_str(self) -> &'static str {
        match self {
            LocksUnread::NotKept => "not_kept",
            LocksUnread::PerformanceSchema => "performance_schema",
            LocksUnread::Process => "process",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockWaits {
    pub waits: Vec<LockWait>,
    /// They were more than `LOCK_WAITS_CAP`: only some are here.
    pub cut: bool,
    pub unread: Option<LocksUnread>,
}
