//! Shape of a table for the structure editor (§9.5.8): what the drivers read
//! from the catalog and what the change SQL is generated from.
//!
//! One model for both directions on purpose: the editor starts from a copy of
//! what was read and changes it, so a field the user did not touch comes back
//! exactly as the server described it.

use crate::schema_info::ForeignKey;

/// A table as the editor sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableDef {
    pub schema: String,
    pub name: String,
    pub columns: Vec<ColumnDef>,
    pub primary_key: Option<KeyDef>,
    /// Every index but the primary key's, unique constraints included.
    pub indexes: Vec<IndexDef>,
    /// Outgoing foreign keys only (the ones this table declares).
    pub foreign_keys: Vec<ForeignKey>,
    pub comment: Option<String>,
    /// Storage engine (MySQL/MariaDB). `None` where the engine has none.
    pub engine: Option<String>,
    /// Table default collation (MySQL/MariaDB). `None` where the engine has none.
    pub collation: Option<String>,
}

/// A column definition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnDef {
    /// Position in the table as read (0-based), `None` for a column the
    /// editor added. Changes are matched by this, never by name (§4.3): a
    /// renamed column is still the same column.
    pub origin: Option<u32>,
    pub name: String,
    /// The type as the server writes it, and as the user types it.
    pub data_type: String,
    pub nullable: bool,
    /// Default as an SQL expression (`'abc'`, `0`, `CURRENT_TIMESTAMP`),
    /// never as a bare value: a string default comes quoted.
    pub default: Option<String>,
    /// MySQL `AUTO_INCREMENT`, PostgreSQL identity column.
    pub auto_increment: bool,
    /// Generated column: its expression and whether it is stored. Read only:
    /// the editor keeps it as it is.
    pub generated: Option<Generated>,
    /// MySQL `ON UPDATE` expression (`CURRENT_TIMESTAMP`).
    pub on_update: Option<String>,
    pub comment: Option<String>,
    /// Column collation where the engine has one per column (MySQL/MariaDB).
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Generated {
    pub expression: String,
    pub stored: bool,
}

/// Primary key: the constraint name (`PRIMARY` on MySQL) and its columns in
/// key order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyDef {
    pub name: String,
    pub columns: Vec<String>,
}

/// An index. `columns` holds plain column names in index order; an index
/// with anything more (expressions, prefixes, descending parts, a `WHERE`,
/// included columns) has `advanced` set and `definition` describes it: the
/// editor shows it and can drop it, but does not rebuild it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    /// Access method (`btree`, `hash`, `gin`…) as the server names it.
    pub method: Option<String>,
    /// PostgreSQL: the index backs a `UNIQUE` constraint, dropped with
    /// `DROP CONSTRAINT` rather than `DROP INDEX`.
    pub constraint: bool,
    pub advanced: bool,
    /// The index as text, for display.
    pub definition: String,
}

/// What a foreign key does when the referenced row is deleted or updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FkAction {
    #[default]
    NoAction,
    Restrict,
    Cascade,
    SetNull,
    SetDefault,
}

impl FkAction {
    pub fn as_str(self) -> &'static str {
        match self {
            FkAction::NoAction => "no_action",
            FkAction::Restrict => "restrict",
            FkAction::Cascade => "cascade",
            FkAction::SetNull => "set_null",
            FkAction::SetDefault => "set_default",
        }
    }

    pub fn parse(s: &str) -> Option<FkAction> {
        Some(match s {
            "no_action" => FkAction::NoAction,
            "restrict" => FkAction::Restrict,
            "cascade" => FkAction::Cascade,
            "set_null" => FkAction::SetNull,
            "set_default" => FkAction::SetDefault,
            _ => return None,
        })
    }

    /// The SQL words (`ON DELETE <this>`).
    pub fn sql(self) -> &'static str {
        match self {
            FkAction::NoAction => "NO ACTION",
            FkAction::Restrict => "RESTRICT",
            FkAction::Cascade => "CASCADE",
            FkAction::SetNull => "SET NULL",
            FkAction::SetDefault => "SET DEFAULT",
        }
    }

    /// From the catalog's spelling: the `information_schema` words
    /// (`SET NULL`) or PostgreSQL's one-letter codes (`n`).
    pub fn from_catalog(s: &str) -> FkAction {
        match s.to_ascii_uppercase().as_str() {
            "RESTRICT" | "R" => FkAction::Restrict,
            "CASCADE" | "C" => FkAction::Cascade,
            "SET NULL" | "N" => FkAction::SetNull,
            "SET DEFAULT" | "D" => FkAction::SetDefault,
            _ => FkAction::NoAction,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fk_action_round_trips() {
        for a in [
            FkAction::NoAction,
            FkAction::Restrict,
            FkAction::Cascade,
            FkAction::SetNull,
            FkAction::SetDefault,
        ] {
            assert_eq!(FkAction::parse(a.as_str()), Some(a));
            assert_eq!(FkAction::from_catalog(a.sql()), a);
        }
        assert_eq!(FkAction::from_catalog("n"), FkAction::SetNull);
        assert_eq!(FkAction::from_catalog("a"), FkAction::NoAction);
    }
}
