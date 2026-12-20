"use client";

/**
 * Open issues by severity: a stacked area over the trend window. Days without
 * a snapshot (null) are gaps in the areas, never zero. Hover or arrow keys
 * show one day's counts.
 */
import type { PostureOverview } from "@charthouse/contracts";
import { useState } from "react";

type Point = PostureOverview["trend"]["points"][number];
type Key = "critical" | "high" | "medium";

/** Bottom to top. */
const LAYERS: { key: Key; label: string; color: string }[] = [
  { key: "critical", label: "Critical", color: "var(--color-status-critical)" },
  { key: "high", label: "High", color: "var(--color-status-serious)" },
  { key: "medium", label: "Medium", color: "var(--color-status-warning)" },
];

const W = 620;
const H = 220;
const PAD = { l: 34, r: 10, t: 12, b: 28 };
const PLOT_W = W - PAD.l - PAD.r;
const PLOT_H = H - PAD.t - PAD.b;

const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });
const present = (p: Point) => p.critical !== null && p.high !== null && p.medium !== null;
const total = (p: Point) => (p.critical ?? 0) + (p.high ?? 0) + (p.medium ?? 0);

function niceMax(n: number) {
  if (n <= 4) return 4;
  const step = 10 ** Math.floor(Math.log10(n));
  const m = [1, 2, 2.5, 5, 10].find((f) => f * step >= n)!;
  return m * step;
}

/** Runs of consecutive days that have a snapshot. */
function runs(points: Point[]): number[][] {
  const out: number[][] = [];
  let cur: number[] = [];
  points.forEach((p, i) => {
    if (present(p)) cur.push(i);
    else if (cur.length) {
      out.push(cur);
      cur = [];
    }
  });
  if (cur.length) out.push(cur);
  return out;
}

export function IssueTrend({ points, days }: { points: Point[]; days: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const measured = points.filter(present);
  if (measured.length === 0) {
    return <p className="py-10 text-center text-sm text-muted">No issue snapshots in the last {days} days yet. The trend starts with the first daily snapshot.</p>;
  }
  const max = niceMax(Math.max(...measured.map(total)));
  const n = points.length;
  const x = (i: number) => PAD.l + (n === 1 ? PLOT_W / 2 : (i / (n - 1)) * PLOT_W);
  const y = (v: number) => PAD.t + PLOT_H - (v / max) * PLOT_H;
  const base = (p: Point, upto: number) => LAYERS.slice(0, upto).reduce((s, l) => s + (p[l.key] ?? 0), 0);

  const segments = runs(points);
  const first = measured[0]!;
  const last = measured.at(-1)!;
  const summary = `Stacked area of open issues over ${days} days: ${total(first)} on ${dayLabel(first.day)} and ${total(last)} on ${dayLabel(last.day)}; critical from ${first.critical} to ${last.critical}.${measured.length < n ? ` ${n - measured.length} days have no snapshot.` : ""}`;

  const hp = hover !== null ? points[hover] : null;
  const move = (clientX: number, rect: DOMRect) => {
    const px = ((clientX - rect.left) / rect.width) * W;
    const i = Math.round(((px - PAD.l) / PLOT_W) * (n - 1));
    setHover(Math.min(n - 1, Math.max(0, i)));
  };

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full touch-none select-none focus:outline-none focus-visible:outline-2 focus-visible:outline-info"
        role="img"
        aria-label={summary}
        tabIndex={0}
        onPointerMove={(e) => move(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerLeave={() => setHover(null)}
        onBlur={() => setHover(null)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            setHover((h) => Math.min(n - 1, Math.max(0, (h ?? (e.key === "ArrowLeft" ? n : -1)) + (e.key === "ArrowLeft" ? -1 : 1))));
          } else if (e.key === "Escape") setHover(null);
        }}
      >
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(max * f)} y2={y(max * f)} stroke={f === 0 ? "var(--color-line-strong)" : "var(--color-line)"} />
            <text x={PAD.l - 6} y={y(max * f) + 3.5} textAnchor="end" fontSize="10" fill="var(--color-muted)">
              {Math.round(max * f)}
            </text>
          </g>
        ))}
        <g fontSize="10" fill="var(--color-muted)">
          <text x={x(0)} y={H - 8}>
            {dayLabel(points[0]!.day)}
          </text>
          {n > 2 && (
            <text x={x(Math.floor((n - 1) / 2))} y={H - 8} textAnchor="middle">
              {dayLabel(points[Math.floor((n - 1) / 2)]!.day)}
            </text>
          )}
          <text x={x(n - 1)} y={H - 8} textAnchor="end">
            today
          </text>
        </g>
        {segments.map((seg) =>
          LAYERS.map((l, li) => {
            if (seg.length === 1) {
              // A single measured day between gaps: a thin column so it stays visible.
              const p = points[seg[0]!]!;
              const y0 = y(base(p, li));
              const y1 = y(base(p, li + 1));
              return <rect key={`${seg[0]}-${l.key}`} x={x(seg[0]!) - 2} y={y1} width={4} height={Math.max(0, y0 - y1)} fill={l.color} />;
            }
            const top = seg.map((i) => [x(i), y(base(points[i]!, li + 1))] as const);
            const bottom = seg.map((i) => [x(i), y(base(points[i]!, li))] as const).reverse();
            const pts = [...top, ...bottom];
            return (
              <g key={`${seg[0]}-${l.key}`}>
                <path d={`M${pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L")}Z`} fill={l.color} fillOpacity={0.35} />
                <path d={`M${top.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L")}`} fill="none" stroke={l.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              </g>
            );
          }),
        )}
        {hp && (
          <g aria-hidden="true">
            <line x1={x(hover!)} x2={x(hover!)} y1={PAD.t} y2={PAD.t + PLOT_H} stroke="var(--color-fg-2)" strokeDasharray="3 3" />
            {present(hp) && LAYERS.map((l, li) => <circle key={l.key} cx={x(hover!)} cy={y(base(hp, li + 1))} r={3.5} fill={l.color} stroke="var(--color-panel)" strokeWidth={1.5} />)}
          </g>
        )}
      </svg>
      {hp && (
        <div
          role="status"
          className="pointer-events-none absolute top-1 min-w-40 rounded-md border border-line-strong bg-panel px-3 py-2 text-xs shadow-lg"
          style={hover! / Math.max(1, n - 1) > 0.5 ? { right: `${((W - x(hover!)) / W) * 100 + 2}%` } : { left: `${(x(hover!) / W) * 100 + 2}%` }}
        >
          <div className="mb-1 font-medium text-fg">{dayLabel(hp.day, { weekday: "short", month: "short", day: "numeric" })}</div>
          {present(hp) ? (
            <ul className="space-y-0.5">
              {[...LAYERS].reverse().map((l) => (
                <li key={l.key} className="flex items-center gap-2">
                  <span className="size-2.5 rounded-sm" style={{ background: l.color }} />
                  <span className="flex-1 text-fg-2">{l.label}</span>
                  <span className="font-medium tabular-nums text-fg">{hp[l.key]}</span>
                </li>
              ))}
              <li className="flex justify-between border-t border-line pt-0.5 text-muted">
                <span>Total</span>
                <span className="tabular-nums">{total(hp)}</span>
              </li>
            </ul>
          ) : (
            <p className="text-muted">No snapshot this day</p>
          )}
        </div>
      )}
    </div>
  );
}

export function TrendLegend() {
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-2">
      {[...LAYERS].reverse().map((l) => (
        <li key={l.key} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: l.color }} />
          {l.label}
        </li>
      ))}
    </ul>
  );
}
