//! Structure changes as MySQL/MariaDB SQL (§9.5.8).
//!
//! An edited table becomes one `ALTER TABLE` with every change, so the
//! server rebuilds the table once. Foreign keys are the exception: those
//! that go are dropped in an `ALTER TABLE` before it and the new ones added
//! in one after it (a key dropped and added again under the same name in a
//! single statement is refused). A column is changed with `CHANGE COLUMN`
//! and its whole definition, built from what was read, so nothing the user
//! did not touch is lost. DDL commits on its own here (§9.7.1): what ran
//! before a failing statement stays.

use alamo_core::dialect::Dialect;
use alamo_core::schema_edit::{
    diff, require_name, validate, ColumnDef, DatabaseDef, DdlError, DdlRequest, FkAction, IndexDef,
    TableDef, TableDiff,
};
use alamo_core::schema_info::ForeignKey;

use crate::MyDialect;

pub fn ddl(d: &MyDialect, req: &DdlRequest) -> Result<Vec<String>, DdlError> {
    let q = |s: &str| d.quote_identifier(s);
    let table = |schema: &str, name: &str| format!("{}.{}", q(schema), q(name));
    Ok(match req {
        DdlRequest::CreateTable(t) => vec![create_table(d, t)?],
        DdlRequest::AlterTable { before, after } => alter_table(d, &diff(before, after)?)?,
        // Same name: nothing to run.
        DdlRequest::RenameTable { from, to, .. } if from == to => vec![],
        DdlRequest::RenameTable { schema, from, to } => {
            require_name("table", to)?;
            vec![format!(
                "RENAME TABLE {} TO {}",
                table(schema, from),
                table(schema, to)
            )]
        }
        DdlRequest::TruncateTable { schema, name } => {
            vec![format!("TRUNCATE TABLE {}", table(schema, name))]
        }
        DdlRequest::DropTable { schema, name, .. } => {
            vec![format!("DROP TABLE {}", table(schema, name))]
        }
        DdlRequest::CreateDatabase(db) => vec![create_database(d, db)?],
        DdlRequest::DropDatabase { name } => vec![format!("DROP DATABASE {}", q(name))],
        DdlRequest::CreateSchema { .. } | DdlRequest::DropSchema { .. } => {
            return Err(DdlError(
                "On MySQL and MariaDB a schema is a database".into(),
            ))
        }
        DdlRequest::ReplaceProgram {
            program,
            before,
            code,
        } => crate::program::replace(d, program, before, code)?,
        DdlRequest::DropProgram { program, .. } => vec![crate::program::drop(d, program)],
    })
}

fn create_database(d: &MyDialect, db: &DatabaseDef) -> Result<String, DdlError> {
    require_name("database", &db.name)?;
    let mut sql = format!("CREATE DATABASE {}", d.quote_identifier(&db.name));
    if let Some(cs) = db.charset.as_deref().filter(|c| !c.trim().is_empty()) {
        sql.push_str(&format!(" CHARACTER SET {}", cs.trim()));
    }
    if let Some(co) = db.collation.as_deref().filter(|c| !c.trim().is_empty()) {
        sql.push_str(&format!(" COLLATE {}", co.trim()));
    }
    Ok(sql)
}

pub(crate) fn qualified(d: &MyDialect, schema: &str, name: &str) -> String {
    format!(
        "{}.{}",
        d.quote_identifier(schema),
        d.quote_identifier(name)
    )
}

fn names(d: &MyDialect, cols: &[String]) -> String {
    cols.iter()
        .map(|c| d.quote_identifier(c))
        .collect::<Vec<_>>()
        .join(", ")
}

fn non_empty(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// `` `name` type … `` in the order the server's grammar wants.
fn column_def(d: &MyDialect, c: &ColumnDef) -> String {
    let mut s = format!("{} {}", d.quote_identifier(&c.name), c.data_type.trim());
    if let Some(co) = non_empty(&c.collation) {
        s.push_str(&format!(" COLLATE {co}"));
    }
    if let Some(g) = &c.generated {
        s.push_str(&format!(
            " GENERATED ALWAYS AS ({}) {}",
            g.expression,
            if g.stored { "STORED" } else { "VIRTUAL" }
        ));
    }
    s.push_str(if c.nullable { " NULL" } else { " NOT NULL" });
    if c.generated.is_none() {
        if let Some(def) = non_empty(&c.default) {
            s.push_str(&format!(" DEFAULT {def}"));
        }
        if let Some(on) = non_empty(&c.on_update) {
            s.push_str(&format!(" ON UPDATE {on}"));
        }
        if c.auto_increment {
            s.push_str(" AUTO_INCREMENT");
        }
    }
    if let Some(cm) = non_empty(&c.comment) {
        s.push_str(&format!(" COMMENT {}", d.quote_string_literal(cm)));
    }
    s
}

fn index_def(d: &MyDialect, ix: &IndexDef) -> String {
    let method = ix
        .method
        .as_deref()
        .map(|m| format!(" USING {}", m.to_ascii_uppercase()))
        .unwrap_or_default();
    format!(
        "{}INDEX {} ({}){method}",
        if ix.unique { "UNIQUE " } else { "" },
        d.quote_identifier(&ix.name),
        names(d, &ix.columns)
    )
}

fn foreign_key(d: &MyDialect, fk: &ForeignKey) -> String {
    let mut s = format!(
        "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {} ({})",
        d.quote_identifier(&fk.name),
        names(d, &fk.columns),
        qualified(d, &fk.ref_schema, &fk.ref_table),
        names(d, &fk.ref_columns)
    );
    for (word, action) in [("DELETE", fk.on_delete), ("UPDATE", fk.on_update)] {
        if action != FkAction::NoAction {
            s.push_str(&format!(" ON {word} {}", action.sql()));
        }
    }
    s
}

/// `ENGINE=… COLLATE=… COMMENT='…'`, the ones asked for.
fn table_options(
    d: &MyDialect,
    engine: Option<&str>,
    collation: Option<&str>,
    comment: Option<Option<&str>>,
) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(e) = engine.map(str::trim).filter(|e| !e.is_empty()) {
        out.push(format!("ENGINE={e}"));
    }
    if let Some(c) = collation.map(str::trim).filter(|c| !c.is_empty()) {
        out.push(format!("COLLATE={c}"));
    }
    if let Some(c) = comment {
        out.push(format!(
            "COMMENT={}",
            d.quote_string_literal(c.unwrap_or(""))
        ));
    }
    out
}

fn create_table(d: &MyDialect, t: &TableDef) -> Result<String, DdlError> {
    validate(t)?;
    let mut parts: Vec<String> = t.columns.iter().map(|c| column_def(d, c)).collect();
    if let Some(pk) = &t.primary_key {
        parts.push(format!("PRIMARY KEY ({})", names(d, &pk.columns)));
    }
    parts.extend(t.indexes.iter().map(|ix| index_def(d, ix)));
    parts.extend(t.foreign_keys.iter().map(|fk| foreign_key(d, fk)));
    let comment = non_empty(&t.comment).map(Some);
    let options = table_options(d, t.engine.as_deref(), t.collation.as_deref(), comment);
    let mut sql = format!(
        "CREATE TABLE {} (\n    {}\n)",
        qualified(d, &t.schema, &t.name),
        parts.join(",\n    ")
    );
    for o in options {
        sql.push(' ');
        sql.push_str(&o);
    }
    Ok(sql)
}

fn alter_table(d: &MyDialect, diff: &TableDiff<'_>) -> Result<Vec<String>, DdlError> {
    let q = |s: &str| d.quote_identifier(s);
    let before = diff.before;
    let after = diff.after;
    let qt = qualified(d, &before.schema, &before.name);
    let mut out = Vec::new();

    if !diff.dropped_foreign_keys.is_empty() {
        let drops: Vec<String> = diff
            .dropped_foreign_keys
            .iter()
            .map(|fk| format!("DROP FOREIGN KEY {}", q(&fk.name)))
            .collect();
        out.push(format!("ALTER TABLE {qt}\n    {}", drops.join(",\n    ")));
    }

    let mut actions: Vec<String> = Vec::new();
    for ix in &diff.dropped_indexes {
        actions.push(format!("DROP INDEX {}", q(&ix.name)));
    }
    if diff.drop_primary_key.is_some() {
        actions.push("DROP PRIMARY KEY".into());
    }
    for c in &diff.dropped_columns {
        actions.push(format!("DROP COLUMN {}", q(&c.name)));
    }

    // Column order: replay the edits on the kept columns, in their order as
    // read, and give a position to a column only where it is not already
    // the one asked for. A new column at the end needs none.
    let mut kept: Vec<(u32, &str)> = diff
        .columns
        .iter()
        .filter_map(|s| {
            s.before
                .and_then(|b| b.origin)
                .map(|o| (o, s.after.name.as_str()))
        })
        .collect();
    kept.sort_by_key(|(o, _)| *o);
    let mut order: Vec<&str> = kept.into_iter().map(|(_, n)| n).collect();
    for (i, step) in diff.columns.iter().enumerate() {
        let a = step.after;
        let at = order.iter().position(|n| *n == a.name);
        let placed = at == Some(i);
        let position = if placed {
            String::new()
        } else if i == 0 {
            " FIRST".to_owned()
        } else {
            format!(" AFTER {}", q(&diff.columns[i - 1].after.name))
        };
        match step.before {
            None => {
                let at_end = i >= order.len();
                actions.push(format!(
                    "ADD COLUMN {}{}",
                    column_def(d, a),
                    if at_end { "" } else { position.as_str() }
                ));
                order.insert(i.min(order.len()), &a.name);
            }
            Some(b) => {
                if !placed {
                    let from = at.expect("kept columns are in the order");
                    order.remove(from);
                    order.insert(i, &a.name);
                }
                if !placed || step.renamed() || step.redefined() {
                    actions.push(format!(
                        "CHANGE COLUMN {} {}{position}",
                        q(&b.name),
                        column_def(d, a)
                    ));
                }
            }
        }
    }

    if let Some(pk) = diff.add_primary_key {
        actions.push(format!("ADD PRIMARY KEY ({})", names(d, &pk.columns)));
    }
    for ix in &diff.added_indexes {
        actions.push(format!("ADD {}", index_def(d, ix)));
    }
    actions.extend(table_options(
        d,
        diff.engine_changed
            .then_some(after.engine.as_deref())
            .flatten(),
        diff.collation_changed
            .then_some(after.collation.as_deref())
            .flatten(),
        diff.comment_changed.then_some(after.comment.as_deref()),
    ));
    if !actions.is_empty() {
        out.push(format!("ALTER TABLE {qt}\n    {}", actions.join(",\n    ")));
    }

    if !diff.added_foreign_keys.is_empty() {
        let adds: Vec<String> = diff
            .added_foreign_keys
            .iter()
            .map(|fk| format!("ADD {}", foreign_key(d, fk)))
            .collect();
        out.push(format!("ALTER TABLE {qt}\n    {}", adds.join(",\n    ")));
    }
    if diff.renamed {
        require_name("table", &after.name)?;
        out.push(format!(
            "RENAME TABLE {qt} TO {}",
            qualified(d, &before.schema, &after.name)
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alamo_core::schema_edit::KeyDef;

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
        let mut id = col(Some(0), "id", "int");
        id.nullable = false;
        id.auto_increment = true;
        let mut a = col(Some(1), "a", "varchar(10)");
        a.collation = Some("utf8mb4_bin".into());
        a.default = Some("'x'".into());
        a.comment = Some("kept".into());
        TableDef {
            schema: "db".into(),
            name: "t".into(),
            columns: vec![id, a, col(Some(2), "b", "int")],
            primary_key: Some(KeyDef {
                name: "PRIMARY".into(),
                columns: vec!["id".into()],
            }),
            indexes: vec![IndexDef {
                name: "t_b".into(),
                columns: vec!["b".into()],
                unique: false,
                method: Some("BTREE".into()),
                constraint: false,
                advanced: false,
                definition: String::new(),
            }],
            foreign_keys: vec![ForeignKey {
                name: "t_fk".into(),
                schema: "db".into(),
                table: "t".into(),
                columns: vec!["b".into()],
                ref_schema: "db".into(),
                ref_table: "p".into(),
                ref_columns: vec!["id".into()],
                on_delete: FkAction::NoAction,
                on_update: FkAction::NoAction,
            }],
            comment: None,
            engine: Some("InnoDB".into()),
            collation: Some("utf8mb4_0900_ai_ci".into()),
        }
    }

    fn sql(req: DdlRequest) -> Vec<String> {
        ddl(&MyDialect::default(), &req).unwrap()
    }

    #[test]
    fn create_table_in_one_statement() {
        let mut t = table();
        t.comment = Some("c".into());
        assert_eq!(
            sql(DdlRequest::CreateTable(t)),
            ["CREATE TABLE `db`.`t` (\n    \
              `id` int NOT NULL AUTO_INCREMENT,\n    \
              `a` varchar(10) COLLATE utf8mb4_bin NULL DEFAULT 'x' COMMENT 'kept',\n    \
              `b` int NULL,\n    \
              PRIMARY KEY (`id`),\n    \
              INDEX `t_b` (`b`) USING BTREE,\n    \
              CONSTRAINT `t_fk` FOREIGN KEY (`b`) REFERENCES `db`.`p` (`id`)\n) \
              ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci COMMENT='c'"]
        );
    }

    #[test]
    fn change_keeps_the_whole_definition() {
        let before = table();
        let mut after = before.clone();
        after.columns[1].name = "a2".into();
        after.foreign_keys[0].on_delete = FkAction::Cascade;
        after.comment = Some("now".into());
        assert_eq!(
            sql(DdlRequest::alter(before, after)),
            [
                "ALTER TABLE `db`.`t`\n    DROP FOREIGN KEY `t_fk`",
                "ALTER TABLE `db`.`t`\n    \
                 CHANGE COLUMN `a` `a2` varchar(10) COLLATE utf8mb4_bin NULL DEFAULT 'x' COMMENT 'kept',\n    \
                 COMMENT='now'",
                "ALTER TABLE `db`.`t`\n    \
                 ADD CONSTRAINT `t_fk` FOREIGN KEY (`b`) REFERENCES `db`.`p` (`id`) ON DELETE CASCADE",
            ]
        );
    }

    #[test]
    fn positions_only_where_needed() {
        let before = table();
        let mut after = before.clone();
        // b before a, a new column between them, another at the end.
        after.columns.swap(1, 2);
        after.columns.insert(2, col(None, "n", "int"));
        after.columns.push(col(None, "z", "int"));
        let out = sql(DdlRequest::alter(before, after));
        assert_eq!(
            out,
            ["ALTER TABLE `db`.`t`\n    \
              CHANGE COLUMN `b` `b` int NULL AFTER `id`,\n    \
              ADD COLUMN `n` int NULL AFTER `b`,\n    \
              ADD COLUMN `z` int NULL"]
        );
    }

    #[test]
    fn keys_and_rename() {
        let before = table();
        let mut after = before.clone();
        after.columns.remove(2);
        after.indexes.clear();
        after.foreign_keys.clear();
        after.primary_key = Some(KeyDef {
            name: "PRIMARY".into(),
            columns: vec!["id".into(), "a".into()],
        });
        after.name = "t2".into();
        assert_eq!(
            sql(DdlRequest::alter(before, after)),
            [
                "ALTER TABLE `db`.`t`\n    DROP FOREIGN KEY `t_fk`",
                "ALTER TABLE `db`.`t`\n    \
                 DROP INDEX `t_b`,\n    \
                 DROP PRIMARY KEY,\n    \
                 DROP COLUMN `b`,\n    \
                 ADD PRIMARY KEY (`id`, `a`)",
                "RENAME TABLE `db`.`t` TO `db`.`t2`",
            ]
        );
    }
}
