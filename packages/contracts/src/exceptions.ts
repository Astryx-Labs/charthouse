/**
 * Contract for exceptions ("accept with a reason"): accepting a misconfiguration finding at one of three scopes
 * (an object, a release on a cluster, a chart on every cluster) with a reason and an expiry, its second approver
 * (High and critical in production), renewal, revocation and history; the per-organization policy (longest
 * acceptance per severity, second-approver rule, who accepts chart-wide); and one list of every exception,
 * misconfiguration acceptances and CVE "not affected" decisions together.
 * Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
  INVALID_CHART: { status: 422, message: "Invalid input", data: z.object({ problems: z.array(z.object({ field: z.string(), message: z.string() })) }) },
});

const ok = z.object({ ok: z.literal(true) });

export const ReasonKind = z.enum(["compensating_control", "false_positive", "accepted_risk", "does_not_apply"]);
export type ReasonKind = z.infer<typeof ReasonKind>;
export const ExceptionScope = z.enum(["object", "release", "chart"]);
export type ExceptionScope = z.infer<typeof ExceptionScope>;
export const ExceptionStatus = z.enum(["active", "expires_soon", "pending_approval", "fixed", "expired", "revoked", "closed"]);
export type ExceptionStatus = z.infer<typeof ExceptionStatus>;
export const ExceptionKind = z.enum(["misconfiguration", "cve", "signature"]);
export type ExceptionKind = z.infer<typeof ExceptionKind>;

export const ExceptionPolicy = z.object({
  /** Longest acceptance for High and critical, in days. */
  maxDaysHigh: z.number().int().min(1).max(365),
  /** Longest acceptance for medium and low, in days. */
  maxDaysOther: z.number().int().min(1).max(365),
  secondApprover: z.enum(["high_in_production", "high_everywhere", "never"]),
  /** Who may accept (and renew or revoke) chart-wide acceptances. */
  chartScope: z.enum(["admins", "members"]),
});
export type ExceptionPolicy = z.infer<typeof ExceptionPolicy>;

const ReleaseRef = z.object({ clusterId: z.uuid(), managedBy: z.enum(["helm", "flux", "argocd"]), namespace: z.string().min(1).max(253), name: z.string().min(1).max(253) });

export const Exception = z.object({
  id: z.uuid(),
  kind: ExceptionKind,
  /** The rule id (misconfiguration) or the CVE id. */
  finding: z.string(),
  title: z.string(),
  severity: z.enum(["critical", "high", "medium", "low", "unknown"]).nullable(),
  /** chart and image: CVE decisions; object, release, chart: misconfiguration acceptances; digest: signature exceptions (one digest, one environment). */
  scope: z.enum(["object", "release", "chart", "image", "digest"]),
  covers: z.object({
    /** One line: "storefront · Deployment/api", "chart traefik · every cluster", "ghcr.io/acme/api image". */
    label: z.string(),
    chart: z.string().nullable(),
    cluster: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    release: ReleaseRef.nullable(),
    object: z.object({ kind: z.string(), name: z.string(), namespace: z.string().nullable() }).nullable(),
    container: z.string().nullable(),
    image: z.string().nullable(),
    /** Signature exceptions: the digest it lets through. */
    digest: z.string().nullable().default(null),
  }),
  /** not_affected: a CVE decision. */
  reasonKind: z.enum(["compensating_control", "false_positive", "accepted_risk", "does_not_apply", "not_affected"]),
  reason: z.string(),
  requestedBy: z.string(),
  createdAt: z.iso.datetime(),
  approvedBy: z.string().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  /** Recorded as the organization's only member (its owner) instead of a second approver. */
  soloOwner: z.boolean(),
  /** It needed (or needs) a second approver. */
  secondApprover: z.boolean(),
  environment: z.string().nullable(),
  production: z.boolean(),
  /** null: no expiry (CVE decisions carried over). */
  expiresAt: z.iso.datetime().nullable(),
  status: ExceptionStatus,
  /** Findings it covers right now; null when not checked (CVE decisions). */
  matches: z.number().int().nullable(),
  /** A renewal waiting for its second approver (the acceptance applies until its current expiry meanwhile). */
  pendingRenewal: z.object({ reasonKind: ReasonKind, reason: z.string(), expiresAt: z.iso.datetime(), requestedBy: z.string() }).nullable(),
  revokedAt: z.iso.datetime().nullable(),
  revokedBy: z.string().nullable(),
  revokeNote: z.string().nullable(),
});
export type Exception = z.infer<typeof Exception>;

export const ExceptionEvent = z.object({
  kind: z.enum(["accepted", "approved", "renewal_requested", "renewed", "revoked", "expired"]),
  actor: z.string(),
  note: z.string().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  at: z.iso.datetime(),
});
export type ExceptionEvent = z.infer<typeof ExceptionEvent>;

export const ExceptionDetail = Exception.extend({
  history: z.array(ExceptionEvent),
  /** What the viewer may do with it. */
  viewer: z.object({ canApprove: z.boolean(), approveProblem: z.string().nullable(), canChange: z.boolean() }),
});
export type ExceptionDetail = z.infer<typeof ExceptionDetail>;

export const ExceptionList = z.object({
  items: z.array(Exception),
  totals: z.object({
    all: z.number().int(),
    misconfiguration: z.number().int(),
    cve: z.number().int(),
    signature: z.number().int().default(0),
    /** Misconfiguration acceptances in force (they keep findings from failing). */
    applying: z.number().int(),
    expiresSoon: z.number().int(),
    pendingApproval: z.number().int(),
  }),
  policy: ExceptionPolicy,
});
export type ExceptionList = z.infer<typeof ExceptionList>;

/** Either a number of days from now or a date. */
const Expiry = { days: z.number().int().min(1).max(365).optional(), expiresAt: z.iso.datetime().optional() };
const Reason = { reasonKind: ReasonKind, reason: z.string().trim().min(20).max(2000) };

export const AcceptInput = z.object({
  rule: z.string().min(1).max(63),
  scope: ExceptionScope,
  /** object and release scope. */
  release: ReleaseRef.optional(),
  /** object scope. */
  object: z.object({ kind: z.string().min(1).max(63), name: z.string().min(1).max(253), namespace: z.string().max(253).nullable() }).optional(),
  container: z.string().max(253).nullable().optional(),
  /** chart scope: the chart's name. */
  chart: z.string().min(1).max(253).optional(),
  ...Reason,
  ...Expiry,
});
export type AcceptInput = z.infer<typeof AcceptInput>;

export const exceptionsContract = {
  exceptions: {
    /** Every exception: misconfiguration acceptances and CVE "not affected" decisions. `status: current` hides revoked, closed and long-expired ones. */
    list: base
      .input(z.object({ kind: z.enum(["all", "misconfiguration", "cve", "signature"]).default("all"), status: z.enum(["current", "all"]).default("current") }).default({ kind: "all", status: "current" }))
      .output(ExceptionList),
    /** One misconfiguration acceptance with its history. */
    get: base.input(z.object({ id: z.uuid() })).output(ExceptionDetail),
    /** Accept a misconfiguration finding with a reason and an expiry. Chart scope: owners and admins (a policy setting). */
    accept: base.input(AcceptInput).output(z.object({ id: z.uuid(), status: ExceptionStatus, soloOwner: z.boolean() })),
    /** Approve a pending acceptance or renewal (owners and admins; never the requester unless solo owner, never solo by API token). */
    approve: base.input(z.object({ id: z.uuid() })).output(z.object({ status: ExceptionStatus, soloOwner: z.boolean() })),
    /** Renew: asks for the reason again; a second approver again where the rule needs one. */
    renew: base.input(z.object({ id: z.uuid(), ...Reason, ...Expiry })).output(z.object({ status: ExceptionStatus, pendingApproval: z.boolean() })),
    revoke: base.input(z.object({ id: z.uuid(), note: z.string().trim().min(3).max(500) })).output(ok),
    policy: base.input(z.object({}).default({})).output(ExceptionPolicy.extend({ updatedBy: z.string().nullable(), updatedAt: z.iso.datetime().nullable() })),
    /** Owners and admins. */
    savePolicy: base.input(ExceptionPolicy).output(ok),
  },
};
