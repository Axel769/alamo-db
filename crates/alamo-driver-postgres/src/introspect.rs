//! PostgreSQL introspection (§10): **`pg_catalog`, never
//! `information_schema`** — richer and much faster. The queries run on the
//! connection dedicated to introspection (§3), never on the sticky one:
//! browsing the schema during an open transaction must not block.

use alamo_core::error::{DbError, ErrorCategory};
use alamo_core::program::{ProgramRef, ProgramSource};
use alamo_core::schema_edit::{ColumnDef, FkAction, Generated, IndexDef, KeyDef, TableDef};
use alamo_core::schema_info::{
    ColumnInfo, ForeignKey, ProgramInfo, ProgramKind, RelKind, RelationInfo, SchemaInfo,
    SchemaStats, TriggerInfo, AUTOCOMPLETE_CAP,
};
use tokio_postgres::Client;

use crate::program::{Callable, Param};
use crate::{PgDialect, PgError};

/// Schemas of the current database. The system ones (`pg_catalog`, toast,
/// temp, `information_schema`) are recognised here and the UI folds them at
/// the bottom.
pub async fn schemas(client: &Client) -> Result<Vec<SchemaInfo>, PgError> {
    let rows = client
        .query(
            "SELECT n.nspname
             FROM pg_catalog.pg_namespace n
             ORDER BY n.nspname",
            &[],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| {
            let name: String = r.get(0);
            let is_system = is_system_schema(&name);
            SchemaInfo { name, is_system }
        })
        .collect())
}

/// Databases of the server that accept connections: each one needs a
/// connection of its own (`can_change_database_in_session` false). The
/// templates are left out; none counts as a system database, `postgres`
/// included: users keep tables there too.
pub async fn databases(client: &Client) -> Result<Vec<SchemaInfo>, PgError> {
    let rows = client
        .query(
            "SELECT d.datname::text
             FROM pg_catalog.pg_database d
             WHERE d.datallowconn AND NOT d.datistemplate
             ORDER BY d.datname",
            &[],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| SchemaInfo {
            name: r.get(0),
            is_system: false,
        })
        .collect())
}

fn is_system_schema(name: &str) -> bool {
    name == "pg_catalog"
        || name == "information_schema"
        || name.starts_with("pg_toast")
        || name.starts_with("pg_temp")
}

/// Numbers per schema of the current database (connection page).
/// Size = `pg_total_relation_size` (data + indexes + toast) of the relations
/// with storage only; encoding and collation belong to the database, the
/// same for every schema.
pub async fn schema_stats(client: &Client) -> Result<Vec<SchemaStats>, PgError> {
    let rows = client
        .query(
            "SELECT n.nspname::text,
                    count(c.oid) FILTER (WHERE c.relkind IN ('r','p','v','m','f')),
                    (sum(pg_catalog.pg_total_relation_size(c.oid))
                        FILTER (WHERE c.relkind IN ('r','m')))::bigint,
                    pg_catalog.pg_encoding_to_char(d.encoding)::text,
                    d.datcollate::text
             FROM pg_catalog.pg_namespace n
             CROSS JOIN pg_catalog.pg_database d
             LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid
             WHERE d.datname = pg_catalog.current_database()
             GROUP BY n.nspname, d.encoding, d.datcollate
             ORDER BY n.nspname",
            &[],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| {
            let name: String = r.get(0);
            let tables: i64 = r.get(1);
            let size: Option<i64> = r.get(2);
            SchemaStats {
                is_system: is_system_schema(&name),
                name,
                tables: tables.max(0) as u64,
                size_bytes: size.map(|s| s.max(0) as u64),
                charset: r.get(3),
                collation: r.get(4),
            }
        })
        .collect())
}

/// Foreign keys touching the table, in both directions: those leaving from
/// it and those pointing to it (a self-reference appears once, and counts
/// for both). The columns follow the constraint order (`conkey`), not the
/// table's.
pub async fn foreign_keys(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKey>, PgError> {
    let rows = client
        .query(
            "SELECT con.conname::text, n.nspname::text, c.relname::text,
                    (SELECT array_agg(a.attname::text ORDER BY k.ord)
                     FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                     JOIN pg_catalog.pg_attribute a
                       ON a.attrelid = con.conrelid AND a.attnum = k.attnum),
                    rn.nspname::text, rc.relname::text,
                    (SELECT array_agg(a.attname::text ORDER BY k.ord)
                     FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                     JOIN pg_catalog.pg_attribute a
                       ON a.attrelid = con.confrelid AND a.attnum = k.attnum),
                    con.confdeltype::text, con.confupdtype::text
             FROM pg_catalog.pg_constraint con
             JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
             JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
             WHERE con.contype = 'f'
               AND ((n.nspname = $1 AND c.relname = $2)
                 OR (rn.nspname = $1 AND rc.relname = $2))
             ORDER BY n.nspname, c.relname, con.conname",
            &[&schema, &table],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| ForeignKey {
            name: r.get(0),
            schema: r.get(1),
            table: r.get(2),
            columns: r.get(3),
            ref_schema: r.get(4),
            ref_table: r.get(5),
            ref_columns: r.get(6),
            on_delete: FkAction::from_catalog(r.get(7)),
            on_update: FkAction::from_catalog(r.get(8)),
        })
        .collect())
}

fn rel_kind(relkind: i8) -> Option<RelKind> {
    match relkind as u8 as char {
        'r' => Some(RelKind::Table),
        'p' => Some(RelKind::PartitionedTable),
        'v' => Some(RelKind::View),
        'm' => Some(RelKind::MaterializedView),
        'f' => Some(RelKind::ForeignTable),
        _ => None,
    }
}

/// Relations of a schema. `reltuples` is the planner's estimate: -1 = never
/// analysed (`None`), never a `COUNT(*)` — the tree must not cost scans.
pub async fn relations(client: &Client, schema: &str) -> Result<Vec<RelationInfo>, PgError> {
    let rows = client
        .query(
            "SELECT c.relname, c.relkind, c.reltuples::float8,
                    pg_catalog.obj_description(c.oid, 'pg_class')
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relkind IN ('r','p','v','m','f')
               AND NOT c.relispartition
             ORDER BY c.relname",
            &[&schema],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let kind = rel_kind(r.get::<_, i8>(1))?;
            let reltuples: f64 = r.get(2);
            Some(RelationInfo {
                schema: schema.to_owned(),
                name: r.get(0),
                kind,
                estimated_rows: if reltuples < 0.0 {
                    None
                } else {
                    Some(reltuples as u64)
                },
                comment: r.get(3),
            })
        })
        .collect())
}

/// Names of the relations of every schema in one round trip, for the tree
/// filter: one query per schema over a slow link took too long with many
/// schemas. Names and kind only, like the MySQL side: no estimate, no
/// comment (one `obj_description` call per relation is not free either).
pub async fn relations_all(client: &Client) -> Result<Vec<RelationInfo>, PgError> {
    let rows = client
        .query(
            "SELECT n.nspname, c.relname, c.relkind
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r','p','v','m','f')
               AND NOT c.relispartition
             ORDER BY n.nspname, c.relname",
            &[],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            Some(RelationInfo {
                schema: r.get(0),
                name: r.get(1),
                kind: rel_kind(r.get::<_, i8>(2))?,
                estimated_rows: None,
                comment: None,
            })
        })
        .collect())
}

/// Procedures and functions of a schema, or of every user schema (tree
/// filter: the thousands of `pg_catalog` would bury the user's own).
/// Aggregates and window functions count as functions.
pub async fn programs(client: &Client, schema: Option<&str>) -> Result<Vec<ProgramInfo>, PgError> {
    let rows = client
        .query(
            "SELECT n.nspname, p.proname, p.prokind = 'p',
                    pg_catalog.pg_get_function_identity_arguments(p.oid),
                    pg_catalog.pg_get_function_result(p.oid),
                    pg_catalog.obj_description(p.oid, 'pg_proc')
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             WHERE CASE WHEN $1::text IS NULL
                        THEN n.nspname NOT IN ('pg_catalog', 'information_schema')
                        ELSE n.nspname = $1 END
             ORDER BY n.nspname, p.proname, 4",
            &[&schema],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| ProgramInfo {
            schema: r.get(0),
            name: r.get(1),
            kind: if r.get(2) {
                ProgramKind::Procedure
            } else {
                ProgramKind::Function
            },
            arguments: r.get(3),
            returns: r.get(4),
            comment: r.get(5),
        })
        .collect())
}

/// Triggers of a table, in the order the server runs them (by name), without
/// those a foreign key creates for itself.
pub async fn triggers(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<TriggerInfo>, PgError> {
    let rows = client
        .query(
            "SELECT t.tgname, t.tgtype, t.tgenabled <> 'D',
                    fn.nspname::text || '.' || p.proname::text
             FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
             JOIN pg_catalog.pg_namespace fn ON fn.oid = p.pronamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
             ORDER BY t.tgname",
            &[&schema, &table],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| {
            // Bits of `tgtype`, from the server's catalog/pg_trigger.h.
            let bits: i16 = r.get(1);
            let has = |bit: i16| bits & bit != 0;
            let timing = if has(64) {
                "INSTEAD OF"
            } else if has(2) {
                "BEFORE"
            } else {
                "AFTER"
            };
            let events = [
                (4, "INSERT"),
                (16, "UPDATE"),
                (8, "DELETE"),
                (32, "TRUNCATE"),
            ];
            TriggerInfo {
                name: r.get(0),
                timing: timing.to_owned(),
                events: events
                    .iter()
                    .filter(|(bit, _)| has(*bit))
                    .map(|(_, e)| (*e).to_owned())
                    .collect(),
                per_row: has(1),
                enabled: r.get(2),
                function: r.get(3),
            }
        })
        .collect())
}

/// How to call a function or a procedure.
pub async fn callable(client: &Client, p: &ProgramRef) -> Result<Callable, PgError> {
    // Type modifier -1, not NULL: `character` in a cast is `character(1)`,
    // and would cut the value; so it is written `bpchar`.
    let row = client
        .query_opt(
            "SELECT p.prokind::text, t.typname::text, p.proargnames, p.proargmodes::text[],
                    ARRAY(SELECT pg_catalog.format_type(a.oid, -1)
                          FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[]))
                               WITH ORDINALITY a(oid, n) ORDER BY n),
                    ARRAY(SELECT y.typtype = 'p'
                          FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[]))
                               WITH ORDINALITY a(oid, n)
                          JOIN pg_catalog.pg_type y ON y.oid = a.oid ORDER BY n),
                    p.pronargdefaults, pg_catalog.pg_get_function_arguments(p.oid)
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             JOIN pg_catalog.pg_type t ON t.oid = p.prorettype
             WHERE n.nspname = $1 AND p.proname = $2
               AND pg_catalog.pg_get_function_identity_arguments(p.oid) = COALESCE($3, '')",
            &[&p.schema, &p.name, &p.arguments],
        )
        .await
        .map_err(PgError::from)?
        .ok_or_else(|| refuse("It no longer exists on the server: refresh the tree"))?;
    let kind: String = row.get(0);
    let returns: String = row.get(1);
    if kind == "a" || kind == "w" {
        return Err(refuse(
            "An aggregate or window function runs inside a query, over its rows",
        ));
    }
    if returns == "trigger" || returns == "event_trigger" {
        return Err(refuse(
            "A trigger function runs only from its trigger, when the table changes",
        ));
    }
    let names: Option<Vec<String>> = row.get(2);
    let modes: Option<Vec<String>> = row.get(3);
    let types: Vec<String> = row.get(4);
    let pseudo: Vec<bool> = row.get(5);
    let defaults: i16 = row.get(6);
    let params: Vec<Param> = types
        .into_iter()
        .zip(pseudo)
        .enumerate()
        .map(|(i, (type_name, pseudo))| Param {
            name: names
                .as_ref()
                .and_then(|n| n.get(i).cloned())
                .unwrap_or_default(),
            // No modes at all: every argument is an input.
            mode: modes
                .as_ref()
                .and_then(|m| m.get(i)?.chars().next())
                .unwrap_or('i'),
            type_name,
            pseudo,
        })
        .collect();
    Ok(Callable {
        bare_record: returns == "record" && !params.iter().any(|x| "obt".contains(x.mode)),
        params,
        defaults: usize::try_from(defaults).unwrap_or(0),
        signature: row.get(7),
    })
}

fn refuse(message: &str) -> PgError {
    PgError::Db(Box::new(
        DbError::internal(message).with_category(ErrorCategory::Sql),
    ))
}

/// The code of a program or trigger. A trigger's code is its `CREATE
/// TRIGGER`: what it does is in the function it calls.
pub async fn program_source(client: &Client, p: &ProgramRef) -> Result<ProgramSource, PgError> {
    let row = if p.kind == ProgramKind::Trigger {
        // The state is the user's (a disabled trigger), and each partition
        // has its own.
        client
            .query_opt(
                "WITH RECURSIVE tree AS (
                   SELECT t.oid, t.tgname, t.tgenabled, t.tgrelid, 0 AS depth, t.tgenabled AS top
                   FROM pg_catalog.pg_trigger t
                   JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
                   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = $1 AND t.tgname = $2 AND c.relname = $3
                     AND NOT t.tgisinternal
                   UNION ALL
                   SELECT k.oid, k.tgname, k.tgenabled, k.tgrelid, tree.depth + 1, tree.top
                   FROM pg_catalog.pg_trigger k JOIN tree ON k.tgparentid = tree.oid
                 )
                 SELECT pg_catalog.pg_get_triggerdef(x.oid),
                        ARRAY(SELECT format('ALTER TABLE %s%I.%I %s TRIGGER %I',
                                            CASE WHEN r.depth > 0 THEN 'ONLY ' ELSE '' END,
                                            n.nspname, c.relname,
                                            CASE r.tgenabled WHEN 'O' THEN 'ENABLE'
                                                             WHEN 'D' THEN 'DISABLE'
                                                             WHEN 'R' THEN 'ENABLE REPLICA'
                                                             ELSE 'ENABLE ALWAYS' END,
                                            r.tgname)
                              FROM tree r
                              JOIN pg_catalog.pg_class c ON c.oid = r.tgrelid
                              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                              WHERE r.tgenabled <> CASE r.depth WHEN 0 THEN 'O' ELSE r.top END
                              ORDER BY r.depth, n.nspname, c.relname)
                        || ARRAY(SELECT format('COMMENT ON TRIGGER %I ON %I.%I IS %L',
                                               x.tgname, n.nspname, c.relname, o.text)
                                 FROM (SELECT pg_catalog.obj_description(x.oid, 'pg_trigger')) o(text)
                                 JOIN pg_catalog.pg_class c ON c.oid = x.tgrelid
                                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                                 WHERE o.text IS NOT NULL)
                 FROM tree x WHERE x.depth = 0",
                &[&p.schema, &p.name, &p.table],
            )
            .await
    } else {
        // `pg_get_functiondef` fails on an aggregate: it has no body.
        // The permissions are given back whole: a new function starts from
        // the default privileges of the user that creates it, not from
        // none. Then the owner, since the statements before need the one
        // they run as; what that user had for itself goes after, or it would
        // become the new owner's.
        let target = crate::program::target(&PgDialect::default(), p);
        client
            .query_opt(
                "WITH f AS (
                   SELECT p.oid, p.prokind, p.proowner, p.proacl, p.pronamespace,
                          (SELECT r.oid FROM pg_catalog.pg_roles r
                           WHERE r.rolname = current_user) AS me,
                          format('%s %s', CASE p.prokind WHEN 'p' THEN 'PROCEDURE'
                                                         ELSE 'FUNCTION' END, $4::text) AS target
                   FROM pg_catalog.pg_proc p
                   JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = $1 AND p.proname = $2
                     AND pg_catalog.pg_get_function_identity_arguments(p.oid) = COALESCE($3, '')
                 ),
                 born AS (
                   SELECT d.defaclacl
                   FROM f JOIN pg_catalog.pg_default_acl d
                     ON d.defaclrole = f.me AND d.defaclobjtype = 'f'
                    AND d.defaclnamespace IN (0, f.pronamespace)
                 ),
                 acl AS (
                   SELECT a.grantee, bool_or(a.is_grantable) AS grantable
                   FROM f, pg_catalog.aclexplode(
                     COALESCE(f.proacl, pg_catalog.acldefault('f', f.proowner))) a
                   WHERE (f.proacl IS NOT NULL OR EXISTS (SELECT 1 FROM born))
                     AND a.grantee <> f.proowner
                   GROUP BY a.grantee
                 ),
                 grants AS (
                   SELECT acl.grantee,
                          format('GRANT EXECUTE ON %s TO %s%s', f.target,
                                 CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                                      ELSE quote_ident(r.rolname) END,
                                 CASE WHEN acl.grantable THEN ' WITH GRANT OPTION'
                                      ELSE '' END) AS sql,
                          COALESCE(r.rolname, '') AS name
                   FROM f, acl LEFT JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
                 )
                 SELECT CASE WHEN f.prokind <> 'a'
                             THEN pg_catalog.pg_get_functiondef(f.oid) END,
                        array_remove(ARRAY[
                          format('COMMENT ON %s IS ', f.target)
                            || quote_literal(pg_catalog.obj_description(f.oid, 'pg_proc')),
                          CASE WHEN f.proacl IS NOT NULL OR EXISTS (SELECT 1 FROM born)
                               THEN format('REVOKE ALL ON %s FROM PUBLIC', f.target)
                                 || COALESCE((SELECT string_agg(DISTINCT ', ' || quote_ident(r.rolname), '')
                                              FROM born, pg_catalog.aclexplode(born.defaclacl) a
                                              JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
                                              WHERE a.grantee <> f.me), '') END], NULL)
                        || ARRAY(SELECT g.sql FROM grants g
                                 WHERE g.grantee <> f.me ORDER BY g.name)
                        || ARRAY(SELECT format('ALTER %s OWNER TO %I', f.target, r.rolname)
                                 FROM pg_catalog.pg_roles r
                                 WHERE r.oid = f.proowner AND f.proowner <> f.me)
                        || ARRAY(SELECT g.sql FROM grants g WHERE g.grantee = f.me)
                 FROM f",
                &[&p.schema, &p.name, &p.arguments, &target],
            )
            .await
    }
    .map_err(PgError::from)?;
    let row = row.ok_or_else(|| refuse("It no longer exists on the server: refresh the tree"))?;
    let code: Option<String> = row.get(0);
    let code = code
        .ok_or_else(|| refuse("An aggregate function has no code: it combines other functions"))?;
    Ok(ProgramSource {
        code: code.trim_end().to_owned(),
        settings: Vec::new(),
        after: row.get(1),
    })
}

/// Columns of a relation, in `attnum` order. `format_type` produces the name
/// exactly as the server writes it (`character varying(16)`, not `varchar`);
/// the PK comes from `pg_index.indisprimary`.
pub async fn columns(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, PgError> {
    let rows = client
        .query(
            "SELECT a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod),
                    NOT a.attnotnull,
                    pg_catalog.pg_get_expr(d.adbin, d.adrelid),
                    a.attnum,
                    COALESCE((SELECT true
                              FROM pg_catalog.pg_index i
                              WHERE i.indrelid = c.oid AND i.indisprimary
                                AND a.attnum = ANY (i.indkey)), false)
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             LEFT JOIN pg_catalog.pg_attrdef d
                    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE n.nspname = $1 AND c.relname = $2
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| ColumnInfo {
            name: r.get(0),
            type_display: r.get(1),
            nullable: r.get(2),
            default: r.get(3),
            ordinal: r.get::<_, i16>(4) as u32,
            is_primary_key: r.get(5),
        })
        .collect())
}

/// DDL rebuilt from the catalog for the DDL sub-tab of the table tab
/// (§9.5). It is not `pg_dump`: it covers columns, constraints and indexes —
/// what is needed to read the structure, not for a faithful restore.
pub async fn table_ddl(client: &Client, schema: &str, table: &str) -> Result<String, PgError> {
    let head = client
        .query_opt(
            "SELECT c.relkind, c.oid, pg_catalog.pg_get_partkeydef(c.oid)
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &table],
        )
        .await
        .map_err(PgError::from)?;
    let Some(head) = head else {
        return Ok(format!("-- relation {schema}.{table} not found"));
    };
    let relkind = head.get::<_, i8>(0) as u8 as char;
    let oid: u32 = head.get(1);
    let partkey: Option<String> = head.get(2);
    let qname = format!("{}.{}", quote_ident(schema), quote_ident(table));

    // Views: the server already knows how to write the definition.
    if relkind == 'v' || relkind == 'm' {
        let def: String = client
            .query_one(
                "SELECT pg_catalog.pg_get_viewdef($1::pg_catalog.oid, true)",
                &[&oid],
            )
            .await
            .map_err(PgError::from)?
            .get(0);
        let kw = if relkind == 'm' {
            "MATERIALIZED VIEW"
        } else {
            "VIEW"
        };
        let mut ddl = format!("CREATE {kw} {qname} AS\n{def}");
        if relkind == 'm' {
            append_indexes(client, oid, &mut ddl).await?;
        }
        return Ok(ddl);
    }

    let cols = columns(client, schema, table).await?;
    // Identity and generated columns are not DEFAULT: rendering them as such
    // would be false DDL. `attidentity` ('a' = GENERATED ALWAYS AS IDENTITY,
    // 'd' = GENERATED BY DEFAULT AS IDENTITY) and `attgenerated` ('s' =
    // GENERATED ALWAYS AS (expr) STORED) tell the cases apart; for generated
    // columns the expression is in `pg_attrdef` — the same one `columns`
    // reports as default. `attgenerated` exists since PG12: the file already
    // assumes a modern server without version gating (`pg_get_partkeydef`
    // is PG10+).
    let special: std::collections::HashMap<String, (String, String)> = client
        .query(
            "SELECT a.attname, a.attidentity::pg_catalog.text,
                    a.attgenerated::pg_catalog.text
             FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = $1::pg_catalog.oid
               AND a.attnum > 0 AND NOT a.attisdropped",
            &[&oid],
        )
        .await
        .map_err(PgError::from)?
        .iter()
        .map(|r| (r.get(0), (r.get(1), r.get(2))))
        .collect();
    let mut lines: Vec<String> = cols
        .iter()
        .map(|c| {
            let mut l = format!("    {} {}", quote_ident(&c.name), c.type_display);
            let (identity, generated) = special
                .get(&c.name)
                .map(|(i, g)| (i.as_str(), g.as_str()))
                .unwrap_or(("", ""));
            if generated == "s" {
                if let Some(d) = &c.default {
                    l.push_str(&format!(" GENERATED ALWAYS AS ({d}) STORED"));
                }
            } else if identity == "a" {
                l.push_str(" GENERATED ALWAYS AS IDENTITY");
            } else if identity == "d" {
                l.push_str(" GENERATED BY DEFAULT AS IDENTITY");
            } else if let Some(d) = &c.default {
                l.push_str(&format!(" DEFAULT {d}"));
            }
            if !c.nullable {
                l.push_str(" NOT NULL");
            }
            l
        })
        .collect();
    for r in client
        .query(
            "SELECT conname, pg_catalog.pg_get_constraintdef(oid, true)
             FROM pg_catalog.pg_constraint
             WHERE conrelid = $1::pg_catalog.oid
             ORDER BY CASE contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 ELSE 2 END, conname",
            &[&oid],
        )
        .await
        .map_err(PgError::from)?
    {
        let name: String = r.get(0);
        let def: String = r.get(1);
        lines.push(format!("    CONSTRAINT {} {}", quote_ident(&name), def));
    }
    let kw = if relkind == 'f' {
        "FOREIGN TABLE"
    } else {
        "TABLE"
    };
    let mut ddl = format!("CREATE {kw} {qname} (\n{}\n)", lines.join(",\n"));
    if let Some(pk) = partkey {
        ddl.push_str(&format!("\nPARTITION BY {pk}"));
    }
    ddl.push(';');
    append_indexes(client, oid, &mut ddl).await?;
    Ok(ddl)
}

/// The table as the structure editor reads it (§9.5.8). `None` if the
/// relation does not exist. Identity columns count as auto-increment;
/// a generated column keeps its expression apart from the default.
pub async fn table_structure(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Option<TableDef>, PgError> {
    let Some(head) = client
        .query_opt(
            "SELECT c.oid, pg_catalog.obj_description(c.oid, 'pg_class')
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &table],
        )
        .await
        .map_err(PgError::from)?
    else {
        return Ok(None);
    };
    let oid: u32 = head.get(0);
    let comment: Option<String> = head.get(1);

    let columns = client
        .query(
            "SELECT a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod),
                    NOT a.attnotnull,
                    pg_catalog.pg_get_expr(d.adbin, d.adrelid),
                    a.attidentity::text, a.attgenerated::text,
                    pg_catalog.col_description(a.attrelid, a.attnum)
             FROM pg_catalog.pg_attribute a
             LEFT JOIN pg_catalog.pg_attrdef d
                    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE a.attrelid = $1::pg_catalog.oid
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&oid],
        )
        .await
        .map_err(PgError::from)?
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let expr: Option<String> = r.get(3);
            let identity: String = r.get(4);
            let generated = r.get::<_, String>(5) == "s";
            ColumnDef {
                origin: Some(i as u32),
                name: r.get(0),
                data_type: r.get(1),
                nullable: r.get(2),
                default: if generated { None } else { expr.clone() },
                auto_increment: !identity.is_empty(),
                generated: generated.then(|| Generated {
                    expression: expr.unwrap_or_default(),
                    stored: true,
                }),
                on_update: None,
                comment: r.get(6),
                collation: None,
            }
        })
        .collect();

    // Key columns by name in key order: 0 in `indkey` is an expression.
    // `indoption` non-zero = DESC or NULLS FIRST, which the plain column
    // list cannot say.
    let mut primary_key = None;
    let mut indexes = Vec::new();
    for r in client
        .query(
            "SELECT ic.relname::text, i.indisprimary, i.indisunique, am.amname::text,
                    (SELECT array_agg(a.attname::text ORDER BY k.ord)
                     FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
                     JOIN pg_catalog.pg_attribute a
                       ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                     WHERE k.ord <= i.indnkeyatts),
                    i.indnkeyatts::int4, i.indnatts::int4,
                    0 = ANY (i.indkey::int2[]),
                    i.indpred IS NOT NULL,
                    EXISTS (SELECT 1 FROM unnest(i.indoption::int2[]) o WHERE o <> 0),
                    con.conname::text,
                    pg_catalog.pg_get_indexdef(i.indexrelid, 0, true)
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
             JOIN pg_catalog.pg_am am ON am.oid = ic.relam
             LEFT JOIN pg_catalog.pg_constraint con
                    ON con.conindid = i.indexrelid AND con.conrelid = i.indrelid
                   AND con.contype IN ('p', 'u')
             WHERE i.indrelid = $1::pg_catalog.oid
             ORDER BY ic.relname",
            &[&oid],
        )
        .await
        .map_err(PgError::from)?
    {
        let name: String = r.get(0);
        let cols: Option<Vec<String>> = r.get(4);
        let cols = cols.unwrap_or_default();
        let constraint: Option<String> = r.get(10);
        if r.get::<_, bool>(1) {
            primary_key = Some(KeyDef {
                name: constraint.unwrap_or(name),
                columns: cols,
            });
            continue;
        }
        let advanced = r.get::<_, i32>(5) != r.get::<_, i32>(6)
            || r.get::<_, bool>(7)
            || r.get::<_, bool>(8)
            || r.get::<_, bool>(9);
        indexes.push(IndexDef {
            constraint: constraint.is_some(),
            name,
            columns: cols,
            unique: r.get(2),
            method: Some(r.get(3)),
            advanced,
            definition: r.get(11),
        });
    }

    let foreign_keys = foreign_keys(client, schema, table)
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
        comment,
        engine: None,
        collation: None,
    }))
}

/// Indexes that do not come from a constraint (those are already in the `CREATE`).
async fn append_indexes(client: &Client, oid: u32, ddl: &mut String) -> Result<(), PgError> {
    for r in client
        .query(
            "SELECT pg_catalog.pg_get_indexdef(i.indexrelid, 0, true)
             FROM pg_catalog.pg_index i
             WHERE i.indrelid = $1::pg_catalog.oid
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con
                               WHERE con.conindid = i.indexrelid)
             ORDER BY 1",
            &[&oid],
        )
        .await
        .map_err(PgError::from)?
    {
        let def: String = r.get(0);
        ddl.push_str(&format!("\n{def};"));
    }
    Ok(())
}

/// Quoting of an identifier, identical to the server's `quote_ident`: always
/// between double quotes, with the inner double quotes doubled.
pub fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// Flat catalog for autocomplete (§9.2): all the columns of the non-system
/// schemas in **one** query. On a typical DB they are a few thousand rows;
/// the cap avoids choking the editor on a pathological catalog.
pub struct AutocompleteEntry {
    pub schema: String,
    pub table: String,
    pub column: String,
}

/// `schema` = only that schema (same contract as the MySQL driver).
pub async fn autocomplete_catalog(
    client: &Client,
    schema: Option<&str>,
) -> Result<Vec<AutocompleteEntry>, PgError> {
    let rows = client
        .query(
            "SELECT n.nspname, c.relname, a.attname
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r','p','v','m','f')
               AND NOT c.relispartition
               AND a.attnum > 0 AND NOT a.attisdropped
               AND n.nspname NOT IN ('pg_catalog','information_schema')
               AND n.nspname NOT LIKE 'pg\\_toast%'
               AND n.nspname NOT LIKE 'pg\\_temp%'
               AND ($2::text IS NULL OR n.nspname = $2)
             ORDER BY n.nspname, c.relname, a.attnum
             LIMIT $1",
            &[&(AUTOCOMPLETE_CAP as i64), &schema],
        )
        .await
        .map_err(PgError::from)?;
    Ok(rows
        .iter()
        .map(|r| AutocompleteEntry {
            schema: r.get(0),
            table: r.get(1),
            column: r.get(2),
        })
        .collect())
}

/// Names of the relations and attributes a result set was read from
/// (§4.3.1): `refs` are the `(table oid, attnum)` pairs the
/// `RowDescription` gave at execution, the answer is one entry per pair in
/// the same order, `None` where the catalog no longer has it (dropped in
/// the meantime). One query, however many columns: the two `ANY` lists
/// over-fetch a few attributes of other tables, the map filters them.
pub async fn resolve_columns(
    client: &Client,
    refs: &[(u32, i16)],
) -> Result<Vec<Option<alamo_core::schema_info::SourceColumn>>, PgError> {
    use std::collections::HashMap;
    if refs.is_empty() {
        return Ok(Vec::new());
    }
    let oids: Vec<u32> = refs.iter().map(|r| r.0).collect();
    let attnums: Vec<i16> = refs.iter().map(|r| r.1).collect();
    let rows = client
        .query(
            "SELECT a.attrelid, a.attnum, n.nspname, c.relname, a.attname
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE a.attrelid = ANY($1::pg_catalog.oid[])
               AND a.attnum = ANY($2::pg_catalog.int2[])
               AND a.attnum > 0 AND NOT a.attisdropped",
            &[&oids, &attnums],
        )
        .await?;
    let found: HashMap<(u32, i16), alamo_core::schema_info::SourceColumn> = rows
        .iter()
        .map(|r| {
            (
                (r.get::<_, u32>(0), r.get::<_, i16>(1)),
                alamo_core::schema_info::SourceColumn {
                    schema: r.get(2),
                    table: r.get(3),
                    column: r.get(4),
                },
            )
        })
        .collect();
    Ok(refs.iter().map(|r| found.get(r).cloned()).collect())
}
