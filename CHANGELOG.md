# What's new

One section per version, the most recent at the top. Every version has its
`v<version>` tag on this repo, on the commit the build was made from.

The text of the section goes, as is, into the app's update window (plain
text, line breaks preserved): short lines, words for the people who use the
app, no Markdown beyond the dashes.

Before launching "Release (alpha)": bump `version` in
`app/src-tauri/tauri.conf.json` and rename "Unreleased" to
`[<version>] - <date>`. Without the version's section the workflow stops.

## Unreleased

- Server sessions: a new tab lists who is connected to the server: user, address, database, state, for how long, the transaction left open and the query, ready to copy, as long as the server gives it. It opens from "Sessions" in the connection page, from the right-click menu of the connection's name in the tab bar and from the command palette. Those at work come first, the ones opened by Alamo are marked, and the list can be filtered and refreshed by itself every few seconds. If your user is not allowed to see everybody's sessions, the tab says which permission is missing.
- From the server sessions you can stop a query or close a connection, also of another user if the server allows it (on Amazon RDS too, through its own procedures). A confirmation shows whose it is and what it runs; if meanwhile the session went on to something else, nothing is stopped and Alamo says so. With a read-only profile the sessions can only be watched.
- Server sessions, "Locks": who waits for whom, with the session that holds up the others on top and the table they wait for. On MariaDB the server names who holds a row, not always who holds a table: the tab says when it does not know.
- Schema tree: procedures, functions and (MySQL, MariaDB) events of a database are listed above its tables, in folded groups with their number; a database without any shows no group. On PostgreSQL functions with the same name are told apart by their arguments. The tree filter finds them too, in every database (PostgreSQL: in the open ones).
- Table tab: the Structure view lists the triggers of the table: when they run, on which changes, if they are disabled and, on PostgreSQL, the function they call.
- Procedures, functions, events and triggers: a click opens their code in a tab, coloured and ready to copy (a trigger from the Structure view of its table). If the server does not show it to your user, the tab says which permission is missing.
- Procedures, functions, events and triggers can be changed in that tab: Save (⌘S, Ctrl+S on Windows and Linux) shows the SQL first, then runs it. If the new code has an error, the one in use stays as it was; if someone else changed it in the meantime, nothing is written and the app says so.
- New procedures, functions and events from the right-click menu of a database (or schema), new triggers from the Structure view: a script to complete opens in an SQL tab. "Drop…" is in the menu of each one, and asks for its name.
- PostgreSQL: a function saved with other arguments keeps its owner, permissions and comment.
- Procedures and functions can be run from their tab or from the tree menu ("Run…"): the app asks for the values, writes the call in an SQL tab and shows what the parameters give back. One without parameters is written and waits for your Run.
- Table tab: changes to the structure not saved yet are no longer lost when you click another table in the tree.
- Disconnect closes the tabs of the connection too, instead of leaving them in the bar, disconnected. Pinned tabs and queries not saved in a file stay, and other unsaved work is asked about first. A connection that drops, or Reconnect, closes no tab.
- After a connection is closed, or the last tab of one, "+" opens the new query on the connection of the tab in front, not on another one.
- Query parameters: the window that asks for the values is laid out properly again; names and values were cut off at its edge.
- SQL tabs: closing another tab right after typing no longer takes back the last characters typed in the tab in front.
- MySQL, MariaDB: when a procedure returns more than one result, a note says how many there were; as before, the first is the one shown.

## [0.1.0-alpha.25] - 2026-12-23

- Tab bar: the right-click menu of a tab has a new order and new entries. "Close others", "Close to the left", "Close to the right" and "Close all" now act on the whole bar, on the tabs of every connection; pinned tabs and those running a query stay open. To close the tabs of one connection or one database only, right-click its name in the bar. A table tab can copy the table's name and add it to the favorites; a query tab can open a new query on the same database and, with a file, copy the file's path.
- Tab bar: ⌘1 to ⌘8 (Ctrl+1 to Ctrl+8 on Windows and Linux) go to the tab at that place, counted from the left across the connections; ⌘9 goes to the last one. The tooltip of a tab shows its shortcut, and all of them can be changed in Settings, Shortcuts.
- Tab bar: the name of a database has a × that closes all its tabs. Pinned tabs and those running a query stay open, and unsaved work is asked about first, as from the right-click menu.
- Tab bar: the connection's name always shows the list of its databases, and the name of a database shows its tables; the one you are looking at is highlighted. A database opened from the list gets its own name in the bar even before you open a table, and stays there until you close it with its × or with a closing entry of the menus. The connection's name at the top right, its dot on the left bar and the command palette also open the list.
- Tab bar: the tab, database or connection you are on is filled with the connection's colour (red for a production connection), and it is the only one; the coloured line on top of every tab is gone and the other names are dimmed.
- Tab bar: tabs, databases and connections take less room, so more of them fit before the bar scrolls, and the bar is lower. The × is always visible on the one you are on, and on the others when the pointer is over them.
- Grid: columns with short values and a short name are narrower: they no longer keep room for the sort arrow, which makes its own when you sort by that column.
- Interface: the text of tabs, tree, menus and dialogs is one pixel smaller, and its size can be chosen in Settings, Appearance ("Interface text size", 11 to 16).
- More data on screen: the grid has rows of 22 pixels instead of 26 with 12 pixel text, the SQL editor uses 13 pixel text, and the tab bar, the status bar and the rows of the schema tree are lower. The connection's name in the tab bar is on one line; the engine is in its tooltip. If you never changed these settings the new sizes apply by themselves; for the previous ones, in Settings, Appearance: interface 13, editor 14, grid 13, density "Compact (26 px rows)".
- Grid: ⌘C (Ctrl+C) copies long values whole. Before, a value over 4 KB (a long JSON, for example) was copied cut, without a word, and rows not yet shown on screen could be copied empty. If a copy fails, the grid now says why.
- Grid: ⌘+click (Ctrl+click on Windows and Linux) on a selected cell takes it out of the selection however you made it: by dragging over the cells, from the row numbers or from the column headers. ⌘+drag from a selected cell takes out a whole block. Before, it worked only on columns selected from the header, and moving the mouse a little during the click lost the selection.
- Queries: the status bar says when the query on screen ran, to the second, next to how long it took, for SQL tabs and table tabs; the date is added if it was not today. The Script results table has a "Run at" column with the time each statement started, also in what its Copy button copies. The time is that of your computer.
- SQL tab: F5 (or ⌘R, Ctrl+R on Windows and Linux) refreshes the result on screen. It runs again only the query that result came from, even if the cursor is elsewhere, and leaves the other results of the script alone; the old rows stay until the new ones arrive. Only queries that read data are repeated: for the others use Run. The shortcut can be changed in Settings, Shortcuts.
- Windows: F5 and Ctrl+R no longer reload the whole window, closing the connections, when the connection page or a dialog is in front.
- Grid: changing tab from the keyboard with the pointer over the grid no longer stops the interface with an error when the new result has fewer columns.

## [0.1.0-alpha.24] - 2026-12-17

- Tab bar: after closing a tab with its × (or the middle click) the tabs keep their width while the mouse stays on the bar, so the next tab's × lands under the pointer and you can close several in a row. Before, the other tabs grew at once and the × moved away.
- Tab bar: the right-click menu of a tab starts with the closing entries, and "Close others", "Close to the right" and "Close to the left" act only on the tabs of that tab's connection, named at the top of the menu; "Close all tabs, of every connection" is a separate entry. Before, they closed the tabs of every connection. The menu of a connection's name closes its own tabs, those of the other connections, or those of the connections to its right or to its left; before, its "Close others" and "Close tabs to the right" closed its own tabs too. The menu of a database's name in the bar also closes the tabs of the other databases, those to the right or those to the left, inside the connection.
- SQL editor: the Script results table has a Copy button: every statement with its outcome and time, ready to paste into a spreadsheet or a message.

## [0.1.0-alpha.23] - 2026-12-09

- Table tab: the Structure view shows the indexes and the foreign keys (with their ON DELETE and ON UPDATE rules) under the columns, and for each column whether it is auto increment, its comment and, on MySQL and MariaDB, its collation, plus the table's engine, collation and comment. Generated columns show their expression.
- Table tab: the Structure view is editable. Columns (name, type, not null, default, auto increment, comment, collation, order where the engine allows it), the primary key, indexes, foreign keys and the table's name, comment, engine and collation change in place; the SQL to run is shown live beside the editor, and Save (⌘S) shows it again, with a count of what changes, before running it. Changed, new and dropped columns are marked in place (a dropped one stays struck through until Save, with Restore), each changed column can be put back as it was, columns move by dragging ⋮⋮ or with the arrow keys, and the Structure sub-tab shows how many changes wait. On PostgreSQL the change runs in one transaction; on MySQL and MariaDB, where DDL cannot be rolled back, the outcome says which statements were applied.
- Connection page: New table inside a database or schema, New database (New schema on PostgreSQL) on the list.
- Schema tree: right click for New table, Rename, Empty and Drop on tables, New/Drop schema on PostgreSQL and New/Drop database. Each shows its SQL before running it; emptying or dropping says how many rows the table has and how many foreign keys point to it, and asks to type the name first, with CASCADE offered on PostgreSQL. New in the tree's header creates a table where you are working, or a database. The SQL of any change can be copied or opened in an SQL tab instead of running it.
- SQL editor: on servers with many databases the suggestions now list every database, also those past the first tens of thousands of columns, which were missing before (typing `g_transport_m` offered only look-alike names). The tables of such a database are read when you write its name followed by a dot, and show in the suggestions as soon as they arrive.
- Connection page: the filter of the database list next to the name of the open database shows what you type again; on macOS the header of the tables list covered it.
- Table tab: Enter in the WHERE bar or in a filter moves the keyboard to the grid, on the first cell, once the filtered rows arrive: the arrows move through the rows instead of the cursor in the text. If you click elsewhere while it loads, the focus stays where you put it.
- Tab bar: an SQL tab that switches database moves next to the other tabs of that database, or to the end of its connection if that database has none. Before, it stayed where it was and the database it left showed twice.
- Tab bar: a connection opened again after it was closed, with no tabs left, goes to the end of the bar like any connection you open. Before, it went back to the place it had earlier, in front of connections opened after it.
- SQL editor: function calls (`IFNULL(…)`, `DATE_FORMAT(…)`, your own functions) have their own color, in the editor and in the read-only previews. Before, most of them looked like column names.
- SQL editor: the suggestions list the built-in functions of MySQL, MariaDB and PostgreSQL (IFNULL, DATE_FORMAT, JSON_EXTRACT, STRING_AGG and the others). Choosing one writes it with its brackets and puts the cursor inside them; typed in upper case, it is written in upper case.
- SQL editor: after `alias.` (or `table.`) the suggestions list only the columns of that table. Before, keywords such as LATERAL and COLLATE came first as soon as you typed a few letters, above the columns.
- SQL editor: suggestions are ordered by how the name matches what you typed: names that start with it first, then names with a word that starts with it (`lat` finds `destination_lat` before `template`), then names that only contain it. Word initials work too: `dl` finds `destination_lat`.
- SQL editor: choosing a table after FROM or JOIN adds an alias made of the initials of its name, leaving out the prefix most tables of the database share: `gt_services` becomes `gt_services s`, `gt_order_items` becomes `gt_order_items oi`. An alias already used in the query gets a number (`s2`). It can be turned off in Settings, Editor.
- SQL editor: after `alias.` followed by an opening backtick (or double quote) not closed yet, the suggestions list the columns of that table, quoted. Before, the open quote hid the rest of the query and nothing was suggested. `FROM a x, b y` now reads both tables with their aliases.

## [0.1.0-alpha.22] - 2026-12-03

- SQL tab: "Pin result" (at the right of the Results bar) keeps the result on screen when you run the tab again, so you can compare it with the next one. The kept result gets a tab with a pin at the start of the results strip, says when it ran and is read-only; the × on its tab (or "Unpin result") lets it go and frees its memory. Kept results stay until you unpin them or close the tab.
- SQL editor: tables and columns that do not exist get a wavy underline, with a tooltip saying which: a table after FROM, JOIN, UPDATE or INSERT INTO, a column written as table.column or alias.column, and the columns listed in an INSERT. The editor uses only the list of tables and columns it already has for its suggestions, so nothing extra is asked of the server, and a database whose list is incomplete (very large servers) is left alone rather than marked wrong. Tables created or altered in the same text are never marked, and after running a CREATE, ALTER or DROP the list is read again. Settings → Editor → "Underline unknown tables and columns" turns it off.
- SQL editor: ⌘-click (Ctrl-click on Windows and Linux) on a table name opens its table tab; holding the key underlines the names that are tables. Written as `schema.table` or alone, in which case the current database (on PostgreSQL the public schema) comes first. Only the tables the editor already knows for its suggestions are links, so nothing extra is asked of the server.
- SQL editor: a ▶ in the margin next to the first line of every statement runs that statement with one click, whatever is selected; the one of the statement under the cursor is highlighted. It shows on tabs with a connection, where the editor knows where each statement starts and ends.
- SQL editor: "Explain plan" (⇧⌘E, Ctrl+Shift+E on Windows and Linux; also in the menu next to Run and in the command palette) shows how the server would run the statement at the cursor, without running it, as a tree: every step with its estimated rows and cost, and a bar with the part of the whole it takes by itself, so the expensive steps stand out. "Explain analyze" runs it and adds the actual rows, loops and time of every step, and marks the estimates that missed by ten times or more; it is only for reads, so nothing gets written. "Copy plan" copies the server's own text, and "Rows" shows the rows it returned. PostgreSQL, MySQL 8.0.16 and later as a tree; MariaDB and older MySQL as their table, one step per table.
- SQL editor: query parameters. A query with `:name` or `${name}` shows them in their own color as you type and asks, before it runs, the value of each one: Text (quoted for you), Number, NULL or SQL as written (for a table name or a list). The values are remembered in the tab for the next run, the Script tab shows the query with the values in it, and the history keeps it as written. Parameters are never looked for inside strings, quoted names or comments, and the `::` of PostgreSQL is not one. Settings → Editor → "Query parameters" turns them off, or adds `?`, which is off by default because on PostgreSQL it is also a JSON operator.
- SQL scripts: when a statement fails and others come after it, the script waits and asks what to do: Stop, Skip (go on with the next statement), Skip all (go on and do not ask again for this script) or Retry (run it again, after fixing the cause). Before, a script always stopped at the first error. Settings → Execution → "When a statement of a script fails" can make it always stop or always go on instead. On PostgreSQL inside a transaction (manual commit) the failed statement is undone on its own, so the transaction keeps what ran before it and the script can go on; before, one error made every statement after it fail until a rollback. The "Script" tab keeps the outcome of every statement.
- MySQL and MariaDB: scripts with DELIMITER run as in the mysql client. After `DELIMITER $$` (or `//`, or any other) a statement ends at that delimiter, so CREATE PROCEDURE, FUNCTION, TRIGGER and EVENT with a BEGIN … END body reach the server whole, and the DELIMITER lines are not sent. Before, the body was cut at every `;` inside it and the procedure could not be created from a script.
- SQL editor: "Format SQL" (⇧⌘F, Ctrl+Shift+F on Windows and Linux; ⌥⌘L with the DataGrip keys) lays out the selection, or every statement of the script, in the style of the connection's engine, with one undo. Keywords become upper case when "Uppercase keywords" is on in Settings → Editor, and the indent follows the editor's. Comments and DELIMITER lines between statements stay as they are; a statement the formatter does not understand, and MySQL procedures, functions, triggers and events with a BEGIN … END body, are left as written and a message names their line. Also in the query bar (Format SQL) and in the command palette.
- SQL files: a query tab can be opened from a .sql file (⌘O, Ctrl+O on Windows and Linux) and saved back to it (⌘S) or to a new one (Save as…, ⇧⌘S). The File menu at the right of the query bar has them, with the file's name and a dot while there are unsaved changes; the dot shows on the tab too, and its tooltip gives the full path. ⌘S saves the grid when the grid has changes to save or the focus, otherwise the file; a tab without a file asks where to save it. The file keeps its line endings (CRLF or LF) and its BOM. If another program changed the file after it was opened here, nothing is overwritten: a message offers Overwrite or Save as. Closing a tab with an unsaved file asks Save / Discard / Cancel; quitting the app does not, because the tab comes back with its unsaved changes. Files must be UTF-8 and at most 10 MB; a file already open comes to its tab instead of opening twice. The File menu and the command palette list the last 10 files opened or saved, and .sql files dragged onto the window open in new tabs. When a file tab comes back to the front, the app looks at the file: changed by another program and the tab has no unsaved changes, the tab shows the new text; with unsaved changes, or if the file was moved or deleted, a message says so and offers to reload it.
- Table tab: pasting one value (⌘V, Ctrl+V on Windows and Linux) on several selected cells, or on a column selected from its header, puts it in every one of them, as in a spreadsheet. Before, it went only into the first cell, and on a whole column nothing happened. A block of several values pasted on a column starts from its first row.
- Grid: clicking the sort arrows in a column header opens the column menu instead of sorting at once; right click opens it too. Table tab: Sort ascending, Sort descending, Clear sort and Filter, always done by the server on the whole table (the "Sort only the fetched rows" items are gone). SQL tab: Sort ascending, Sort descending and Clear sort on the rows already fetched, as before.

## [0.1.0-alpha.21] - 2026-12-02

- SQL tab: "Run and export to file…" in the menu next to Run sends the result straight to a file (CSV, TSV, JSON, INSERT) without loading it in the grid, so a very large table no longer stops at the memory limit. The status bar counts the rows written and Cancel stops it. With several statements, "Run all and export to file…" makes a new folder with one file per statement that returns rows. The file is written as name.part and takes its name only when complete: if the export is stopped or fails, the .part stays and a message says where it is.
- SQL scripts: a SELECT with more than 200 rows in the middle of a script no longer holds the statements after it. Before, it paused at the first 200 rows and the rest stayed "pending" until its grid was scrolled; now only the last statement of a script loads in pages, the ones before it load all their rows. A very large one still stops at the memory limit per result (384 MB unless changed in the settings) and asks whether to go on.
- SQL scripts, "Script" tab: every statement shows its text from the start (before, only the ones already reached), the one that is running shows the rows arrived so far, a paused one says "paused at N rows" instead of "running…", and times are whole milliseconds.
- MySQL and MariaDB: a statement without warnings no longer costs a second trip to the server. On a slow link (SSH tunnel, remote server) short statements take about half the time.
- MySQL and MariaDB on macOS and Linux: a connection always talks to its own server. Before, if a MySQL or MariaDB running on your computer used the same socket path as the remote server and accepted the same user and password, the connection could end up on the local one without saying so, also through an SSH tunnel. Windows was not affected.
- MySQL and MariaDB: a CALL whose procedure fails after returning rows shows the error on the CALL. Before, the CALL looked successful and the error came out on the next statement, which was not run. The warnings of a procedure that returns several results are shown too.
- SSH tunnel: large results arrive faster on a slow link. In our test, about 420 MB of rows over a link with 80 ms of latency took 36 seconds and now take 14 (10 without the tunnel).

## [0.1.0-alpha.20] - 2026-11-26

- Grid: ⌘+click (Ctrl+click on Windows and Linux) on a cell adds it to the selection instead of replacing it; ⌘+drag adds a block. ⌘C copies the selected cells in their rows and columns (the cells in between stay empty), and Set NULL (also ⇧Delete), Set DEFAULT, Generate UUID and a typed value apply to all of them.

- Production connections (and manual commit): a SELECT always shows the current data. Before, the first query opened a transaction and the next SELECTs kept showing the data as it was then, missing what other programs had saved. The transaction now starts at the first change (UPDATE, INSERT, DELETE, DDL) or at a SELECT … FOR UPDATE, and Commit/Rollback work as before.

## [0.1.0-alpha.19] - 2026-11-24

- Grid: ⌘A (Ctrl+A on Windows and Linux) after clicking a tab or a result selected the text of the whole window. It now selects all the cells of the grid in front and puts the focus there, ready for ⌘C. In the SQL editor and in text fields it still selects their text; after a click in an error message, a dialog or the DDL it selects that text.
- Copy buttons say "Copy failed" when the system refuses the clipboard (the reason in the tooltip), instead of doing nothing.
- Table tabs, DDL: the CREATE TABLE is colored like the SQL editor and has a Copy button next to Reload. ⌘A after a click in the DDL selects only the DDL. A very large DDL is shown without colors, so it opens at once.
- Connection page: next to the database (or schema) name there is a button to copy it. The favorite stars of databases and tables are always visible, not only on hover, and "favorites only" with nothing starred says how to mark them.
- Closing a tab goes back to where you were before it: also the connection or database page, when the tab was opened from there (before, it went to another tab).

## [0.1.0-alpha.18] - 2026-11-23

- Grid: clicking a cell tints the other cells of the same column with the same value, so repeated values stand out. It can be turned off in Settings → Appearance.
- SQL tabs: a result paused after its first rows ("scroll for more rows") opened the cell editor, but the value typed was thrown away and the cell went back to the old one. The change is now kept, and Save writes it.
- SQL tabs: deleting rows of a result paused after its first rows did nothing, without a word. The strip above the grid now says that rows are deleted only on a complete result, with Stop here: the query stops, the rows loaded stay, and Delete works.

## [0.1.0-alpha.17] - 2026-11-18

- Connections through SSH: a large MySQL or MariaDB result paused after its first rows froze every other connection going through the same SSH server, so stopping it ("still stopping on the server: try again in a moment"), the tables panel and the other tabs waited forever. Each connection now goes through its own SSH session, and a paused result holds up only itself.
- MySQL and MariaDB: stopping a paused result no longer waits forever when the server does not answer the request to stop it: the request gives up after the connect timeout (Settings → Connections), and the rows still on their way are read while it travels.
- While a query stops (Stop, Cancel, or Run on a paused result) the status bar says "stopping on the server…" with the seconds, instead of still showing it paused; "Load all" disappears. If after 10 seconds it has not stopped, Terminate connection is offered, as for Cancel. Terminating now always closes the connection, even when the server does not answer.
- Reconnect and Disconnect (connection menu, connection page, connections panel) work even while a query is running or stuck stopping: the first click says the query will be stopped, the second confirms; the rows already received stay readable. Before, both stayed disabled and a query that never stopped left no way out but quitting the app.
- Production connections: a query written with WITH (common table expressions) that only reads no longer asks to confirm a write, and no longer lights up Commit. A WITH that writes is still confirmed, and WITH … DELETE or UPDATE without WHERE now asks for confirmation every time, like a plain DELETE without WHERE.
- SELECT … INTO is no longer taken for a read. On production, SELECT … INTO a new table (PostgreSQL) asks to confirm the write, and SELECT … INTO OUTFILE or DUMPFILE (MySQL, MariaDB) is always confirmed, because the file stays on the server after a Rollback. On read-only connections both are refused. SELECT … INTO @variable is still a read.
- Production write confirmation: UPDATE or DELETE without WHERE are listed as "Without WHERE: they change every row of the table" instead of "can NOT be undone with Rollback" (a Rollback does undo them), and the MySQL note about DDL committing what was pending only appears when there is DDL. On PostgreSQL, DROP and TRUNCATE are listed as "always confirmed", since there a Rollback undoes them.
- Read-only connections: START TRANSACTION or SET with a MySQL executable comment (/*! … */) is refused, because what is inside could switch read-only off.
- Connections and SSH profiles: when the form is longer than the window, the error of "Test connection" was squashed to a thin strip with its text cut off. It now shows in full and the form scrolls to it.

## [0.1.0-alpha.16] - 2026-11-13

- Windows: typing in the filter of the tables panel could freeze the window (black, "Maximum update depth exceeded" behind it): the lists of the filtered databases kept resizing one another. They now settle at once.
- If the interface stops with an error, the window no longer goes blank (black on the dark theme): it says so, with Try again (back where you were, connections and tabs kept), Copy details for a bug report, and Reload.
- Alamo DB Pro: schema comparison for MySQL and MariaDB (panel in the left bar) is a Pro feature, with a 14-day trial from the first start of this version. The "Alamo DB Pro" panel shows how many days are left and takes the licence key; everything else stays free.
- Client certificate (mTLS): for servers that recognise you by certificate (PostgreSQL "cert", MySQL and MariaDB users REQUIRE X509), the Security tab of a profile takes the certificate and its private key (PEM, the same file if it holds both), shows whose certificate it is and until when it is valid, and asks for the key passphrase when the key is encrypted. The passphrase can be saved in the system keychain like the password. .p12/.pfx files and keys in the old OpenSSL format are not read: the message gives the openssl command that converts them. Export and import carry the two paths, never the passphrase.
- SSH profiles: the private key field has a Browse… button too, opening in the .ssh folder of your home and showing every file (SSH keys usually have no extension).
- New SQL tab with ⌘T (Ctrl+T on Windows and Linux), changeable in Settings → Shortcuts; the DBeaver preset keeps Ctrl+]. The key is shown on the + of the tab bar, in the command palette and in the "No tabs open" message.

## [0.1.0-alpha.15] - 2026-11-10

- New app icon: a poplar under an arch on green hills, in the Dock, the taskbar, the window and the connections dialog.
- New look, from the icon: the title bar, the icon strip and the status bar are the deep green of the icon, with the app icon and name at the top left; buttons, selection and focus are pine green instead of blue; panels and grid keep a faint green instead of the cool grey. The dark theme is a green-black, not an inversion of the light one. The SQL editor and the result grid stay as readable as before: the colours of numbers, dates and text did not move.
- The colour of a connection no longer tints the whole frame: it is on the pill at the top right, on the tab labels and on the avatars, where it is read. Tabs have rounded tops with a short bar in the connection colour; the connection labels and database markers stay full height, so with many tabs open nothing shows through them while the strip scrolls. While dragging a tab, the drop line is a full-height line again.
- Settings: every category has its icon in the list on the left, and the window title shows the gear.
- Grid: copying an edited cell (or a new row) copies what is on screen, the value not yet saved, instead of the database's. Pasting the copy of an edited cell onto other cells put the old value there.
- SQL tabs: the result of a SELECT on one table can be edited like a table tab when the table's primary key is in the result. Changed cells and deleted rows are written with Save (⌘S / Ctrl+S) as UPDATE and DELETE by primary key, View SQL shows the statements first, Discard drops them; after Save the grid keeps what you typed (run the query again for the server's values); the usual question on close, disconnect, re-run and quit, and the same rules on read-only and production profiles (manual commit). A line above the grid says when and why a result cannot be edited: several tables, no primary key, key not selected or renamed, computed columns. Adding rows from a SQL tab is not there yet.
- Production: the marker is now red with a warning triangle everywhere (tree, tabs, dialogs, pill), and the status bar turns red while a production connection is in front.

## [0.1.0-alpha.14] - 2026-11-06

- Tab bar: a tab with a short name ("SQL 3") is as wide as its name, with the × right after it, instead of the fixed width that left a gap between the two. Long names keep their minimum width and the "…" cut when the bar is full.
- Settings → Shortcuts: every keyboard shortcut of the app can be changed. The actions are listed by where they work (everywhere, SQL editor, table tab, grid); click the key, press the new one, and it is saved; a key used by two actions is flagged in red; "Remove" leaves an action without a key and a changed action goes back to the preset with one click. Two presets, DBeaver and DataGrip, give their keys to the actions Alamo has in common with them (run, run the whole script, commit and rollback, close tab, add or delete a row, and the others). Tooltips, menus, the Run button and the command palette show the key in force. On Windows and Linux the hints now read Ctrl+… instead of the Mac glyphs.
- Settings → Updates: the check at startup can be turned off, "Check now" asks at any time (a newer version opens the update window; a development build says the check is off instead of a false "up to date"), "Copy diagnostics" puts in the clipboard what a bug report needs (version, system, webview, engines with server version, changed settings, where settings.json is; no hosts, profiles or passwords) and "Open settings folder" shows settings.json in the file manager.
- Settings → Connections: a connection timeout (15 s by default) on the database server and on the SSH bastion, where before a server that accepted and stayed silent hung the dialog; the TCP keep-alive after idle and the SSH keep-alive (both 30 s); automatic reconnection on or off (off: a lost connection is reported with a Reconnect button); and the passwords policy ("save in the keychain when asked" or "always ask, never save", which hides the save box). They apply to the next connections.
- Development build: deleting a profile or forgetting an SSH credential now removes the entry of the test keychain service, not the real app's.
- Settings → Export: the format the export dialog proposes, the CSV delimiter (comma or semicolon), a UTF-8 byte order mark for Excel on Windows, LF or CRLF line endings and the rows per INSERT statement (was fixed at 500). The dialog starts from them and each export can still differ; the clipboard never gets the byte order mark.
- Settings → Copy: the separator ⌘C (Ctrl+C) puts between the cells (tab, comma or semicolon), the column names as first line when more than one cell is copied, and quotes around every value or only where needed. "Copy selection as" follows the header and quote choices too.
- Settings → Data: the word shown for NULL, dates and times in ISO or in the language's format, timestamps with time zone in UTC or in this computer's zone, a thousands separator in numbers, how many characters a cell shows before "…" (was fixed at 500) and binary values as hexadecimal or base64. They change what the grid draws, at once; copying, exporting and editing keep the value as the database gives it.
- Per-connection overrides of the execution settings now survive a change in the settings window: a connection with its own pause or page size kept the global value until a reconnect. The table page size, the idle-rollback message and the DDL confirmation of a connection follow its own values, and the "use the default" line of the connection dialog shows the global value in force, not the built-in one. An appearance or editor change no longer touches the open connections.
- First start, before any profile: the connections dialog introduces the app with its icon and name in place of the empty list, three pieces in a short cascade; the form on the right is usable at once.
- Tooltips are the app's own: same look on every platform, after half a second, at once on the next button of a toolbar, hidden on a click or a key; they also open on keyboard focus. The text is the one the hover showed before, now in full lines.
- Dark theme: red text and borders (errors, Delete, failed statements) are brighter and readable on the dark background.
- Settings can be opened from the connections dialog (gear in its title): at the first start, before any connection, language and theme are one click away; the settings window sits above the dialog.
- Same look for every control: one focus ring on every text field and select (settings search, settings values, connection page filter, export and import fields had none or a different one), soft borders everywhere, two shadows for the whole app (menus and windows), 12 px corners on every window, a small dip when a button is pressed, hover on the section tabs of the connection dialog and on the segmented switches, settings categories laid out like the profile list.
- Tree: a schema with thousands of tables opens in a fraction of the time (3000 tables: 0.2 s instead of 1.2 s) and filters faster, because only the rows in view are drawn; scrolling and expanding a table work as before.
- A profile name is at most 120 characters: the dialog stops there and an import cuts there.
- Tree, connections panel and tab bar: a name cut with "…" is whole in its tooltip (table, schema, column, connection); the column tooltip shows the type and a short default, not a 2 KB one; MySQL views no longer show "VIEW" as their comment; a tab title in Japanese or Chinese keeps a readable tail; names written right to left are cut on the right side.
- A long server error (a trigger's message of a few KB) no longer runs past the results pane: it scrolls inside it and leaves half of the pane to the grid. The cell panel cuts a 64-character column name with "…" (whole in the tooltip) and keeps its buttons in sight in a narrow pane. The "all tabs" list no longer widens to most of the window with long names.
- With "reduce motion" on in the system, buttons and tabs keep their short colour fade on hover and focus; only movement is dropped.
- Dialogs (connection, settings, export, update and the others) open with a short fade instead of appearing at once; closing stays instant. The command palette and the side panel do not animate. With "reduce motion" on in the system, only the fade remains.
- While a query runs, the moving thread under the query bar no longer costs the main thread anything: the rows arriving are not slowed down by it, and it moves at a constant speed.
- A connection profile can override the execution settings for itself (new "Settings" tab in the connection dialog): each one is "use the default (value)" or a value of its own. The overrides travel with the connection in export and import. On connect, an override this build cannot use (unknown or not overridable) is reported once, and the global settings stay in force.
- Settings → Execution: a query timeout (seconds, 0 = none). The server stops a statement that runs longer: on PostgreSQL and MariaDB every statement, on MySQL only SELECT. It applies from the next query and the error says the limit came from the settings.
- Settings → Execution: rows fetched before a SQL tab pauses (was fixed at 200), rows per page of a table tab (500), memory per result set (384 MB), manual commit as the default of new connections, the idle time after which an open transaction is rolled back (15 minutes), and an extra confirmation of schema changes on production. The limits reach the open connections at once, also a fetch already running.
- Settings → Editor: autocomplete on/off and its delay, keywords in upper case as you type (never inside strings, comments or quoted names), indent width, wrapping of long lines, what ⌘↵ (Ctrl+Enter) runs (statement at the cursor, selection or the whole script; the Run button says which), the confirmation of UPDATE and DELETE without WHERE on non-production profiles, and the size of the query history. All apply to the open editor at once.
- Settings → Appearance: font and text size of the SQL editor and of the grid, grid density (compact rows of 26 px, or comfortable of 30 px) and high-contrast grid lines. They apply at once to the open tabs. The default monospace is now the system one on every platform (SF Mono, Consolas, DejaVu Sans Mono).
- Settings window: categories on the left (Appearance, Updates), a search box that finds a setting by its name in Italian or English, every value that differs from the default marked with the default next to it, and "Restore defaults" per section. It opens from the gear, the command palette, "Settings…" in the macOS menu (⌘,) or Ctrl+, on Windows and Linux.
- Settings: language and theme change at once, without reloading the app. They are saved in settings.json in the app's configuration folder (with the skipped update version), no longer in the browser storage: the choices made so far are carried over at the first start.

## [0.1.0-alpha.13] - 2026-11-05

- Updates and downloads now come from github.com/Axel769/alamo-db, the public source repository. The old alamo-db-releases repository only keeps a pointer to this version, so that installations up to alpha.12 find the update.
- Table tabs on production (or with manual commit): Save works while a SQL tab of the same connection shows a query paused at its first rows ("scroll for more rows"). The paused query stops, its rows stay. Before, Save failed with "running on the main connection: wait for it to finish".
- Table tabs: ⌘S (Ctrl+S on Windows and Linux) with a cell still being edited saves that cell too, right away. Before, the cell had to be closed with Enter first, or ⌘S saved nothing.
- Tabs: the × of a tab with a short title (SQL 3, a short table name) sits at the right edge of the tab, like on the longer ones. Before, it followed the title and left an empty stretch after it.
- Security section of a connection: the TLS modes are listed in words, each with one line on what it protects and a padlock (none, "if possible", required, verified against the CA, verified with the host name — recommended), the technical name next to it. A new production profile starts from "Verify certificate and host name", and the warning on a weaker choice names it and offers the fix. The root CA has "Browse…" and, once chosen, shows the certificate's subject, issuer and validity, or why the file is wrong (missing, not a PEM certificate). "Test connection" and the connection page now show what was really negotiated: TLS version, cipher, whether the server was verified, its certificate and expiry; a datum the engine cannot give reads "not available" (MySQL and MariaDB do not expose the certificate's subject). Before, the section was a list of codes (prefer, require, verify-full), the CA a bare path, and after connecting only "verified / not verified" was known.
- SSH profiles have their own window (from the SSH tab of a connection, "Edit…" and "Manage…", or "SSH profiles…" in the command palette): the list on the left with New, Duplicate and Delete, the bastion's details on the right, how many connections use it, the host key confirmed and "Test tunnel", which logs into the bastion without opening a database. Delete asks for confirmation and says which connections go back to a direct connection. The SSH tab of a connection now only picks a profile. Before, the bastion was edited inside the connection and deleted with a two-click button, without saying what it changed elsewhere.

## [0.1.0-alpha.12] - 2026-11-02

- Grid: with a whole column selected, ⌘+click (Ctrl+click on Windows and Linux) on one of its cells takes that cell out of the selection, and the same click puts it back. Copy, typing a value and ⇧Del then skip it.
- macOS, table tabs: ⌘V on a selected cell pastes right away what was copied (⌘C from another cell or from elsewhere). Before, ⌘V on the grid did nothing.
- SQL editor: Tab inserts spaces at the cursor (with more lines selected it indents them, ⇧Tab takes the indent back). Before, Tab jumped to the result grid and moved its cell cursor.
- Connections window: ⌘F (Ctrl+F on Windows and Linux) goes to the profile filter, the up and down arrows move between profiles (also from the password field) and Enter connects the selected one. Typing in the filter selects the first match.
- Window: Alamo reopens with the size, position and maximized state it had when you quit, also across screens. The first time it opens maximized. Before, it always opened in a small window.
- Table tabs: after Save, the cell panel and the row card show the saved value of long values (JSON or text over 4 KB). Before, they went back to the value from before the save until the table was reloaded.

## [0.1.0-alpha.11] - 2026-10-29

- MySQL/MariaDB with few connections allowed: after the computer went to sleep, disconnecting and connecting again (or quitting and reopening the app) no longer leaves the old connections taking up seats on the server. Alamo remembers them and closes them at the next connection, only if they are idle and belong to the same user on the same server. Before, with 3 connections allowed, one sleep left one seat free and the next one none, for up to 8 hours.
- MySQL: running a new query while the previous one is paused ("scroll for more rows") starts right away. Before, the app first read the whole rest of the paused result: on a large table this took minutes, and ⌘↵ did nothing in the meantime.
- If ⌘↵, Commit or Rollback cannot start because the connection is busy, a message says which tab is using it, instead of nothing happening.
- Table tabs say what they are waiting for instead of a bare "loading…": the query running (with Cancel), another table tab of the same connection loading first, or the connection to the server.
- Table tabs: Reload no longer shows "another table tab is already loading" by mistake, and an error in one table tab no longer appears in the next one opened.
- Row card: in table tabs the fields can be edited, like in the grid. Double click a field (or Enter) to change it, Enter to keep it, Esc to undo; ⇧Del sets NULL. Changes are highlighted and written with Save. Long values (more lines, very long text) open in the cell panel below the grid, with the row card still open. On a foreign key only the → arrow next to the value opens the linked record: the value is edited like the others.
- Row card and new rows: "+ Row" and "Duplicate" with the row card open show the new row there, ready to fill in field by field (handy on tables with many columns). The cell panel at the bottom follows the new row too.
- Row card (the fields of the selected row, to the right of the grid): drag its left edge to make it wider, double click the edge to go back to the default width. Column names get more room as it widens.
- New app icon: a black poplar (the "álamo" of the name) rooted in a database.
- After a Rollback (or an automatic one) the open tables show the data again as it is on the server: before, a value saved from the grid and then rolled back stayed on screen.
- Manual commit on any connection: the "Auto-commit" button in the toolbar switches to "Manual commit", so changes wait for Commit or Rollback, grid edits included. Production connections are always in manual commit.
- Transaction log: the Commit button shows how many changes are waiting, and the transaction badge opens their list (each statement with its rows). On production connections Commit always shows the list first, so you see what you are confirming.
- UPDATE and DELETE without WHERE ask for confirmation on every connection, not only production ones, showing how many rows they would touch.
- Transactions left open: after 15 minutes without queries the app closes them with a ROLLBACK, on MySQL too (before, a forgotten transaction held its locks on the server for hours). In the last 2 minutes the transaction badge counts down, and a message says whether uncommitted changes were lost.
- Script with several queries: "Export all" next to the result tabs saves every result in one go, in CSV, TSV, JSON or INSERT. Either one file with a section per query (each introduced by its SQL), or a new folder with one file per query (01_select_….csv, 02_show_index_….csv), never overwriting an earlier export. INSERT puts each result into the table it comes from.

## [0.1.0-alpha.10] - 2026-10-27

- PostgreSQL: the tree lists every database of the server (connection → databases → schemas → tables). Expanding a database opens a connection to it, with the profile's credentials and SSH tunnel; its tables and new queries work on that database. Disconnecting closes them all. Favorites are kept per database.
- PostgreSQL connection page: it starts from the server's databases. Double click one to see its schemas and tables; "‹ Databases" (or Esc) goes back, the name next to it switches to another database. The database marker in the tab bar and "New query on this database" open that database.
- PostgreSQL: after a restart or a reconnection, the tabs of another database go back to it when you switch to them (one connection per database, opened only when needed). If the database cannot be opened anymore, a message says why.
- PostgreSQL: the profile's "Show only databases" / "Hide databases" filter now applies to the server's databases, as on MySQL; schemas are no longer filtered. A filter written for schemas may now hide every database: tree and page say so, change it in Profile….
- "+" right after opening a table from the tree of another connection now opens the query on that table's connection.
- Table tab: foreign-key cells show a ↗ arrow, like links. Click it to open the linked record in the same tab (⌥← brings you back), ⌘+click (Ctrl+click on Windows and Linux) to open it in a new tab. A click on the value still just selects the cell.
- SQL editor and WHERE bar: picking a suggestion adds a space after it, ready for the next word ("user" → "username "). If you then type "." "," "(" ")" ";" or another space, it takes the space's place, so you get "username," or "count(" and never a double space.
- Table tab: "+ Row" and "Duplicate" put the new row right below the selected one instead of at the bottom where it got lost in tables with many rows. After Save the row stays where you added it and the cursor stays on it. Scrolling to the next pages no longer shows it a second time.
- Table tab: click a column's name to select it, then type. The value goes to every loaded row of the column (to be written with Save); ⇧Del sets them all to NULL. The cursor stays on the row you were on.
- macOS: quotes and dashes stay as you type them. `"` no longer turns into curly quotes and `--` into a long dash in cells, SQL and filters.
- Tabs are kept together by database: inside a connection each database has one block, its queries first and then its tables, so a database's name no longer shows up twice in the bar. A new tab joins its database's block; open tabs never move. Drag a tab anywhere inside its connection's group.

## [0.1.0-alpha.9] - 2026-10-27

- Tabs take less room. The database is no longer written under every tab: a marker with its name opens each run of tabs on it, shortened to the part that tells the databases apart ("sales", "billing" instead of app_sales_test). The full name is in the tooltip, on the connection page and in the ▾ list.
- Click the database marker to open its tables on the connection page; right click for "New query on this database" and "Close the database's tabs".
- The connection's label, and beside it the marker of the database whose tabs pass under it, stay at the left edge while the bar scrolls.
- A new tab opens right after the last tab on the same database, so a database's tabs stay together; open tabs never move.
- When the bar fills up the tabs get narrower, with the name cut in the middle so its end stays readable ("…routes"); only then does the bar scroll. The ▾ button lists every tab with its full name. The active tab's name is no longer bold, so clicking a tab never shifts the others.
- Drag a tab to reorder it, inside its connection's group and among tabs of its kind.
- ⌘W (Ctrl+W on Windows and Linux) closes the active tab, asking first if it has unsaved changes. Pinned and running tabs stay open.
- Servers with thousands of tables: right after connecting, the tree and the connection page no longer wait for the editor's autocomplete (up to 30 s before); the table list of a database opens in a fraction of a second.
- Users with few connections (for example 3, with another tool open on the same user): the tree no longer fails, it shares the editor's connection; while a query runs it says so, and Retry loads it once the query ends.
- When the databases or the tables cannot be read, "unavailable" now says why and what to do, with Retry and the server's error one click away, ready to copy.
- Table tab: long or multi-line values of a new or duplicated row, not yet saved, are edited in the cell panel at the bottom, like those of the saved rows. Before they opened in a box over the cell that came out cut on the left in a small window.
- MySQL: BIT columns show their number (0 or 1) instead of raw bytes like \x00, and can be edited in the grid.

## [0.1.0-alpha.8] - 2026-10-23

- Grid: clicking a column header selects the whole column (⌘/Ctrl+click adds a column, Shift+click extends); ⌘C copies all the downloaded rows of the selected columns. Sorting moved to the right end of the header: a "⇅" appears there on hover, click it to sort (⌘/Ctrl or Shift+click adds a sort column). "Sort ▾" and the right-click menu are unchanged.
- Database and table tree: typing in the filter no longer freezes while the tree redraws, even with thousands of tables.
- Tree filter on a server with many databases: the table names are read with one request instead of one per database (before, over a slow connection, every database showed "…" for a long time). While it runs the tree says "searching the tables…".
- Connection page: favorites star on every database and table, and a "favorites only" button next to the filter, in both the database list and the table list. Same stars as the tree.
- A database that is not a favorite but holds favorite tables shows an empty star, with "Contains favorite tables" on hover: that is why it stays listed under "favorites only".
- Import connections: the dialog shows the required file format, with an example to copy; it opens by itself when a file is not accepted.
- Italian messages are written with the accents (è, può, più) instead of the apostrophe (e', puo', piu').

## [0.1.0-alpha.7] - 2026-10-23

- Long values with line breaks (for example a JSON over 4 KB) show their beginning in the grid cell, not just the first line.
- Long values and values on more lines (JSON) are edited in the panel under the grid, with room to write and JSON colors, also beyond 4 KB (before they could not be edited); short values are still edited in the cell. Shift+Enter edits any cell in the panel, Esc undoes, ⌘↵ goes back to the grid.
- Selecting a cell in the last visible rows no longer hides it under the panel that opens below the grid.

## [0.1.0-alpha.6] - 2026-10-23

- With the app in English, the error messages of Alamo DB itself and the Mac menu bar are in English too (before they were always in Italian).
- Windows: installing an update no longer stops with "Failed to kill Alamo DB. Please close it first then try again".

## [0.1.0-alpha.5] - 2026-10-22

- Mac: the Keychain no longer asks for the password at every update. With this version it asks one last time for every saved connection (enter the Mac password and choose "Always Allow"), then never again. The same goes for the permission on the Documents folder, if an SSH key lives there.
- Right-clicking the grid no longer loses the rows selected from the row number: "Copy selection as" (TSV, CSV, JSON, INSERT) copies the whole rows with all their values.
- Tab bar: the open tab is recognizable at a glance even with many tabs.
- Database and table tree: row count and favorites star no longer spill past the panel's right edge.
- The left panel widens or narrows by dragging its right edge.
- A table's Structure and DDL reload with ⟳ or F5.
- With "favorites only" on, favorite tables are shown even if their database is not among the favorites.

## [0.1.0-alpha.4] - 2026-10-21

- Fixed a sudden crash of the app with MySQL/MariaDB after the Mac went to sleep or the network was slow to come back: the half-open connection is now reopened instead of being reused.
- Favorite tables and databases: the star on the tree row marks them, the star button next to the filter shows only those.
- The panel below the grid with the cell value (useful for long JSON) resizes by dragging its top edge; double-click to go back to the normal height.
- When the connection has dropped (VPN, network, Mac asleep) and Alamo DB is reopening it, you can now see it: a "Connecting to …" bar with the seconds, the Run button and the status bar saying "Connecting…", a spinner on "Refresh".
- "Reconnect" from the right-click menu on the connection (left bar) and in the connection page: after a dropped VPN it immediately reopens SSH tunnels and connections, and reloads databases and tables. Old connections left hanging on the server are closed.
- INSERT export of a query (MySQL/MariaDB): the table name is the one the data comes from instead of "result", if all the columns come from the same table.

## [0.1.0-alpha.3] - 2026-10-21

- MySQL/MariaDB users with few connections: Alamo DB uses at most 2 and always leaves one free for "Cancel" and for other programs. Tree, tables and statistics share a connection when needed.
- After the PC went to sleep, a network change or a dropped VPN, Alamo DB closes the connections left hanging on the server instead of letting them occupy slots for hours.
- Clearer message if the user has run out of connections anyway: what is occupying them and what to ask the administrator.

## [0.1.0-alpha.2] - 2026-10-20

- Update window at startup: release notes, "Skip this version", "Later", "Install and restart".
- Import/export of connections to a JSON file, with encrypted passwords if you want.
- Clear message when the database user exceeds its connection limit on the server (MySQL).
- Security fixes in dependencies (rustls).

## [0.1.0-alpha.1] - 2026-10-19

- Alpha build for Windows.
