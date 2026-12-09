// SQL functions (§9.5.6). Calls: a name followed by its arguments in
// brackets, read from the syntax tree; shared by the editor and the
// read-only previews, so both color the same names. Suggestions: the
// built-in functions of the engine, from a list kept here — MySQL has no
// catalog of its native functions to read them from.
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import type { SqlSyntax } from "./sqlSyntax";

type Tree = ReturnType<typeof syntaxTree>;

export type Range = { from: number; to: number };

/// Keywords after which a name followed by brackets is a table, an index or
/// a CTE with its column list, not a call: `CREATE TABLE t (…)`,
/// `INSERT INTO t (a, b)`, `REFERENCES t (id)`, `WITH c (x) AS …`.
const NOT_CALL_AFTER = new Set([
  "TABLE", "INTO", "INSERT", "REPLACE", "REFERENCES", "EXISTS", "INDEX", "KEY", "VIEW", "WITH", "RECURSIVE",
]);
/// After ON a name with brackets is a table only in DDL
/// (`CREATE INDEX i ON t (c)`); in a join condition it is a call.
const DDL_HEADS = new Set(["CREATE", "ALTER"]);

/// The names called as functions in `[from, to)`: an identifier (the last
/// part of `schema.fn`) whose next token is a bracket group, or a built-in
/// function the parser reads as a keyword or a type (`COUNT(`, `DATE(`),
/// outside DDL and `AS`, where `CHAR(10)` is a type. `word` reads the text
/// of a node.
export function functionCalls(
  tree: Tree,
  word: (from: number, to: number) => string,
  from: number,
  to: number,
  builtins: ReadonlySet<string>
): Range[] {
  const out: Range[] = [];
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (n.name === "Script" || n.name === "Statement" || n.name === "Parens") return;
      if (n.node.nextSibling?.name !== "Parens") return false;
      if (n.name === "Keyword" || n.name === "Type") {
        let stmt = n.node.parent;
        while (stmt && stmt.name !== "Statement") stmt = stmt.parent;
        const head = stmt?.firstChild;
        const ddl = head?.name === "Keyword" && DDL_HEADS.has(word(head.from, head.to).toUpperCase());
        // `CAST(x AS CHAR(10))`: after AS it is the type.
        const prev = n.node.prevSibling;
        const type = prev?.name === "Keyword" && word(prev.from, prev.to).toUpperCase() === "AS";
        if (!ddl && !type && builtins.has(word(n.from, n.to).toLowerCase())) out.push({ from: n.from, to: n.to });
        return false;
      }
      if (n.name !== "Identifier" && n.name !== "CompositeIdentifier") return false;
      const prev = n.node.prevSibling;
      if (prev?.name === "Keyword") {
        const kw = word(prev.from, prev.to).toUpperCase();
        if (NOT_CALL_AFTER.has(kw)) return false;
        if (kw === "ON") {
          const head = n.node.parent?.firstChild;
          if (head?.name === "Keyword" && DDL_HEADS.has(word(head.from, head.to).toUpperCase())) return false;
        }
      }
      const name = n.name === "CompositeIdentifier" ? n.node.lastChild : n.node;
      if (name && name.name === "Identifier") out.push({ from: name.from, to: name.to });
      return false;
    },
  });
  return out;
}

// ------------------------------------------------------------- built-ins

const words = (s: string): ReadonlySet<string> => new Set(s.trim().split(/\s+/));

/// MySQL 8 and MariaDB. Not here: the names that also open a clause with
/// brackets (`VALUES (…)`, `DEFAULT (…)`, `INTERVAL (…)`), which would color
/// `INSERT … VALUES (1)` as a call.
export const MYSQL_FUNCTIONS = words(`
  abs acos adddate addtime aes_decrypt aes_encrypt any_value ascii asin atan atan2 avg benchmark bin
  bin_to_uuid bit_and bit_count bit_length bit_or bit_xor cast ceil ceiling char char_length
  character_length charset chr coalesce coercibility collation column_add column_check column_create
  column_delete column_exists column_get column_json column_list compress concat concat_ws
  connection_id conv convert convert_tz cos cot count crc32 cume_dist curdate current_date
  current_role current_time current_timestamp current_user curtime database date date_add
  date_format date_sub datediff day dayname dayofmonth dayofweek dayofyear degrees dense_rank elt exp
  export_set extract extractvalue field find_in_set first_value floor format format_bytes
  format_pico_time found_rows from_base64 from_days from_unixtime get_format get_lock greatest
  group_concat grouping hex hour if ifnull inet6_aton inet6_ntoa inet_aton inet_ntoa insert instr
  is_free_lock is_ipv4 is_ipv4_compat is_ipv4_mapped is_ipv6 is_used_lock is_uuid isnull
  json_array json_array_append json_array_insert json_arrayagg json_compact json_contains
  json_contains_path json_depth json_detailed json_equals json_exists json_extract json_insert
  json_keys json_length json_loose json_merge json_merge_patch json_merge_preserve json_normalize
  json_object json_objectagg json_overlaps json_pretty json_query json_quote json_remove
  json_replace json_schema_valid json_search json_set json_storage_free json_storage_size json_table
  json_type json_unquote json_valid json_value lag last_day last_insert_id last_value lastval lcase
  lead least left length ln load_file localtime localtimestamp locate log log10 log2 lower lpad
  ltrim make_set makedate maketime master_pos_wait max md5 median microsecond mid min minute mod
  month monthname name_const natural_sort_key nextval now nth_value ntile nullif nvl nvl2 oct
  octet_length ord percent_rank percentile_cont percentile_disc period_add period_diff pi point
  position pow power quarter quote radians rand random_bytes rank regexp_instr regexp_like
  regexp_replace regexp_substr release_all_locks release_lock repeat replace reverse right round
  row_count row_number rpad rtrim schema sec_to_time second session_user setval sformat sha sha1
  sha2 sign sin sleep soundex space sqrt st_area st_asgeojson st_astext st_buffer st_centroid
  st_contains st_distance st_distance_sphere st_geomfromgeojson st_geomfromtext st_intersects
  st_length st_srid st_within st_x st_y std stddev stddev_pop stddev_samp str_to_date strcmp
  subdate substr substring substring_index subtime sum sys_guid sysdate system_user tan time
  time_format time_to_sec timediff timestamp timestampadd timestampdiff to_base64 to_char to_days
  to_seconds trim truncate ucase uncompress uncompressed_length unhex unix_timestamp updatexml upper
  user utc_date utc_time utc_timestamp uuid uuid_short uuid_to_bin var_pop var_samp variance version
  week weekday weekofyear weight_string year yearweek
`);

export const POSTGRES_FUNCTIONS = words(`
  abs acos age array_agg array_append array_cat array_fill array_length array_position
  array_positions array_prepend array_remove array_replace array_to_json array_to_string ascii asin
  atan atan2 avg bit_length bool_and bool_or btrim cardinality cbrt ceil ceiling char_length
  character_length chr clock_timestamp coalesce concat concat_ws corr cos count cume_dist currval
  current_database current_date current_schema current_setting current_time current_timestamp
  current_user date_bin date_part date_trunc decode degrees dense_rank div encode every exp extract
  factorial first_value floor format gcd gen_random_uuid generate_series generate_subscripts
  greatest has_table_privilege initcap isfinite json_agg json_array_elements
  json_array_elements_text json_array_length json_build_array json_build_object json_each
  json_each_text json_extract_path json_extract_path_text json_object json_object_agg
  json_object_keys json_populate_record json_strip_nulls json_typeof jsonb_agg
  jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array
  jsonb_build_object jsonb_each jsonb_each_text jsonb_extract_path jsonb_extract_path_text
  jsonb_insert jsonb_object_agg jsonb_object_keys jsonb_path_exists jsonb_path_query jsonb_pretty
  jsonb_set jsonb_strip_nulls jsonb_typeof justify_days justify_hours justify_interval lag lastval
  last_value lcm lead least left length ln localtime localtimestamp log lower lpad ltrim make_date
  make_interval make_time make_timestamp make_timestamptz max md5 min mod now nextval nth_value
  ntile nullif octet_length overlay percent_rank percentile_cont percentile_disc pg_backend_pid
  pg_cancel_backend pg_column_size pg_database_size pg_get_functiondef pg_get_viewdef
  pg_relation_size pg_size_pretty pg_sleep pg_table_size pg_terminate_backend
  pg_total_relation_size pi position power quote_ident quote_literal quote_nullable radians random
  rank regexp_count regexp_instr regexp_like regexp_match regexp_matches regexp_replace
  regexp_split_to_array regexp_split_to_table regexp_substr repeat replace reverse right round
  row_number row_to_json rpad rtrim set_config setseed setval sign sin split_part sqrt starts_with
  statement_timestamp stddev stddev_pop stddev_samp string_agg string_to_array strpos substr
  substring sum tan timeofday to_char to_date to_hex to_json to_jsonb to_number to_timestamp
  transaction_timestamp translate trim trunc unnest upper var_pop var_samp variance version
  width_bucket
`);

/// Per syntax, the built-ins the dialect does not already offer as a
/// keyword (`COUNT`, `COALESCE`): those come from lang-sql's own list, and
/// a second entry would show twice in the popup.
const optionsBySyntax = new WeakMap<SqlSyntax, string[]>();

function ownNames(syntax: SqlSyntax): string[] {
  let names = optionsBySyntax.get(syntax);
  if (!names) {
    const parser = syntax.lang.language.parser;
    names = [...syntax.functions].filter((name) => {
      const leaf = parser.parse(name).topNode.firstChild?.firstChild;
      return leaf?.name === "Identifier";
    });
    optionsBySyntax.set(syntax, names);
  }
  return names;
}

/// `name(` with the cursor between the brackets; if the brackets are
/// already there, only the name.
function applyCall(view: EditorView, c: Completion, from: number, to: number): void {
  const open = view.state.sliceDoc(to, to + 1) === "(";
  const insert = open ? c.label : c.label + "()";
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + c.label.length + 1 },
    userEvent: "input.complete",
  });
}

/// The engine's built-in functions while a bare name is typed (not after
/// `qualifier.`, never in strings, comments or quoted names). Written in
/// the case of what is typed: `IFN` gives `IFNULL()`.
export function functionSource(syntax: () => SqlSyntax) {
  return (context: CompletionContext): CompletionResult | null => {
    const typed = context.matchBefore(/[A-Za-z_][\w$]*/);
    if (!typed && !context.explicit) return null;
    const from = typed?.from ?? context.pos;
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    if (/String|Comment|QuotedIdentifier/.test(node.name)) return null;
    if (/\.\s*$/.test(context.state.sliceDoc(Math.max(0, from - 30), from))) return null;
    const upper = !!typed && /[A-Z]/.test(typed.text) && typed.text === typed.text.toUpperCase();
    return {
      from,
      options: ownNames(syntax()).map((name) => ({
        label: upper ? name.toUpperCase() : name,
        type: "function",
        apply: applyCall,
      })),
      validFor: /^[\w$]*$/,
    };
  };
}
