//! Writing stored programs back (§10).
//!
//! MySQL has no `CREATE OR REPLACE` for them and DDL commits on its own, so
//! a `DROP` followed by a `CREATE` that fails would lose the program. What
//! can be known before the `DROP` is known before: the new code is created
//! under a temporary name first, which also checks the privileges a `CREATE`
//! needs and a `DROP` does not (another `DEFINER`, the binary log). A trigger
//! does it with its table locked: for that moment there are two, and no
//! write may run both, or neither. MariaDB has `OR REPLACE`, which keeps the
//! permissions, but for a procedure or a function it drops the old one and
//! then makes some checks (binary log, length of the comment): there too the
//! new code is tried first. Events have `ALTER EVENT`.

use alamo_core::dialect::Dialect;
use alamo_core::lexer::{tokens, Token, TokenKind};
use alamo_core::program::{
    comment_line, edited_code, placeholder_names, ProgramHead, ProgramRef, ProgramSource,
};
use alamo_core::schema_edit::{DdlError, DdlUndo};
use alamo_core::schema_info::ProgramKind;

use crate::ddl::qualified;
use crate::MyDialect;

/// The server's limit for an identifier, in characters.
const NAME_MAX: usize = 64;
const TEMP_SUFFIX: &str = "_alamo_new";

pub fn drop(d: &MyDialect, p: &ProgramRef) -> String {
    format!("DROP {} {}", p.kind.sql(), qualified(d, &p.schema, &p.name))
}

/// The statements of a replacement, and which of them leave something to
/// undo when a later one fails.
struct Replacement {
    statements: Vec<String>,
    /// The `CREATE` under the temporary name.
    temporary: Option<usize>,
    /// The first one that may take the old program away.
    danger: usize,
}

fn replacement(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Replacement, DdlError> {
    let (code, head) = edited_code(p, code, true)?;
    let name = qualified(d, &p.schema, &p.name);
    let mut statements = Vec::new();
    let lock = p.kind == ProgramKind::Trigger && !d.mariadb;
    if lock {
        let table = p
            .table
            .as_deref()
            .ok_or_else(|| DdlError("The trigger needs its table".into()))?;
        statements.push(format!(
            "LOCK TABLES {} WRITE",
            qualified(d, &p.schema, table)
        ));
    }
    if !before.settings.is_empty() {
        statements.push(assignments(d, before, |n| format!("@@SESSION.{n}")));
    }
    let mut temporary = None;
    let danger;
    // On the line of the CREATE: the server's error counts the lines.
    let tried = |temp: &str| {
        format!(
            "/* tried under a temporary name first */ {}",
            write(d, p, code, &head, "CREATE", temp)
        )
    };
    let temp = temporary_name(d, p);
    let drop_temp = format!("DROP {} {temp}", p.kind.sql());
    if p.kind == ProgramKind::Event {
        let code = keep_event_defaults(&before.code, code);
        danger = statements.len();
        statements.push(head.rewrite(&code, "ALTER", p.kind, &name));
    } else if d.mariadb {
        if p.kind != ProgramKind::Trigger {
            temporary = Some(statements.len());
            statements.push(tried(&temp));
            statements.push(drop_temp);
        }
        danger = statements.len();
        statements.push(write(d, p, code, &head, "CREATE OR REPLACE", &name));
    } else {
        temporary = Some(statements.len());
        statements.push(tried(&temp));
        danger = statements.len();
        statements.push(drop(d, p));
        statements.push(write(d, p, code, &head, "CREATE", &name));
        statements.push(drop_temp);
    }
    if !before.settings.is_empty() {
        statements.push(leave(before, |n| format!("@alamo_{n}")));
    }
    if lock {
        statements.push("UNLOCK TABLES".into());
    }
    Ok(Replacement {
        statements,
        temporary,
        danger,
    })
}

/// `code` under `name`, in the program's own database whatever the one of the
/// connection: the server writes a trigger's table without it.
fn write(
    d: &MyDialect,
    p: &ProgramRef,
    code: &str,
    head: &ProgramHead,
    verb: &str,
    name: &str,
) -> String {
    match head.table.as_ref().filter(|t| t.schema.is_none()) {
        Some(t) => {
            let schema = d.quote_identifier(&p.schema);
            let code = format!("{}{schema}.{}", &code[..t.start], &code[t.start..]);
            head.rewrite(&code, verb, p.kind, name)
        }
        None => head.rewrite(code, verb, p.kind, name),
    }
}

/// `ALTER EVENT` leaves alone what it does not name: a clause the user took
/// out of the code (`DISABLE`, say) must go back to its default by name.
fn keep_event_defaults(old: &str, new: &str) -> String {
    let (had, has) = (event_clauses(old), event_clauses(new));
    let mut out = new.to_owned();
    // From the last: the places before it do not move.
    for (i, default) in [
        (2, "COMMENT '' "),
        (1, "ENABLE "),
        (0, "ON COMPLETION NOT PRESERVE "),
    ] {
        if had[i].is_some() && has[i].is_none() {
            if let Some(at) = has[i + 1..].iter().flatten().next() {
                out.insert_str(*at, default);
            }
        }
    }
    out
}

/// Where `ON COMPLETION`, the state, `COMMENT` and `DO` of an event start:
/// the grammar has them in this order.
fn event_clauses(code: &str) -> [Option<usize>; 4] {
    let mut out = [None; 4];
    let Some(head) = ProgramHead::read(code, ProgramKind::Event, true) else {
        return out;
    };
    let toks: Vec<Token> = tokens(code, true)
        .filter(|t| t.start >= head.name_span.end)
        .collect();
    let mut depth = 0u32;
    for (i, t) in toks.iter().enumerate() {
        let word = |w: &str| t.is_word(code, w);
        if t.is_symbol(code, b'(') {
            depth += 1;
        } else if t.is_symbol(code, b')') {
            depth = depth.saturating_sub(1);
        }
        if depth > 0 {
            continue;
        }
        let clause = if word("do") {
            3
        } else if word("comment") {
            2
        } else if word("enable") || word("disable") {
            1
        } else if word("on")
            && toks
                .get(i + 1)
                .is_some_and(|n| n.is_word(code, "completion"))
        {
            0
        } else {
            continue;
        };
        out[clause].get_or_insert(t.start);
        if clause == 3 {
            break;
        }
    }
    out
}

fn temporary_name(d: &MyDialect, p: &ProgramRef) -> String {
    let kept: String = p.name.chars().take(NAME_MAX - TEMP_SUFFIX.len()).collect();
    qualified(d, &p.schema, &format!("{kept}{TEMP_SUFFIX}"))
}

/// The variables the program was created under, the connection's own (`own`)
/// kept aside.
fn assignments(d: &MyDialect, source: &ProgramSource, own: impl Fn(&str) -> String) -> String {
    set(source, |n, v| {
        format!(
            "@alamo_{n} = {}, SESSION {n} = {}",
            own(n),
            d.quote_string_literal(v)
        )
    })
}

fn leave(source: &ProgramSource, value: impl Fn(&str) -> String) -> String {
    set(source, |n, _| format!("SESSION {n} = {}", value(n)))
}

fn set(source: &ProgramSource, one: impl Fn(&str, &str) -> String) -> String {
    let all: Vec<String> = source.settings.iter().map(|(n, v)| one(n, v)).collect();
    format!("SET {}", all.join(", "))
}

pub fn replace(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Vec<String>, DdlError> {
    replacement(d, p, before, code).map(|r| r.statements)
}

/// After statement `failed` of `replace`; `lost`: with the connection, so it
/// may have run. It may start on a new connection: it relies on nothing set
/// before.
pub fn undo_replace(
    d: &MyDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
    failed: usize,
    lost: bool,
) -> DdlUndo {
    let mut undo = DdlUndo::default();
    let Ok(r) = replacement(d, p, before, code) else {
        return undo;
    };
    // The variables put aside, or on a new connection its own.
    let own = |n: &str| format!("COALESCE(@alamo_{n}, @@SESSION.{n})");
    if failed >= r.danger {
        if !before.settings.is_empty() {
            undo.restore.push(assignments(d, before, own));
        }
        undo.restore.push(match edited_code(p, &before.code, true) {
            Ok((old, head)) => {
                let name = qualified(d, &p.schema, &p.name);
                write(d, p, old, &head, "CREATE", &name)
            }
            Err(_) => before.code.clone(),
        });
    }
    // Refused by the server, a program with the temporary name is not ours.
    if r.temporary
        .is_some_and(|at| failed > at || (failed == at && lost))
    {
        undo.cleanup.push(format!(
            "DROP {} IF EXISTS {}",
            p.kind.sql(),
            temporary_name(d, p)
        ));
    }
    if !before.settings.is_empty() {
        undo.session.push(leave(before, own));
    }
    if r.statements.last().is_some_and(|s| s == "UNLOCK TABLES") {
        undo.session.push("UNLOCK TABLES".into());
    }
    undo
}

/// The character set the program keeps, and the characters of its new
/// strings to try in it: the server converts a string to it when the program
/// runs, and one it does not have becomes `?` without an error. `None`:
/// nothing to try.
pub fn strings_to_try(before: &ProgramSource, code: &str) -> Option<(String, String)> {
    let setting = |name: &str| {
        let found = before.settings.iter().find(|(n, _)| n == name);
        found.map_or("", |(_, v)| v.as_str())
    };
    let charset = setting("collation_connection").split('_').next()?;
    if charset.is_empty() || charset == "utf8mb4" {
        return None;
    }
    let names_in_quotes = setting("sql_mode").contains("ANSI_QUOTES");
    let old = converted_strings(&before.code, names_in_quotes);
    let mut chars: Vec<char> = converted_strings(code, names_in_quotes)
        .iter()
        .filter(|s| !old.contains(s))
        .flat_map(|s| s.chars())
        .filter(|c| !c.is_ascii())
        .collect();
    chars.sort_unstable();
    chars.dedup();
    (!chars.is_empty()).then(|| (charset.to_owned(), chars.into_iter().collect()))
}

/// The strings of `code`, without those that name their character set
/// (`_utf8mb4'…'`).
fn converted_strings(code: &str, names_in_quotes: bool) -> Vec<&str> {
    let mut out = Vec::new();
    let mut named = false;
    for t in tokens(code, true) {
        let text = t.text(code);
        let string = text.starts_with('\'') || (text.starts_with('"') && !names_in_quotes);
        if t.kind == TokenKind::Quoted && string && !named {
            out.push(text);
        }
        named = t.kind == TokenKind::Word && text.starts_with('_');
    }
    out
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
    let mut out = comment_line(&format!("{}({})", p.name, signature.join(", ")));
    let target = qualified(d, &p.schema, &p.name);
    if function {
        let args: Vec<String> = names.iter().map(|n| value(n)).collect();
        return format!("{out}SELECT {target}({});\n", args.join(", "));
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
        out.push_str(&format!("SET {};\n", set.join(", ")));
    }
    out.push_str(&format!("CALL {target}({});\n", args.join(", ")));
    if !read.is_empty() {
        out.push_str(&format!("SELECT {};\n", read.join(", ")));
    }
    out
}

/// A script that creates a new program, to complete in an SQL tab.
pub fn template(d: &MyDialect, kind: ProgramKind, schema: &str, table: Option<&str>) -> String {
    let named = |name: &str| qualified(d, schema, name);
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
                "SET @alamo_sql_mode = @@SESSION.sql_mode, SESSION sql_mode = 'ANSI_QUOTES'",
                "/* tried under a temporary name first */ CREATE PROCEDURE `shop`.`p_alamo_new`() SELECT 2",
                "DROP PROCEDURE `shop`.`p`",
                "CREATE PROCEDURE `shop`.`p`() SELECT 2",
                "DROP PROCEDURE `shop`.`p_alamo_new`",
                "SET SESSION sql_mode = @alamo_sql_mode",
            ]
        );
    }

    #[test]
    fn undo_matches_how_far_it_went() {
        let d = MyDialect::default();
        let p = program(ProgramKind::Procedure);
        let undo = |failed, lost| undo_replace(&d, &p, &source(OLD), NEW, failed, lost);
        let temp = "DROP PROCEDURE IF EXISTS `shop`.`p_alamo_new`";
        // The temporary one refused: a program with that name is not ours.
        assert_eq!(
            undo(1, false).cleanup.len() + undo(1, false).restore.len(),
            0
        );
        // Its answer lost: it may be there.
        assert_eq!(undo(1, true).cleanup, [temp]);
        assert!(undo(1, true).restore.is_empty());
        for failed in 2..6 {
            let u = undo(failed, false);
            assert_eq!(
                u.restore,
                [
                    "SET @alamo_sql_mode = COALESCE(@alamo_sql_mode, @@SESSION.sql_mode), SESSION sql_mode = 'ANSI_QUOTES'",
                    "CREATE PROCEDURE `shop`.`p`() SELECT 1",
                ]
            );
            assert_eq!(u.cleanup, [temp]);
            assert_eq!(
                u.session,
                ["SET SESSION sql_mode = COALESCE(@alamo_sql_mode, @@SESSION.sql_mode)"]
            );
        }
    }

    #[test]
    fn a_trigger_is_swapped_with_its_table_locked() {
        let d = MyDialect::default();
        let p = program(ProgramKind::Trigger);
        let code = "CREATE TRIGGER `p` BEFORE INSERT ON `t` FOR EACH ROW SET @a = 1";
        let sql = replace(&d, &p, &source(code), code).unwrap();
        assert_eq!(sql[0], "LOCK TABLES `shop`.`t` WRITE");
        assert_eq!(
            sql[4],
            "CREATE TRIGGER `shop`.`p` BEFORE INSERT ON `shop`.`t` FOR EACH ROW SET @a = 1"
        );
        assert_eq!(sql.last().unwrap(), "UNLOCK TABLES");
        let undo = undo_replace(&d, &p, &source(code), code, 4, false);
        assert_eq!(undo.restore[1], sql[4]);
        assert_eq!(undo.session.last().unwrap(), "UNLOCK TABLES");
    }

    #[test]
    fn mariadb_tries_the_new_code_before_or_replace() {
        let maria = MyDialect {
            mariadb: true,
            ..MyDialect::default()
        };
        let p = program(ProgramKind::Procedure);
        let sql = replace(&maria, &p, &source(OLD), NEW).unwrap();
        assert!(sql[1].ends_with("CREATE PROCEDURE `shop`.`p_alamo_new`() SELECT 2"));
        assert_eq!(sql[2], "DROP PROCEDURE `shop`.`p_alamo_new`");
        assert_eq!(sql[3], "CREATE OR REPLACE PROCEDURE `shop`.`p`() SELECT 2");
        let undo = |failed| undo_replace(&maria, &p, &source(OLD), NEW, failed, true);
        assert!(undo(2).restore.is_empty() && !undo(2).cleanup.is_empty());
        assert_eq!(undo(3).restore[1], "CREATE PROCEDURE `shop`.`p`() SELECT 1");
        // A trigger is replaced in one statement.
        let g = program(ProgramKind::Trigger);
        let code = "CREATE TRIGGER `p` BEFORE INSERT ON `t` FOR EACH ROW SET @a = 1";
        let sql = replace(&maria, &g, &source(code), code).unwrap();
        assert!(sql[1].starts_with("CREATE OR REPLACE TRIGGER"), "{sql:?}");
    }

    #[test]
    fn only_new_strings_are_tried_in_the_character_set() {
        let of = |collation: &str| ProgramSource {
            settings: vec![("collation_connection".into(), collation.into())],
            ..source("CREATE PROCEDURE p() SELECT '日'")
        };
        let try_in = |collation: &str, code: &str| strings_to_try(&of(collation), code);
        let new = "CREATE PROCEDURE p() SELECT '日', 'è€è', _utf8mb4'本', `ù` -- 語";
        assert_eq!(
            try_in("latin1_swedish_ci", new),
            Some(("latin1".into(), "è€".into()))
        );
        assert_eq!(try_in("utf8mb4_general_ci", new), None);
        assert_eq!(try_in("latin1_swedish_ci", "SELECT 'a'"), None);
    }

    #[test]
    fn an_event_clause_taken_out_goes_back_to_its_default() {
        let e = program(ProgramKind::Event);
        let altered = |old: &str, new: &str| {
            let sql = replace(&MyDialect::default(), &e, &source(old), new).unwrap();
            sql[1].clone()
        };
        let old = "CREATE EVENT `p` ON SCHEDULE EVERY 1 DAY ON COMPLETION PRESERVE DISABLE COMMENT 'do' DO DO 1";
        assert_eq!(
            altered(old, "CREATE EVENT `p` ON SCHEDULE EVERY 1 DAY DO DO 1"),
            "ALTER EVENT `shop`.`p` ON SCHEDULE EVERY 1 DAY ON COMPLETION NOT PRESERVE ENABLE COMMENT '' DO DO 1"
        );
        assert_eq!(
            altered(old, &old.replace("DISABLE ", "")),
            "ALTER EVENT `shop`.`p` ON SCHEDULE EVERY 1 DAY ON COMPLETION PRESERVE ENABLE COMMENT 'do' DO DO 1"
        );
        let plain = "CREATE EVENT `p` ON SCHEDULE EVERY 1 DAY DO DO 1";
        assert_eq!(
            altered(plain, plain),
            "ALTER EVENT `shop`.`p` ON SCHEDULE EVERY 1 DAY DO DO 1"
        );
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
