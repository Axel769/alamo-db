// SQL syntax of an engine for the UI's editors (`EngineOut.sql_syntax`):
// CodeMirror dialect (highlighting, keywords), identifier quoting and the
// schema unqualified names resolve in. A syntax not listed here gets
// standard SQL, with every name that is not plain lowercase quoted.
import { MySQL, PostgreSQL, SQLDialect, StandardSQL } from "@codemirror/lang-sql";
import { engineOf } from "./engines";
import { MYSQL_FUNCTIONS, POSTGRES_FUNCTIONS } from "./sqlFunctions";

export type SqlSyntax = {
  lang: SQLDialect;
  quote: string;
  /// Names the server reads as written without quotes.
  bare: RegExp;
  /// Schema of unqualified names; null = the current database.
  defaultSchema: string | null;
  /// Language of the SQL formatter (`sql-formatter`).
  formatter: "postgresql" | "mysql" | "sql";
  /// Where the server looks for an unqualified table: only in the current
  /// database (MySQL), or along a search path that may hold any schema.
  bareTables: "current" | "path";
  /// Tables the server finds without them being in the catalog the app
  /// reads (system catalogs, `DUAL`): never "unknown".
  builtinTables: RegExp | null;
  /// Columns every table has without declaring them.
  systemColumns: RegExp | null;
  /// Built-in functions, lowercase: suggested, and colored as calls even
  /// where the parser reads them as keywords (sqlFunctions.ts).
  functions: ReadonlySet<string>;
};

const SYNTAXES: Record<string, SqlSyntax> = {
  // PG folds bare names to lowercase; MySQL keeps them as written.
  // PG: pg_catalog is always on the search path and every relation in it
  // starts with pg_.
  postgres: {
    lang: PostgreSQL,
    quote: '"',
    bare: /^[a-z_][a-z0-9_$]*$/,
    defaultSchema: "public",
    formatter: "postgresql",
    bareTables: "path",
    builtinTables: /^pg_/i,
    systemColumns: /^(?:ctid|xmin|xmax|cmin|cmax|tableoid|oid)$/i,
    functions: POSTGRES_FUNCTIONS,
  },
  mysql: {
    lang: MySQL,
    quote: "`",
    bare: /^[A-Za-z_][A-Za-z0-9_$]*$/,
    defaultSchema: null,
    formatter: "mysql",
    bareTables: "current",
    builtinTables: /^dual$/i,
    systemColumns: /^_rowid$/i,
    functions: MYSQL_FUNCTIONS,
  },
};

const STANDARD: SqlSyntax = {
  lang: StandardSQL,
  quote: '"',
  bare: /^[a-z_][a-z0-9_$]*$/,
  defaultSchema: null,
  formatter: "sql",
  bareTables: "path",
  builtinTables: null,
  systemColumns: null,
  functions: new Set(),
};

/// The syntax of a profile's engine.
export const sqlSyntax = (dialect: string): SqlSyntax => SYNTAXES[engineOf(dialect)?.sql_syntax ?? ""] ?? STANDARD;

/// Name to write in the SQL: bare if the server reads it the same, otherwise
/// between the syntax's quotes.
export function quoteIfNeeded(name: string, s: SqlSyntax): string {
  return s.bare.test(name) ? name : s.quote + name.replaceAll(s.quote, s.quote + s.quote) + s.quote;
}
