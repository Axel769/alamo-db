// What "Format SQL" says after formatting (editor.ts `format`): nothing
// when every statement was formatted, otherwise which ones were left as
// written and why, by the line they start on.
import type { FormatOutcome } from "./editor";
import { t } from "./i18n";

export function formatNoteText(out: FormatOutcome): string | null {
  if (out.needsSplitter)
    return t("This script uses DELIMITER: formatting it needs the tab's connection to find its statements. Reconnect, or select one statement and format it.");
  if (out.skipped.length === 0) return null;
  const why = out.skipped.map((s) =>
    s.reason === "routine"
      ? t("line {n}: procedure, function, trigger or event with BEGIN … END", { n: s.line })
      : s.reason === "delimiter"
        ? t("line {n}: DELIMITER", { n: s.line })
        : t("line {n}: not understood by the formatter ({message})", { n: s.line, message: s.message ?? "" })
  );
  return (
    (out.skipped.length === 1
      ? t("1 statement left as written")
      : t("{n} statements left as written", { n: out.skipped.length })) +
    " — " +
    why.join("; ")
  );
}
