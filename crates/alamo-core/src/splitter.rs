//! Statement splitter — §6.5.
//!
//! It must handle **Postgres dollar-quoting `$$`** and MySQL's `DELIMITER`:
//! a classic breaking point. The lexical rules of each dialect live in
//! `lexer`, shared with the classifier: a `;` splits only when it is a token
//! of its own.
//!
//! `DELIMITER x` (MySQL rules only) is the mysql client's command, not SQL:
//! the line never reaches the server, and until the next `DELIMITER` a
//! statement ends at `x` outside strings and comments, so the `;` inside a
//! routine's BEGIN … END stay in it. `x` may touch a word (`END$$`).
//!
//! Every statement carries its start offset in the full buffer **both in
//! bytes and in characters** (§6.1): PG reports error positions in 1-based
//! characters relative to the statement, and with non-ASCII text confusing
//! bytes and characters makes the highlight slide.
//!
//! This is the *robust* splitter on the Rust side. Autocomplete while typing
//! requires a tolerant tokenizer on the frontend side: they are two different
//! things and this splitter must not try to cover both (§6.5).

use crate::error::StatementOrigin;
use crate::lexer::{tokens, Token, TokenKind};

/// A statement found in the buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitStatement {
    /// Statement text, without the trailing `;`, not trimmed: the offsets
    /// point to the first non-whitespace character.
    pub sql: String,
    pub origin: StatementOrigin,
}

/// Splits the buffer into statements on the `;` at level zero.
///
/// Empty statements (whitespace or comments only) are dropped. The last
/// statement does not require a `;`.
///
/// `backslash_escapes` comes from `Capabilities` (§2.1): see `lexer::tokens`.
/// It also turns on `DELIMITER`, like the other MySQL rules.
pub fn split_statements(sql: &str, backslash_escapes: bool) -> Vec<SplitStatement> {
    let mut out = Vec::new();
    // Start of the current statement (first byte after the last delimiter).
    let mut stmt_start = 0usize;
    // Characters up to `counted`, advanced as statements start: the starts
    // only grow, so the whole buffer is counted once.
    let mut counted = 0usize;
    let mut chars = 0u32;
    let mut char_at = |byte: usize| {
        chars += sql[counted..byte].chars().count() as u32;
        counted = byte;
        chars
    };
    // Does the current statement contain anything besides whitespace and
    // comments? Without this flag "-- comment only;" would be sent to the
    // server as a statement of its own (EmptyQueryResponse: harmless but noise
    // in the UI).
    let mut has_content = false;
    // `DELIMITER` in force other than `;`.
    let mut delimiter: Option<&str> = None;
    let toks: Vec<Token> = tokens(sql, backslash_escapes).collect();
    let mut i = 0;
    while i < toks.len() {
        let tok = toks[i];
        if backslash_escapes && !has_content {
            if let Some((line_end, new)) = delimiter_command(sql, &tok) {
                delimiter = new.filter(|d| *d != ";");
                stmt_start = line_end;
                while i < toks.len() && toks[i].start < line_end {
                    i += 1;
                }
                continue;
            }
        }
        let end = match delimiter {
            None => tok.is_symbol(sql, b';').then_some((tok.start, tok.end)),
            Some(d) => find_delimiter(sql, &toks, i, d),
        };
        let Some((stmt_end, next_start)) = end else {
            has_content = true;
            i += 1;
            continue;
        };
        if has_content || stmt_end > tok.start {
            let start_char = char_at(stmt_start);
            push_statement(sql, stmt_start, stmt_end, start_char, &mut out);
        }
        stmt_start = next_start;
        // A token the delimiter ends in the middle of (`$$x`): its tail
        // belongs to the next statement.
        while i < toks.len() && toks[i].end <= next_start {
            i += 1;
        }
        has_content = i < toks.len() && toks[i].start < next_start;
        if has_content {
            i += 1;
        }
    }
    if has_content {
        let start_char = char_at(stmt_start);
        push_statement(sql, stmt_start, sql.len(), start_char, &mut out);
    }
    out
}

/// The opposite of `split_statements`: one script that splits back into
/// these statements. One with a `;` inside (a routine's body) goes between
/// `DELIMITER` lines, where the dialect has them.
pub fn join_statements(statements: &[String], backslash_escapes: bool) -> String {
    let parts: Vec<String> = statements
        .iter()
        .map(|sql| {
            // After a final `-- comment` the terminator needs its own line.
            let end = tokens(sql, backslash_escapes).last().map_or(0, |t| t.end);
            let gap = if sql[end..].trim().is_empty() {
                ""
            } else {
                "\n"
            };
            if !backslash_escapes || split_statements(sql, backslash_escapes).len() < 2 {
                return format!("{sql}{gap};");
            }
            let mut delimiter = String::from("$$");
            while sql.contains(&delimiter) {
                delimiter.push('$');
            }
            format!("DELIMITER {delimiter}\n{sql}{gap}{delimiter}\nDELIMITER ;")
        })
        .collect();
    parts.join("\n\n")
}

/// A `DELIMITER x` line starting at this token: the end of the line and the
/// new delimiter (`None` = the line has none, the old one stays).
fn delimiter_command<'a>(sql: &'a str, tok: &Token) -> Option<(usize, Option<&'a str>)> {
    if !tok.is_word(sql, "delimiter") {
        return None;
    }
    let rest = &sql[tok.end..];
    // `DELIMITER;` or `delimiter_x` are not the command.
    if !rest.is_empty() && !rest.starts_with([' ', '\t', '\r', '\n']) {
        return None;
    }
    let line_end = rest.find('\n').map_or(sql.len(), |p| tok.end + p);
    let arg = sql[tok.end..line_end].split_whitespace().next();
    Some((line_end, arg))
}

/// Where the custom delimiter `d` ends the statement, looking from token
/// `i`: inside a run of adjacent code tokens (words and symbols, no string,
/// comment or space in between), so a `$$` in a string or a comment does not
/// count. `(end of the statement, start of the next)`.
fn find_delimiter(sql: &str, toks: &[Token], i: usize, d: &str) -> Option<(usize, usize)> {
    let code = |t: &Token| matches!(t.kind, TokenKind::Word | TokenKind::Symbol);
    let tok = &toks[i];
    if !code(tok) {
        return None;
    }
    let mut run_end = tok.end;
    for t in &toks[i + 1..] {
        if !code(t) || t.start != run_end || run_end - tok.start >= tok.end - tok.start + d.len() {
            break;
        }
        run_end = t.end;
    }
    // Only matches starting in this token: later ones are found from theirs.
    (tok.start..tok.end)
        .filter(|&p| sql.is_char_boundary(p))
        .find(|&p| sql[p..run_end].starts_with(d))
        .map(|p| (p, p + d.len()))
}

fn push_statement(
    sql: &str,
    start_byte: usize,
    end_byte: usize,
    start_char: u32,
    out: &mut Vec<SplitStatement>,
) {
    let raw = &sql[start_byte..end_byte];
    // Drop statements made only of whitespace; the declared offset points to
    // the first useful character, so error highlighting does not start from
    // an empty line.
    let trimmed_start = raw.len() - raw.trim_start().len();
    let trimmed = raw.trim_end();
    if trimmed[trimmed_start.min(trimmed.len())..].is_empty() {
        return;
    }
    let lead_chars = raw[..trimmed_start].chars().count() as u32;
    out.push(SplitStatement {
        sql: trimmed[trimmed_start..].to_string(),
        origin: StatementOrigin {
            char_offset: start_char + lead_chars,
            index: out.len() as u32,
        },
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sqls(input: &str) -> Vec<String> {
        split_statements(input, false)
            .into_iter()
            .map(|s| s.sql)
            .collect()
    }

    fn sqls_my(input: &str) -> Vec<String> {
        split_statements(input, true)
            .into_iter()
            .map(|s| s.sql)
            .collect()
    }

    #[test]
    fn delimiter_keeps_a_routine_body_whole() {
        let script = "SELECT 1;\nDELIMITER $$\nCREATE PROCEDURE p() BEGIN\n  SELECT ';$$';\n  IF 1 THEN SELECT 2; END IF;\nEND$$\nDELIMITER ;\nSELECT 3;";
        assert_eq!(
            sqls_my(script),
            vec![
                "SELECT 1",
                "CREATE PROCEDURE p() BEGIN\n  SELECT ';$$';\n  IF 1 THEN SELECT 2; END IF;\nEND",
                "SELECT 3",
            ]
        );
        // The offsets still point into the editor's text.
        let st = &split_statements(script, true)[1];
        let at: String = script
            .chars()
            .skip(st.origin.char_offset as usize)
            .take(6)
            .collect();
        assert_eq!(at, "CREATE");
    }

    #[test]
    fn a_joined_script_splits_back() {
        let list = [
            "USE `d`",
            "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT '$$'; END",
            "CREATE PROCEDURE q() BEGIN SELECT 1; END -- done",
            "SELECT 2 # last",
        ]
        .map(String::from);
        let script = join_statements(&list, true);
        // The comment after the last token is not part of a statement.
        let back = sqls_my(&script);
        assert_eq!(back.len(), list.len(), "{script}");
        for (a, b) in back.iter().zip(&list) {
            assert!(
                b.starts_with(a.trim_end()) || a.trim_end() == b,
                "{a} / {b}"
            );
        }
        assert_eq!(join_statements(&["SELECT 1".into()], false), "SELECT 1;");
    }

    #[test]
    fn delimiter_of_several_characters_and_in_comments() {
        assert_eq!(
            sqls_my("delimiter //\nSELECT 1; SELECT 2 // -- not // here\nSELECT '//' //\nDELIMITER ;\nSELECT 4"),
            vec!["SELECT 1; SELECT 2", "-- not // here\nSELECT '//'", "SELECT 4"]
        );
        // Not the command: a column named delimiter, or no space after it.
        assert_eq!(
            sqls_my("SELECT delimiter FROM t; SELECT 1"),
            vec!["SELECT delimiter FROM t", "SELECT 1"]
        );
    }

    #[test]
    fn delimiter_is_mysql_only() {
        assert_eq!(
            sqls("DELIMITER //\nSELECT 1; SELECT 2"),
            vec!["DELIMITER //\nSELECT 1", "SELECT 2"]
        );
    }

    #[test]
    fn splits_on_semicolon() {
        assert_eq!(sqls("SELECT 1; SELECT 2"), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn ignores_semicolons_in_strings_and_comments() {
        // Leading comments stay in the statement: PG counts error positions
        // from the start of what it receives.
        assert_eq!(
            sqls("SELECT ';'; -- nothing; here\nSELECT 2; /* ; */ SELECT 3"),
            vec![
                "SELECT ';'",
                "-- nothing; here\nSELECT 2",
                "/* ; */ SELECT 3"
            ]
        );
    }

    #[test]
    fn double_quoted_identifier_keeps_semicolon() {
        assert_eq!(
            sqls(r#"SELECT "a;b" FROM t"#),
            vec![r#"SELECT "a;b" FROM t"#]
        );
    }

    #[test]
    fn escaped_quote_by_doubling() {
        assert_eq!(sqls("SELECT 'it''s; fine'; SELECT 2").len(), 2);
    }

    #[test]
    fn escape_string_with_backslash() {
        assert_eq!(sqls(r"SELECT E'a\'b;c'; SELECT 2").len(), 2);
    }

    #[test]
    fn dollar_quoting_plain_and_tagged() {
        let f = "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql";
        assert_eq!(sqls(f), vec![f]);
        let g =
            "CREATE FUNCTION g() AS $body$ BEGIN RETURN; END; $body$ LANGUAGE plpgsql; SELECT 1";
        assert_eq!(sqls(g).len(), 2);
    }

    #[test]
    fn dollar_placeholder_is_not_a_tag() {
        assert_eq!(sqls("SELECT $1; SELECT $2"), vec!["SELECT $1", "SELECT $2"]);
    }

    #[test]
    fn nested_block_comments() {
        assert_eq!(
            sqls("SELECT 1 /* outer /* inner; */ still; */; SELECT 2").len(),
            2
        );
    }

    #[test]
    fn empty_statements_are_dropped() {
        assert_eq!(sqls(";;  ;\n-- comment only\n;SELECT 1;"), vec!["SELECT 1"]);
    }

    #[test]
    fn offsets_in_bytes_and_chars_diverge_on_non_ascii() {
        // "è" = 2 bytes, 1 character. The comment precedes the second statement.
        let input = "SELECT 'perché'; SELECT 2";
        let stmts = split_statements(input, false);
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0].origin.char_offset, 0);
        // First statement: 16 characters, 17 bytes ("é" is two) + "; " → the
        // second one starts at byte 18, character 17.
        assert_eq!(stmts[1].sql, "SELECT 2");
        assert_eq!(input.find("SELECT 2"), Some(18));
        assert_eq!(stmts[1].origin.char_offset, 17);
        assert_eq!(stmts[1].origin.index, 1);
    }

    #[test]
    fn update_ending_in_e_is_not_escape_string() {
        // The trailing `E` of "WHERE" must not open an escape string.
        assert_eq!(sqls("UPDATE t SET a = 1 WHERE'x' = 'x'; SELECT 2").len(), 2);
    }

    #[test]
    fn mysql_backslash_keeps_string_open() {
        // `'a\';b'` on MySQL is ONE string: the `;` is inside the literal.
        assert_eq!(sqls_my(r"SELECT 'a\';b'"), vec![r"SELECT 'a\';b'"]);
        assert_eq!(sqls_my(r#"SELECT "a\";b""#), vec![r#"SELECT "a\";b""#]);
        // On PG the same sequence closes the string at `'`: two statements.
        assert_eq!(sqls(r"SELECT 'a\';b'").len(), 2);
    }

    #[test]
    fn mysql_trailing_backslash_at_end_of_buffer() {
        // Backslash as the last byte: it must not read past the buffer.
        assert_eq!(sqls_my(r"SELECT 'a\").len(), 1);
    }

    #[test]
    fn mysql_double_dash_without_space_is_not_a_comment() {
        assert_eq!(
            sqls_my("SELECT 1 --1; DELETE FROM t"),
            vec!["SELECT 1 --1", "DELETE FROM t"]
        );
        assert_eq!(
            sqls_my("SELECT 1 -- note; still\nSELECT 2"),
            vec!["SELECT 1 -- note; still\nSELECT 2"]
        );
        // `--` at the end of the buffer is an empty comment.
        assert_eq!(sqls_my("SELECT 1 --"), vec!["SELECT 1 --"]);
        // On PG `--1` is a comment.
        assert_eq!(sqls("SELECT 1 --1; DELETE FROM t").len(), 1);
    }

    #[test]
    fn mysql_hash_is_a_comment() {
        assert_eq!(
            sqls_my("SELECT 1 # note; here\nFROM t; SELECT 2"),
            vec!["SELECT 1 # note; here\nFROM t", "SELECT 2"]
        );
    }

    #[test]
    fn mysql_comments_do_not_nest() {
        assert_eq!(
            sqls_my("SELECT 1 /* /* */; DELETE FROM t; /* */"),
            vec!["SELECT 1 /* /* */", "DELETE FROM t"]
        );
    }

    #[test]
    fn mysql_executable_comment_is_content() {
        assert_eq!(
            sqls_my("SELECT 1; /*!50000 DELETE FROM t */"),
            vec!["SELECT 1", "/*!50000 DELETE FROM t */"]
        );
    }

    #[test]
    fn mysql_backtick() {
        assert_eq!(
            sqls_my("SELECT 1 AS `x'`; DELETE FROM t; SELECT 1 AS `'`"),
            vec!["SELECT 1 AS `x'`", "DELETE FROM t", "SELECT 1 AS `'`"]
        );
        assert_eq!(
            sqls_my("SELECT `a;b`, `c``;d`"),
            vec!["SELECT `a;b`, `c``;d`"]
        );
    }

    #[test]
    fn mysql_no_dollar_quoting() {
        assert_eq!(
            sqls_my("SELECT 1 AS a$q$; DELETE FROM t; SELECT 1 AS $q$"),
            vec!["SELECT 1 AS a$q$", "DELETE FROM t", "SELECT 1 AS $q$"]
        );
    }

    #[test]
    fn trailing_statement_without_semicolon() {
        let stmts = split_statements("SELECT 1;\n  SELECT 2", false);
        assert_eq!(stmts[1].sql, "SELECT 2");
        assert_eq!(stmts[1].origin.char_offset, 12);
    }
}
