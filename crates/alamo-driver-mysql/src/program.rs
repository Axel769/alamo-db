//! Writing stored programs back (§10).
//!
//! MySQL has no `CREATE OR REPLACE` for them and DDL commits on its own, so
//! a `DROP` followed by a `CREATE` that fails would lose the program. What
//! can be known before the `DROP` is known before: the new code is created
//! under a temporary name first, which also checks the privileges a `CREATE`
//! needs and a `DROP` does not (another `DEFINER`, the binary log). A trigger
//! does it with its table locked: for that moment there are two, and no
//! write may run both, or neither. Events have `ALTER EVENT` and MariaDB has
//! `OR REPLACE`, one statement each.

use alamo_core::dialect::Dialect;
use alamo_core::program::{edited_code, placeholder_names, ProgramRef, ProgramSource};
use alamo_core::schema_edit::{DdlError, DdlUndo};
use alamo_core::schema_info::ProgramKind;

use crate::MyDialect;

/// The server's limit for an identifier, in characters.
const NAME_MAX: usize = 64;
const TEMP_SUFFIX: &str = "_alamo_new";

fn qualified(d: &MyDialect, p: &ProgramRef, name: &str) -> String {
    format!(
        "{}.{}",
        d.quote_identifier(&p.schema),
        d.quote_identifier(name)
    )
}

pub fn drop(d: &MyDialect, p: &ProgramRef) -> String {
    format!("DROP {} {}", p.kind.sql(), qualified(d, p, &p.name))
}

/// The statements of a replacement, and which of them leave something to
/// undo when a later one fails.
struct Replacement {
    statements: Vec<String>,
    /// The `CREATE` under the temporary name; the `DROP` follows it.
    temporary: Option<usize>,
}

fn replacement(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Replacement, DdlError> {
    let (code, head) = edited_code(p, code, true)?;
    // The server's code names the program, and a trigger's table, without
    // their database.
    let mut statements = vec![format!("USE {}", d.quote_identifier(&p.schema))];
    let lock = p.kind == ProgramKind::Trigger && !d.mariadb;
    if lock {
        let table = p
            .table
            .as_deref()
            .ok_or_else(|| DdlError("The trigger needs its table".into()))?;
        statements.push(format!("LOCK TABLES {} WRITE", qualified(d, p, table)));
    }
    if !before.settings.is_empty() {
        statements.push(enter(d, before));
    }
    let mut temporary = None;
    if p.kind == ProgramKind::Event {
        statements.push(head.rewrite(code, "ALTER", p.kind, None));
    } else if d.mariadb {
        statements.push(head.rewrite(code, "CREATE OR REPLACE", p.kind, None));
    } else {
        temporary = Some(statements.len());
        let temp = temporary_name(d, p);
        // On the line of the CREATE: the server's error counts the lines.
        statements.push(format!(
            "/* tried under a temporary name first */ {}",
            head.rewrite(code, "CREATE", p.kind, Some(&temp))
        ));
        statements.push(drop(d, p));
        statements.push(head.rewrite(code, "CREATE", p.kind, None));
        statements.push(format!("DROP {} {temp}", p.kind.sql()));
    }
    if !before.settings.is_empty() {
        statements.push(leave(before, |name| format!("@alamo_{name}")));
    }
    if lock {
        statements.push("UNLOCK TABLES".into());
    }
    Ok(Replacement {
        statements,
        temporary,
    })
}

fn temporary_name(d: &MyDialect, p: &ProgramRef) -> String {
    let kept: String = p.name.chars().take(NAME_MAX - TEMP_SUFFIX.len()).collect();
    qualified(d, p, &format!("{kept}{TEMP_SUFFIX}"))
}

fn assignments(source: &ProgramSource, one: impl Fn(&str, &str) -> String) -> String {
    let all: Vec<String> = source.settings.iter().map(|(n, v)| one(n, v)).collect();
    format!("SET {}", all.join(", "))
}

/// The variables the program was created under, the connection's own kept
/// aside.
fn enter(d: &MyDialect, source: &ProgramSource) -> String {
    assignments(source, |n, v| {
        format!(
            "@alamo_{n} = @@SESSION.{n}, SESSION {n} = {}",
            d.quote_string_literal(v)
        )
    })
}

fn leave(source: &ProgramSource, value: impl Fn(&str) -> String) -> String {
    assignments(source, |n, _| format!("SESSION {n} = {}", value(n)))
}

pub fn replace(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Vec<String>, DdlError> {
    replacement(d, p, before, code).map(|r| r.statements)
}

/// After statement `failed` of `replace`. It may run on a new connection, if
/// the old one is what failed: it relies on nothing set before.
pub fn undo_replace(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
    failed: usize,
) -> DdlUndo {
    let mut undo = DdlUndo::default();
    let Ok(r) = replacement(d, p, before, code) else {
        return undo;
    };
    if let Some(temporary) = r.temporary.filter(|t| failed > *t) {
        // The DROP is right after the temporary one, the CREATE after it.
        if failed == temporary + 2 {
            undo.restore
                .push(format!("USE {}", d.quote_identifier(&p.schema)));
            if !before.settings.is_empty() {
                undo.restore.push(assignments(before, |n, v| {
                    format!("SESSION {n} = {}", d.quote_string_literal(v))
                }));
            }
            undo.restore.push(before.code.clone());
        }
        // Last: if the old code does not come back, the new one is still
        // there under this name.
        undo.restore.push(format!(
            "DROP {} IF EXISTS {}",
            p.kind.sql(),
            temporary_name(d, p)
        ));
    }
    if !before.settings.is_empty() {
        undo.session.push(leave(before, |n| {
            format!("COALESCE(@alamo_{n}, @@GLOBAL.{n})")
        }));
    }
    if r.statements.last().is_some_and(|s| s == "UNLOCK TABLES") {
        undo.session.push("UNLOCK TABLES".into());
    }
    undo
}

/// A parameter as `information_schema.parameters` has it.
pub struct Param {
    /// `IN`, `OUT`, `INOUT`.
    pub mode: String,
    pub name: String,
    pub type_name: String,
}

/// The script that runs a procedure or a function, its values as `:name`
/// (or NULL to write over). What a procedure gives back in its parameters
/// comes from variables, read at the end.
pub fn call(d: &MyDialect, p: &ProgramRef, params: &[Param], ask: bool) -> String {
    let names = placeholder_names(params.iter().map(|x| x.name.as_str()));
    let value = |name: &str| {
        if ask {
            format!(":{name}")
        } else {
            "NULL".to_owned()
        }
    };
    let function = p.kind == ProgramKind::Function;
    let signature: Vec<String> = params
        .iter()
        .map(|x| {
            let mode = if function {
                String::new()
            } else {
                format!("{} ", x.mode)
            };
            format!("{mode}{} {}", x.name, x.type_name)
        })
        .collect();
    let mut out = format!("-- {}({})\n", p.name, signature.join(", ")).replace(['\r', '\n'], " ");
    out.truncate(out.trim_end().len());
    let target = qualified(d, p, &p.name);
    if function {
        let args: Vec<String> = names.iter().map(|n| value(n)).collect();
        return format!("{out}\nSELECT {target}({});\n", args.join(", "));
    }
    let mut args = Vec::new();
    let mut set = Vec::new();
    let mut read = Vec::new();
    // A value in the SET is asked before those in the CALL: with one there,
    // all go there, or the order would not be the procedure's.
    let by_variable = params.iter().any(|x| x.mode == "INOUT");
    for (x, name) in params.iter().zip(&names) {
        if x.mode == "IN" && !by_variable {
            args.push(value(name));
            continue;
        }
        if x.mode != "OUT" {
            set.push(format!("@{name} = {}", value(name)));
        }
        args.push(format!("@{name}"));
        if x.mode == "IN" {
            continue;
        }
        read.push(format!("@{name} AS {}", d.quote_identifier(&x.name)));
    }
    if !set.is_empty() {
        out.push_str(&format!("\nSET {};", set.join(", ")));
    }
    out.push_str(&format!("\nCALL {target}({});\n", args.join(", ")));
    if !read.is_empty() {
        out.push_str(&format!("SELECT {};\n", read.join(", ")));
    }
    out
}

/// A script that creates a new program, to complete in an SQL tab.
pub fn template(d: &MyDialect, kind: ProgramKind, schema: &str, table: Option<&str>) -> String {
    let named = |name: &str| {
        format!(
            "{}.{}",
            d.quote_identifier(schema),
            d.quote_identifier(name)
        )
    };
    let body = match kind {
        ProgramKind::Procedure => format!(
            "CREATE PROCEDURE {}(IN p_id INT)\nBEGIN\n  SELECT p_id;\nEND",
            named("new_procedure")
        ),
        ProgramKind::Function => format!(
            "CREATE FUNCTION {}(p_id INT)\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN p_id;\nEND",
            named("new_function")
        ),
        ProgramKind::Event => format!(
            "CREATE EVENT {}\nON SCHEDULE EVERY 1 DAY\nDISABLE\nDO\nBEGIN\n  SELECT 1;\nEND",
            named("new_event")
        ),
        ProgramKind::Trigger => format!(
            "CREATE TRIGGER {}\nBEFORE INSERT ON {}\nFOR EACH ROW\nBEGIN\n  SET NEW.column_name = 1;\nEND",
            named("new_trigger"),
            named(table.unwrap_or("table_name"))
        ),
    };
    format!("DELIMITER $$\n\n{body}$$\n\nDELIMITER ;\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(kind: ProgramKind) -> ProgramRef {
        ProgramRef {
            schema: "shop".into(),
            name: "p".into(),
            kind,
            arguments: None,
            table: (kind == ProgramKind::Trigger).then(|| "t".into()),
        }
    }

    fn source(code: &str) -> ProgramSource {
        ProgramSource {
            code: code.into(),
            settings: vec![("sql_mode".into(), "ANSI_QUOTES".into())],
            after: vec![],
        }
    }

    const OLD: &str = "CREATE PROCEDURE `p`() SELECT 1";
    const NEW: &str = "CREATE PROCEDURE `p`() SELECT 2;";

    #[test]
    fn mysql_tries_the_new_code_before_dropping_the_old() {
        let d = MyDialect::default();
        let p = program(ProgramKind::Procedure);
        let sql = replace(&d, &p, &source(OLD), NEW).unwrap();
        assert_eq!(
            sql,
            [
                "USE `shop`",
                "SET @alamo_sql_mode = @@SESSION.sql_mode, SESSION sql_mode = 'ANSI_QUOTES'",
                "/* tried under a temporary name first */ CREATE PROCEDURE `shop`.`p_alamo_new`() SELECT 2",
                "DROP PROCEDURE `shop`.`p`",
                "CREATE PROCEDURE `p`() SELECT 2",
                "DROP PROCEDURE `shop`.`p_alamo_new`",
                "SET SESSION sql_mode = @alamo_sql_mode",
            ]
        );
    }

    #[test]
    fn undo_matches_how_far_it_went() {
        let d = MyDialect::default();
        let p = program(ProgramKind::Procedure);
        let undo = |failed| undo_replace(&d, &p, &source(OLD), NEW, failed);
        let temp = "DROP PROCEDURE IF EXISTS `shop`.`p_alamo_new`";
        // The temporary one failed: a program with that name is not ours.
        assert!(undo(2).restore.is_empty());
        assert_eq!(undo(3).restore, [temp]);
        assert_eq!(
            undo(4).restore,
            [
                "USE `shop`",
                "SET SESSION sql_mode = 'ANSI_QUOTES'",
                OLD,
                temp
            ]
        );
        for failed in 1..7 {
            assert_eq!(
                undo(failed).session,
                ["SET SESSION sql_mode = COALESCE(@alamo_sql_mode, @@GLOBAL.sql_mode)"]
            );
        }
    }

    #[test]
    fn a_trigger_is_swapped_with_its_table_locked() {
        let d = MyDialect::default();
        let p = program(ProgramKind::Trigger);
        let code = "CREATE TRIGGER `p` BEFORE INSERT ON `t` FOR EACH ROW SET @a = 1";
        let sql = replace(&d, &p, &source(code), code).unwrap();
        assert_eq!(sql[1], "LOCK TABLES `shop`.`t` WRITE");
        assert_eq!(sql.last().unwrap(), "UNLOCK TABLES");
        let undo = undo_replace(&d, &p, &source(code), code, 4);
        assert_eq!(undo.session.last().unwrap(), "UNLOCK TABLES");
    }

    #[test]
    fn one_statement_where_the_engine_has_one() {
        let maria = MyDialect {
            mariadb: true,
            ..MyDialect::default()
        };
        let p = program(ProgramKind::Procedure);
        let sql = replace(&maria, &p, &source(OLD), NEW).unwrap();
        assert_eq!(sql[2], "CREATE OR REPLACE PROCEDURE `p`() SELECT 2");
        assert!(undo_replace(&maria, &p, &source(OLD), NEW, 2)
            .restore
            .is_empty());
        let e = program(ProgramKind::Event);
        let code = "CREATE EVENT `p` ON SCHEDULE EVERY 1 DAY DO DO 1";
        let sql = replace(&MyDialect::default(), &e, &source(code), code).unwrap();
        assert_eq!(sql[2], "ALTER EVENT `p` ON SCHEDULE EVERY 1 DAY DO DO 1");
    }

    #[test]
    fn a_call_reads_back_its_out_parameters() {
        let d = MyDialect::default();
        let one = |mode: &str, name: &str, t: &str| Param {
            mode: mode.into(),
            name: name.into(),
            type_name: t.into(),
        };
        let mut p = program(ProgramKind::Procedure);
        let params = [
            one("IN", "a", "int"),
            one("INOUT", "b c", "enum('x\n','y')"),
            one("OUT", "t", "int"),
        ];
        assert_eq!(
            call(&d, &p, &params, true),
            "-- p(IN a int, INOUT b c enum('x ','y'), OUT t int)\n\
             SET @a = :a, @p2 = :p2;\n\
             CALL `shop`.`p`(@a, @p2, @t);\n\
             SELECT @p2 AS `b c`, @t AS `t`;\n"
        );
        assert_eq!(
            call(&d, &p, &params[..1], true),
            "-- p(IN a int)\nCALL `shop`.`p`(:a);\n"
        );
        assert_eq!(call(&d, &p, &[], true), "-- p()\nCALL `shop`.`p`();\n");
        p.kind = ProgramKind::Function;
        assert_eq!(
            call(&d, &p, &params[..1], false),
            "-- p(a int)\nSELECT `shop`.`p`(NULL);\n"
        );
    }

    #[test]
    fn the_temporary_name_fits() {
        let mut p = program(ProgramKind::Procedure);
        p.name = "è".repeat(64);
        let temp = temporary_name(&MyDialect::default(), &p);
        assert_eq!(temp.chars().count(), "`shop`.``".len() + NAME_MAX);
    }
}
