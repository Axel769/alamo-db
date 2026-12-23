//! Stored programs beyond the list of the tree (§10): which one, its code,
//! and the head of the `CREATE` the user edits.

use std::ops::Range;

use crate::lexer::{tokens, Token, TokenKind};
use crate::schema_edit::DdlError;
use crate::schema_info::ProgramKind;

/// One stored program or trigger on the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramRef {
    pub schema: String,
    pub name: String,
    pub kind: ProgramKind,
    /// `ProgramInfo::arguments`: part of the identity on PostgreSQL.
    pub arguments: Option<String>,
    /// The table of a trigger.
    pub table: Option<String>,
}

/// The code of a program, as the statement that creates it, and what that
/// statement does not say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramSource {
    pub code: String,
    /// Session variables the program was created under and keeps (MySQL
    /// `sql_mode`, an event's `time_zone`): to set again before writing it.
    pub settings: Vec<(String, String)>,
    /// Statements that give back what a new `CREATE` loses (PG: a disabled
    /// trigger, its comment).
    pub after: Vec<String>,
}

/// Where the parts of `CREATE [OR REPLACE] … <kind> [IF NOT EXISTS] <name>`
/// are, in bytes of the text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramHead {
    /// Between the verb and the kind (`DEFINER = …`, `AGGREGATE`,
    /// `CONSTRAINT`), with the blanks around.
    modifiers: Range<usize>,
    /// The name with its schema, as written.
    pub name_span: Range<usize>,
    pub schema: Option<String>,
    pub name: String,
    /// Of a trigger.
    pub table: Option<TriggerTable>,
}

/// The table in the `ON` of a trigger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriggerTable {
    pub start: usize,
    pub schema: Option<String>,
    pub name: String,
}

impl ProgramHead {
    /// The head of `code`, which must create a `kind`. `mysql`: the lexical
    /// rules, as for `lexer::tokens`.
    pub fn read(code: &str, kind: ProgramKind, mysql: bool) -> Option<ProgramHead> {
        let toks: Vec<Token> = tokens(code, mysql).collect();
        let word = |i: usize, w: &str| toks.get(i).is_some_and(|t| t.is_word(code, w));
        if !word(0, "create") {
            return None;
        }
        let verb = if word(1, "or") && word(2, "replace") {
            2
        } else {
            0
        };
        let at = (verb + 1..toks.len()).find(|&i| {
            [
                ProgramKind::Procedure,
                ProgramKind::Function,
                ProgramKind::Event,
                ProgramKind::Trigger,
            ]
            .iter()
            .any(|k| word(i, k.as_str()))
        })?;
        if !word(at, kind.as_str()) {
            return None;
        }
        let mut i = at + 1;
        if word(i, "if") && word(i + 1, "not") && word(i + 2, "exists") {
            i += 3;
        }
        let start = toks.get(i)?.start;
        let (schema, name, end) = qualified_name(code, &toks, &mut i, mysql)?;
        let table = (kind == ProgramKind::Trigger)
            .then(|| {
                i += toks[i..].iter().position(|t| t.is_word(code, "on"))? + 1;
                let start = toks.get(i)?.start;
                let (schema, name, _) = qualified_name(code, &toks, &mut i, mysql)?;
                Some(TriggerTable {
                    start,
                    schema,
                    name,
                })
            })
            .flatten();
        Some(ProgramHead {
            modifiers: toks[verb].end..toks[at].start,
            name_span: start..end,
            schema,
            name,
            table,
        })
    }

    /// `code` with another verb (`ALTER`, `CREATE OR REPLACE`) and `name`,
    /// with its schema, for the one written: without a schema the program
    /// would go wherever the connection happens to be. `IF NOT EXISTS`
    /// goes: here the program exists.
    pub fn rewrite(&self, code: &str, verb: &str, kind: ProgramKind, name: &str) -> String {
        format!(
            "{verb}{}{} {name}{}",
            &code[self.modifiers.clone()],
            kind.sql(),
            &code[self.name_span.end..]
        )
    }
}

/// `[schema.]name` from token `i`, and where it ends.
fn qualified_name(
    code: &str,
    toks: &[Token],
    i: &mut usize,
    mysql: bool,
) -> Option<(Option<String>, String, usize)> {
    let (first, end) = identifier(code, toks, i, mysql)?;
    if !toks.get(*i).is_some_and(|t| t.is_symbol(code, b'.')) {
        return Some((None, first, end));
    }
    *i += 1;
    let (second, end) = identifier(code, toks, i, mysql)?;
    Some((Some(first), second, end))
}

/// An identifier from token `i`, unquoted, and where it ends. An unquoted
/// one may start with a digit (MySQL), which the lexer reads as symbols.
fn identifier(code: &str, toks: &[Token], i: &mut usize, mysql: bool) -> Option<(String, usize)> {
    let first = toks.get(*i)?;
    let start = first.start;
    let mut end = first.end;
    *i += 1;
    if first.kind == TokenKind::Quoted {
        let quote = &code[start..start + 1];
        if quote == "'" || end - start < 2 {
            return None;
        }
        let inner = &code[start + 1..end - 1];
        return Some((inner.replace(&quote.repeat(2), quote), end));
    }
    let part = |t: &Token| {
        t.kind == TokenKind::Word
            || (t.kind == TokenKind::Symbol && code.as_bytes()[t.start].is_ascii_digit())
    };
    if !part(first) {
        return None;
    }
    while let Some(t) = toks.get(*i).filter(|t| t.start == end && part(t)) {
        end = t.end;
        *i += 1;
    }
    let text = &code[start..end];
    // PostgreSQL folds an unquoted name to lowercase.
    let name = if mysql {
        text.to_owned()
    } else {
        text.to_lowercase()
    };
    Some((name, end))
}

/// The edited code of `p`, without the final `;`, and its head: it must
/// still create the same program. A new name would leave the old program
/// there, or delete it, without the user having asked for either.
pub fn edited_code<'a>(
    p: &ProgramRef,
    code: &'a str,
    mysql: bool,
) -> Result<(&'a str, ProgramHead), DdlError> {
    let code = code.trim_end_matches(|c: char| c.is_whitespace() || c == ';');
    let head = ProgramHead::read(code, p.kind, mysql).ok_or_else(|| {
        DdlError(format!(
            "The code must start with CREATE {}, followed by the name",
            p.kind.sql()
        ))
    })?;
    // Names of programs ignore case on MySQL; those of databases do not on
    // every server, and another database is another program.
    let same = |schema: &Option<String>, name: &str, of: &str| {
        (name == of || (mysql && name.eq_ignore_ascii_case(of)))
            && schema.as_ref().is_none_or(|s| *s == p.schema)
    };
    if !same(&head.schema, &head.name, &p.name) {
        return Err(DdlError(
            "The name cannot change here: create a new one with that name, then drop this one"
                .into(),
        ));
    }
    if let (Some(new), Some(old)) = (&head.table, &p.table) {
        if !same(&new.schema, &new.name, old) {
            return Err(DdlError(
                "The table of a trigger cannot change here: create a new one on that table, then drop this one"
                    .into(),
            ));
        }
    }
    Ok((code, head))
}

/// `text` as a comment line of a script. A quoted name may hold a line
/// break: what follows it would run as SQL.
pub fn comment_line(text: &str) -> String {
    format!("-- {}\n", text.replace(['\r', '\n'], " "))
}

/// Names for the values a call asks for (`:name`, §9.5.4), one per
/// parameter: its own where it can be written so, else `p1`, `p2`…
pub fn placeholder_names<'a>(names: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (i, name) in names.enumerate() {
        let word = name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
        let mut one = if word {
            name.to_owned()
        } else {
            format!("p{}", i + 1)
        };
        while out.iter().any(|n| n.eq_ignore_ascii_case(&one)) {
            one.push('_');
        }
        out.push(one);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(code: &str, kind: ProgramKind, mysql: bool) -> ProgramHead {
        ProgramHead::read(code, kind, mysql).unwrap_or_else(|| panic!("no head: {code}"))
    }

    #[test]
    fn reads_the_head_the_servers_write() {
        let h = read(
            "CREATE DEFINER=`root`@`%` PROCEDURE `a``b`(IN x INT)\nBEGIN SELECT 1; END",
            ProgramKind::Procedure,
            true,
        );
        assert_eq!((h.name.as_str(), h.schema), ("a`b", None));
        let h = read(
            "CREATE OR REPLACE FUNCTION public.\"Ab\"(a integer)\n RETURNS integer",
            ProgramKind::Function,
            false,
        );
        assert_eq!(
            (h.name.as_str(), h.schema.as_deref()),
            ("Ab", Some("public"))
        );
        let h = read(
            "CREATE CONSTRAINT TRIGGER Trg AFTER INSERT ON s.t",
            ProgramKind::Trigger,
            false,
        );
        assert_eq!(h.name, "trg");
        let h = read(
            "-- mine\ncreate event if not exists shop . 2day on schedule",
            ProgramKind::Event,
            true,
        );
        assert_eq!(
            (h.name.as_str(), h.schema.as_deref()),
            ("2day", Some("shop"))
        );
    }

    #[test]
    fn rewrites_verb_and_name_only() {
        let code = "CREATE DEFINER=`a`@`%` EVENT IF NOT EXISTS `e` ON SCHEDULE EVERY 1 DAY DO DO 1";
        let h = read(code, ProgramKind::Event, true);
        assert_eq!(
            h.rewrite(code, "ALTER", ProgramKind::Event, "`d`.`e`"),
            "ALTER DEFINER=`a`@`%` EVENT `d`.`e` ON SCHEDULE EVERY 1 DAY DO DO 1"
        );
        let code = "CREATE PROCEDURE p()\nSELECT 'p'";
        let h = read(code, ProgramKind::Procedure, true);
        assert_eq!(
            h.rewrite(code, "CREATE", ProgramKind::Procedure, "`d`.`tmp`"),
            "CREATE PROCEDURE `d`.`tmp`()\nSELECT 'p'"
        );
    }

    #[test]
    fn every_parameter_gets_a_name_of_its_own() {
        let names = placeholder_names(["id", "", "l'età", "p2", "ID"].into_iter());
        assert_eq!(names, ["id", "p2", "p3", "p2_", "ID_"]);
    }

    #[test]
    fn refuses_what_is_not_the_same_program() {
        let p = ProgramRef {
            schema: "shop".into(),
            name: "p".into(),
            kind: ProgramKind::Procedure,
            arguments: None,
            table: None,
        };
        let ok = |c: &str| edited_code(&p, c, true).is_ok();
        assert!(ok("CREATE PROCEDURE p() SELECT 1;\n"));
        assert!(ok("CREATE PROCEDURE shop.P() SELECT 1"));
        for bad in [
            "",
            "DROP TABLE t",
            "CREATE TABLE p (id int)",
            "CREATE FUNCTION p() RETURNS int RETURN 1",
            "CREATE PROCEDURE q() SELECT 1",
            "CREATE PROCEDURE other.p() SELECT 1",
            "CREATE PROCEDURE Shop.p() SELECT 1",
            "CREATE PROCEDURE",
            "CREATE PROCEDURE 'p'() SELECT 1",
        ] {
            assert!(!ok(bad), "{bad}");
        }
    }

    #[test]
    fn a_trigger_stays_on_its_table() {
        let p = ProgramRef {
            schema: "s".into(),
            name: "g".into(),
            kind: ProgramKind::Trigger,
            arguments: None,
            table: Some("t".into()),
        };
        let ok = |on: &str, mysql| {
            let code = format!("CREATE TRIGGER g BEFORE INSERT ON {on} FOR EACH ROW x");
            edited_code(&p, &code, mysql).is_ok()
        };
        for on in ["t", "s.t", "\"s\" . \"t\"", "T"] {
            assert!(ok(on, false), "{on}");
        }
        assert!(ok("`s`.`T`", true));
        for on in ["t2", "other.t", "\"T\""] {
            assert!(!ok(on, false), "{on}");
        }
        assert!(!ok("`2day`", true));
    }
}
