/**
 * Contract for the Issues inbox: issues derived from drift, rollouts, agents,
 * policies, commands, automation and rendered checks, ranked by severity,
 * with per-organization triage state (assignee, acknowledged, snoozed).
 * Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ListFilter, ListMeta } from "./lists";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
});

const ok = z.object({ ok: z.literal(true) });

export const IssueSeverity = z.enum(["critical", "high", "medium", "low"]);
export type IssueSeverity = z.infer<typeof IssueSeverity>;

export const IssueKind = z.enum(["crd_drift", "rollout_failed", "rollout_paused", "agent_silent", "policy_violation", "command_failed", "automation_failed", "rendered_check", "vulnerability", "exception_expiring", "agent_version_skew", "release_drift", "unsigned_image"]);
export type IssueKind = z.infer<typeof IssueKind>;

export const IssueStatus = z.enum(["open", "acknowledged", "snoozed"]);
export type IssueStatus = z.infer<typeof IssueStatus>;

/** Stable per issue, e.g. `drift:<clusterId>:<crd>`, `rollout-paused:<rolloutId>`, `silent:<clusterId>`. */
export const IssueKey = z.string().min(1).max(512);

export const Issue = z.object({
  key: z.string(),
  kind: IssueKind,
  severity: IssueSeverity,
  /** In force now: a snooze that ran out is open. */
  status: IssueStatus,
  title: z.string(),
  summary: z.string(),
  /** Where to look: the CRD, rollout, cluster, chart or settings page. */
  resource: z.object({ label: z.string(), href: z.string() }),
  clusters: z.array(z.object({ id: z.uuid(), name: z.string(), environment: z.string().nullable(), driver: z.enum(["flux", "argocd", "helm", "managed"]) })),
  environments: z.array(z.string()),
  drivers: z.array(z.enum(["flux", "argocd", "helm", "managed"])),
  firstSeenAt: z.iso.datetime(),
  assignee: z.object({ id: z.string(), name: z.string() }).nullable(),
  snoozedUntil: z.iso.datetime().nullable(),
  note: z.string().nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  /** Suggested next steps for the affected clusters' delivery drivers. */
  steps: z.array(z.string()),
  /** Set when the fix can't be undone (CRDs, overwritten hand edits). */
  irreversible: z.string().nullable(),
  /** When the issue goes away by itself. */
  resolves: z.string(),
  action: z.object({ label: z.string(), href: z.string() }).nullable(),
  /**
   * Vulnerability issues: the scanner's own severity for the CVE, and what raised the issue's priority above
   * it ("KEV", "EPSS 73%", "production"; empty when nothing did). Absent for other kinds.
   */
  scanner: z.object({ severity: z.enum(["critical", "high", "medium", "low", "unknown"]), raisedBy: z.array(z.string()) }).nullable().optional(),
  /**
   * Vulnerability issues: what the fix actions are built from (core/cve-actions): the CVE, the imported chart version
   * without it, the package fix, and where it was found. Absent for other kinds.
   */
  vulnerability: z
    .object({
      cve: z.string(),
      fix: z.object({ chartId: z.uuid(), chart: z.string(), version: z.string(), chartVersionId: z.uuid() }).nullable(),
      fixedIn: z.string().nullable(),
      sources: z.array(
        z.object({ kind: z.enum(["running", "pre-deploy", "in-cluster"]), chart: z.string().nullable(), chartId: z.uuid().nullable(), version: z.string().nullable(), chartVersionId: z.uuid().nullable(), images: z.array(z.string()) }),
      ),
    })
    .nullable()
    .optional(),
});
export type Issue = z.infer<typeof Issue>;

export const IssueList = z.object({
  issues: z.array(Issue),
  totals: z.object({ active: z.number().int(), open: z.number().int(), acknowledged: z.number().int(), snoozed: z.number().int(), mine: z.number().int(), all: z.number().int() }),
  environments: z.array(z.string()),
  /** Members of the organization, the only valid assignees. */
  members: z.array(z.object({ id: z.string(), name: z.string() })),
  /** Issues matching the filter. */
  matching: z.number().int().optional(),
  ...ListMeta,
});
export type IssueList = z.infer<typeof IssueList>;

export const IssueCounts = z.object({
  critical: z.number().int(),
  high: z.number().int(),
  medium: z.number().int(),
  low: z.number().int(),
  total: z.number().int(),
  /** Active issues per kind (kinds with none are left out), e.g. for the sidebar's Vulnerabilities count. */
  byKind: z.partialRecord(IssueKind, z.number().int()).default({}),
});
export type IssueCounts = z.infer<typeof IssueCounts>;

export const IssueFilter = z.object({
  severity: z.array(IssueSeverity).max(4).optional(),
  kind: IssueKind.optional(),
  /** active (default): open and acknowledged; snoozed issues stay hidden until the snooze runs out. */
  status: z.enum(["active", "open", "acknowledged", "snoozed", "all"]).default("active"),
  assignee: z.enum(["me", "unassigned"]).optional(),
  environment: z.string().max(63).optional(),
  q: z.string().max(200).optional(),
  /** The shared list filter (core/list-pages ISSUES). When given it replaces `status` (its own status facet decides). */
  filter: ListFilter.optional(),
});

const note = z.string().max(1000).optional();

export const issuesContract = {
  issues: {
    list: base.input(IssueFilter.default({ status: "active" })).output(IssueList),
    /** Active issues by severity (sidebar badge). */
    counts: base.output(IssueCounts),
    /** Assign to a member of your organization; null unassigns. */
    assign: base.input(z.object({ key: IssueKey, userId: z.string().min(1).max(255).nullable() })).output(ok),
    /** Hide until a time in the future (at most 90 days). */
    snooze: base.input(z.object({ key: IssueKey, until: z.iso.datetime({ offset: true }), note })).output(ok),
    acknowledge: base.input(z.object({ key: IssueKey, note })).output(ok),
    /** Clear an acknowledgement or snooze. */
    reopen: base.input(z.object({ key: IssueKey })).output(ok),
  },
};
