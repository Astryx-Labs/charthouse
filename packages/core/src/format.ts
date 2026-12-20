/**
 * Display formatting shared by the web app and the API, so the same number
 * reads the same everywhere: counts with their noun ("1 cluster",
 * "2 clusters"), durations ("<1 min", "2 min", "1.5 h", "3 d") and relative
 * times ("5 min ago"). Pure: no locale or time zone of the server leaks in.
 */

const fmt = (n: number) => n.toLocaleString("en-US");

/** "1 cluster", "2 clusters", "1,204 images"; `many` for irregular plurals ("1 policy", "2 policies"). */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmt(n)} ${n === 1 ? one : many}`;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** One decimal, dropped when it's .0: 1.5, 2, 12.3. */
const oneDecimal = (v: number) => {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
};

/**
 * A duration, the one way Charthouse shows them: "<1 min" under a minute,
 * whole minutes under an hour ("2 min"), hours with one decimal under a day
 * ("1.5 h"), then days ("3 d", "1.5 d"; whole days from 10 d). Negative or
 * non-finite input reads as "<1 min".
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < MIN) return "<1 min";
  const min = Math.round(ms / MIN);
  if (min < 60) return `${min} min`;
  if (ms < DAY - 0.05 * HOUR) return `${oneDecimal(ms / HOUR)} h`;
  const d = ms / DAY;
  return `${d < 10 ? oneDecimal(d) : Math.round(d)} d`;
}

/** formatDuration for a value in hours (delivery metrics are stored in hours). */
export const formatHours = (hours: number): string => formatDuration(hours * HOUR);

/** "just now", "5 min ago", "1.5 h ago", "3 d ago"; a time in the future reads "in 5 min". */
export function relativeTime(at: Date | string | number, now: Date | number = Date.now()): string {
  const t = at instanceof Date ? at.getTime() : typeof at === "number" ? at : new Date(at).getTime();
  const n = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(t)) return "unknown";
  const diff = n - t;
  if (Math.abs(diff) < MIN) return "just now";
  return diff > 0 ? `${formatDuration(diff)} ago` : `in ${formatDuration(-diff)}`;
}
