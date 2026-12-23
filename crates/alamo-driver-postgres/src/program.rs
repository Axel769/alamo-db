//! Writing stored programs back (§10). All in one transaction: a statement
//! that fails leaves the old program as it was.

use alamo_core::dialect::Dialect;
use alamo_core::lexer::{tokens, TokenKind};
use alamo_core::program::{edited_code, placeholder_names, ProgramHead, ProgramRef, ProgramSource};
use alamo_core::schema_edit::DdlError;
use alamo_core::schema_info::ProgramKind;

use crate::PgDialect;

fn qualified(d: &PgDialect, schema: &str, name: &str) -> String {
    format!(
        "{}.{}",
        d.quote_identifier(schema),
        d.quote_identifier(name)
    )
}

pub fn drop(d: &PgDialect, p: &ProgramRef, cascade: bool) -> Result<String, DdlError> {
    let what = if p.kind == ProgramKind::Trigger {
        let table = p
            .table
            .as_deref()
            .ok_or_else(|| DdlError("The trigger needs its table".into()))?;
        format!(
            "{} ON {}",
            d.quote_identifier(&p.name),
            qualified(d, &p.schema, table)
        )
    } else {
        format!(
            "{}({})",
            qualified(d, &p.schema, &p.name),
            p.arguments.as_deref().unwrap_or("")
        )
    };
    let cascade = if cascade { " CASCADE" } else { "" };
    Ok(format!("DROP {} {what}{cascade}", p.kind.sql()))
}

/// `OR REPLACE` keeps permissions, owner and dependents, but only for the
/// same arguments and result: with others it is refused, or it creates a
/// second function next to the old one. Then, and for a trigger, the old
/// one is dropped first.
pub fn replace(
    d: &PgDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Vec<String>, DdlError> {
    let (code, head) = edited_code(p, code, false)?;
    let same_signature = ProgramHead::read(&before.code, p.kind, false)
        .is_some_and(|old| signature(&before.code, &old) == signature(code, &head));
    if p.kind != ProgramKind::Trigger && same_signature {
        return Ok(vec![head.rewrite(code, "CREATE OR REPLACE", p.kind, None)]);
    }
    let mut out = vec![drop(d, p, false)?, code.to_owned()];
    out.extend(before.after.iter().cloned());
    Ok(out)
}

/// What follows the result type in a `CREATE FUNCTION`.
const OPTIONS: [&str; 21] = [
    "language",
    "transform",
    "window",
    "immutable",
    "stable",
    "volatile",
    "not",
    "leakproof",
    "called",
    "strict",
    "external",
    "security",
    "parallel",
    "cost",
    "rows",
    "support",
    "set",
    "as",
    "return",
    "begin",
    "returns",
];

/// Arguments (without their defaults, which `OR REPLACE` may change) and
/// result, as tokens: blanks and case of the keywords do not count.
fn signature(code: &str, head: &ProgramHead) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0u32;
    let mut in_default = false;
    let mut in_result = false;
    for t in tokens(code, false).skip_while(|t| t.start < head.name_span.end) {
        let is = |c: u8| t.is_symbol(code, c);
        if depth == 0 && t.kind == TokenKind::Word {
            let word = t.text(code).to_lowercase();
            // `RETURNS NULL ON NULL INPUT` is an option, and comes second.
            let result = word == "returns" && !in_result;
            if !result && OPTIONS.contains(&word.as_str()) {
                break;
            }
            in_result |= result;
        }
        if is(b')') || is(b']') {
            depth = depth.saturating_sub(1);
        }
        if (depth == 1 && is(b',')) || (depth == 0 && is(b')')) {
            in_default = false;
        }
        if depth == 1 && (is(b'=') || t.is_word(code, "default")) {
            in_default = true;
        }
        if !in_default {
            out.push(match t.kind {
                TokenKind::Word => t.text(code).to_lowercase(),
                _ => t.text(code).to_owned(),
            });
        }
        if is(b'(') || is(b'[') {
            depth += 1;
        }
    }
    out
}

/// An argument of a function or procedure, as `pg_proc` has it.
pub struct Param {
    pub name: String,
    /// `proargmodes`: `i`, `o`, `b` (in and out), `v` (variadic), `t` (a
    /// column of the result).
    pub mode: char,
    pub type_name: String,
    /// `anyelement` and the like: nothing can be cast to it.
    pub pseudo: bool,
}

pub struct Callable {
    pub params: Vec<Param>,
    /// How many of the last arguments may be left out.
    pub defaults: usize,
    /// The whole list as the server writes it, defaults included.
    pub signature: String,
    /// `RETURNS record` with no columns named: it has none for a `FROM`.
    pub bare_record: bool,
}

/// The script that runs a function or a procedure, its values as `:name`
/// (or NULL to write over). Arguments with a default are left to it: the
/// comment on top has them, to be added by hand.
pub fn call(d: &PgDialect, p: &ProgramRef, c: &Callable, ask: bool) -> String {
    let procedure = p.kind == ProgramKind::Procedure;
    let names = placeholder_names(c.params.iter().map(|x| x.name.as_str()));
    let is_input = |x: &Param| matches!(x.mode, 'i' | 'b' | 'v');
    let mut given = c.params.iter().filter(|x| is_input(x)).count();
    given -= c.defaults.min(given);
    let mut args = Vec::new();
    for (x, name) in c.params.iter().zip(&names) {
        if !is_input(x) {
            // A procedure's OUT argument has a place in the CALL.
            if procedure && x.mode == 'o' {
                args.push("NULL".to_owned());
            }
            continue;
        }
        if given == 0 {
            continue;
        }
        given -= 1;
        let variadic = if x.mode == 'v' { "VARIADIC " } else { "" };
        let value = if ask {
            format!(":{name}")
        } else {
            "NULL".to_owned()
        };
        let cast = if x.pseudo {
            String::new()
        } else {
            format!("::{}", x.type_name)
        };
        args.push(format!("{variadic}{value}{cast}"));
    }
    let run = match (procedure, c.bare_record) {
        (true, _) => "CALL",
        (_, true) => "SELECT",
        _ => "SELECT * FROM",
    };
    format!(
        "-- {}({})\n{run} {}({});\n",
        p.name,
        c.signature.replace(['\r', '\n'], " "),
        qualified(d, &p.schema, &p.name),
        args.join(", ")
    )
}

/// A script that creates a new program, to complete in an SQL tab. `None`:
/// the server has no such kind.
pub fn template(
    d: &PgDialect,
    kind: ProgramKind,
    schema: &str,
    table: Option<&str>,
) -> Option<String> {
    let named = |name: &str| qualified(d, schema, name);
    Some(match kind {
        ProgramKind::Procedure => format!(
            "CREATE PROCEDURE {}(p_id integer)\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RAISE NOTICE 'id %', p_id;\nEND;\n$$;\n",
            named("new_procedure")
        ),
        ProgramKind::Function => format!(
            "CREATE FUNCTION {}(p_id integer)\nRETURNS integer\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN p_id;\nEND;\n$$;\n",
            named("new_function")
        ),
        ProgramKind::Trigger => format!(
            "CREATE FUNCTION {f}()\nRETURNS trigger\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN NEW;\nEND;\n$$;\n\nCREATE TRIGGER {}\nBEFORE INSERT ON {}\nFOR EACH ROW\nEXECUTE FUNCTION {f}();\n",
            d.quote_identifier("new_trigger"),
            named(table.unwrap_or("table_name")),
            f = named("new_trigger_function"),
        ),
        ProgramKind::Event => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: &str = "CREATE OR REPLACE FUNCTION s.f(a integer, b numeric(10,2) DEFAULT 1.5)\n RETURNS integer\n LANGUAGE sql\nAS $function$ SELECT 1 $function$";

    fn f() -> ProgramRef {
        ProgramRef {
            schema: "s".into(),
            name: "f".into(),
            kind: ProgramKind::Function,
            arguments: Some("a integer, b numeric".into()),
            table: None,
        }
    }

    fn run(p: &ProgramRef, old: &str, new: &str, after: &[&str]) -> Vec<String> {
        let before = ProgramSource {
            code: old.into(),
            settings: vec![],
            after: after.iter().map(|s| (*s).to_owned()).collect(),
        };
        replace(&PgDialect::default(), p, &before, new).unwrap()
    }

    #[test]
    fn same_signature_is_replaced_in_place() {
        for new in [
            OLD.replace("SELECT 1", "SELECT 2"),
            OLD.replace("DEFAULT 1.5", "= round(2.5, 1)"),
            OLD.replace("DEFAULT 1.5", "= (ARRAY[1, 2])[1]"),
            OLD.replace(
                "CREATE OR REPLACE FUNCTION s.f(a integer",
                "create function s.f( a INTEGER",
            ),
            OLD.replace("LANGUAGE sql", "LANGUAGE sql STRICT"),
        ] {
            let sql = run(&f(), OLD, &new, &[]);
            assert_eq!(sql.len(), 1, "{sql:?}");
            assert!(sql[0].starts_with("CREATE OR REPLACE"), "{sql:?}");
        }
    }

    #[test]
    fn another_signature_drops_the_old_one() {
        for new in [
            OLD.replace("a integer", "a bigint"),
            OLD.replace("a integer", "c integer"),
            OLD.replace("DEFAULT 1.5)", "DEFAULT 1.5, c text)"),
            OLD.replace("RETURNS integer", "RETURNS SETOF integer"),
        ] {
            let sql = run(&f(), OLD, &new, &[]);
            assert_eq!(sql.len(), 2, "{new}");
            assert_eq!(sql[0], "DROP FUNCTION \"s\".\"f\"(a integer, b numeric)");
        }
    }

    #[test]
    fn a_call_leaves_the_defaults_to_the_server() {
        let one = |mode: char, name: &str, t: &str| Param {
            name: name.into(),
            mode,
            type_name: t.into(),
            pseudo: t.starts_with("any"),
        };
        let mut c = Callable {
            params: vec![
                one('i', "a", "integer"),
                one('o', "r", "text"),
                one('i', "", "anyelement"),
                one('i', "z", "integer"),
            ],
            defaults: 1,
            signature: "a integer, …".into(),
            bare_record: false,
        };
        let d = PgDialect::default();
        let mut p = f();
        assert_eq!(
            call(&d, &p, &c, true),
            "-- f(a integer, …)\nSELECT * FROM \"s\".\"f\"(:a::integer, :p3);\n"
        );
        p.kind = ProgramKind::Procedure;
        c.params[3].mode = 'v';
        c.defaults = 0;
        assert_eq!(
            call(&d, &p, &c, false),
            "-- f(a integer, …)\nCALL \"s\".\"f\"(NULL::integer, NULL, NULL, VARIADIC NULL::integer);\n"
        );
    }

    #[test]
    fn a_trigger_keeps_what_its_create_does_not_say() {
        let mut p = f();
        p.kind = ProgramKind::Trigger;
        p.table = Some("t".into());
        let code = "CREATE TRIGGER f BEFORE INSERT ON s.t FOR EACH ROW EXECUTE FUNCTION s.g()";
        let off = "ALTER TABLE s.t DISABLE TRIGGER f";
        let sql = run(&p, code, code, &[off]);
        assert_eq!(sql, ["DROP TRIGGER \"f\" ON \"s\".\"t\"", code, off]);
    }
}
