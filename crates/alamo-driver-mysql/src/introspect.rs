//! MySQL/MariaDB introspection (§10).
//!
//! Here `information_schema` is fine: the ban in §10 is a **PostgreSQL**
//! performance rule (pg_catalog is richer and faster); in MySQL the
//! information_schema IS the catalog. "Schema" and "database" are the same
//! thing: the tree shows databases as schemas.

use alamo_core::dialect::Dialect;
use alamo_core::program::{ProgramRef, ProgramSource};
use alamo_core::schema_edit::{ColumnDef, FkAction, Generated, IndexDef, KeyDef, TableDef};
use alamo_core::schema_info::{
    ColumnInfo, ForeignKey, ProgramInfo, ProgramKind, RelKind, RelationInfo, SchemaInfo,
    SchemaStats, TriggerInfo, AUTOCOMPLETE_CAP,
};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row};

use crate::error::{first_as, rows_as, MyError};
use crate::MyDialect;

fn is_system(name: &str) -> bool {
    matches!(
        name,
        "mysql" | "information_schema" | "performance_schema" | "sys"
    )
}

pub async fn schemas(conn: &mut Conn) -> Result<Vec<SchemaInfo>, MyError> {
    let names: Vec<String> = conn
        .query::<Row, _>("SELECT schema_name FROM information_schema.schemata ORDER BY schema_name")
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(names
        .into_iter()
        .map(|name| {
            let is_system = is_system(&name);
            SchemaInfo { name, is_system }
        })
        .collect())
}

/// Row of `schema_stats`: name, charset, collation, tables, bytes.
type StatsRow = (String, Option<String>, Option<String>, u64, Option<u64>);

/// Numbers per database (connection page). `data_length + index_length` is
/// the engine's estimate, like `table_rows`: no data scan. On servers with
/// many databases reading `information_schema.tables` can still be costly:
/// that is why it is a separate call, never on the tree's path.
pub async fn schema_stats(conn: &mut Conn) -> Result<Vec<SchemaStats>, MyError> {
    let rows: Vec<StatsRow> = conn
        .query::<Row, _>(
            "SELECT s.schema_name, s.default_character_set_name, s.default_collation_name,
                    COUNT(t.table_name),
                    CAST(SUM(t.data_length + t.index_length) AS UNSIGNED)
             FROM information_schema.schemata s
             LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name
             GROUP BY s.schema_name, s.default_character_set_name, s.default_collation_name
             ORDER BY s.schema_name",
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(
            |(name, charset, collation, tables, size_bytes)| SchemaStats {
                is_system: is_system(&name),
                name,
                tables,
                size_bytes,
                charset,
                collation,
            },
        )
        .collect())
}

/// `table_rows` is the engine's estimate (InnoDB): never a `COUNT(*)` — the
/// tree must not cost scans. On views it is NULL.
pub async fn relations(conn: &mut Conn, schema: &str) -> Result<Vec<RelationInfo>, MyError> {
    let rows: Vec<(String, String, Option<u64>, Option<String>)> = conn
        .exec::<Row, _, _>(
            "SELECT table_name, table_type, table_rows,
                    CASE WHEN table_type = 'VIEW' THEN NULL
                         ELSE NULLIF(table_comment, '') END
             FROM information_schema.tables
             WHERE table_schema = ?
               AND table_type IN ('BASE TABLE', 'VIEW', 'SYSTEM VIEW',
                                  'SYSTEM VERSIONED')
             ORDER BY table_name",
            (schema,),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(|(name, ttype, estimated_rows, comment)| RelationInfo {
            schema: schema.to_owned(),
            name,
            // 'SYSTEM VERSIONED' is MariaDB's system-versioned table: for
            // the tree it is a normal table, not a view.
            kind: if ttype == "BASE TABLE" || ttype == "SYSTEM VERSIONED" {
                RelKind::Table
            } else {
                RelKind::View
            },
            estimated_rows,
            comment,
        })
        .collect())
}

/// Names of the relations of every database in one round trip, for the
/// tree filter: with many databases over a slow link (SSH tunnel to a
/// remote server) one query per database took tens of seconds, serialized
/// on the introspection connection. Names and type only: `table_rows`
/// (and the comment) make the server open or refresh the statistics of
/// every table of every database — minutes on a hosted server with
/// thousands of tables — while schema, name and type come from the
/// dictionary. No row estimate (`None`) and no comment: the full rows of a
/// database arrive from `relations` when it is opened.
pub async fn relations_all(conn: &mut Conn) -> Result<Vec<RelationInfo>, MyError> {
    let rows: Vec<(String, String, String)> = conn
        .query::<Row, _>(
            "SELECT table_schema, table_name, table_type
             FROM information_schema.tables
             ORDER BY table_schema, table_name",
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(|(schema, name, ttype)| RelationInfo {
            schema,
            name,
            kind: if ttype == "BASE TABLE" || ttype == "SYSTEM VERSIONED" {
                RelKind::Table
            } else {
                RelKind::View
            },
            estimated_rows: None,
            comment: None,
        })
        .collect())
}

/// Row of `routines`: schema, name, type, return type, comment.
type RoutineRow = (String, String, String, Option<String>, Option<String>);

/// Procedures, functions and events of a schema, or of the whole server
/// (tree filter). The server lists only what the user may see. Two queries,
/// not a `UNION`: the two views can have different collations.
pub async fn programs(conn: &mut Conn, schema: Option<&str>) -> Result<Vec<ProgramInfo>, MyError> {
    // MariaDB also lists `PACKAGE` and `PACKAGE BODY` here.
    let routines: Vec<RoutineRow> = conn
        .exec::<Row, _, _>(
            "SELECT routine_schema, routine_name, routine_type,
                    NULLIF(dtd_identifier, ''), NULLIF(routine_comment, '')
             FROM information_schema.routines
             WHERE routine_type IN ('PROCEDURE', 'FUNCTION')
               AND (? IS NULL OR routine_schema = ?)
             ORDER BY routine_schema, routine_name",
            (schema, schema),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let events: Vec<(String, String, Option<String>)> = conn
        .exec::<Row, _, _>(
            "SELECT event_schema, event_name, NULLIF(event_comment, '')
             FROM information_schema.events
             WHERE ? IS NULL OR event_schema = ?
             ORDER BY event_schema, event_name",
            (schema, schema),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let routines = routines
        .into_iter()
        .map(|(schema, name, rtype, returns, comment)| ProgramInfo {
            schema,
            name,
            kind: if rtype == "FUNCTION" {
                ProgramKind::Function
            } else {
                ProgramKind::Procedure
            },
            arguments: None,
            returns,
            comment,
        });
    let events = events
        .into_iter()
        .map(|(schema, name, comment)| ProgramInfo {
            schema,
            name,
            kind: ProgramKind::Event,
            arguments: None,
            returns: None,
            comment,
        });
    Ok(routines.chain(events).collect())
}

/// Triggers of a table, in the order the server runs them. Empty also when
/// the user lacks the `TRIGGER` privilege: the server does not say.
pub async fn triggers(
    conn: &mut Conn,
    schema: &str,
    table: &str,
) -> Result<Vec<TriggerInfo>, MyError> {
    let rows: Vec<(String, String, String)> = conn
        .exec::<Row, _, _>(
            "SELECT trigger_name, action_timing, event_manipulation
             FROM information_schema.triggers
             WHERE event_object_schema = ? AND event_object_table = ?
             ORDER BY action_timing = 'AFTER', event_manipulation, action_order",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(|(name, timing, events)| TriggerInfo {
            name,
            timing,
            // Several events in one trigger: MariaDB 12.
            events: events.split(',').map(|e| e.trim().to_owned()).collect(),
            per_row: true,
            enabled: true,
            function: None,
        })
        .collect())
}

/// The parameters of a procedure or function, in order.
pub async fn program_params(
    conn: &mut Conn,
    p: &ProgramRef,
) -> Result<Vec<crate::program::Param>, MyError> {
    let rows: Vec<Row> = conn
        .exec(
            "SELECT parameter_mode, parameter_name, dtd_identifier
             FROM information_schema.parameters
             WHERE specific_schema = ? AND specific_name = ? AND routine_type = ?
               AND ordinal_position > 0
             ORDER BY ordinal_position",
            (&p.schema, &p.name, p.kind.sql()),
        )
        .await
        .map_err(MyError::from)?;
    let rows: Vec<(Option<String>, Option<String>, String)> = rows_as(rows)?;
    Ok(rows
        .into_iter()
        .map(|(mode, name, type_name)| crate::program::Param {
            mode: mode.unwrap_or_default(),
            name: name.unwrap_or_default(),
            type_name,
        })
        .collect())
}

/// The code of a program or trigger. `None`: the program exists but the
/// server does not show its code to this user.
pub async fn program_source(
    conn: &mut Conn,
    p: &ProgramRef,
) -> Result<Option<ProgramSource>, MyError> {
    let row: Option<Row> = conn
        .query_first(format!(
            "SHOW CREATE {} {}.{}",
            p.kind.sql(),
            quote_ident(&p.schema),
            quote_ident(&p.name)
        ))
        .await
        .map_err(MyError::from)?;
    let text = |i: usize| -> Option<String> {
        row.as_ref()?
            .get_opt::<Option<String>, usize>(i)?
            .ok()
            .flatten()
    };
    // The columns differ by kind and version: name, sql_mode, then the code,
    // after the time zone for an event.
    let mut settings = vec!["sql_mode"];
    if p.kind == ProgramKind::Event {
        settings.push("time_zone");
    }
    let code_at = 1 + settings.len();
    let Some(code) = text(code_at) else {
        return Ok(None);
    };
    // The literals and variables of the body compare under it: another one is
    // an "illegal mix of collations" when it runs, not when it is saved.
    let collation = text(code_at + 2).map(|c| ("collation_connection".to_owned(), c));
    let settings = settings
        .into_iter()
        .enumerate()
        .filter_map(|(i, name)| Some((name.to_owned(), text(1 + i)?)))
        .chain(collation)
        .collect();
    Ok(Some(ProgramSource {
        code,
        settings,
        after: Vec::new(),
    }))
}

/// Those of `chars` that the character set `charset` does not have.
pub async fn missing_chars(conn: &mut Conn, charset: &str, chars: &str) -> Result<String, MyError> {
    // The name comes from a collation of the server, never from the user.
    let there: Option<String> = conn
        .exec_first(
            format!(
                "SELECT CONVERT(CONVERT(CONVERT(? USING utf8mb4) USING {}) USING utf8mb4)",
                quote_ident(charset)
            ),
            (chars,),
        )
        .await
        .map_err(MyError::from)?;
    let there = there.unwrap_or_default();
    Ok(chars.chars().filter(|c| !there.contains(*c)).collect())
}

/// Row of `key_column_usage`: constraint, child (schema, table, column),
/// parent (schema, table, column), then the delete and update rules.
type FkRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
);

/// Foreign keys touching the table, in both directions (see the PostgreSQL
/// twin). `key_column_usage` gives one row per column: grouped by
/// constraint, which in MySQL is unique per schema+table.
pub async fn foreign_keys(
    conn: &mut Conn,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKey>, MyError> {
    let rows: Vec<FkRow> = conn
        .exec::<Row, _, _>(
            "SELECT k.constraint_name, k.table_schema, k.table_name, k.column_name,
                    k.referenced_table_schema, k.referenced_table_name,
                    k.referenced_column_name, rc.delete_rule, rc.update_rule
             FROM information_schema.key_column_usage k
             LEFT JOIN information_schema.referential_constraints rc
                    ON rc.constraint_schema = k.table_schema
                   AND rc.table_name = k.table_name
                   AND rc.constraint_name = k.constraint_name
             WHERE k.referenced_table_name IS NOT NULL
               AND ((k.table_schema = ? AND k.table_name = ?)
                 OR (k.referenced_table_schema = ? AND k.referenced_table_name = ?))
             ORDER BY k.table_schema, k.table_name, k.constraint_name, k.ordinal_position",
            (schema, table, schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let mut out: Vec<ForeignKey> = Vec::new();
    for (name, schema, table, column, ref_schema, ref_table, ref_column, on_delete, on_update) in
        rows
    {
        match out.last_mut() {
            Some(fk) if fk.name == name && fk.schema == schema && fk.table == table => {
                fk.columns.push(column);
                fk.ref_columns.push(ref_column);
            }
            _ => out.push(ForeignKey {
                name,
                schema,
                table,
                columns: vec![column],
                ref_schema,
                ref_table,
                ref_columns: vec![ref_column],
                on_delete: FkAction::from_catalog(on_delete.as_deref().unwrap_or("")),
                on_update: FkAction::from_catalog(on_update.as_deref().unwrap_or("")),
            }),
        }
    }
    Ok(out)
}

pub async fn columns(
    conn: &mut Conn,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, MyError> {
    let rows: Vec<(String, String, String, Option<String>, u32, String)> = conn
        .exec::<Row, _, _>(
            "SELECT column_name, column_type, is_nullable, column_default,
                    ordinal_position, column_key
             FROM information_schema.columns
             WHERE table_schema = ? AND table_name = ?
             ORDER BY ordinal_position",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(
            |(name, type_display, nullable, default, ordinal, key)| ColumnInfo {
                name,
                type_display,
                nullable: nullable == "YES",
                default,
                ordinal,
                is_primary_key: key == "PRI",
            },
        )
        .collect())
}

/// Row of `information_schema.columns` for the structure editor: name,
/// type, nullable, default, extra, comment, collation, generation expression.
type ColumnRow = (
    String,
    String,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    Option<String>,
);

/// Row of `information_schema.statistics`: index, non-unique, column
/// (`NULL` for an expression part), prefix length, order (`D` = descending),
/// method.
type IndexRow = (
    String,
    i64,
    Option<String>,
    Option<i64>,
    Option<String>,
    String,
);

/// The table as the structure editor reads it (§9.5.8). `None` if it does
/// not exist. `mariadb` because the two servers spell defaults differently
/// in the catalog (see [`default_sql`]).
pub async fn table_structure(
    conn: &mut Conn,
    schema: &str,
    table: &str,
    mariadb: bool,
) -> Result<Option<TableDef>, MyError> {
    let head: Option<(Option<String>, Option<String>, String)> = conn
        .exec_first::<Row, _, _>(
            "SELECT engine, table_collation, table_comment
             FROM information_schema.tables
             WHERE table_schema = ? AND table_name = ?",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(first_as)?;
    let Some((engine, collation, comment)) = head else {
        return Ok(None);
    };

    let rows: Vec<ColumnRow> = conn
        .exec::<Row, _, _>(
            "SELECT column_name, column_type, is_nullable, column_default, extra,
                    column_comment, collation_name, generation_expression
             FROM information_schema.columns
             WHERE table_schema = ? AND table_name = ?
             ORDER BY ordinal_position",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let mut columns: Vec<ColumnDef> = rows
        .into_iter()
        .enumerate()
        .map(
            |(i, (name, data_type, nullable, default, extra, comment, collation, gen_expr))| {
                let extra_lc = extra.to_ascii_lowercase();
                let generated = (extra_lc.contains("virtual generated")
                    || extra_lc.contains("stored generated"))
                .then(|| Generated {
                    expression: gen_expr.unwrap_or_default(),
                    stored: extra_lc.contains("stored generated"),
                });
                let default = if generated.is_some() {
                    None
                } else {
                    default_sql(default, &data_type, &extra_lc, mariadb)
                };
                ColumnDef {
                    origin: Some(i as u32),
                    name,
                    nullable: nullable == "YES",
                    default,
                    auto_increment: extra_lc.contains("auto_increment"),
                    generated,
                    on_update: extra_lc
                        .find("on update ")
                        .map(|at| extra[at + "on update ".len()..].trim().to_owned()),
                    comment: Some(comment).filter(|c| !c.is_empty()),
                    collation,
                    data_type,
                }
            },
        )
        .collect();

    if mariadb {
        mariadb_json_columns(conn, schema, table, &mut columns).await?;
    }

    let rows: Vec<IndexRow> = conn
        .exec::<Row, _, _>(
            "SELECT index_name, non_unique, column_name, sub_part, collation, index_type
             FROM information_schema.statistics
             WHERE table_schema = ? AND table_name = ?
             ORDER BY index_name = 'PRIMARY' DESC, index_name, seq_in_index",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    let mut primary_key: Option<KeyDef> = None;
    let mut indexes: Vec<IndexDef> = Vec::new();
    let mut parts: Vec<String> = Vec::new();
    for (name, non_unique, column, sub_part, order, method) in rows {
        if name == "PRIMARY" {
            let key = primary_key.get_or_insert_with(|| KeyDef {
                name,
                columns: Vec::new(),
            });
            key.columns.extend(column);
            continue;
        }
        let plain = column.is_some() && sub_part.is_none() && order.as_deref() != Some("D");
        let part = match &column {
            Some(c) => {
                let mut p = quote_ident(c);
                if let Some(n) = sub_part {
                    p.push_str(&format!("({n})"));
                }
                if order.as_deref() == Some("D") {
                    p.push_str(" DESC");
                }
                p
            }
            None => "(expression)".to_owned(),
        };
        match indexes.last_mut() {
            Some(ix) if ix.name == name => {
                ix.columns.extend(column);
                ix.advanced |= !plain;
                parts.push(part);
            }
            _ => {
                close_index(indexes.last_mut(), &mut parts);
                indexes.push(IndexDef {
                    name,
                    columns: column.into_iter().collect(),
                    unique: non_unique == 0,
                    method: Some(method),
                    constraint: false,
                    advanced: !plain,
                    definition: String::new(),
                });
                parts.push(part);
            }
        }
    }
    close_index(indexes.last_mut(), &mut parts);

    let foreign_keys = foreign_keys(conn, schema, table)
        .await?
        .into_iter()
        .filter(|f| f.schema == schema && f.table == table)
        .collect();

    Ok(Some(TableDef {
        schema: schema.to_owned(),
        name: table.to_owned(),
        columns,
        primary_key,
        indexes,
        foreign_keys,
        comment: Some(comment).filter(|c| !c.is_empty()),
        engine,
        collation,
    }))
}

/// MariaDB stores `JSON` as `longtext` with a `json_valid` check named after
/// the column. Read back as `json`: a `CHANGE COLUMN` with `longtext` would
/// drop the check, one with `json` writes it again.
async fn mariadb_json_columns(
    conn: &mut Conn,
    schema: &str,
    table: &str,
    columns: &mut [ColumnDef],
) -> Result<(), MyError> {
    let checks: Vec<(String, String)> = conn
        .exec::<Row, _, _>(
            "SELECT constraint_name, check_clause
             FROM information_schema.check_constraints
             WHERE constraint_schema = ? AND table_name = ? AND level = 'Column'",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(rows_as)?;
    for c in columns.iter_mut() {
        let json_check = format!("json_valid({})", quote_ident(&c.name));
        if checks
            .iter()
            .any(|(n, clause)| *n == c.name && *clause == json_check)
        {
            c.data_type = "json".into();
            c.collation = None;
        }
    }
    Ok(())
}

/// Writes the parts collected for the last index into its definition.
fn close_index(ix: Option<&mut IndexDef>, parts: &mut Vec<String>) {
    if let Some(ix) = ix {
        let kind = if ix.unique { "UNIQUE " } else { "" };
        ix.definition = format!(
            "{kind}INDEX {} ({})",
            quote_ident(&ix.name),
            parts.join(", ")
        );
    }
    parts.clear();
}

fn quote_ident(s: &str) -> String {
    MyDialect::default().quote_identifier(s)
}

/// The catalog's `column_default` as an SQL expression. MariaDB already
/// writes it as SQL (`'abc'`, `current_timestamp()`, and the word `NULL`
/// for an explicit `DEFAULT NULL`). MySQL writes the bare value (`abc`)
/// and marks expressions with `DEFAULT_GENERATED` in `extra`: those go in
/// parentheses, except `CURRENT_TIMESTAMP`, the one expression MySQL
/// accepts bare on any version. A `bit` default is already a `b'…'` literal.
fn default_sql(
    default: Option<String>,
    data_type: &str,
    extra_lc: &str,
    mariadb: bool,
) -> Option<String> {
    let d = default?;
    if mariadb {
        return (d != "NULL").then_some(d);
    }
    if extra_lc.contains("default_generated") {
        let lc = d.to_ascii_lowercase();
        let bare = lc.starts_with("current_timestamp")
            || lc.starts_with("now(")
            || lc.starts_with("localtimestamp");
        return Some(if bare { d } else { format!("({d})") });
    }
    if data_type.to_ascii_lowercase().starts_with("bit") {
        return Some(d);
    }
    Some(MyDialect::default().quote_string_literal(&d))
}

pub struct AutocompleteEntry {
    pub schema: String,
    pub table: String,
    pub column: String,
}

/// `schema` = only that database: on a server with dozens of databases the
/// whole catalog exceeds the cap (sorted by name, the last ones are left
/// out) and is slow; the current database's arrives at once and whole.
pub async fn autocomplete_catalog(
    conn: &mut Conn,
    schema: Option<&str>,
) -> Result<Vec<AutocompleteEntry>, MyError> {
    let rows: Vec<(String, String, String)> = match schema {
        Some(schema) => {
            conn.exec::<Row, _, _>(
                "SELECT table_schema, table_name, column_name
                 FROM information_schema.columns
                 WHERE table_schema = ?
                 ORDER BY table_name, ordinal_position
                 LIMIT ?",
                (schema, AUTOCOMPLETE_CAP as i64),
            )
            .await
        }
        None => {
            conn.exec::<Row, _, _>(
                "SELECT table_schema, table_name, column_name
                 FROM information_schema.columns
                 WHERE table_schema NOT IN ('mysql', 'information_schema',
                                            'performance_schema', 'sys')
                 ORDER BY table_schema, table_name, ordinal_position
                 LIMIT ?",
                (AUTOCOMPLETE_CAP as i64,),
            )
            .await
        }
    }
    .map_err(MyError::from)
    .and_then(rows_as)?;
    Ok(rows
        .into_iter()
        .map(|(schema, table, column)| AutocompleteEntry {
            schema,
            table,
            column,
        })
        .collect())
}

/// DDL: here the server writes it (`SHOW CREATE ...`), no need to rebuild it
/// from the catalog as in PG.
pub async fn table_ddl(conn: &mut Conn, schema: &str, table: &str) -> Result<String, MyError> {
    let quoted = format!("{}.{}", quote_ident(schema), quote_ident(table));
    let ttype: Option<String> = conn
        .exec_first::<Row, _, _>(
            "SELECT table_type FROM information_schema.tables
             WHERE table_schema = ? AND table_name = ?",
            (schema, table),
        )
        .await
        .map_err(MyError::from)
        .and_then(first_as)?;
    let Some(ttype) = ttype else {
        return Ok(format!("-- relation {schema}.{table} not found"));
    };
    // Here too 'SYSTEM VERSIONED' (MariaDB) is a table: the right path is
    // SHOW CREATE TABLE, not SHOW CREATE VIEW.
    if ttype == "BASE TABLE" || ttype == "SYSTEM VERSIONED" {
        let row: Option<(String, String)> = conn
            .query_first::<Row, _>(format!("SHOW CREATE TABLE {quoted}"))
            .await
            .map_err(MyError::from)
            .and_then(first_as)?;
        Ok(row.map(|(_, ddl)| ddl).unwrap_or_default())
    } else {
        // SHOW CREATE VIEW: (View, Create View, character_set, collation).
        let row: Option<(String, String, String, String)> = conn
            .query_first::<Row, _>(format!("SHOW CREATE VIEW {quoted}"))
            .await
            .map_err(MyError::from)
            .and_then(first_as)?;
        Ok(row.map(|(_, ddl, _, _)| ddl).unwrap_or_default())
    }
}
