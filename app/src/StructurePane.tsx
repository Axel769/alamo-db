/// Structure sub-tab of the table tab (§9.5.8): columns, indexes and
/// outgoing foreign keys, read in one call.

import { useQuery } from "@tanstack/react-query";
import { FkAction, ipc, TableDef } from "./ipc";
import type { TableRef } from "./store";
import { t } from "./i18n";
import { IconKey } from "./icons";

/// Query key of the structure: the ⟳ of the tab and a saved change
/// invalidate it.
export const structureKey = (connId: number | null, table: TableRef) => ["structure", connId, table.schema, table.name];

const FK_ACTION: Record<FkAction, string> = {
  no_action: "NO ACTION",
  restrict: "RESTRICT",
  cascade: "CASCADE",
  set_null: "SET NULL",
  set_default: "SET DEFAULT",
};

export default function StructurePane({ connId, table }: { connId: number; table: TableRef }) {
  const q = useQuery({
    queryKey: structureKey(connId, table),
    queryFn: () => ipc.tableStructure(connId, table.schema, table.name),
    staleTime: Infinity,
  });
  if (q.isLoading) return <div className="hint">{t("loading…")}</div>;
  if (q.isError) return <div className="hint">{t("structure not available")}</div>;
  if (!q.data) return <div className="hint">{t("The table no longer exists. Reload the tree.")}</div>;
  return <StructureView def={q.data} />;
}

function StructureView({ def }: { def: TableDef }) {
  const pk = new Set(def.primary_key?.columns ?? []);
  const showCollation = def.columns.some((c) => c.collation);
  const options = [
    def.engine && `${t("Engine")}: ${def.engine}`,
    def.collation && `${t("Collation")}: ${def.collation}`,
    def.comment && `${t("Comment")}: ${def.comment}`,
  ].filter(Boolean);
  return (
    <div className="structure-pane">
      {options.length > 0 && <div className="structure-options muted">{options.join(" · ")}</div>}
      <h3 className="structure-head">{t("Columns")}</h3>
      <table className="structure-table">
        <thead>
          <tr>
            <th>#</th>
            <th></th>
            <th>{t("Column")}</th>
            <th>{t("Type")}</th>
            <th>{t("Not null")}</th>
            <th>{t("Default")}</th>
            <th>{t("Auto increment")}</th>
            {showCollation && <th>{t("Collation")}</th>}
            <th>{t("Comment")}</th>
          </tr>
        </thead>
        <tbody>
          {def.columns.map((c, i) => (
            <tr key={i}>
              <td className="num">{i + 1}</td>
              <td title={pk.has(c.name) ? t("Primary key") : undefined}>{pk.has(c.name) && <IconKey />}</td>
              <td className="mono">{c.name}</td>
              <td className="mono">{c.data_type}</td>
              <td>{c.nullable ? "" : "✓"}</td>
              <td className="mono muted">
                {c.generated
                  ? `AS ${c.generated.expression}${c.generated.stored ? " STORED" : ""}`
                  : c.default ?? ""}
                {c.on_update && ` ON UPDATE ${c.on_update}`}
              </td>
              <td>{c.auto_increment ? "✓" : ""}</td>
              {showCollation && <td className="mono muted">{c.collation ?? ""}</td>}
              <td className="muted">{c.comment ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 className="structure-head">{t("Indexes")}</h3>
      {def.primary_key === null && def.indexes.length === 0 ? (
        <div className="hint">{t("No indexes")}</div>
      ) : (
        <table className="structure-table">
          <thead>
            <tr>
              <th>{t("Name")}</th>
              <th>{t("Columns")}</th>
              <th>{t("Unique")}</th>
              <th>{t("Method")}</th>
            </tr>
          </thead>
          <tbody>
            {def.primary_key && (
              <tr>
                <td className="mono">{def.primary_key.name}</td>
                <td className="mono">{def.primary_key.columns.join(", ")}</td>
                <td>{t("Primary key")}</td>
                <td></td>
              </tr>
            )}
            {def.indexes.map((ix) => (
              <tr key={ix.name}>
                <td className="mono">{ix.name}</td>
                <td className="mono">{ix.advanced ? ix.definition : ix.columns.join(", ")}</td>
                <td>{ix.unique ? "✓" : ""}</td>
                <td className="muted">{ix.method ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3 className="structure-head">{t("Foreign keys")}</h3>
      {def.foreign_keys.length === 0 ? (
        <div className="hint">{t("No foreign keys")}</div>
      ) : (
        <table className="structure-table">
          <thead>
            <tr>
              <th>{t("Name")}</th>
              <th>{t("Columns")}</th>
              <th>{t("References")}</th>
              <th>{t("On delete")}</th>
              <th>{t("On update")}</th>
            </tr>
          </thead>
          <tbody>
            {def.foreign_keys.map((fk) => (
              <tr key={fk.name}>
                <td className="mono">{fk.name}</td>
                <td className="mono">{fk.columns.join(", ")}</td>
                <td className="mono">
                  {fk.ref_schema === def.schema ? "" : `${fk.ref_schema}.`}
                  {fk.ref_table} ({fk.ref_columns.join(", ")})
                </td>
                <td>{FK_ACTION[fk.on_delete]}</td>
                <td>{FK_ACTION[fk.on_update]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
