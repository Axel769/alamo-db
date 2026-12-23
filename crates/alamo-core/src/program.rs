//! Stored programs beyond the list of the tree (§10): which one, and its code.

use crate::schema_info::ProgramKind;

/// One stored program or trigger on the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramRef {
    pub schema: String,
    pub name: String,
    pub kind: ProgramKind,
    /// `ProgramInfo::arguments`: part of the identity on PostgreSQL.
    pub arguments: Option<String>,
    /// The table of a trigger, which PostgreSQL names it by.
    pub table: Option<String>,
}

/// The code of a program, as the statement that creates it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramSource {
    pub code: String,
}
