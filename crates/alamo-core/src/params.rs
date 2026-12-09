//! Query parameters (§9.5.4): `:name`, `${name}` and, when asked, `?`,
//! found by the dialect's lexer — never inside strings, quoted names,
//! comments or dollar-quoted bodies, never the `::` cast of PostgreSQL — and
//! replaced by the values the user typed, as literals quoted by the dialect.
//! The replacement is textual: it works for every statement
//! and every engine, DDL included, where bound parameters would not.

use std::collections::HashMap;

use crate::dialect::Dialect;
use crate::lexer::{tokens, Token, TokenKind};

/// One placeholder in the text, as a byte range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParamRef {
    /// `name` for `:name` and `${name}`; `?1`, `?2`… for `?` in order.
    pub name: String,
    pub start: usize,
    pub end: usize,
}

/// The value typed for a parameter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParamValue {
    Null,
    /// A string literal, quoted and escaped by the dialect.
    Text(String),
    /// A number, checked and written bare.
    Number(String),
    /// Written as is: a table name, a list, an expression. The user's own
    /// text, like the rest of the editor.
    Sql(String),
}

/// One replacement, in characters (code points, like every offset that
/// reaches the UI, §6.1): where the value is in the text sent and where
/// its placeholder was in the text written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BoundSpan {
    pub sent_start: u32,
    pub sent_len: u32,
    pub written_start: u32,
    pub written_len: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bound {
    pub sql: String,
    pub spans: Vec<BoundSpan>,
}

/// The placeholders of `sql`, in text order. `backslash_escapes`: the MySQL
/// lexical rules, as for the splitter. `positional`: `?` counts too (off by
/// default: on PostgreSQL `?` is a jsonb operator).
pub fn find_params(sql: &str, backslash_escapes: bool, positional: bool) -> Vec<ParamRef> {
    let bytes = sql.as_bytes();
    let toks: Vec<Token> = tokens(sql, backslash_escapes).collect();
    let symbol = |i: usize, c: u8| {
        toks.get(i)
            .is_some_and(|t| t.kind == TokenKind::Symbol && bytes[t.start] == c)
    };
    // The next token starts right where `i` ends: `: name` is not a parameter.
    let adjacent = |i: usize| toks.get(i + 1).is_some_and(|n| n.start == toks[i].end);
    let mut out = Vec::new();
    let mut i = 0;
    while i < toks.len() {
        let t = toks[i];
        // `:name`: not after `:` (the `::` cast), an identifier, a digit or
        // `]` (`a[1:n]`, PostgreSQL array slices).
        if symbol(i, b':')
            && adjacent(i)
            && toks[i + 1].kind == TokenKind::Word
            && (t.start == 0 || !after_colon_blocker(bytes[t.start - 1]))
        {
            let w = toks[i + 1];
            out.push(ParamRef {
                name: w.text(sql).to_string(),
                start: t.start,
                end: w.end,
            });
            i += 2;
            continue;
        }
        // `${name}`.
        if symbol(i, b'$')
            && adjacent(i)
            && symbol(i + 1, b'{')
            && adjacent(i + 1)
            && toks[i + 2].kind == TokenKind::Word
            && adjacent(i + 2)
            && symbol(i + 3, b'}')
        {
            out.push(ParamRef {
                name: toks[i + 2].text(sql).to_string(),
                start: t.start,
                end: toks[i + 3].end,
            });
            i += 4;
            continue;
        }
        if positional && symbol(i, b'?') {
            let n = out.iter().filter(|p| p.name.starts_with('?')).count() + 1;
            out.push(ParamRef {
                name: format!("?{n}"),
                start: t.start,
                end: t.end,
            });
        }
        i += 1;
    }
    out
}

/// A `:` right after one of these is not a parameter: the second `:` of a
/// cast, an array slice (`a[1:n]`, `a[i:n]`), the end of a name.
fn after_colon_blocker(prev: u8) -> bool {
    prev.is_ascii_alphanumeric() || matches!(prev, b':' | b']' | b'_' | b'$') || prev >= 0x80
}

/// The names to ask for, once each, in the order they first appear.
pub fn param_names(refs: &[ParamRef]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for r in refs {
        if !names.contains(&r.name) {
            names.push(r.name.clone());
        }
    }
    names
}

/// Replaces every placeholder with its value. Err: the message for the
/// user, naming the parameter (missing value, not a number).
pub fn bind_params(
    sql: &str,
    refs: &[ParamRef],
    values: &HashMap<String, ParamValue>,
    dialect: &dyn Dialect,
) -> Result<Bound, String> {
    let mut out = String::with_capacity(sql.len());
    let mut spans = Vec::with_capacity(refs.len());
    let mut last = 0usize;
    // Characters written and sent so far, to turn bytes into code points.
    let (mut written, mut sent) = (0u32, 0u32);
    let chars = |s: &str| s.chars().count() as u32;
    for r in refs {
        let value = values
            .get(&r.name)
            .ok_or_else(|| format!("no value for the parameter {}", label(&r.name)))?;
        let text = match value {
            ParamValue::Null => "NULL".to_string(),
            ParamValue::Text(s) => dialect.quote_string_literal(s),
            ParamValue::Number(s) => {
                let s = s.trim();
                if !is_number(s) {
                    return Err(format!(
                        "the parameter {} is not a number: {s}",
                        label(&r.name)
                    ));
                }
                s.to_string()
            }
            ParamValue::Sql(s) => s.clone(),
        };
        let before = &sql[last..r.start];
        out.push_str(before);
        written += chars(before);
        sent += chars(before);
        let written_len = chars(&sql[r.start..r.end]);
        let sent_len = chars(&text);
        spans.push(BoundSpan {
            sent_start: sent,
            sent_len,
            written_start: written,
            written_len,
        });
        out.push_str(&text);
        written += written_len;
        sent += sent_len;
        last = r.end;
    }
    out.push_str(&sql[last..]);
    Ok(Bound { sql: out, spans })
}

/// How the user wrote it: `:name`, or `?1` for the first `?`.
fn label(name: &str) -> String {
    if name.starts_with('?') {
        name.to_string()
    } else {
        format!(":{name}")
    }
}

/// A plain decimal number: sign, digits, one point, exponent. Anything else
/// would be SQL, and goes in as SQL only when the user says so.
fn is_number(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = usize::from(matches!(b.first(), Some(b'-' | b'+')));
    let digits = |i: &mut usize| {
        let from = *i;
        while *i < b.len() && b[*i].is_ascii_digit() {
            *i += 1;
        }
        *i - from
    };
    let mut n = digits(&mut i);
    if b.get(i) == Some(&b'.') {
        i += 1;
        n += digits(&mut i);
    }
    if n == 0 {
        return false;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'-' | b'+')) {
            i += 1;
        }
        if digits(&mut i) == 0 {
            return false;
        }
    }
    i == b.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::column::ColumnKind;
    use crate::dialect::Capabilities;
    use crate::error::{DbError, ErrorCategory};
    use crate::meta::{NativeType, SemanticClass};

    fn names(sql: &str, mysql: bool, positional: bool) -> Vec<String> {
        find_params(sql, mysql, positional)
            .into_iter()
            .map(|p| p.name)
            .collect()
    }

    #[test]
    fn finds_colon_and_brace_names() {
        assert_eq!(
            names(
                "SELECT * FROM t WHERE a = :id AND b = ${name} OR c = :id",
                false,
                false
            ),
            ["id", "name", "id"]
        );
    }

    #[test]
    fn skips_strings_comments_casts_and_slices() {
        let sql =
            "SELECT ':x', \"a:b\", x::text, arr[1:n], arr[i:n], $$ :y $$ -- :z\n/* :w */ FROM t";
        assert!(
            names(sql, false, false).is_empty(),
            "{:?}",
            names(sql, false, false)
        );
        // MySQL: `:=` assignment, a label followed by a space, backquotes, `#`.
        let sql = "SET @a:=1; lbl: LOOP END LOOP; SELECT `:x` # :y\n";
        assert!(names(sql, true, false).is_empty());
    }

    #[test]
    fn question_marks_only_when_asked() {
        assert!(names("SELECT ? , ?", false, false).is_empty());
        assert_eq!(names("SELECT ?, '?', ?", true, true), ["?1", "?2"]);
    }

    #[test]
    fn names_once_in_order() {
        let refs = find_params(":b :a :b", false, false);
        assert_eq!(param_names(&refs), ["b", "a"]);
    }

    struct Pg;
    impl Dialect for Pg {
        fn name(&self) -> &'static str {
            "test"
        }
        fn capabilities(&self) -> Capabilities {
            unimplemented!()
        }
        fn quote_identifier(&self, s: &str) -> String {
            format!("\"{s}\"")
        }
        fn quote_string_literal(&self, s: &str) -> String {
            format!("'{}'", s.replace('\'', "''"))
        }
        fn column_kind(&self, _: &NativeType) -> ColumnKind {
            ColumnKind::Utf8
        }
        fn semantic_class(&self, _: &NativeType) -> SemanticClass {
            unimplemented!()
        }
        fn is_numeric_text(&self, _: &NativeType) -> bool {
            false
        }
        fn type_display(&self, _: &NativeType) -> String {
            String::new()
        }
        fn classify_error(&self, _: &DbError) -> ErrorCategory {
            unimplemented!()
        }
        fn ddl(
            &self,
            _: &crate::schema_edit::DdlRequest,
        ) -> Result<Vec<String>, crate::schema_edit::DdlError> {
            unimplemented!()
        }
        fn column_types(&self) -> &'static [&'static str] {
            unimplemented!()
        }
    }

    #[test]
    fn binds_values_and_maps_positions() {
        let sql = "SELECT :n, ${s}, :z, :t FROM è WHERE x = :n";
        let refs = find_params(sql, false, false);
        let values = HashMap::from([
            ("n".to_string(), ParamValue::Number(" -1.5e3 ".into())),
            ("s".to_string(), ParamValue::Text("l'àx".into())),
            ("z".to_string(), ParamValue::Null),
            ("t".to_string(), ParamValue::Sql("now()".into())),
        ]);
        let b = bind_params(sql, &refs, &values, &Pg).unwrap();
        assert_eq!(
            b.sql,
            "SELECT -1.5e3, 'l''àx', NULL, now() FROM è WHERE x = -1.5e3"
        );
        // `${s}` (4 chars at 11) became `'l''àx'` (7 chars at 15).
        assert_eq!(
            b.spans[1],
            BoundSpan {
                sent_start: 15,
                sent_len: 7,
                written_start: 11,
                written_len: 4
            }
        );
    }

    #[test]
    fn refuses_a_missing_value_or_a_bad_number() {
        let refs = find_params("SELECT :a, ?", false, true);
        let err = bind_params("SELECT :a, ?", &refs, &HashMap::new(), &Pg).unwrap_err();
        assert!(err.contains(":a"), "{err}");
        let values = HashMap::from([
            ("a".to_string(), ParamValue::Number("1; DROP".into())),
            ("?1".to_string(), ParamValue::Null),
        ]);
        let err = bind_params("SELECT :a, ?", &refs, &values, &Pg).unwrap_err();
        assert!(err.contains("not a number"), "{err}");
        for ok in ["0", "-3", "+.5", "1.", "2e10", "1.5E-3"] {
            assert!(is_number(ok), "{ok}");
        }
        for bad in ["", "-", ".", "1e", "0x10", "1,5", "1 2"] {
            assert!(!is_number(bad), "{bad}");
        }
    }
}
