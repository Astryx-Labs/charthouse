/**
 * The audit log's URL: the shared list filter (core/list-pages AUDIT; old `range`, `kind` and `type` links
 * map onto it) plus the cursor. No default time range: the newest events come first, all of them.
 */
import type { ListFilter } from "@charthouse/contracts";
import { listQueryParams, parseListQuery } from "@charthouse/core/list-filter";
import { AUDIT } from "@charthouse/core/list-pages";

type SP = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

export type AuditQuery = { filter: ListFilter; cursor?: string };

export function parseAuditQuery(sp: SP): AuditQuery {
  return { filter: parseListQuery(AUDIT, sp), cursor: one(sp.cursor) };
}

/** Search params for these filters (cursor and extras optional). */
export function auditParams(q: AuditQuery, extra: Record<string, string> = {}): URLSearchParams {
  const p = listQueryParams(AUDIT, q.filter);
  if (q.cursor) p.set("cursor", q.cursor);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

export const auditHref = (q: AuditQuery, extra: Record<string, string> = {}) => {
  const s = auditParams(q, extra).toString();
  return s ? `/audit?${s}` : "/audit";
};
