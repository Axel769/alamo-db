//! Writing stored programs back (§10). All in one transaction: a statement
//! that fails leaves the old program as it was.

use alamo_core::dialect::Dialect;
use alamo_core::lexer::{tokens, TokenKind};
use alamo_core::program::{
    comment_line, edited_code, placeholder_names, ProgramHead, ProgramRef, ProgramSource,
};
use alamo_core::schema_edit::DdlError;
use alamo_core::schema_info::ProgramKind;

use crate::ddl::qualified;
use crate::PgDialect;

/// A function or procedure as the statements about it name it.
pub(crate) fn target(d: &PgDialect, p: &ProgramRef) -> String {
    format!(
        "{}({})",
        qualified(d, &p.schema, &p.name),
        p.arguments.as_deref().unwrap_or("")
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
        target(d, p)
    };
    let cascade = if cascade { " CASCADE" } else { "" };
    Ok(format!("DROP {} {what}{cascade}", p.kind.sql()))
}

/// `OR REPLACE` keeps permissions, owner and dependents, but only for the
/// same arguments and result: with others it is refused, or it creates a
/// second function next to the old one. Then, and for a trigger, the old
/// one is dropped first and `before.after` gives back the rest. The new one
/// is a plain `CREATE` there: with `OR REPLACE` it would take the place of
/// another function that has those arguments already.
pub fn replace(
    d: &PgDialect,
    p: &ProgramRef,
    before: &ProgramSource,
    code: &str,
) -> Result<Vec<String>, DdlError> {
    let (code, head) = edited_code(p, code, false)?;
    // For what the code names without a schema (a trigger's table, those an
    // SQL function is checked against). Until the end of the transaction.
    let mut out = vec![format!(
        "SELECT set_config('search_path', concat_ws(', ', {}, nullif(current_setting('search_path'), '')), true)",
        d.quote_string_literal(&d.quote_identifier(&p.schema))
    )];
    if p.kind == ProgramKind::Trigger {
        out.push(drop(d, p, false)?);
        let name = d.quote_identifier(&p.name);
        out.push(head.rewrite(code, "CREATE", p.kind, &name));
        out.extend(before.after.iter().cloned());
        return Ok(out);
    }
    let name = qualified(d, &p.schema, &p.name);
    let new = Signature::read(code, &head);
    let old =
        ProgramHead::read(&before.code, p.kind, false).map(|h| Signature::read(&before.code, &h));
    if old.is_some_and(|old| new.replaces(&old)) {
        out.push(head.rewrite(code, "CREATE OR REPLACE", p.kind, &name));
        return Ok(out);
    }
    out.push(drop(d, p, false)?);
    out.push(head.rewrite(code, "CREATE", p.kind, &name));
    let (from, to) = (target(d, p), format!("{name}({})", new.arguments));
    out.extend(before.after.iter().map(|s| s.replacen(&from, &to, 1)));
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

struct Signature {
    /// Arguments without their defaults, and result, as tokens: blanks and
    /// the case of keywords do not count.
    tokens: Vec<String>,
    /// The arguments as written, without their defaults.
    arguments: String,
    /// The arguments with a default, by position.
    defaults: Vec<usize>,
}

impl Signature {
    fn read(code: &str, head: &ProgramHead) -> Signature {
        let mut out = Signature {
            tokens: Vec::new(),
            arguments: String::new(),
            defaults: Vec::new(),
        };
        let mut depth = 0u32;
        let mut argument = 0;
        let mut in_default = false;
        let mut in_result = false;
        // End of the last token taken into `arguments`.
        let mut last = None;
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
            if depth == 1 && is(b',') {
                argument += 1;
            }
            if depth == 1 && !in_default && (is(b'=') || t.is_word(code, "default")) {
                in_default = true;
                if !in_result {
                    out.defaults.push(argument);
                }
            }
            if !in_default {
                out.tokens.push(match t.kind {
                    TokenKind::Word => t.text(code).to_lowercase(),
                    _ => t.text(code).to_owned(),
                });
                if depth > 0 && !in_result {
                    if last.is_some_and(|end| end < t.start) && !is(b',') {
                        out.arguments.push(' ');
                    }
                    out.arguments.push_str(t.text(code));
                    last = Some(t.end);
                }
            }
            if is(b'(') || is(b'[') {
                depth += 1;
            }
        }
        out
    }

    /// `OR REPLACE` accepts new defaults, not the loss of one.
    fn replaces(&self, old: &Signature) -> bool {
        self.tokens == old.tokens && old.defaults.iter().all(|i| self.defaults.contains(i))
    }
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
        "{}{run} {}({});\n",
        comment_line(&format!("{}({})", p.name, c.signature)),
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

    const PATH: &str = "SELECT set_config('search_path', concat_ws(', ', '\"s\"', nullif(current_setting('search_path'), '')), true)";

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
            assert_eq!((sql.len(), sql[0].as_str()), (2, PATH));
            let start = "CREATE OR REPLACE FUNCTION \"s\".\"f\"(";
            assert!(
                sql[1].to_uppercase().starts_with(&start.to_uppercase()),
                "{sql:?}"
            );
        }
    }

    #[test]
    fn another_signature_drops_the_old_one() {
        for new in [
            OLD.replace("a integer", "a bigint"),
            OLD.replace("a integer", "c integer"),
            OLD.replace("DEFAULT 1.5)", "DEFAULT 1.5, c text)"),
            OLD.replace("RETURNS integer", "RETURNS SETOF integer"),
            OLD.replace(" DEFAULT 1.5", ""),
        ] {
            let sql = run(&f(), OLD, &new, &[]);
            assert_eq!(sql.len(), 3, "{new}");
            assert_eq!(sql[1], "DROP FUNCTION \"s\".\"f\"(a integer, b numeric)");
            assert!(sql[2].starts_with("CREATE FUNCTION"), "{sql:?}");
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
    fn what_goes_with_the_old_function_comes_back_on_the_new() {
        let new = OLD.replace("DEFAULT 1.5)", "DEFAULT f(1, 2), OUT c text[])");
        let old = "\"s\".\"f\"(a integer, b numeric)";
        let comment = format!("COMMENT ON FUNCTION {old} IS '{old}'");
        let sql = run(&f(), OLD, &new, &[&comment]);
        assert_eq!(
            sql[3],
            format!("COMMENT ON FUNCTION \"s\".\"f\"(a integer, b numeric(10,2), OUT c text[]) IS '{old}'")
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
        let create = code.replace("TRIGGER f", "TRIGGER \"f\"");
        assert_eq!(
            sql,
            [PATH, "DROP TRIGGER \"f\" ON \"s\".\"t\"", &create, off]
        );
    }
}
