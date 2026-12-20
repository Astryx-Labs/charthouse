"use client";

/**
 * Dashboard charts on Recharts. Colors come from theme tokens (globals.css),
 * so light, dark and system modes follow the app's theme switcher. Marks are
 * thin with a 2px surface gap between stacked segments; text uses text
 * tokens, never series colors; every chart has a legend for 2+ series and a
 * table view next to it (see ChartPanel).
 */
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export type Series = { key: string; label: string; color: string };

const AXIS = { fill: "var(--color-muted)", fontSize: 12 };
const fmt = (n: number) => (Math.abs(n) >= 10_000 ? `${Math.round(n / 1000)}K` : n.toLocaleString("en-US"));

type TipProps = { active?: boolean; payload?: readonly { payload?: unknown }[]; label?: unknown; series: Series[]; percentOf?: boolean; formatLabel?: (l: string) => string };

function TooltipBox({ active, payload, label, series, percentOf, formatLabel }: TipProps) {
  if (!active || !payload?.length) return null;
  const row = payload[0]!.payload as Record<string, number>;
  label = formatLabel ? formatLabel(String(label)) : label;
  const total = series.reduce((n, s) => n + (Number(row[s.key]) || 0), 0);
  return (
    <div className="min-w-44 rounded-md border border-line-strong bg-panel px-3 py-2 text-xs shadow-lg">
      <div className="mb-1.5 font-medium text-fg">{String(label ?? "")}</div>
      <ul className="space-y-1">
        {series.map((s) => (
          <li key={s.key} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color }} />
            <span className="flex-1 text-fg-2">{s.label}</span>
            <span className="font-medium tabular-nums text-fg">
              {fmt(Number(row[s.key]) || 0)}
              {percentOf && total > 0 && <span className="ml-1 font-normal text-muted">{Math.round(((Number(row[s.key]) || 0) / total) * 100)}%</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-2">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: s.color }} />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

/** Columns over time (one per day), stacked by series. */
export function StackedColumns({ data, xKey, series, height = 220 }: { data: object[]; xKey: string; series: Series[]; height?: number }) {
  const last = series.at(-1)!.key;
  return (
    <div className="space-y-3">
      <Legend series={series} />
      <ResponsiveContainer width="100%" height={height}>
        <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: -12 }} barCategoryGap="18%">
          <CartesianGrid vertical={false} stroke="var(--color-line)" />
          <XAxis
            dataKey={xKey}
            tick={AXIS}
            tickLine={false}
            axisLine={{ stroke: "var(--color-line-strong)" }}
            interval="preserveStartEnd"
            minTickGap={24}
            tickFormatter={(d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
          />
          <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} tickFormatter={fmt} width={44} />
          <Tooltip
            cursor={{ fill: "var(--color-hover)" }}
            content={(p) => (
              <TooltipBox
                active={p.active}
                payload={p.payload}
                label={p.label}
                series={series}
                formatLabel={(d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })}
              />
            )}
          />
          {series.map((s) => (
            <Bar key={s.key} dataKey={s.key} name={s.label} stackId="a" fill={s.color} stroke="var(--color-panel)" strokeWidth={1} radius={s.key === last ? [4, 4, 0, 0] : 0} isAnimationActive={false} />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Horizontal bars, one row per category, stacked by series; `percent` stretches each row to 100%. */
export function StackedRows({
  data,
  yKey,
  series,
  percent = false,
  rowHeight = 34,
}: {
  data: object[];
  yKey: string;
  series: Series[];
  percent?: boolean;
  rowHeight?: number;
}) {
  const items = data as Record<string, string | number>[];
  const rows = percent
    ? items.map((d) => {
        const total = series.reduce((n, s) => n + (Number(d[s.key]) || 0), 0) || 1;
        return { ...d, ...Object.fromEntries(series.map((s) => [`${s.key}__pct`, ((Number(d[s.key]) || 0) / total) * 100])) };
      })
    : items;
  const last = series.at(-1)!.key;
  const labelWidth = Math.min(160, Math.max(56, ...items.map((d) => String(d[yKey]).length * 7.2 + 8)));
  return (
    <div className="space-y-3">
      <Legend series={series} />
      <ResponsiveContainer width="100%" height={Math.max(1, data.length) * rowHeight + 28}>
        <BarChart data={rows} layout="vertical" margin={{ top: 0, right: 8, bottom: 0, left: 0 }} barCategoryGap="28%">
          <CartesianGrid horizontal={false} stroke="var(--color-line)" />
          <XAxis
            type="number"
            tick={AXIS}
            tickLine={false}
            axisLine={false}
            domain={percent ? [0, 100] : [0, "auto"]}
            ticks={percent ? [0, 25, 50, 75, 100] : undefined}
            tickFormatter={(v: number) => (percent ? `${v}%` : fmt(v))}
            allowDecimals={false}
          />
          <YAxis type="category" dataKey={yKey} tick={{ ...AXIS, fill: "var(--color-fg-2)" }} tickLine={false} axisLine={false} width={labelWidth} />
          <Tooltip cursor={{ fill: "var(--color-hover)" }} content={(p) => <TooltipBox active={p.active} payload={p.payload} label={p.label} series={series} percentOf={percent} />} />
          {series.map((s) => (
            <Bar
              key={s.key}
              dataKey={percent ? `${s.key}__pct` : s.key}
              name={s.label}
              stackId="a"
              fill={s.color}
              stroke="var(--color-panel)"
              strokeWidth={2}
              radius={s.key === last ? [0, 4, 4, 0] : 0}
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** One whole split into parts (no axis): a thin segmented bar with a labeled legend underneath. */
export function SegmentedBar({ parts, unit }: { parts: { label: string; value: number; color: string }[]; unit: string }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div className="space-y-3">
      <div role="img" aria-label={parts.map((p) => `${p.label}: ${p.value} ${unit}`).join(", ")} className="flex h-2 gap-0.5">
        {total === 0 ? (
          <span className="flex-1 rounded-full bg-line" />
        ) : (
          parts
            .filter((p) => p.value > 0)
            .map((p) => <span key={p.label} title={`${p.label}: ${p.value} ${unit}`} className="rounded-full first:rounded-l-full" style={{ flexGrow: p.value, background: p.color }} />)
        )}
      </div>
      <ul className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: p.color }} />
            <span className="flex-1 text-fg-2">{p.label}</span>
            <span className="font-medium tabular-nums text-fg">{p.value.toLocaleString("en-US")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
