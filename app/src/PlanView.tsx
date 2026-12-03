// Execution plan as a tree (§9.5.5): one row per node, indented by depth,
// the part of the whole each node takes by itself as a bar, the expensive
// ones tinted and the estimates that missed by ten times marked. The
// engine's own text stays one click away (Copy, and the Rows view).
import { PlanNodeOut, PlanOut } from "./ipc";
import { locale, t } from "./i18n";
import { useCopy } from "./copy";

const num = (n: number | null, digits = 0): string =>
  n === null ? "" : n.toLocaleString(locale(), { maximumFractionDigits: digits });

/// A node over half of the whole is hot, over a fifth warm.
const heat = (share: number | null): string =>
  share === null ? "" : share >= 0.5 ? " plan-hot" : share >= 0.2 ? " plan-warm" : "";

function misestimateText(n: PlanNodeOut): string {
  const e = n.est_rows ?? 0;
  const a = n.actual_rows ?? 0;
  const times = Math.round(Math.max(e, a) / Math.max(Math.min(e, a), 1));
  return a > e ? t("{n}× more rows than estimated", { n: times }) : t("{n}× fewer rows than estimated", { n: times });
}

/// The line above the plan: what it is, the times, Plan / Rows and Copy.
export function PlanBar({ plan, showPlan, onShowPlan }: { plan: PlanOut; showPlan: boolean; onShowPlan: (v: boolean) => void }) {
  const copied = useCopy(plan);
  const times = [
    plan.planning_ms !== null ? t("planning {ms} ms", { ms: num(plan.planning_ms, 1) }) : null,
    plan.execution_ms !== null ? t("execution {ms} ms", { ms: num(plan.execution_ms, 1) }) : null,
  ].filter(Boolean);
  return (
    <div className="plan-bar">
      <span className="plan-kind">
        {plan.analyzed ? t("Plan, measured (ANALYZE)") : t("Plan, estimated (not run)")}
      </span>
      {times.length > 0 && <span className="muted">{times.join(" · ")}</span>}
      <div className="spacer" />
      <div className="seg">
        <button className={showPlan ? "on" : undefined} onClick={() => onShowPlan(true)}>
          {t("Plan")}
        </button>
        <button className={showPlan ? undefined : "on"} onClick={() => onShowPlan(false)}>
          {t("Rows")}
        </button>
      </div>
      <button
        className="btn small"
        title={copied.error ?? t("Copies the plan as the server wrote it")}
        onClick={() => copied.copy(plan.raw)}
      >
        {copied.label(t("Copy plan"))}
      </button>
    </div>
  );
}

export default function PlanView({ plan }: { plan: PlanOut }) {
  const shareLabel =
    plan.share_of === "time" ? t("Own time") : plan.share_of === "cost" ? t("Own cost") : t("Rows share");
  const hasCost = plan.nodes.some((n) => n.cost !== null);
  return (
    <div className="plan-view">
      <table className="plan-table">
        <thead>
          <tr>
            <th>{t("Step")}</th>
            <th className="num">{shareLabel}</th>
            <th className="num">{t("Estimated rows")}</th>
            {plan.analyzed && (
              <>
                <th className="num">{t("Actual rows")}</th>
                <th className="num">{t("Loops")}</th>
                <th className="num">{t("Time (ms)")}</th>
              </>
            )}
            {hasCost && <th className="num">{t("Cost")}</th>}
          </tr>
        </thead>
        <tbody>
          {plan.nodes.map((n, i) => (
            <tr key={i} className={heat(n.share).trim() + (n.never_executed ? " plan-never" : "")}>
              <td>
                <div className="plan-node" style={{ paddingLeft: n.depth * 18 }}>
                  <div className="plan-title">
                    {n.depth > 0 && <span className="plan-arrow">↳</span>}
                    {n.title}
                    {n.misestimate && <span className="plan-badge warn">{misestimateText(n)}</span>}
                    {n.never_executed && <span className="plan-badge">{t("never executed")}</span>}
                  </div>
                  {n.details.map((d, j) => (
                    <div key={j} className="plan-detail mono">
                      {d}
                    </div>
                  ))}
                </div>
              </td>
              <td className="num">
                {n.share !== null && (
                  <span className="plan-share" title={`${num(n.share * 100, 1)}%`}>
                    <span className="plan-share-bar" style={{ width: `${Math.round(n.share * 100)}%` }} />
                    <span className="plan-share-text">{num(n.share * 100)}%</span>
                  </span>
                )}
              </td>
              <td className="num">{num(n.est_rows)}</td>
              {plan.analyzed && (
                <>
                  <td className="num">{num(n.actual_rows)}</td>
                  <td className="num">{num(n.loops)}</td>
                  <td className="num">{num(n.time_ms, 2)}</td>
                </>
              )}
              {hasCost && <td className="num">{num(n.cost, 2)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
