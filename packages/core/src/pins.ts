/**
 * Pinned items in the sidebar: clusters, charts and rollouts a person keeps at
 * hand. Pure parsing and toggling; the web app stores the list per person
 * (localStorage for now).
 */

export const PIN_KINDS = ["cluster", "chart", "rollout"] as const;
export type PinKind = (typeof PIN_KINDS)[number];
export type Pin = { kind: PinKind; id: string; label: string };

/** Storage key (per browser profile; the list holds ids and names only, nothing sensitive). */
export const PINS_STORAGE_KEY = "charthouse.pins.v1";
export const MAX_PINS = 12;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Where a pin goes: the item's detail page. */
export function pinHref(p: Pick<Pin, "kind" | "id">): string {
  const id = encodeURIComponent(p.id);
  return p.kind === "cluster" ? `/fleet/${id}` : p.kind === "chart" ? `/charts/${id}` : `/rollouts/${id}`;
}

export const samePin = (a: Pick<Pin, "kind" | "id">, b: Pick<Pin, "kind" | "id">) => a.kind === b.kind && a.id === b.id;

function valid(v: unknown): v is Pin {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return PIN_KINDS.includes(p.kind as PinKind) && typeof p.id === "string" && ID.test(p.id) && typeof p.label === "string" && p.label.length > 0 && p.label.length <= 120;
}

/** Stored JSON → pins; anything malformed (or another version's shape) is dropped, duplicates too. */
export function parsePins(raw: string | null | undefined): Pin[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: Pin[] = [];
  for (const v of data) {
    if (valid(v) && !out.some((p) => samePin(p, v))) out.push({ kind: v.kind, id: v.id, label: v.label });
    if (out.length === MAX_PINS) break;
  }
  return out;
}

export function serializePins(pins: Pin[]): string {
  return JSON.stringify(pins.slice(0, MAX_PINS).map(({ kind, id, label }) => ({ kind, id, label })));
}

export const isPinned = (pins: Pin[], p: Pick<Pin, "kind" | "id">) => pins.some((x) => samePin(x, p));

/** Unpin when pinned, otherwise pin at the end; a full list drops its oldest pin. */
export function togglePin(pins: Pin[], p: Pin): Pin[] {
  if (!valid(p)) return pins;
  if (isPinned(pins, p)) return pins.filter((x) => !samePin(x, p));
  return [...pins, { kind: p.kind, id: p.id, label: p.label }].slice(-MAX_PINS);
}

/** Keep the stored label in step with the item's current name (renames). */
export function relabelPin(pins: Pin[], p: Pin): Pin[] {
  return pins.map((x) => (samePin(x, p) && x.label !== p.label && valid(p) ? { ...x, label: p.label } : x));
}
