"use client";

import { useEffect, useState, type ReactNode } from "react";

type Item = { id: string; at: string; node: ReactNode };

/** YYYY-MM-DD of `d` in `timeZone` (undefined: the viewer's own). */
const dayKey = (d: Date, timeZone?: string) => {
  const p = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
};

/**
 * Rows grouped under day headings ("Today · Fri 4 Dec") in the viewer's time zone. The server renders
 * the rows; the grouping runs in the browser (UTC until mounted, so server and client agree on first paint).
 */
export function LocalDayGroups({ items, empty }: { items: Item[]; empty: ReactNode }) {
  const [local, setLocal] = useState(false);
  useEffect(() => setLocal(true), []);
  if (!items.length) return <>{empty}</>;
  const tz = local ? undefined : "UTC";
  const now = new Date();
  const today = dayKey(now, tz);
  const yesterday = dayKey(new Date(now.getTime() - 86_400_000), tz);
  const groups = new Map<string, { label: string; items: Item[] }>();
  for (const it of items) {
    const d = new Date(it.at);
    const key = dayKey(d, tz);
    let g = groups.get(key);
    if (!g) {
      const pretty = d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: key.slice(0, 4) === today.slice(0, 4) ? undefined : "numeric", timeZone: tz });
      g = { label: key === today ? `Today · ${pretty}` : key === yesterday ? `Yesterday · ${pretty}` : pretty, items: [] };
      groups.set(key, g);
    }
    g.items.push(it);
  }
  return (
    <>
      {[...groups.entries()].map(([key, g]) => (
        <section key={key} aria-label={g.label}>
          <h2 className="border-b border-line bg-panel-2 px-4 py-1.5 text-xs text-muted" suppressHydrationWarning>
            {g.label}
          </h2>
          <ul>
            {g.items.map((it) => (
              <li key={it.id} className="border-b border-line/70 last:border-b-0">
                {it.node}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/** A time of day ("19:09:31") in the viewer's time zone; UTC until mounted. */
export function LocalClock({ iso, className = "" }: { iso: string; className?: string }) {
  const [text, setText] = useState(() => new Date(iso).toLocaleTimeString("en-GB", { hour12: false, timeZone: "UTC" }));
  useEffect(() => setText(new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })), [iso]);
  return (
    <time dateTime={iso} className={className} suppressHydrationWarning>
      {text}
    </time>
  );
}
