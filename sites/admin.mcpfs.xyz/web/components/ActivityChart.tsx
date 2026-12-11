import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { AnalyticsRow } from "../../shared/types.ts";

const SERIES_COLORS: Readonly<Record<string, string>> = {
  account_created: "#10b981",
  signup_attempt: "#f59e0b",
  site_view: "#3b82f6",
  app_page_view: "#8b5cf6",
  tool_call: "#ec4899",
};

interface ActivityChartProps {
  readonly rows: readonly AnalyticsRow[];
}

export function ActivityChart({ rows }: ActivityChartProps) {
  const { data, events } = useMemo(() => {
    const bucketSet = new Set<string>();
    const eventSet = new Set<string>();
    const byBucket = new Map<string, Record<string, string | number>>();

    for (const row of rows) {
      const rawBucket = String(row.bucket ?? "");
      const ev = String(row.event ?? "");
      if (!rawBucket || !ev) continue;
      bucketSet.add(rawBucket);
      eventSet.add(ev);
      const entry = byBucket.get(rawBucket) ?? {
        bucket: rawBucket.slice(5, 16).replace("T", " "),
        rawBucket,
      };
      entry[ev] = (Number(entry[ev]) || 0) + (Number(row.total) || 0);
      byBucket.set(rawBucket, entry);
    }

    const sortedBuckets = Array.from(bucketSet).sort((a, b) => a.localeCompare(b));
    const chartData = sortedBuckets.map((b) => byBucket.get(b) ?? { bucket: b });
    const sortedEvents = Array.from(eventSet).sort((a, b) => a.localeCompare(b));
    return { data: chartData, events: sortedEvents };
  }, [rows]);

  if (data.length === 0) {
    return <div className="empty">No data</div>;
  }

  return (
    <div style={{ width: "100%", height: 220 }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
          <XAxis
            dataKey="bucket"
            tick={{ fontSize: 11, fill: "var(--subtle)", fontFamily: "var(--mono)" }}
            axisLine={{ stroke: "var(--border)" }}
            tickLine={false}
          />
          <YAxis
            allowDecimals={false}
            tick={{ fontSize: 11, fill: "var(--subtle)", fontFamily: "var(--mono)" }}
            axisLine={false}
            tickLine={false}
            width={40}
          />
          <Tooltip
            contentStyle={{
              background: "var(--surface)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              fontSize: 12,
              fontFamily: "var(--mono)",
            }}
          />
          <Legend wrapperStyle={{ fontSize: 11.5, fontFamily: "var(--mono)", paddingTop: 6 }} />
          {events.map((ev) => (
            <Bar
              key={ev}
              dataKey={ev}
              stackId="events"
              fill={SERIES_COLORS[ev] ?? "#64748b"}
              radius={[2, 2, 0, 0]}
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
