//! Shape of a table for the structure editor (§9.5.8): what the drivers read
//! from the catalog and what the change SQL is generated from.
//!
//! One model for both directions on purpose: the editor starts from a copy of
//! what was read and changes it, so a field the user did not touch comes back
//! exactly as the server described it.

use crate::program::{ProgramRef, ProgramSource};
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

/// A structure change the user asked for. Each dialect turns it into SQL
/// (`Dialect::ddl`); the preview and the run use the same statements.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DdlRequest {
    CreateTable(TableDef),
    /// `before` as read, `after` as edited.
    AlterTable {
        before: Box<TableDef>,
        after: Box<TableDef>,
    },
    RenameTable {
        schema: String,
        from: String,
        to: String,
    },
    TruncateTable {
        schema: String,
        name: String,
    },
    DropTable {
        schema: String,
        name: String,
        /// Also drop what depends on it (PostgreSQL `CASCADE`).
        cascade: bool,
    },
    CreateDatabase(DatabaseDef),
    DropDatabase {
        name: String,
    },
    /// A schema inside the database, where the engine has them
    /// (`Capabilities::schemas_in_database`).
    CreateSchema {
        name: String,
    },
    DropSchema {
        name: String,
        cascade: bool,
    },
    /// A stored program or trigger with new code (§10). `before` as read.
    ReplaceProgram {
        program: ProgramRef,
        before: ProgramSource,
        code: String,
    },
    DropProgram {
        program: ProgramRef,
        cascade: bool,
    },
}

/// What to run after a statement of a change failed where DDL cannot be
/// rolled back.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DdlUndo {
    /// Creates again what the change dropped, up to the first one that
    /// fails. Only if it is missing: an answer lost with the connection does
    /// not say whether the `DROP` ran.
    pub restore: Vec<String>,
    /// Then takes away what the change left. Only if the program is there:
    /// until then this may be its last copy.
    pub cleanup: Vec<String>,
    /// Then the connection as it was, each one whatever happened before.
    pub session: Vec<String>,
}

impl DdlRequest {
    pub fn alter(before: TableDef, after: TableDef) -> Self {
        DdlRequest::AlterTable {
            before: Box::new(before),
            after: Box::new(after),
        }
    }
}

/// A new database. `charset` is the MySQL character set or the PostgreSQL
/// encoding; `collation` exists on MySQL/MariaDB only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatabaseDef {
    pub name: String,
    pub charset: Option<String>,
    pub collation: Option<String>,
}

/// A request that cannot become SQL: what is wrong, in the user's words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DdlError(pub String);

impl std::fmt::Display for DdlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn err<T>(msg: impl Into<String>) -> Result<T, DdlError> {
    Err(DdlError(msg.into()))
}

/// A name the SQL needs: not empty once trimmed.
pub fn require_name(what: &str, name: &str) -> Result<(), DdlError> {
    if name.trim().is_empty() {
        return err(format!("The {what} needs a name"));
    }
    Ok(())
}

/// Checks a table definition before any SQL is written from it: names
/// present and unique, a type for every column, keys and indexes on
/// columns that exist.
pub fn validate(t: &TableDef) -> Result<(), DdlError> {
    require_name("table", &t.name)?;
    if t.columns.is_empty() {
        return err("The table needs at least one column");
    }
    let mut seen = std::collections::HashSet::new();
    for c in &t.columns {
        require_name("column", &c.name)?;
        if c.data_type.trim().is_empty() && c.generated.is_none() {
            return err(format!("Column {} needs a type", c.name));
        }
        if !seen.insert(c.name.as_str()) {
            return err(format!("Two columns are named {}", c.name));
        }
    }
    // `what`: "the primary key", "index ix_a".
    let known = |what: &str, cols: &[String]| -> Result<(), DdlError> {
        if cols.is_empty() {
            return err(format!("{what} has no columns"));
        }
        match cols.iter().find(|c| !seen.contains(c.as_str())) {
            Some(c) => err(format!("{what} uses column {c}, which is not in the table")),
            None => Ok(()),
        }
    };
    if let Some(pk) = &t.primary_key {
        known("The primary key", &pk.columns)?;
    }
    let mut names = std::collections::HashSet::new();
    for ix in &t.indexes {
        require_name("index", &ix.name)?;
        if !names.insert(ix.name.as_str()) {
            return err(format!("Two indexes are named {}", ix.name));
        }
        if !ix.advanced {
            known(&format!("Index {}", ix.name), &ix.columns)?;
        }
    }
    let mut names = std::collections::HashSet::new();
    for fk in &t.foreign_keys {
        require_name("foreign key", &fk.name)?;
        if !names.insert(fk.name.as_str()) {
            return err(format!("Two foreign keys are named {}", fk.name));
        }
        known(&format!("Foreign key {}", fk.name), &fk.columns)?;
        require_name("referenced table", &fk.ref_table)?;
        if fk.ref_columns.len() != fk.columns.len() {
            return err(format!(
                "The foreign key {} has {} columns but references {}",
                fk.name,
                fk.columns.len(),
                fk.ref_columns.len()
            ));
        }
    }
    Ok(())
}

/// One column of the edited table, with the one it was read as.
#[derive(Debug, Clone, Copy)]
pub struct ColumnStep<'a> {
    pub before: Option<&'a ColumnDef>,
    pub after: &'a ColumnDef,
}

impl ColumnStep<'_> {
    pub fn renamed(&self) -> bool {
        self.before.is_some_and(|b| b.name != self.after.name)
    }

    /// Anything of the definition but the name changed.
    pub fn redefined(&self) -> bool {
        let Some(b) = self.before else { return false };
        let a = self.after;
        !b.data_type.eq_ignore_ascii_case(&a.data_type)
            || b.nullable != a.nullable
            || b.default != a.default
            || b.auto_increment != a.auto_increment
            || b.on_update != a.on_update
            || b.comment != a.comment
            || b.collation != a.collation
    }
}

/// What differs between the table as read and as edited, in the parts each
/// dialect writes SQL for. A changed index or foreign key is dropped and
/// added again; so is a changed primary key.
#[derive(Debug)]
pub struct TableDiff<'a> {
    pub before: &'a TableDef,
    pub after: &'a TableDef,
    /// Every column of `after`, in its order.
    pub columns: Vec<ColumnStep<'a>>,
    pub dropped_columns: Vec<&'a ColumnDef>,
    pub drop_primary_key: Option<&'a KeyDef>,
    pub add_primary_key: Option<&'a KeyDef>,
    pub dropped_indexes: Vec<&'a IndexDef>,
    pub added_indexes: Vec<&'a IndexDef>,
    pub dropped_foreign_keys: Vec<&'a ForeignKey>,
    pub added_foreign_keys: Vec<&'a ForeignKey>,
    pub comment_changed: bool,
    pub engine_changed: bool,
    pub collation_changed: bool,
    pub renamed: bool,
}

impl TableDiff<'_> {
    pub fn is_empty(&self) -> bool {
        self.dropped_columns.is_empty()
            && self
                .columns
                .iter()
                .all(|c| c.before.is_some() && !c.renamed() && !c.redefined())
            && !self.columns_moved()
            && self.drop_primary_key.is_none()
            && self.add_primary_key.is_none()
            && self.dropped_indexes.is_empty()
            && self.added_indexes.is_empty()
            && self.dropped_foreign_keys.is_empty()
            && self.added_foreign_keys.is_empty()
            && !self.comment_changed
            && !self.engine_changed
            && !self.collation_changed
            && !self.renamed
    }

    /// The columns kept from `before` are no longer in their order.
    pub fn columns_moved(&self) -> bool {
        let kept: Vec<u32> = self
            .columns
            .iter()
            .filter_map(|c| c.before.and_then(|b| b.origin))
            .collect();
        kept.windows(2).any(|w| w[0] > w[1])
    }

    /// A column kept from `before` comes after a new one.
    pub fn added_in_between(&self) -> bool {
        let first_new = self.columns.iter().position(|c| c.before.is_none());
        first_new.is_some_and(|i| self.columns[i..].iter().any(|c| c.before.is_some()))
    }
}

/// Compares `before` (as read) and `after` (as edited). Columns are matched
/// by `origin`, indexes and foreign keys by name.
pub fn diff<'a>(before: &'a TableDef, after: &'a TableDef) -> Result<TableDiff<'a>, DdlError> {
    validate(after)?;
    let by_origin = |o: u32| before.columns.iter().find(|c| c.origin == Some(o));
    let mut columns = Vec::with_capacity(after.columns.len());
    let mut kept = std::collections::HashSet::new();
    for a in &after.columns {
        let b = match a.origin {
            Some(o) => Some(by_origin(o).ok_or_else(|| {
                DdlError(format!(
                    "Column {} is no longer in the table: reload it",
                    a.name
                ))
            })?),
            None => None,
        };
        if let Some(b) = b {
            if !kept.insert(b.origin) {
                return err(format!("Column {} appears twice", b.name));
            }
            if b.generated != a.generated {
                return err(format!(
                    "Column {} is generated: change it with SQL",
                    b.name
                ));
            }
        }
        columns.push(ColumnStep {
            before: b,
            after: a,
        });
    }
    let dropped_columns = before
        .columns
        .iter()
        .filter(|c| !kept.contains(&c.origin))
        .collect();

    // A name of `before` as it is called in `after`.
    let renamed = |name: &str| -> String {
        columns
            .iter()
            .find(|s| s.before.is_some_and(|b| b.name == name))
            .map_or_else(|| name.to_owned(), |s| s.after.name.clone())
    };
    let same_cols = |b: &[String], a: &[String]| {
        b.len() == a.len() && b.iter().zip(a).all(|(b, a)| renamed(b) == *a)
    };

    let pk_same = match (&before.primary_key, &after.primary_key) {
        (None, None) => true,
        (Some(b), Some(a)) => same_cols(&b.columns, &a.columns),
        _ => false,
    };

    let mut dropped_indexes = Vec::new();
    let mut added_indexes = Vec::new();
    for b in &before.indexes {
        let same = after.indexes.iter().any(|a| {
            a.name == b.name
                && (b.advanced
                    || (same_cols(&b.columns, &a.columns)
                        && a.unique == b.unique
                        && (a.method.is_none()
                            || a.method.as_deref().map(str::to_ascii_lowercase)
                                == b.method.as_deref().map(str::to_ascii_lowercase))))
        });
        if !same {
            dropped_indexes.push(b);
        }
    }
    for a in &after.indexes {
        let kept = before.indexes.iter().any(|b| b.name == a.name)
            && !dropped_indexes.iter().any(|d| d.name == a.name);
        if !kept {
            if a.advanced {
                return err(format!(
                    "Index {} cannot be rebuilt here: change it with SQL",
                    a.name
                ));
            }
            added_indexes.push(a);
        }
    }

    let fk_same = |b: &ForeignKey, a: &ForeignKey| {
        a.name == b.name
            && same_cols(&b.columns, &a.columns)
            && a.ref_schema == b.ref_schema
            && a.ref_table == b.ref_table
            && a.ref_columns == b.ref_columns
            && a.on_delete == b.on_delete
            && a.on_update == b.on_update
    };
    let dropped_foreign_keys: Vec<&ForeignKey> = before
        .foreign_keys
        .iter()
        .filter(|b| !after.foreign_keys.iter().any(|a| fk_same(b, a)))
        .collect();
    let added_foreign_keys = after
        .foreign_keys
        .iter()
        .filter(|a| !before.foreign_keys.iter().any(|b| fk_same(b, a)))
        .collect();

    Ok(TableDiff {
        before,
        after,
        columns,
        dropped_columns,
        drop_primary_key: if pk_same {
            None
        } else {
            before.primary_key.as_ref()
        },
        add_primary_key: if pk_same {
            None
        } else {
            after.primary_key.as_ref()
        },
        dropped_indexes,
        added_indexes,
        dropped_foreign_keys,
        added_foreign_keys,
        comment_changed: before.comment != after.comment,
        engine_changed: after.engine.is_some() && before.engine != after.engine,
        collation_changed: after.collation.is_some() && before.collation != after.collation,
        renamed: before.name != after.name,
    })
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

    fn col(origin: Option<u32>, name: &str, ty: &str) -> ColumnDef {
        ColumnDef {
            origin,
            name: name.into(),
            data_type: ty.into(),
            nullable: true,
            default: None,
            auto_increment: false,
            generated: None,
            on_update: None,
            comment: None,
            collation: None,
        }
    }

    fn table() -> TableDef {
        TableDef {
            schema: "s".into(),
            name: "t".into(),
            columns: vec![
                col(Some(0), "id", "int"),
                col(Some(1), "a", "int"),
                col(Some(2), "b", "int"),
            ],
            primary_key: Some(KeyDef {
                name: "t_pkey".into(),
                columns: vec!["id".into()],
            }),
            indexes: vec![IndexDef {
                name: "ix_a".into(),
                columns: vec!["a".into()],
                unique: false,
                method: Some("btree".into()),
                constraint: false,
                advanced: false,
                definition: String::new(),
            }],
            foreign_keys: vec![],
            comment: None,
            engine: None,
            collation: None,
        }
    }

    #[test]
    fn unchanged_table_has_empty_diff() {
        let t = table();
        assert!(diff(&t, &t.clone()).unwrap().is_empty());
    }

    #[test]
    fn rename_follows_the_column_into_its_index() {
        let before = table();
        let mut after = before.clone();
        after.columns[1].name = "a2".into();
        after.indexes[0].columns = vec!["a2".into()];
        let d = diff(&before, &after).unwrap();
        assert!(d.columns[1].renamed() && !d.columns[1].redefined());
        assert!(d.dropped_indexes.is_empty() && d.added_indexes.is_empty());
        assert!(!d.is_empty());
    }

    #[test]
    fn dropped_and_added_columns() {
        let before = table();
        let mut after = before.clone();
        after.columns.remove(2);
        after.columns.push(col(None, "c", "text"));
        let d = diff(&before, &after).unwrap();
        assert_eq!(d.dropped_columns.len(), 1);
        assert_eq!(d.dropped_columns[0].name, "b");
        assert!(d.columns[2].before.is_none());
        assert!(!d.columns_moved() && !d.added_in_between());
    }

    #[test]
    fn moves_are_seen() {
        let before = table();
        let mut after = before.clone();
        after.columns.swap(1, 2);
        assert!(diff(&before, &after).unwrap().columns_moved());
        let mut after = before.clone();
        after.columns.insert(1, col(None, "n", "int"));
        assert!(diff(&before, &after).unwrap().added_in_between());
    }

    #[test]
    fn changed_index_and_key_are_dropped_and_added() {
        let before = table();
        let mut after = before.clone();
        after.indexes[0].unique = true;
        after.primary_key.as_mut().unwrap().columns.push("a".into());
        let d = diff(&before, &after).unwrap();
        assert_eq!(d.dropped_indexes.len(), 1);
        assert_eq!(d.added_indexes.len(), 1);
        assert!(d.drop_primary_key.is_some() && d.add_primary_key.is_some());
    }

    #[test]
    fn invalid_definitions_are_refused() {
        let before = table();
        let mut after = before.clone();
        after.columns[2].name = "a".into();
        assert!(diff(&before, &after).is_err());
        let mut after = before.clone();
        after.indexes[0].columns = vec!["gone".into()];
        let e = diff(&before, &after).unwrap_err();
        assert!(e.0.contains("gone"), "{e}");
        let mut after = before.clone();
        after.columns[0].data_type = " ".into();
        assert!(diff(&before, &after).is_err());
    }
}
