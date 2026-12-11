import type { AnalyticsRow } from "../../shared/types.ts";
import { formatNum } from "../api.ts";

interface DataTableProps {
  readonly rows: readonly AnalyticsRow[];
  readonly columns?: readonly string[];
}

export function DataTable({ rows, columns }: DataTableProps) {
  if (rows.length === 0) {
    return <div className="empty">No data</div>;
  }
  const first = rows[0];
  const keys = columns && columns.length > 0 ? columns : first ? Object.keys(first) : [];
  if (keys.length === 0) {
    return <div className="empty">No data</div>;
  }

  return (
    <table>
      <thead>
        <tr>
          {keys.map((key) => {
            const isNum = typeof first?.[key] === "number";
            return (
              <th key={key} className={isNum ? "num" : undefined}>
                {key}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, idx) => (
          <tr key={idx}>
            {keys.map((key) => {
              const val = row[key];
              const isNum = typeof val === "number";
              return (
                <td key={key} className={isNum ? "num" : "mono"}>
                  {isNum ? formatNum(val) : String(val ?? "")}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
