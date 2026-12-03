//! Execution plan as a tree (§9.5.5): what each engine answers to EXPLAIN,
//! read into the same rows for the UI — one node per row, in pre-order with
//! its depth, the estimated and (with ANALYZE) actual figures, and the share
//! of the whole that the node costs by itself, to point at the expensive ones.

use serde::Serialize;
use serde_json::Value;

/// How the plan is asked for, chosen by the connection (`Connection::plan_format`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanFormat {
    /// `EXPLAIN (FORMAT JSON)`, PostgreSQL.
    PgJson { analyze: bool },
    /// `EXPLAIN FORMAT=TREE` (MySQL 8.0.16+), `EXPLAIN ANALYZE` (8.0.18+).
    MyTree { analyze: bool },
    /// The classic table of `EXPLAIN`, one row per table: MariaDB, whose
    /// `ANALYZE` adds the actual rows, and MySQL before 8.0.16.
    MyTable { analyze: bool },
}

impl PlanFormat {
    /// Put before the user's statement: a statement of the app, never a
    /// rewrite of the user's (§5.2).
    pub fn prefix(self) -> &'static str {
        match self {
            PlanFormat::PgJson { analyze: false } => "EXPLAIN (FORMAT JSON) ",
            PlanFormat::PgJson { analyze: true } => "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ",
            PlanFormat::MyTree { analyze: false } => "EXPLAIN FORMAT=TREE ",
            PlanFormat::MyTree { analyze: true } => "EXPLAIN ANALYZE ",
            PlanFormat::MyTable { analyze: false } => "EXPLAIN ",
            PlanFormat::MyTable { analyze: true } => "ANALYZE ",
        }
    }

    pub fn analyze(self) -> bool {
        match self {
            PlanFormat::PgJson { analyze }
            | PlanFormat::MyTree { analyze }
            | PlanFormat::MyTable { analyze } => analyze,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PlanNodeOut {
    pub depth: u32,
    pub title: String,
    /// Conditions, keys, sort and buffers: one line each.
    pub details: Vec<String>,
    pub est_rows: Option<f64>,
    /// Total cost, this node and the ones under it.
    pub cost: Option<f64>,
    /// Actual rows per loop (ANALYZE).
    pub actual_rows: Option<f64>,
    pub loops: Option<f64>,
    /// Actual time of all the loops, this node and the ones under it, ms.
    pub time_ms: Option<f64>,
    /// What the node takes by itself, as a part of the whole (0..1), in the
    /// measure `PlanOut::share_of` names.
    pub share: Option<f64>,
    /// Estimated and actual rows differ ten times or more.
    pub misestimate: bool,
    /// ANALYZE: the node never ran (a branch not taken).
    pub never_executed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PlanOut {
    pub analyzed: bool,
    pub nodes: Vec<PlanNodeOut>,
    pub planning_ms: Option<f64>,
    pub execution_ms: Option<f64>,
    /// The share is of "time" (ANALYZE), "cost" or "rows" (classic table).
    pub share_of: &'static str,
    /// The engine's own text, to copy.
    pub raw: String,
}

/// Reads the rows of the EXPLAIN (`columns` by name, values as text).
/// Err: the answer is not what the format promises.
pub fn read_plan(
    format: PlanFormat,
    columns: &[String],
    rows: &[Vec<Option<String>>],
) -> Result<PlanOut, String> {
    let first = || {
        rows.first()
            .and_then(|r| r.first().cloned().flatten())
            .ok_or_else(|| "the server returned no plan".to_string())
    };
    match format {
        PlanFormat::PgJson { analyze } => pg_json(&first()?, analyze),
        PlanFormat::MyTree { analyze } => Ok(my_tree(&first()?, analyze)),
        PlanFormat::MyTable { analyze } => Ok(my_table(columns, rows, analyze)),
    }
}

fn node(depth: u32, title: String) -> PlanNodeOut {
    PlanNodeOut {
        depth,
        title,
        details: Vec::new(),
        est_rows: None,
        cost: None,
        actual_rows: None,
        loops: None,
        time_ms: None,
        share: None,
        misestimate: false,
        never_executed: false,
    }
}

// ------------------------------------------------------------- PostgreSQL

fn pg_json(text: &str, analyze: bool) -> Result<PlanOut, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("unreadable plan: {e}"))?;
    let top = v.get(0).unwrap_or(&v);
    let plan = top.get("Plan").ok_or("unreadable plan: no \"Plan\"")?;
    let mut nodes = Vec::new();
    pg_node(plan, 0, analyze, &mut nodes);
    let ms = |k: &str| top.get(k).and_then(Value::as_f64);
    let mut out = PlanOut {
        analyzed: analyze,
        nodes,
        planning_ms: ms("Planning Time"),
        execution_ms: ms("Execution Time"),
        share_of: if analyze { "time" } else { "cost" },
        raw: text.to_string(),
    };
    finish(&mut out);
    Ok(out)
}

fn pg_node(p: &Value, depth: u32, analyze: bool, out: &mut Vec<PlanNodeOut>) {
    let s = |k: &str| p.get(k).and_then(Value::as_str);
    let f = |k: &str| p.get(k).and_then(Value::as_f64);
    let mut title = s("Node Type").unwrap_or("?").to_string();
    if let Some(j) = s("Join Type").filter(|j| *j != "Inner") {
        title = format!("{title} ({j})");
    }
    if let Some(st) = s("Strategy").filter(|st| *st != "Plain") {
        title = format!("{title} ({st})");
    }
    if s("Scan Direction") == Some("Backward") {
        title.push_str(" Backward");
    }
    if let Some(i) = s("Index Name") {
        title = format!("{title} using {i}");
    }
    if let Some(r) = s("Relation Name") {
        let rel = match s("Schema") {
            Some(sc) => format!("{sc}.{r}"),
            None => r.to_string(),
        };
        title = format!("{title} on {rel}");
        if let Some(a) = s("Alias").filter(|a| *a != r) {
            title = format!("{title} {a}");
        }
    } else if let Some(c) = s("CTE Name") {
        title = format!("{title} on {c}");
    } else if let Some(fun) = s("Function Name") {
        title = format!("{title} on {fun}()");
    }
    let mut n = node(depth, title);
    if let Some(sub) = s("Subplan Name") {
        n.details.push(sub.to_string());
    }
    for k in [
        "Index Cond",
        "Recheck Cond",
        "Hash Cond",
        "Merge Cond",
        "Join Filter",
        "Filter",
    ] {
        if let Some(v) = s(k) {
            n.details.push(format!("{k}: {v}"));
        }
    }
    for k in [
        "Rows Removed by Filter",
        "Rows Removed by Join Filter",
        "Rows Removed by Index Recheck",
        "Heap Fetches",
        "Workers Launched",
    ] {
        if let Some(v) = f(k).filter(|v| *v > 0.0) {
            n.details.push(format!("{k}: {v}"));
        }
    }
    for k in ["Sort Key", "Group Key"] {
        if let Some(keys) = p.get(k).and_then(Value::as_array) {
            let keys: Vec<&str> = keys.iter().filter_map(Value::as_str).collect();
            n.details.push(format!("{k}: {}", keys.join(", ")));
        }
    }
    if let Some(m) = s("Sort Method") {
        let space = match (f("Sort Space Used"), s("Sort Space Type")) {
            (Some(kb), Some(t)) => format!(" ({t}, {kb} kB)"),
            _ => String::new(),
        };
        n.details.push(format!("Sort Method: {m}{space}"));
    }
    let hit = f("Shared Hit Blocks").unwrap_or(0.0);
    let read = f("Shared Read Blocks").unwrap_or(0.0);
    if hit + read > 0.0 {
        n.details
            .push(format!("Buffers: shared hit={hit} read={read}"));
    }
    n.est_rows = f("Plan Rows");
    n.cost = f("Total Cost");
    if analyze {
        n.loops = f("Actual Loops");
        n.actual_rows = f("Actual Rows");
        n.never_executed = n.loops == Some(0.0);
        n.time_ms = match (f("Actual Total Time"), n.loops) {
            (Some(t), Some(l)) => Some(t * l),
            _ => None,
        };
    }
    out.push(n);
    if let Some(children) = p.get("Plans").and_then(Value::as_array) {
        for c in children {
            pg_node(c, depth + 1, analyze, out);
        }
    }
}

// ------------------------------------------------------------- MySQL tree

/// `-> Title  (cost=… rows=…) (actual time=a..b rows=r loops=l)`, four
/// spaces of indent per level. A line without `->` continues the node above.
fn my_tree(text: &str, analyze: bool) -> PlanOut {
    let mut nodes: Vec<PlanNodeOut> = Vec::new();
    for line in text.lines() {
        let body = line.trim_start();
        let Some(rest) = body.strip_prefix("-> ") else {
            if let Some(last) = nodes.last_mut().filter(|_| !body.is_empty()) {
                last.details.push(body.to_string());
            }
            continue;
        };
        let depth = ((line.len() - body.len()) / 4) as u32;
        let cut = ["  (cost=", " (cost=", " (actual time=", " (never executed)"]
            .iter()
            .filter_map(|m| rest.find(m))
            .min()
            .unwrap_or(rest.len());
        let mut n = node(depth, rest[..cut].trim().to_string());
        let metrics = &rest[cut..];
        if let Some(c) = section(metrics, "(cost=") {
            n.cost = number_after(c, "cost=");
            n.est_rows = number_after(c, "rows=");
        }
        if analyze {
            if let Some(a) = section(metrics, "(actual time=") {
                n.actual_rows = number_after(a, "rows=");
                n.loops = number_after(a, "loops=");
                n.time_ms = match (number_after(a, "time="), n.loops) {
                    (Some(t), Some(l)) => Some(t * l),
                    _ => None,
                };
            } else if metrics.contains("(never executed)") {
                n.never_executed = true;
                n.loops = Some(0.0);
                n.time_ms = Some(0.0);
            }
        }
        nodes.push(n);
    }
    let mut out = PlanOut {
        analyzed: analyze,
        nodes,
        planning_ms: None,
        execution_ms: None,
        share_of: if analyze { "time" } else { "cost" },
        raw: text.to_string(),
    };
    finish(&mut out);
    out
}

/// The parenthesis opened by `open`, without it.
fn section<'a>(s: &'a str, open: &str) -> Option<&'a str> {
    let from = s.find(open)? + 1;
    let len = s[from..].find(')')?;
    Some(&s[from..from + len])
}

/// The number after `key` in `s`; for a range `a..b`, `b` (the total).
fn number_after(s: &str, key: &str) -> Option<f64> {
    let rest = &s[s.find(key)? + key.len()..];
    let token: &str = rest.split_whitespace().next()?;
    let last = token.rsplit("..").next()?;
    last.parse().ok()
}

// ----------------------------------------------------- MySQL classic table

fn my_table(columns: &[String], rows: &[Vec<Option<String>>], analyze: bool) -> PlanOut {
    let col = |name: &str| columns.iter().position(|c| c.eq_ignore_ascii_case(name));
    let get = |row: &Vec<Option<String>>, name: &str| -> Option<String> {
        col(name)
            .and_then(|i| row.get(i).cloned().flatten())
            .filter(|v| !v.is_empty())
    };
    let num = |row: &Vec<Option<String>>, name: &str| get(row, name).and_then(|v| v.parse().ok());
    let mut nodes = Vec::new();
    for row in rows {
        let table = get(row, "table").unwrap_or_else(|| "(no table)".into());
        let mut title = match get(row, "type") {
            Some(t) => format!("{table} ({t})"),
            None => table,
        };
        if let Some(k) = get(row, "key") {
            title = format!("{title} using {k}");
        }
        let mut n = node(0, title);
        if get(row, "type").as_deref() == Some("ALL") {
            n.details.push("Full table scan".into());
        }
        if let (Some(id), Some(st)) = (get(row, "id"), get(row, "select_type")) {
            n.details.push(format!("Select {id}: {st}"));
        }
        for (k, label) in [
            ("possible_keys", "Possible keys"),
            ("ref", "Ref"),
            ("filtered", "Filtered %"),
            ("r_filtered", "Actually filtered %"),
            ("Extra", "Extra"),
        ] {
            if let Some(v) = get(row, k) {
                n.details.push(format!("{label}: {v}"));
            }
        }
        n.est_rows = num(row, "rows");
        if analyze {
            n.actual_rows = num(row, "r_rows");
            n.loops = num(row, "r_loops");
        }
        nodes.push(n);
    }
    let mut raw = columns.join("\t");
    for row in rows {
        raw.push('\n');
        let cells: Vec<&str> = row.iter().map(|v| v.as_deref().unwrap_or("NULL")).collect();
        raw.push_str(&cells.join("\t"));
    }
    let mut out = PlanOut {
        analyzed: analyze,
        nodes,
        planning_ms: None,
        execution_ms: None,
        share_of: "rows",
        raw,
    };
    finish(&mut out);
    out
}

// ------------------------------------------------------------------ shares

/// The share of each node, and the estimates that missed. The measure of a
/// node includes the ones under it: what it takes by itself is its measure
/// minus its children's.
fn finish(out: &mut PlanOut) {
    let measure = |n: &PlanNodeOut| match out.share_of {
        "time" => n.time_ms,
        "cost" => n.cost,
        _ => n.actual_rows.or(n.est_rows),
    };
    let weights: Vec<Option<f64>> = out.nodes.iter().map(measure).collect();
    let flat = out.share_of == "rows";
    let mut selfs = vec![None; out.nodes.len()];
    for i in 0..out.nodes.len() {
        let Some(w) = weights[i] else { continue };
        let d = out.nodes[i].depth;
        let children: f64 = if flat {
            0.0
        } else {
            out.nodes[i + 1..]
                .iter()
                .zip(&weights[i + 1..])
                .take_while(|(n, _)| n.depth > d)
                .filter(|(n, _)| n.depth == d + 1)
                .filter_map(|(_, w)| *w)
                .sum()
        };
        selfs[i] = Some((w - children).max(0.0));
    }
    // The whole: the measures of the topmost measured nodes. MySQL gives no
    // cost to some top steps (a final Sort): then the steps under them count.
    let total: f64 = if flat {
        selfs.iter().flatten().sum()
    } else {
        // Depth of the nearest measured ancestor of the current node.
        let mut measured: Vec<u32> = Vec::new();
        let mut total = 0.0;
        for (n, w) in out.nodes.iter().zip(&weights) {
            while measured.last().is_some_and(|&d| d >= n.depth) {
                measured.pop();
            }
            if let Some(w) = w {
                if measured.is_empty() {
                    total += w;
                }
                measured.push(n.depth);
            }
        }
        total
    };
    for (n, s) in out.nodes.iter_mut().zip(selfs) {
        if total > 0.0 {
            n.share = s.map(|s| (s / total).min(1.0));
        }
        if let (Some(e), Some(a)) = (n.est_rows, n.actual_rows) {
            let (lo, hi) = (e.min(a), e.max(a));
            n.misestimate = !n.never_executed && hi >= 100.0 && hi / lo.max(1.0) >= 10.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PG: &str = r#"[{"Plan": {"Node Type": "Hash Join", "Join Type": "Left",
        "Total Cost": 100.0, "Plan Rows": 1000, "Actual Total Time": 50.0, "Actual Rows": 10,
        "Actual Loops": 1, "Hash Cond": "(a.id = b.a_id)",
        "Plans": [
          {"Node Type": "Seq Scan", "Relation Name": "a", "Schema": "public", "Alias": "a",
           "Total Cost": 60.0, "Plan Rows": 1000, "Actual Total Time": 30.0, "Actual Rows": 1000,
           "Actual Loops": 1, "Filter": "(x > 1)", "Rows Removed by Filter": 5},
          {"Node Type": "Hash", "Total Cost": 20.0, "Plan Rows": 5, "Actual Total Time": 2.0,
           "Actual Rows": 5, "Actual Loops": 1,
           "Plans": [{"Node Type": "Index Scan", "Index Name": "b_pk", "Relation Name": "b",
             "Alias": "bb", "Total Cost": 20.0, "Plan Rows": 5, "Actual Total Time": 0.5,
             "Actual Rows": 0, "Actual Loops": 0}]}
        ]}, "Planning Time": 0.2, "Execution Time": 50.5}]"#;

    #[test]
    fn postgres_json_with_analyze() {
        let p = read_plan(
            PlanFormat::PgJson { analyze: true },
            &["QUERY PLAN".into()],
            &[vec![Some(PG.into())]],
        )
        .unwrap();
        let titles: Vec<(u32, &str)> = p
            .nodes
            .iter()
            .map(|n| (n.depth, n.title.as_str()))
            .collect();
        assert_eq!(
            titles,
            [
                (0, "Hash Join (Left)"),
                (1, "Seq Scan on public.a"),
                (1, "Hash"),
                (2, "Index Scan using b_pk on b bb"),
            ]
        );
        assert_eq!(p.execution_ms, Some(50.5));
        assert_eq!(p.share_of, "time");
        // Hash Join by itself: 50 - 30 - 2 = 18 of 50.
        assert_eq!(p.nodes[0].share, Some(18.0 / 50.0));
        assert_eq!(p.nodes[1].share, Some(30.0 / 50.0));
        assert!(p.nodes[0].misestimate, "1000 estimated, 10 actual");
        assert!(!p.nodes[1].misestimate);
        assert!(p.nodes[3].never_executed);
        assert!(p.nodes[1].details.contains(&"Filter: (x > 1)".to_string()));
        assert!(p.nodes[1]
            .details
            .contains(&"Rows Removed by Filter: 5".to_string()));
    }

    #[test]
    fn postgres_json_estimate_uses_cost() {
        let p = pg_json(r#"[{"Plan": {"Node Type": "Seq Scan", "Relation Name": "t", "Alias": "t", "Total Cost": 10.5, "Plan Rows": 3}}]"#, false).unwrap();
        assert_eq!(p.nodes[0].title, "Seq Scan on t");
        assert_eq!(p.nodes[0].share, Some(1.0));
        assert_eq!(p.share_of, "cost");
        assert!(pg_json("not json", false).is_err());
    }

    const TREE: &str = "-> Nested loop inner join  (cost=0.70 rows=10) (actual time=0.050..2.000 rows=10 loops=1)\n    -> Filter: (t1.a > 1)  (cost=0.35..0.40 rows=10) (actual time=0.020..0.500 rows=10 loops=1)\n        -> Table scan on t1  (cost=0.35 rows=1000) (actual time=0.010..0.400 rows=1000 loops=1)\n    -> Index lookup on t2 using idx (a=t1.a)  (cost=0.25 rows=1) (never executed)\n";

    #[test]
    fn mysql_tree_with_analyze() {
        let p = my_tree(TREE, true);
        let titles: Vec<(u32, &str)> = p
            .nodes
            .iter()
            .map(|n| (n.depth, n.title.as_str()))
            .collect();
        assert_eq!(
            titles,
            [
                (0, "Nested loop inner join"),
                (1, "Filter: (t1.a > 1)"),
                (2, "Table scan on t1"),
                (1, "Index lookup on t2 using idx (a=t1.a)"),
            ]
        );
        assert_eq!(p.nodes[1].cost, Some(0.40));
        assert_eq!(p.nodes[2].est_rows, Some(1000.0));
        assert_eq!(p.nodes[0].time_ms, Some(2.0));
        assert!(p.nodes[3].never_executed);
        // The join by itself: 2.0 - 0.5 - 0 = 1.5 of 2.0.
        assert_eq!(p.nodes[0].share, Some(0.75));
    }

    #[test]
    fn mysql_tree_without_a_top_cost() {
        let p = my_tree(
            "-> Sort: n DESC\n    -> Table scan on t  (cost=4.0 rows=10)\n    -> Filter: x  (cost=1.0 rows=1)\n",
            false,
        );
        assert_eq!(p.nodes[0].share, None);
        assert_eq!(p.nodes[1].share, Some(0.8));
        assert_eq!(p.nodes[2].share, Some(0.2));
    }

    #[test]
    fn mysql_classic_table() {
        let cols: Vec<String> = ["id", "select_type", "table", "type", "key", "rows", "Extra"]
            .map(String::from)
            .to_vec();
        let row = |t: &str, ty: &str, key: Option<&str>, rows: &str| {
            vec![
                Some("1".into()),
                Some("SIMPLE".into()),
                Some(t.into()),
                Some(ty.into()),
                key.map(String::from),
                Some(rows.into()),
                None,
            ]
        };
        let p = read_plan(
            PlanFormat::MyTable { analyze: false },
            &cols,
            &[
                row("a", "ALL", None, "300"),
                row("b", "ref", Some("idx"), "100"),
            ],
        )
        .unwrap();
        assert_eq!(p.nodes[0].title, "a (ALL)");
        assert_eq!(p.nodes[1].title, "b (ref) using idx");
        assert!(p.nodes[0].details.contains(&"Full table scan".to_string()));
        assert_eq!(p.nodes[0].share, Some(0.75));
        assert!(p.raw.starts_with("id\tselect_type"));
    }
}
