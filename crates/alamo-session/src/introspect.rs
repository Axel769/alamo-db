//! Session-side introspection (§3, §10): a **dedicated** connection, opened on
//! first use and reopened if it drops. Never the sticky one: browsing the
//! schema during an open transaction would block or read inconsistent data.
//!
//! The types serialized towards the UI live here too, so `app` stays pure
//! wiring (same pact as `events.rs`).

use alamo_core::program::{ProgramRef, ProgramSource};
use alamo_core::schema_edit::{
    ColumnDef, DatabaseDef, DdlRequest, FkAction, Generated, IndexDef, KeyDef, TableDef,
};
use alamo_core::schema_info::{
    ColumnInfo, ForeignKey, ProgramInfo, ProgramKind, RelationInfo, SchemaInfo, SchemaStats,
    TriggerInfo,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
pub struct SchemaOut {
    pub name: String,
    pub is_system: bool,
}

impl From<SchemaInfo> for SchemaOut {
    fn from(s: SchemaInfo) -> Self {
        SchemaOut {
            name: s.name,
            is_system: s.is_system,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SchemaStatsOut {
    pub name: String,
    pub is_system: bool,
    pub tables: u64,
    pub size_bytes: Option<u64>,
    pub charset: Option<String>,
    pub collation: Option<String>,
}

impl From<SchemaStats> for SchemaStatsOut {
    fn from(s: SchemaStats) -> Self {
        SchemaStatsOut {
            name: s.name,
            is_system: s.is_system,
            tables: s.tables,
            size_bytes: s.size_bytes,
            charset: s.charset,
            collation: s.collation,
        }
    }
}

/// A foreign key, both ways: the navigation and the structure editor read
/// it, and the editor sends it back inside a [`TableDefOut`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForeignKeyOut {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    /// `no_action | restrict | cascade | set_null | set_default`.
    pub on_delete: String,
    pub on_update: String,
}

impl From<ForeignKey> for ForeignKeyOut {
    fn from(f: ForeignKey) -> Self {
        ForeignKeyOut {
            name: f.name,
            schema: f.schema,
            table: f.table,
            columns: f.columns,
            ref_schema: f.ref_schema,
            ref_table: f.ref_table,
            ref_columns: f.ref_columns,
            on_delete: f.on_delete.as_str().to_owned(),
            on_update: f.on_update.as_str().to_owned(),
        }
    }
}

impl From<ForeignKeyOut> for ForeignKey {
    fn from(f: ForeignKeyOut) -> Self {
        ForeignKey {
            name: f.name,
            schema: f.schema,
            table: f.table,
            columns: f.columns,
            ref_schema: f.ref_schema,
            ref_table: f.ref_table,
            ref_columns: f.ref_columns,
            on_delete: FkAction::parse(&f.on_delete).unwrap_or_default(),
            on_update: FkAction::parse(&f.on_update).unwrap_or_default(),
        }
    }
}

/// [`TableDef`] for the UI, and back from it: the editor starts from what
/// was read and returns the changed copy.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableDefOut {
    pub schema: String,
    pub name: String,
    pub columns: Vec<ColumnDefOut>,
    pub primary_key: Option<KeyDefOut>,
    pub indexes: Vec<IndexDefOut>,
    pub foreign_keys: Vec<ForeignKeyOut>,
    pub comment: Option<String>,
    pub engine: Option<String>,
    pub collation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnDefOut {
    pub origin: Option<u32>,
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub auto_increment: bool,
    pub generated: Option<GeneratedOut>,
    pub on_update: Option<String>,
    pub comment: Option<String>,
    pub collation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneratedOut {
    pub expression: String,
    pub stored: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyDefOut {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexDefOut {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub method: Option<String>,
    pub constraint: bool,
    pub advanced: bool,
    pub definition: String,
}

impl From<TableDef> for TableDefOut {
    fn from(t: TableDef) -> Self {
        TableDefOut {
            schema: t.schema,
            name: t.name,
            columns: t
                .columns
                .into_iter()
                .map(|c| ColumnDefOut {
                    origin: c.origin,
                    name: c.name,
                    data_type: c.data_type,
                    nullable: c.nullable,
                    default: c.default,
                    auto_increment: c.auto_increment,
                    generated: c.generated.map(|g| GeneratedOut {
                        expression: g.expression,
                        stored: g.stored,
                    }),
                    on_update: c.on_update,
                    comment: c.comment,
                    collation: c.collation,
                })
                .collect(),
            primary_key: t.primary_key.map(|k| KeyDefOut {
                name: k.name,
                columns: k.columns,
            }),
            indexes: t
                .indexes
                .into_iter()
                .map(|i| IndexDefOut {
                    name: i.name,
                    columns: i.columns,
                    unique: i.unique,
                    method: i.method,
                    constraint: i.constraint,
                    advanced: i.advanced,
                    definition: i.definition,
                })
                .collect(),
            foreign_keys: t.foreign_keys.into_iter().map(Into::into).collect(),
            comment: t.comment,
            engine: t.engine,
            collation: t.collation,
        }
    }
}

impl From<TableDefOut> for TableDef {
    fn from(t: TableDefOut) -> Self {
        TableDef {
            schema: t.schema,
            name: t.name,
            columns: t
                .columns
                .into_iter()
                .map(|c| ColumnDef {
                    origin: c.origin,
                    name: c.name,
                    data_type: c.data_type,
                    nullable: c.nullable,
                    default: c.default,
                    auto_increment: c.auto_increment,
                    generated: c.generated.map(|g| Generated {
                        expression: g.expression,
                        stored: g.stored,
                    }),
                    on_update: c.on_update,
                    comment: c.comment,
                    collation: c.collation,
                })
                .collect(),
            primary_key: t.primary_key.map(|k| KeyDef {
                name: k.name,
                columns: k.columns,
            }),
            indexes: t
                .indexes
                .into_iter()
                .map(|i| IndexDef {
                    name: i.name,
                    columns: i.columns,
                    unique: i.unique,
                    method: i.method,
                    constraint: i.constraint,
                    advanced: i.advanced,
                    definition: i.definition,
                })
                .collect(),
            foreign_keys: t.foreign_keys.into_iter().map(Into::into).collect(),
            comment: t.comment,
            engine: t.engine,
            collation: t.collation,
        }
    }
}

/// A structure change from the UI (§9.5.8), by `kind`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DdlRequestIn {
    CreateTable {
        table: Box<TableDefOut>,
    },
    AlterTable {
        before: Box<TableDefOut>,
        after: Box<TableDefOut>,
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
        #[serde(default)]
        cascade: bool,
    },
    CreateDatabase {
        name: String,
        charset: Option<String>,
        collation: Option<String>,
    },
    DropDatabase {
        name: String,
    },
    CreateSchema {
        name: String,
    },
    DropSchema {
        name: String,
        #[serde(default)]
        cascade: bool,
    },
    ReplaceProgram {
        program: ProgramRefIn,
        before: ProgramSourceOut,
        code: String,
    },
    DropProgram {
        program: ProgramRefIn,
        #[serde(default)]
        cascade: bool,
    },
}

impl TryFrom<DdlRequestIn> for DdlRequest {
    type Error = String;

    fn try_from(r: DdlRequestIn) -> Result<Self, String> {
        Ok(match r {
            DdlRequestIn::CreateTable { table } => DdlRequest::CreateTable((*table).into()),
            DdlRequestIn::AlterTable { before, after } => {
                DdlRequest::alter((*before).into(), (*after).into())
            }
            DdlRequestIn::RenameTable { schema, from, to } => {
                DdlRequest::RenameTable { schema, from, to }
            }
            DdlRequestIn::TruncateTable { schema, name } => {
                DdlRequest::TruncateTable { schema, name }
            }
            DdlRequestIn::DropTable {
                schema,
                name,
                cascade,
            } => DdlRequest::DropTable {
                schema,
                name,
                cascade,
            },
            DdlRequestIn::CreateDatabase {
                name,
                charset,
                collation,
            } => DdlRequest::CreateDatabase(DatabaseDef {
                name,
                charset,
                collation,
            }),
            DdlRequestIn::DropDatabase { name } => DdlRequest::DropDatabase { name },
            DdlRequestIn::CreateSchema { name } => DdlRequest::CreateSchema { name },
            DdlRequestIn::DropSchema { name, cascade } => DdlRequest::DropSchema { name, cascade },
            DdlRequestIn::ReplaceProgram {
                program,
                before,
                code,
            } => DdlRequest::ReplaceProgram {
                program: program.try_into()?,
                before: before.into(),
                code,
            },
            DdlRequestIn::DropProgram { program, cascade } => DdlRequest::DropProgram {
                program: program.try_into()?,
                cascade,
            },
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RelationOut {
    pub schema: String,
    pub name: String,
    /// `table | view | materialized_view | foreign_table | partitioned_table`.
    pub kind: &'static str,
    pub estimated_rows: Option<u64>,
    pub comment: Option<String>,
}

impl From<RelationInfo> for RelationOut {
    fn from(r: RelationInfo) -> Self {
        RelationOut {
            schema: r.schema,
            name: r.name,
            kind: r.kind.as_str(),
            estimated_rows: r.estimated_rows,
            comment: r.comment,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProgramOut {
    pub schema: String,
    pub name: String,
    /// `procedure | function | event`.
    pub kind: &'static str,
    pub arguments: Option<String>,
    pub returns: Option<String>,
    pub comment: Option<String>,
}

impl From<ProgramInfo> for ProgramOut {
    fn from(p: ProgramInfo) -> Self {
        ProgramOut {
            schema: p.schema,
            name: p.name,
            kind: p.kind.as_str(),
            arguments: p.arguments,
            returns: p.returns,
            comment: p.comment,
        }
    }
}

/// A program named by the UI: `ProgramOut`, or a trigger with its table.
#[derive(Debug, Clone, Deserialize)]
pub struct ProgramRefIn {
    pub schema: String,
    pub name: String,
    /// `procedure | function | event | trigger`.
    pub kind: String,
    #[serde(default)]
    pub arguments: Option<String>,
    #[serde(default)]
    pub table: Option<String>,
}

impl TryFrom<ProgramRefIn> for ProgramRef {
    type Error = String;

    fn try_from(p: ProgramRefIn) -> Result<Self, String> {
        Ok(ProgramRef {
            kind: ProgramKind::parse(&p.kind)
                .ok_or_else(|| format!("unknown program kind: {}", p.kind))?,
            schema: p.schema,
            name: p.name,
            arguments: p.arguments,
            table: p.table,
        })
    }
}

/// Goes to the UI and comes back with the change, to tell whether the
/// program is still the one the user edited.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgramSourceOut {
    pub code: String,
    pub settings: Vec<(String, String)>,
    pub after: Vec<String>,
}

impl From<ProgramSource> for ProgramSourceOut {
    fn from(s: ProgramSource) -> Self {
        ProgramSourceOut {
            code: s.code,
            settings: s.settings,
            after: s.after,
        }
    }
}

impl From<ProgramSourceOut> for ProgramSource {
    fn from(s: ProgramSourceOut) -> Self {
        ProgramSource {
            code: s.code,
            settings: s.settings,
            after: s.after,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TriggerOut {
    pub name: String,
    pub timing: String,
    pub events: Vec<String>,
    pub per_row: bool,
    pub enabled: bool,
    pub function: Option<String>,
}

impl From<TriggerInfo> for TriggerOut {
    fn from(t: TriggerInfo) -> Self {
        TriggerOut {
            name: t.name,
            timing: t.timing,
            events: t.events,
            per_row: t.per_row,
            enabled: t.enabled,
            function: t.function,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnInfoOut {
    pub name: String,
    pub type_display: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub is_primary_key: bool,
    pub ordinal: u32,
}

impl From<ColumnInfo> for ColumnInfoOut {
    fn from(c: ColumnInfo) -> Self {
        ColumnInfoOut {
            name: c.name,
            type_display: c.type_display,
            nullable: c.nullable,
            default: c.default,
            is_primary_key: c.is_primary_key,
            ordinal: c.ordinal,
        }
    }
}

/// Flat entry for autocomplete: the UI aggregates it into `schema.table → columns`.
#[derive(Debug, Clone, Serialize)]
pub struct AutocompleteOut {
    pub schema: String,
    pub table: String,
    pub column: String,
}
