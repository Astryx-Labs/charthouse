/**
 * The global audit log (append-only).
 *
 * `recordAudit` and `listAudit` are the whole surface: there is no update or
 * delete, on purpose. Before/after snapshots and the request context go
 * through `sanitizeAuditData` first, which drops credential-looking keys,
 * values contents and ciphertext, and redacts token-shaped strings, so the
 * log never holds a secret even when a caller hands it one by mistake.
 *
 * The direct-delivery trail (`command_audit`: opt-ins, signed command
 * issue, lease and agent results) is not copied here; `listAudit` merges it
 * into the same timeline.
 */
import type { ListFilter } from "@charthouse/core/list-filter";
import { AUDIT } from "@charthouse/core/list-pages";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, gte, ilike, inArray, isNull, lt, lte, not, or, sql, type SQL } from "drizzle-orm";

import { DomainError } from "./errors";
import { visibleIn, type OrgId, type Visible } from "./scope";

const { auditEvents, commandAudit, clusters } = schema;

export type AuditActorKind = "person" | "automation" | "agent" | "token";
export type AuditActor = { kind: AuditActorKind; id?: string | null; label: string };

export type AuditInput = {
  actor: AuditActor;
  /** `<resource>.<verb>`: rollout.approve, cluster.register… */
  action: string;
  resourceType: string;
  resourceId?: string | null;
  resourceLabel?: string | null;
  summary: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  context?: Record<string, unknown> | null;
  environment?: string | null;
  clusterId?: string | null;
};

export type AuditFilter = {
  from?: string;
  to?: string;
  actorKinds?: AuditActorKind[];
  actor?: string;
  action?: string;
  resourceTypes?: string[];
  q?: string;
  /** The shared list filter (core/list-pages AUDIT), on top of the fields above. */
  list?: ListFilter;
};

export type AuditEventView = {
  id: string;
  occurredAt: string;
  actor: { kind: AuditActorKind; id: string | null; label: string };
  action: string;
  resourceType: string;
  resourceId: string | null;
  resourceLabel: string | null;
  summary: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  context: Record<string, unknown>;
  environment: string | null;
  cluster: { id: string; name: string } | null;
  source: "audit" | "commands";
};

// ---------------------------------------------------------------------------
// Sanitizing

export const REDACTED = "[redacted]";

/** Keys whose values are secret material or values contents. References (`credentialsRef`, `connection_ref`) are fine. */
const SENSITIVE_KEY = /token|secret|passw|passphrase|credential|private|cipher|encrypted|sops|kubeconfig|authorization|cookie|api_?key|signature|signed|^values$|values_?yaml|^data$|^stringdata$|hash$/i;
const REFERENCE_KEY = /(ref|_ref|reference|refs)$/i;

/** Strings that look like credentials or ciphertext wherever they appear. */
const SENSITIVE_VALUE = [
  /\bchk_[A-Za-z0-9_-]{8,}/, // Charthouse API token
  /\bchagent_[A-Za-z0-9_-]{8,}/, // agent token
  /AGE-SECRET-KEY-1[0-9A-Z]+/i, // age private key
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /ENC\[AES256_GCM,/, // SOPS ciphertext
  /^\s*sops:\s*$/m, // a SOPS-encrypted document
  /-----BEGIN AGE ENCRYPTED FILE-----/,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
];

const MAX_DEPTH = 5;
const MAX_KEYS = 50;
const MAX_ITEMS = 50;
const MAX_STRING = 500;

export const looksSecret = (s: string) => SENSITIVE_VALUE.some((re) => re.test(s));

function clean(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (looksSecret(value)) return REDACTED;
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_ITEMS).map((v) => clean(v, depth + 1));
    if (value.length > MAX_ITEMS) out.push(`… ${value.length - MAX_ITEMS} more`);
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, MAX_KEYS)) {
      if (v === undefined) continue;
      out[k] = SENSITIVE_KEY.test(k) && !REFERENCE_KEY.test(k) ? REDACTED : clean(v, depth + 1);
    }
    return out;
  }
  return null; // functions, symbols, bigints: not audit data
}

/** What may be stored as a before/after snapshot or context: no secrets, tokens, values contents or ciphertext; bounded in size. */
export function sanitizeAuditData(data: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!data) return null;
  return clean(data, 0) as Record<string, unknown>;
}

/** One-line texts (summary, labels): token-shaped substrings redacted, length capped. */
export function sanitizeAuditText(text: string, max = 1000): string {
  let out = text;
  for (const re of SENSITIVE_VALUE) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), REDACTED);
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

// ---------------------------------------------------------------------------
// Record

/** Append one event to the organization's log. A cluster outside the organization is NOT_FOUND. */
export async function recordAudit(db: Db, orgId: OrgId, event: AuditInput): Promise<{ id: string }> {
  let environment = event.environment ?? null;
  if (event.clusterId) {
    const [c] = await db
      .select({ environment: clusters.environment })
      .from(clusters)
      .where(and(eq(clusters.id, event.clusterId), eq(clusters.organizationId, orgId)));
    if (!c) throw new DomainError("NOT_FOUND", "Cluster not found");
    environment ??= c.environment;
  }
  const [row] = await db
    .insert(auditEvents)
    .values({
      organizationId: orgId,
      // Millisecond precision on purpose: cursors round-trip through JS dates.
      occurredAt: new Date(),
      actorKind: event.actor.kind,
      actorId: event.actor.id ?? null,
      actorLabel: sanitizeAuditText(event.actor.label, 200),
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId ?? null,
      resourceLabel: event.resourceLabel ? sanitizeAuditText(event.resourceLabel, 300) : null,
      summary: sanitizeAuditText(event.summary),
      before: sanitizeAuditData(event.before),
      after: sanitizeAuditData(event.after),
      context: sanitizeAuditData(event.context) ?? {},
      environment,
      clusterId: event.clusterId ?? null,
    })
    .returning({ id: auditEvents.id });
  return { id: row!.id };
}

/**
 * Record without failing the caller: the change it describes already happened. Errors are logged loudly
 * (they mean the audit trail has a gap) and swallowed.
 */
export async function tryRecordAudit(db: Db, orgId: OrgId, event: AuditInput): Promise<void> {
  try {
    await recordAudit(db, orgId, event);
  } catch (err) {
    console.error(`[audit] could not record ${event.action} on ${event.resourceType} ${event.resourceId ?? ""}`, err);
  }
}

// ---------------------------------------------------------------------------
// List

type Cursor = { us: string; id: string };

const encodeCursor = (c: Cursor) => Buffer.from(`${c.us}.${c.id}`).toString("base64url");
function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  const m = /^(\d{1,20})\.([0-9a-f-]{36})$/.exec(Buffer.from(raw, "base64url").toString());
  if (!m) throw new DomainError("NOT_FOUND", "Invalid cursor");
  return { us: m[1]!, id: m[2]! };
}

const likeEscape = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/** Microseconds since the epoch, exact (extract(epoch) is numeric). */
const micros = (col: unknown) => sql<string>`(extract(epoch from ${col}) * 1000000)::bigint::text`;
const fromMicros = (us: string) => sql`(timestamptz 'epoch' + ${us}::bigint * interval '1 microsecond')`;

// command_audit rows seen through the audit log's columns.
const cmdKind = sql<AuditActorKind>`(case ${commandAudit.actor} when 'agent' then 'agent' when 'charthouse' then 'automation' else 'person' end)`;
const cmdAction = sql<string>`('command.' || ${commandAudit.action})`;
const cmdResourceType = sql<string>`(case when ${commandAudit.action} in ('opt_in', 'opt_out') then 'cluster' else 'command' end)`;

// The shared list filter as SQL, per trail. `except` leaves one facet out (its value counts).
const FAILED_AUDIT = "\\.(failed|rejected|refused|denied|expired|aborted|cancelled|error)$";
const auditOutcome = sql<string>`(case when ${auditEvents.action} ~ ${FAILED_AUDIT} then 'failure' else 'success' end)`;
const cmdOutcome = sql<string>`(case when ${commandAudit.action} in ('failed', 'rejected', 'expired', 'cancelled') then 'failure' else 'success' end)`;

/** Exact values, and prefixes for values ending in "." (actions). */
function valuesMatch(col: SQL | Parameters<typeof eq>[0], values: string[], prefixes: boolean): SQL {
  const exact = prefixes ? values.filter((v) => !v.endsWith(".")) : values;
  const pre = prefixes ? values.filter((v) => v.endsWith(".")) : [];
  return or(...(exact.length ? [inArray(col as never, exact)] : []), ...pre.map((p) => sql`${col} like ${p.replace(/[\\%_]/g, (c) => `\\${c}`) + "%"}`))!;
}

type Cols = { actor: SQL | Parameters<typeof eq>[0]; action: SQL | Parameters<typeof eq>[0]; resource: SQL | Parameters<typeof eq>[0]; via: SQL | Parameters<typeof eq>[0]; outcome: SQL; at: Parameters<typeof gte>[0] };
const AUDIT_COLS = (): Cols => ({ actor: auditEvents.actorLabel, action: auditEvents.action, resource: auditEvents.resourceType, via: auditEvents.actorKind, outcome: auditOutcome, at: auditEvents.occurredAt });
const COMMAND_COLS = (): Cols => ({ actor: commandAudit.actor, action: cmdAction, resource: cmdResourceType, via: cmdKind, outcome: cmdOutcome, at: commandAudit.createdAt });

function listConds(list: ListFilter | undefined, cols: Cols, except?: string): (SQL | undefined)[] {
  if (!list) return [];
  const out: (SQL | undefined)[] = [];
  for (const key of ["actor", "action", "resource", "via", "outcome"] as const) {
    const sel = list.facets[key];
    if (key === except || !sel?.values.length) continue;
    const m = valuesMatch(cols[key], sel.values, key === "action");
    out.push(sel.op === "none" ? not(m) : m);
  }
  const at = list.ranges.at;
  if (at?.min && except !== "at") out.push(gte(cols.at, new Date(`${at.min}T00:00:00Z`)));
  if (at?.max && except !== "at") out.push(lt(cols.at, new Date(new Date(`${at.max}T00:00:00Z`).getTime() + 86_400_000)));
  return out;
}

/** Events about a cluster the caller doesn't see are hidden; events about no cluster stay. */
const auditVisible = (visible: Visible | undefined) => (visible ? or(isNull(auditEvents.clusterId), visibleIn(auditEvents.clusterId, visible)) : undefined);

function auditWhere(orgId: OrgId, f: AuditFilter, cursor: Cursor | null, except?: string, visible?: Visible): SQL {
  const t = auditEvents;
  const conds: (SQL | undefined)[] = [eq(t.organizationId, orgId), auditVisible(visible), ...listConds(f.list, AUDIT_COLS(), except)];
  if (f.from) conds.push(gte(t.occurredAt, new Date(f.from)));
  if (f.to) conds.push(lte(t.occurredAt, new Date(f.to)));
  if (f.actorKinds?.length) conds.push(inArray(t.actorKind, f.actorKinds));
  if (f.actor) conds.push(or(eq(t.actorLabel, f.actor), eq(t.actorId, f.actor)));
  if (f.action) conds.push(f.action.endsWith(".") ? sql`${t.action} like ${f.action.replace(/[\\%_]/g, (c) => `\\${c}`) + "%"}` : eq(t.action, f.action));
  if (f.resourceTypes?.length) conds.push(inArray(t.resourceType, f.resourceTypes));
  if (f.q) {
    const p = likeEscape(f.q);
    conds.push(or(ilike(t.summary, p), ilike(t.actorLabel, p), ilike(t.resourceLabel, p), ilike(t.resourceId, p), ilike(sql`${t.id}::text`, p)));
  }
  if (cursor) conds.push(sql`(${t.occurredAt}, ${t.id}) < (${fromMicros(cursor.us)}, ${cursor.id}::uuid)`);
  return and(...conds)!;
}

function commandWhere(orgId: OrgId, f: AuditFilter, cursor: Cursor | null, except?: string, visible?: Visible): SQL {
  const t = commandAudit;
  const conds: (SQL | undefined)[] = [eq(t.organizationId, orgId), visibleIn(t.clusterId, visible), ...listConds(f.list, COMMAND_COLS(), except)];
  if (f.from) conds.push(gte(t.createdAt, new Date(f.from)));
  if (f.to) conds.push(lte(t.createdAt, new Date(f.to)));
  if (f.actorKinds?.length) conds.push(inArray(cmdKind, f.actorKinds));
  if (f.actor) conds.push(eq(t.actor, f.actor));
  if (f.action) conds.push(f.action.endsWith(".") ? sql`${cmdAction} like ${f.action.replace(/[\\%_]/g, (c) => `\\${c}`) + "%"}` : eq(cmdAction, f.action));
  if (f.resourceTypes?.length) conds.push(inArray(cmdResourceType, f.resourceTypes));
  if (f.q) {
    const p = likeEscape(f.q);
    conds.push(or(ilike(t.message, p), ilike(t.actor, p), ilike(clusters.name, p), ilike(sql`${t.commandId}::text`, p), ilike(sql`${t.id}::text`, p)));
  }
  if (cursor) conds.push(sql`(${t.createdAt}, ${t.id}) < (${fromMicros(cursor.us)}, ${cursor.id}::uuid)`);
  return and(...conds)!;
}

/** Newest first. `cursor` is the previous page's `nextCursor`. Both trails, merged on (time, id). */
export async function listAudit(db: Db, orgId: OrgId, filters: AuditFilter = {}, cursor?: string, limit = 50, visible?: Visible): Promise<{ events: AuditEventView[]; nextCursor: string | null }> {
  const c = decodeCursor(cursor);
  const n = Math.min(Math.max(limit, 1), 200);
  // The command trail is only people (who opted in), the agent and Charthouse itself; never API tokens.
  const commandsApply = !filters.actorKinds?.length || filters.actorKinds.some((k) => k !== "token");

  const [own, cmds] = await Promise.all([
    db
      .select({ e: auditEvents, us: micros(auditEvents.occurredAt), clusterName: clusters.name })
      .from(auditEvents)
      .leftJoin(clusters, and(eq(clusters.id, auditEvents.clusterId), eq(clusters.organizationId, orgId)))
      .where(auditWhere(orgId, filters, c, undefined, visible))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(n + 1),
    commandsApply
      ? db
          .select({ a: commandAudit, us: micros(commandAudit.createdAt), clusterName: clusters.name, environment: clusters.environment, kind: cmdKind, action: cmdAction, resourceType: cmdResourceType })
          .from(commandAudit)
          .innerJoin(clusters, and(eq(clusters.id, commandAudit.clusterId), eq(clusters.organizationId, orgId)))
          .where(commandWhere(orgId, filters, c, undefined, visible))
          .orderBy(desc(commandAudit.createdAt), desc(commandAudit.id))
          .limit(n + 1)
      : Promise.resolve([]),
  ]);

  const merged: (AuditEventView & { us: string })[] = [
    ...own.map(({ e, us, clusterName }) => ({
      us,
      id: e.id,
      occurredAt: e.occurredAt.toISOString(),
      actor: { kind: e.actorKind, id: e.actorId, label: e.actorLabel },
      action: e.action,
      resourceType: e.resourceType,
      resourceId: e.resourceId,
      resourceLabel: e.resourceLabel,
      summary: e.summary,
      before: e.before ?? null,
      after: e.after ?? null,
      context: e.context ?? {},
      environment: e.environment,
      cluster: e.clusterId && clusterName ? { id: e.clusterId, name: clusterName } : null,
      source: "audit" as const,
    })),
    ...cmds.map(({ a, us, clusterName, environment, kind, action, resourceType }) => ({
      us,
      id: a.id,
      occurredAt: a.createdAt.toISOString(),
      actor: { kind, id: null, label: a.actor },
      action,
      resourceType,
      resourceId: resourceType === "cluster" ? a.clusterId : a.commandId,
      resourceLabel: resourceType === "cluster" ? clusterName : a.commandId ? `command ${a.commandId.slice(0, 8)}` : null,
      summary: a.message,
      before: null,
      after: null,
      context: { ...(a.commandId ? { commandId: a.commandId } : {}), ...(a.rolloutId ? { rolloutId: a.rolloutId } : {}) },
      environment,
      cluster: { id: a.clusterId, name: clusterName },
      source: "commands" as const,
    })),
  ];
  merged.sort((x, y) => (x.us === y.us ? (x.id < y.id ? 1 : x.id > y.id ? -1 : 0) : BigInt(y.us) > BigInt(x.us) ? 1 : -1));
  const page = merged.slice(0, n);
  const last = page[page.length - 1];
  const nextCursor = merged.length > n && last ? encodeCursor({ us: last.us, id: last.id }) : null;
  return { events: page.map(({ us: _us, ...e }) => e), nextCursor };
}

const AUDIT_FACET_TOP = 30;

/**
 * Value counts for the audit log's facets (core/list-pages AUDIT), each with the other filters applied, over
 * both trails. Bounded: the top values per facet and trail (GROUP BY ... LIMIT), merged.
 */
export async function auditCounts(db: Db, orgId: OrgId, filters: AuditFilter, visible?: Visible) {
  const facets = ["actor", "action", "resource", "via", "outcome"] as const;
  const commandsApply = !filters.actorKinds?.length || filters.actorKinds.some((k) => k !== "token");
  const out: Record<string, { values: { value: string; label?: string; count: number }[]; more: number }> = {};
  await Promise.all(
    facets.map(async (key) => {
      const a = AUDIT_COLS()[key];
      const c = COMMAND_COLS()[key];
      const [own, cmds] = await Promise.all([
        db
          .select({ v: sql<string>`${a}`, n: sql<number>`count(*)::int` })
          .from(auditEvents)
          .where(auditWhere(orgId, filters, null, key, visible))
          .groupBy(sql`1`)
          .orderBy(sql`2 desc`)
          .limit(AUDIT_FACET_TOP + 1),
        commandsApply
          ? db
              .select({ v: sql<string>`${c}`, n: sql<number>`count(*)::int` })
              .from(commandAudit)
              .innerJoin(clusters, and(eq(clusters.id, commandAudit.clusterId), eq(clusters.organizationId, orgId)))
              .where(commandWhere(orgId, filters, null, key, visible))
              .groupBy(sql`1`)
              .orderBy(sql`2 desc`)
              .limit(AUDIT_FACET_TOP + 1)
          : Promise.resolve([]),
      ]);
      const counts = new Map<string, number>();
      for (const r of [...own, ...cmds]) counts.set(r.v, (counts.get(r.v) ?? 0) + Number(r.n));
      const def = AUDIT.facets.find((f) => f.key === key)!;
      for (const o of def.options ?? []) if (!counts.has(o.value)) counts.set(o.value, 0);
      for (const v of filters.list?.facets[key]?.values ?? []) if (!counts.has(v)) counts.set(v, 0);
      const label = new Map((def.options ?? []).map((o) => [o.value, o.label]));
      let values = [...counts].map(([value, count]) => ({ value, count, ...(label.has(value) ? { label: label.get(value)! } : {}) }));
      if (def.options) values.sort((x, y) => def.options!.findIndex((o) => o.value === x.value) - def.options!.findIndex((o) => o.value === y.value));
      else values.sort((x, y) => y.count - x.count || x.value.localeCompare(y.value));
      const more = def.options ? 0 : Math.max(0, values.length - AUDIT_FACET_TOP);
      if (!def.options) values = values.slice(0, AUDIT_FACET_TOP);
      out[key] = { values, more };
    }),
  );
  return out;
}

/** Actions and resource types present in the organization's log, for filter menus. */
export async function auditFacets(db: Db, orgId: OrgId, visible?: Visible): Promise<{ actions: string[]; resourceTypes: string[] }> {
  const own = and(eq(auditEvents.organizationId, orgId), auditVisible(visible));
  const [actions, types, cmd] = await Promise.all([
    db.selectDistinct({ v: auditEvents.action }).from(auditEvents).where(own),
    db.selectDistinct({ v: auditEvents.resourceType }).from(auditEvents).where(own),
    db.selectDistinct({ action: cmdAction, type: cmdResourceType }).from(commandAudit).where(and(eq(commandAudit.organizationId, orgId), visibleIn(commandAudit.clusterId, visible))),
  ]);
  return {
    actions: [...new Set([...actions.map((r) => r.v), ...cmd.map((r) => r.action)])].sort(),
    resourceTypes: [...new Set([...types.map((r) => r.v), ...cmd.map((r) => r.type)])].sort(),
  };
}

// ---------------------------------------------------------------------------
// Export

export const EXPORT_LIMIT = 10_000;

/** A spreadsheet must not run a cell as a formula. */
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_HEAD = ["occurred_at", "id", "actor_kind", "actor", "action", "resource_type", "resource_id", "resource", "summary", "environment", "cluster", "ip", "user_agent", "before", "after", "source"];

/** The filtered log, newest first, at most EXPORT_LIMIT events. */
export async function exportAudit(db: Db, orgId: OrgId, filters: AuditFilter, format: "csv" | "json", visible?: Visible) {
  const events: AuditEventView[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (;;) {
    const page = await listAudit(db, orgId, filters, cursor, 200, visible);
    events.push(...page.events);
    if (events.length >= EXPORT_LIMIT) {
      truncated = events.length > EXPORT_LIMIT || !!page.nextCursor;
      events.length = Math.min(events.length, EXPORT_LIMIT);
      break;
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  if (format === "json") {
    return { filename: `charthouse-audit-${stamp}.json`, contentType: "application/json", body: JSON.stringify({ exportedAt: new Date().toISOString(), truncated, events }, null, 2), count: events.length, truncated };
  }
  const lines = [CSV_HEAD.join(",")];
  for (const e of events) {
    lines.push(
      [e.occurredAt, e.id, e.actor.kind, e.actor.label, e.action, e.resourceType, e.resourceId, e.resourceLabel, e.summary, e.environment, e.cluster?.name, e.context.ip, e.context.userAgent, e.before, e.after, e.source].map(csvCell).join(","),
    );
  }
  return { filename: `charthouse-audit-${stamp}.csv`, contentType: "text/csv; charset=utf-8", body: lines.join("\n") + "\n", count: events.length, truncated };
}
