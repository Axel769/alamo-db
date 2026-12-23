// Moments as the user reads them, on this computer's clock and in the
// interface language: the history's days and hours, when a query ran.
import { locale, t } from "./i18n";

function midnight(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function dayLabel(at: number): string {
  const today = midnight();
  if (at >= today) return t("today");
  if (at >= today - 86_400_000) return t("yesterday");
  return new Date(at).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

export function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
}

/// When a query started, to the second; with the date if it was not today.
export function runTime(at: number): string {
  const d = new Date(at);
  return at >= midnight() ? d.toLocaleTimeString(locale()) : d.toLocaleString(locale());
}

/// `runTime` in words: "run at 15:42:07", "run on 22/12/2026, 15:42:07".
export function runLabel(at: number): string {
  return at >= midnight() ? t("run at {time}", { time: runTime(at) }) : t("run on {time}", { time: runTime(at) });
}
