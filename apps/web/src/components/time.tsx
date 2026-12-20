"use client";

import { relativeTime } from "@charthouse/core/format";
import { useEffect, useState } from "react";

import { Tooltip } from "./tooltip";

const ABSOLUTE: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" };

/** The absolute time in the viewer's locale and time zone, e.g. "4 Dec 2026, 19:09". */
export const localDateTime = (iso: string) => new Date(iso).toLocaleString(undefined, ABSOLUTE);

/**
 * How Charthouse shows a point in time: relative ("5 min ago", core/format relativeTime) with the absolute
 * time in the viewer's own time zone in our Tooltip. The server renders the relative text; the absolute one
 * is filled in after mount, so the server's time zone never shows. Feed it ISO strings, never raw text.
 * `prefix` goes before the relative text ("checked 5 min ago").
 */
export function RelativeTime({ iso, prefix, className = "", side = "top" }: { iso: string | null | undefined; prefix?: string; className?: string; side?: "top" | "bottom" | "left" | "right" }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!iso || Number.isNaN(new Date(iso).getTime())) return <span className={className}>{prefix ? `${prefix} ` : ""}never</span>;
  const rel = relativeTime(iso, now ?? undefined);
  return (
    <Tooltip label={now === null ? iso : localDateTime(iso)} side={side}>
      <time dateTime={iso} className={className} suppressHydrationWarning>
        {prefix ? `${prefix} ` : ""}
        {rel}
      </time>
    </Tooltip>
  );
}

/** An absolute date-time in the viewer's time zone (client-rendered; the ISO value until mounted). */
export function LocalDateTime({ iso, className = "" }: { iso: string; className?: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => setText(localDateTime(iso)), [iso]);
  return (
    <time dateTime={iso} className={className} suppressHydrationWarning>
      {text ?? new Date(iso).toISOString().slice(0, 16).replace("T", " ")}
    </time>
  );
}
