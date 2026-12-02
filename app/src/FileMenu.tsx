// File menu of the query bar (§9.5.2): the tab's file name with its unsaved
// mark, and Open / Save / Save as / Show in folder. Visible on every OS:
// Windows and Linux have no native File menu.
import { useEffect, useState } from "react";
import { t } from "./i18n";
import { IconChevronDown, IconFile } from "./icons";
import { keyHint } from "./keymap";
import { openSqlFile, revealFile, saveTabFile } from "./sqlFiles";
import { TabUi } from "./store";

export default function FileMenu({ tab }: { tab: TabUi | undefined }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  const sql = tab?.kind === "sql" ? tab : undefined;
  const file = sql?.file ?? null;
  const item = (label: string, key: string, run: () => void, disabled = false) => (
    <button
      className="tab-menu-item"
      disabled={disabled}
      onClick={() => {
        setOpen(false);
        run();
      }}
    >
      {label} {key && <kbd>{key}</kbd>}
    </button>
  );
  return (
    <span className="run-group file-group">
      <button
        className="btn file-chip"
        title={file ? `${file.path}${file.dirty ? `\n${t("unsaved changes")}` : ""}` : t("Open or save the query as a .sql file")}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => setOpen((v) => !v)}
      >
        <IconFile />
        <span className="file-name">{file ? sql!.title : t("File")}</span>
        {file?.dirty && (
          <span className="file-dirty" aria-label={t("unsaved changes")}>
            ●
          </span>
        )}
        <IconChevronDown />
      </button>
      {open && (
        <div className="run-menu" onMouseDown={(e) => e.stopPropagation()}>
          {item(t("Open SQL file…"), keyHint("file.open"), () => void openSqlFile())}
          {item(t("Save"), keyHint("file.save"), () => sql && void saveTabFile(sql.id), !sql || (!!file && !file.dirty))}
          {item(t("Save as…"), keyHint("file.save_as"), () => sql && void saveTabFile(sql.id, true), !sql)}
          {file && (
            <>
              <div className="tab-menu-sep" />
              {item(t("Show in folder"), "", () => revealFile(file.path))}
            </>
          )}
        </div>
      )}
    </span>
  );
}
