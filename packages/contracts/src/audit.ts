/**
 * The global audit log: every change by people, automation, agents and API
 * tokens, append-only. The contract has list and export only; there is no
 * way to edit or delete an event. Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ListFilter, ListMeta } from "./lists";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
});

export const AuditActorKind = z.enum(["person", "automation", "agent", "token"]);
export type AuditActorKind = z.infer<typeof AuditActorKind>;

export const AuditEvent = z.object({
  id: z.uuid(),
  occurredAt: z.iso.datetime(),
  actor: z.object({ kind: AuditActorKind, id: z.string().nullable(), label: z.string() }),
  /** `<resource>.<verb>`: rollout.approve, cluster.register, command.succeeded… */
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  resourceLabel: z.string().nullable(),
  summary: z.string(),
  /** Sanitized snapshots: never secrets, tokens, values contents or ciphertext. */
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
  /** Request metadata (ip, user agent, via) and the policy involved. */
  context: z.record(z.string(), z.unknown()),
  environment: z.string().nullable(),
  cluster: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  /** `audit`: the audit log itself; `commands`: the direct-delivery command trail, shown here too. */
  source: z.enum(["audit", "commands"]),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

export const AuditFilter = z.object({
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  actorKinds: z.array(AuditActorKind).max(4).optional(),
  /** Actor label or id, exact. */
  actor: z.string().max(200).optional(),
  /** Exact action, or a prefix ending in "." ("rollout."). */
  action: z.string().max(100).optional(),
  resourceTypes: z.array(z.string().max(50)).max(20).optional(),
  /** Substring of the summary, actor, resource label or id. */
  q: z.string().max(200).optional(),
});
export type AuditFilter = z.infer<typeof AuditFilter>;

export const AUDIT_EXPORT_LIMIT = 10_000;

export const auditContract = {
  audit: {
    /** Newest first, cursor-paged. */
    list: base
      .input(AuditFilter.extend({ /** core/list-pages AUDIT, on top of the fields above. */ filter: ListFilter.optional(), cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(200).default(50) }))
      .output(
        z.object({
          events: z.array(AuditEvent),
          nextCursor: z.string().nullable(),
          /** Actions and resource types that occur in the organization's log, for the filter menus. */
          facets: z.object({ actions: z.array(z.string()), resourceTypes: z.array(z.string()) }),
          /** Value counts per facet of the shared filter (only with `filter`). */
          counts: ListMeta.facets,
        }),
      ),
    /** The filtered log as CSV or JSON, newest first, capped at AUDIT_EXPORT_LIMIT events. */
    export: base
      .input(AuditFilter.extend({ filter: ListFilter.optional(), format: z.enum(["csv", "json"]).default("csv") }))
      .output(z.object({ filename: z.string(), contentType: z.string(), body: z.string(), count: z.number().int(), truncated: z.boolean() })),
  },
};
