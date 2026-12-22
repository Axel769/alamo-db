// Generated from app/src-tauri/src/settings.rs by `cargo xtask gen-settings`:
// do not edit. Every setting is declared once, there (§16).

/// The settings as `settings_get` returns them.
export type Settings = {
  appearance: {
    language: "it" | "en";
    theme: "system" | "light" | "dark";
    ui_font_size: number;
    editor_font: string;
    editor_font_size: number;
    grid_font: string;
    grid_font_size: number;
    grid_density: "dense" | "compact" | "comfortable";
    high_contrast_grid: boolean;
    highlight_equal_values: boolean;
  };
  editor: {
    autocomplete: boolean;
    autocomplete_delay_ms: number;
    table_alias: boolean;
    uppercase_keywords: boolean;
    tab_size: number;
    line_wrap: boolean;
    run_shortcut: "current" | "selection" | "all";
    confirm_unfiltered_writes: boolean;
    unknown_names: boolean;
    query_parameters: "off" | "named" | "all";
    history_size: number;
  };
  execution: {
    sql_pause_rows: number;
    table_page_rows: number;
    memory_budget_mb: number;
    manual_commit_default: boolean;
    idle_rollback_minutes: number;
    confirm_ddl_on_production: boolean;
    on_error: "ask" | "stop" | "continue";
    query_timeout_s: number;
  };
  data: {
    null_text: string;
    date_format: "iso" | "locale";
    timestamp_timezone: "utc" | "local";
    thousands_separator: boolean;
    max_cell_chars: number;
    binary_display: "hex" | "base64";
  };
  copy: {
    separator: "tab" | "comma" | "semicolon";
    headers: boolean;
    quote: "needed" | "always";
  };
  export: {
    format: "csv" | "tsv" | "json" | "insert";
    csv_delimiter: "comma" | "semicolon";
    csv_bom: boolean;
    line_ending: "lf" | "crlf";
    insert_batch: number;
  };
  connections: {
    connect_timeout_s: number;
    tcp_keepalive_s: number;
    ssh_keepalive_s: number;
    auto_reconnect: boolean;
    password_policy: "keychain" | "ask";
  };
  updates: {
    check_at_startup: boolean;
    skipped_version: string;
  };
  shortcuts: {
    preset: "alamo" | "dbeaver" | "datagrip";
    overrides: Record<string, string>;
  };
};

/// The same values by `category.field` key.
export type SettingValues = {
  "appearance.language": "it" | "en";
  "appearance.theme": "system" | "light" | "dark";
  "appearance.ui_font_size": number;
  "appearance.editor_font": string;
  "appearance.editor_font_size": number;
  "appearance.grid_font": string;
  "appearance.grid_font_size": number;
  "appearance.grid_density": "dense" | "compact" | "comfortable";
  "appearance.high_contrast_grid": boolean;
  "appearance.highlight_equal_values": boolean;
  "editor.autocomplete": boolean;
  "editor.autocomplete_delay_ms": number;
  "editor.table_alias": boolean;
  "editor.uppercase_keywords": boolean;
  "editor.tab_size": number;
  "editor.line_wrap": boolean;
  "editor.run_shortcut": "current" | "selection" | "all";
  "editor.confirm_unfiltered_writes": boolean;
  "editor.unknown_names": boolean;
  "editor.query_parameters": "off" | "named" | "all";
  "editor.history_size": number;
  "execution.sql_pause_rows": number;
  "execution.table_page_rows": number;
  "execution.memory_budget_mb": number;
  "execution.manual_commit_default": boolean;
  "execution.idle_rollback_minutes": number;
  "execution.confirm_ddl_on_production": boolean;
  "execution.on_error": "ask" | "stop" | "continue";
  "execution.query_timeout_s": number;
  "data.null_text": string;
  "data.date_format": "iso" | "locale";
  "data.timestamp_timezone": "utc" | "local";
  "data.thousands_separator": boolean;
  "data.max_cell_chars": number;
  "data.binary_display": "hex" | "base64";
  "copy.separator": "tab" | "comma" | "semicolon";
  "copy.headers": boolean;
  "copy.quote": "needed" | "always";
  "export.format": "csv" | "tsv" | "json" | "insert";
  "export.csv_delimiter": "comma" | "semicolon";
  "export.csv_bom": boolean;
  "export.line_ending": "lf" | "crlf";
  "export.insert_batch": number;
  "connections.connect_timeout_s": number;
  "connections.tcp_keepalive_s": number;
  "connections.ssh_keepalive_s": number;
  "connections.auto_reconnect": boolean;
  "connections.password_policy": "keychain" | "ask";
  "updates.check_at_startup": boolean;
  "updates.skipped_version": string;
  "shortcuts.preset": "alamo" | "dbeaver" | "datagrip";
  "shortcuts.overrides": Record<string, string>;
};

export type SettingKey = keyof SettingValues;

export type SettingKind =
  | { kind: "enum"; values: readonly string[]; labels: readonly string[] }
  | { kind: "str" }
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number }
  | { kind: "map" };

export type SettingDef = { key: SettingKey; category: string; kind: SettingKind; label: string; help: string };

/// The categories, in declaration order, with the English label (i18n
/// key) and whether a connection profile may override them (§16).
export const SETTING_CATEGORIES: readonly { id: string; label: string; overridable: boolean }[] = [
  { id: "appearance", label: "Appearance", overridable: false },
  { id: "editor", label: "Editor", overridable: false },
  { id: "execution", label: "Execution", overridable: true },
  { id: "data", label: "Data", overridable: false },
  { id: "copy", label: "Copy", overridable: false },
  { id: "export", label: "Export", overridable: false },
  { id: "connections", label: "Connections", overridable: false },
  { id: "updates", label: "Updates", overridable: false },
  { id: "shortcuts", label: "Shortcuts", overridable: false },
];

/// Every setting, in declaration order: what the window renders.
export const SETTING_DEFS: readonly SettingDef[] = [
  { key: "appearance.language", category: "appearance", kind: { kind: "enum", values: ["it", "en"], labels: ["Italiano", "English"] }, label: "Language", help: "" },
  { key: "appearance.theme", category: "appearance", kind: { kind: "enum", values: ["system", "light", "dark"], labels: ["Same as system", "Light", "Dark"] }, label: "Theme", help: "" },
  { key: "appearance.ui_font_size", category: "appearance", kind: { kind: "int", min: 11, max: 16 }, label: "Interface text size (px)", help: "Tabs, tree, menus and dialogs. The editor and the grid have their own size." },
  { key: "appearance.editor_font", category: "appearance", kind: { kind: "str" }, label: "Editor font", help: "" },
  { key: "appearance.editor_font_size", category: "appearance", kind: { kind: "int", min: 9, max: 32 }, label: "Editor text size (px)", help: "" },
  { key: "appearance.grid_font", category: "appearance", kind: { kind: "str" }, label: "Grid font", help: "" },
  { key: "appearance.grid_font_size", category: "appearance", kind: { kind: "int", min: 9, max: 24 }, label: "Grid text size (px)", help: "" },
  { key: "appearance.grid_density", category: "appearance", kind: { kind: "enum", values: ["dense", "compact", "comfortable"], labels: ["Dense (22 px rows)", "Compact (26 px rows)", "Comfortable (30 px rows)"] }, label: "Grid density", help: "" },
  { key: "appearance.high_contrast_grid", category: "appearance", kind: { kind: "bool" }, label: "High-contrast grid lines", help: "" },
  { key: "appearance.highlight_equal_values", category: "appearance", kind: { kind: "bool" }, label: "Highlight equal values in the column", help: "Clicking a cell tints the other cells of its column with the same value." },
  { key: "editor.autocomplete", category: "editor", kind: { kind: "bool" }, label: "Autocomplete while typing", help: "" },
  { key: "editor.autocomplete_delay_ms", category: "editor", kind: { kind: "int", min: 0, max: 2000 }, label: "Autocomplete delay (ms)", help: "" },
  { key: "editor.table_alias", category: "editor", kind: { kind: "bool" }, label: "Suggest an alias for tables", help: "After FROM and JOIN, picking a table adds the initials of its name, without the prefix most tables of the database share (gt_services → s)." },
  { key: "editor.uppercase_keywords", category: "editor", kind: { kind: "bool" }, label: "Uppercase keywords as you type", help: "When a space or a bracket closes a keyword; never inside strings, comments or quoted names." },
  { key: "editor.tab_size", category: "editor", kind: { kind: "int", min: 2, max: 8 }, label: "Indent width (spaces)", help: "" },
  { key: "editor.line_wrap", category: "editor", kind: { kind: "bool" }, label: "Wrap long lines", help: "" },
  { key: "editor.run_shortcut", category: "editor", kind: { kind: "enum", values: ["current", "selection", "all"], labels: ["Statement at the cursor, or the selection", "Selection, otherwise the whole script", "The whole script"] }, label: "Run executes", help: "\"Run the whole script\" has its own shortcut and always runs everything." },
  { key: "editor.confirm_unfiltered_writes", category: "editor", kind: { kind: "bool" }, label: "Confirm UPDATE and DELETE without WHERE", help: "On production profiles the confirmation is always asked, whatever this setting." },
  { key: "editor.unknown_names", category: "editor", kind: { kind: "bool" }, label: "Underline unknown tables and columns", help: "Names the schema cache does not know, as table.column or after FROM, JOIN, UPDATE and INSERT INTO. Only what is already loaded is read: no query is added, and a database whose list is incomplete is never judged." },
  { key: "editor.query_parameters", category: "editor", kind: { kind: "enum", values: ["off", "named", "all"], labels: ["Off", ":name and ${name}", ":name, ${name} and ?"] }, label: "Query parameters", help: "Before running, a dialog asks the value of each parameter and puts it in the text. Never inside strings or comments, never the :: of PostgreSQL. ? is off by default: on PostgreSQL it is also a JSON operator." },
  { key: "editor.history_size", category: "editor", kind: { kind: "int", min: 50, max: 2000 }, label: "Query history entries", help: "" },
  { key: "execution.sql_pause_rows", category: "execution", kind: { kind: "int", min: 50, max: 100000 }, label: "Rows fetched before the SQL tab pauses", help: "Scrolling to the bottom brings another page; \"Load all\" removes the pause. In a script only the last statement pauses: the ones before it load in full. The SQL is never rewritten." },
  { key: "execution.table_page_rows", category: "execution", kind: { kind: "int", min: 100, max: 10000 }, label: "Rows per page of a table tab", help: "" },
  { key: "execution.memory_budget_mb", category: "execution", kind: { kind: "int", min: 64, max: 8192 }, label: "Memory per result set (MB)", help: "The fetch pauses when a result set reaches this size; the rows already loaded stay." },
  { key: "execution.manual_commit_default", category: "execution", kind: { kind: "bool" }, label: "Manual commit on new connections", help: "Production profiles always use manual commit." },
  { key: "execution.idle_rollback_minutes", category: "execution", kind: { kind: "int", min: 1, max: 120 }, label: "Roll back a transaction idle for (minutes)", help: "An open transaction without statements for this long is rolled back, on every profile." },
  { key: "execution.confirm_ddl_on_production", category: "execution", kind: { kind: "bool" }, label: "Confirm schema changes (DDL) on production", help: "Irreversible operations are always confirmed; this adds the DDL that a Rollback could undo." },
  { key: "execution.on_error", category: "execution", kind: { kind: "enum", values: ["ask", "stop", "continue"], labels: ["Ask what to do", "Stop the script", "Go on with the next statement"] }, label: "When a statement of a script fails", help: "Ask: the script waits with Stop, Skip, Skip all and Retry. On PostgreSQL inside a transaction each statement gets a savepoint, so a failed one is undone and the transaction stays usable." },
  { key: "execution.query_timeout_s", category: "execution", kind: { kind: "int", min: 0, max: 86400 }, label: "Query timeout (seconds, 0 = none)", help: "The server stops a statement past this time. On MySQL it bounds only SELECT; on PostgreSQL and MariaDB, every statement. Applies from the next query." },
  { key: "data.null_text", category: "data", kind: { kind: "str" }, label: "Text shown for NULL", help: "Grid and panels only: a NULL copies and exports as nothing. Empty = NULL." },
  { key: "data.date_format", category: "data", kind: { kind: "enum", values: ["iso", "locale"], labels: ["ISO (2024-03-05 10:00:00)", "Of the language (05/03/2024 10:00:00)"] }, label: "Date and time format", help: "" },
  { key: "data.timestamp_timezone", category: "data", kind: { kind: "enum", values: ["utc", "local"], labels: ["UTC, as stored", "This computer's"] }, label: "Time zone of timestamps with time zone", help: "They are stored in UTC. Timestamps without time zone are shown as stored." },
  { key: "data.thousands_separator", category: "data", kind: { kind: "bool" }, label: "Thousands separator in numbers", help: "Grouped as the language does (1.234.567,89 in Italian); copy and export keep the plain number." },
  { key: "data.max_cell_chars", category: "data", kind: { kind: "int", min: 100, max: 4096 }, label: "Characters shown per cell", help: "Longer values open in the cell panel. The grid receives at most 4 KB per cell." },
  { key: "data.binary_display", category: "data", kind: { kind: "enum", values: ["hex", "base64"], labels: ["Hexadecimal (\\x0aff)", "Base64"] }, label: "Binary values", help: "Copy and export keep the database form (\\x hexadecimal)." },
  { key: "copy.separator", category: "copy", kind: { kind: "enum", values: ["tab", "comma", "semicolon"], labels: ["Tab", "Comma", "Semicolon"] }, label: "Separator between copied cells", help: "Paste into the grid always reads tabs, as spreadsheets write them." },
  { key: "copy.headers", category: "copy", kind: { kind: "bool" }, label: "Column names on the first line", help: "When more than one cell is copied, also with \"Copy selection as\"." },
  { key: "copy.quote", category: "copy", kind: { kind: "enum", values: ["needed", "always"], labels: ["Only when needed", "Always"] }, label: "Quotes around values", help: "\"Only when needed\": a value with the separator, quotes or a newline." },
  { key: "export.format", category: "export", kind: { kind: "enum", values: ["csv", "tsv", "json", "insert"], labels: ["CSV", "TSV", "JSON", "INSERT"] }, label: "Format proposed by the export dialog", help: "" },
  { key: "export.csv_delimiter", category: "export", kind: { kind: "enum", values: ["comma", "semicolon"], labels: ["Comma", "Semicolon"] }, label: "CSV delimiter", help: "Excel in Italian and other European locales opens semicolon-separated files directly." },
  { key: "export.csv_bom", category: "export", kind: { kind: "bool" }, label: "UTF-8 byte order mark in CSV and TSV", help: "Lets Excel on Windows read accented text; other tools may show it as a stray character." },
  { key: "export.line_ending", category: "export", kind: { kind: "enum", values: ["lf", "crlf"], labels: ["LF (Unix, macOS)", "CRLF (Windows)"] }, label: "Line ending", help: "" },
  { key: "export.insert_batch", category: "export", kind: { kind: "int", min: 1, max: 10000 }, label: "Rows per INSERT statement", help: "" },
  { key: "connections.connect_timeout_s", category: "connections", kind: { kind: "int", min: 3, max: 120 }, label: "Connection timeout (seconds)", help: "Database server and SSH bastion. Applies to the next connections." },
  { key: "connections.tcp_keepalive_s", category: "connections", kind: { kind: "int", min: 5, max: 600 }, label: "TCP keep-alive after idle (seconds)", help: "Keeps NATs and firewalls from dropping an idle connection. Applies to the next connections." },
  { key: "connections.ssh_keepalive_s", category: "connections", kind: { kind: "int", min: 5, max: 600 }, label: "SSH keep-alive (seconds)", help: "Applies to the next tunnels." },
  { key: "connections.auto_reconnect", category: "connections", kind: { kind: "bool" }, label: "Reconnect automatically", help: "Off: a lost connection is reported and Reconnect is up to you." },
  { key: "connections.password_policy", category: "connections", kind: { kind: "enum", values: ["keychain", "ask"], labels: ["Save in the keychain when asked", "Always ask, never save"] }, label: "Passwords", help: "\"Always ask\": the save box disappears and passwords already saved are removed at the next connection." },
  { key: "updates.check_at_startup", category: "updates", kind: { kind: "bool" }, label: "Check for updates at startup", help: "Once, when the app opens; \"Check now\" here at any time." },
  { key: "updates.skipped_version", category: "updates", kind: { kind: "str" }, label: "Skipped version", help: "" },
  { key: "shortcuts.preset", category: "shortcuts", kind: { kind: "enum", values: ["alamo", "dbeaver", "datagrip"], labels: ["Alamo", "DBeaver", "DataGrip"] }, label: "Preset", help: "DBeaver and DataGrip change only the actions Alamo has; the rest keep Alamo's keys." },
  { key: "shortcuts.overrides", category: "shortcuts", kind: { kind: "map" }, label: "Custom shortcuts", help: "The shortcuts changed below, over the preset." },
];

/// The defaults of this build.
export const DEFAULTS: Settings = {
  "appearance": {
    "editor_font": "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    "editor_font_size": 13,
    "grid_density": "dense",
    "grid_font": "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    "grid_font_size": 12,
    "high_contrast_grid": false,
    "highlight_equal_values": true,
    "language": "it",
    "theme": "system",
    "ui_font_size": 12
  },
  "connections": {
    "auto_reconnect": true,
    "connect_timeout_s": 15,
    "password_policy": "keychain",
    "ssh_keepalive_s": 30,
    "tcp_keepalive_s": 30
  },
  "copy": {
    "headers": false,
    "quote": "needed",
    "separator": "tab"
  },
  "data": {
    "binary_display": "hex",
    "date_format": "iso",
    "max_cell_chars": 500,
    "null_text": "NULL",
    "thousands_separator": false,
    "timestamp_timezone": "utc"
  },
  "editor": {
    "autocomplete": true,
    "autocomplete_delay_ms": 100,
    "confirm_unfiltered_writes": true,
    "history_size": 200,
    "line_wrap": false,
    "query_parameters": "named",
    "run_shortcut": "current",
    "tab_size": 2,
    "table_alias": true,
    "unknown_names": true,
    "uppercase_keywords": false
  },
  "execution": {
    "confirm_ddl_on_production": false,
    "idle_rollback_minutes": 15,
    "manual_commit_default": false,
    "memory_budget_mb": 384,
    "on_error": "ask",
    "query_timeout_s": 0,
    "sql_pause_rows": 200,
    "table_page_rows": 500
  },
  "export": {
    "csv_bom": false,
    "csv_delimiter": "comma",
    "format": "csv",
    "insert_batch": 500,
    "line_ending": "lf"
  },
  "shortcuts": {
    "overrides": {},
    "preset": "alamo"
  },
  "updates": {
    "check_at_startup": true,
    "skipped_version": ""
  }
};
