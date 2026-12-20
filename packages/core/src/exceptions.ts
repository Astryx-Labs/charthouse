/**
 * Exceptions ("accept with a reason"): the rules for accepting a misconfiguration finding, its approval,
 * expiry and status, and which findings an acceptance covers. Pure: the facts come from
 * packages/domain/src/exceptions.ts.
 *
 * An acceptance covers one rule at one of three scopes:
 *   object    one object (and container) of one release on one cluster
 *   release   every object of one release on one cluster, including ones a later version adds
 *   chart     every release of a chart on every cluster (owners and admins only, by default)
 *
 * It always expires (High and critical at most `maxDaysHigh`, others `maxDaysOther`), needs a reason of at
 * least 20 characters, and, for High and critical in a production environment, a second owner or admin to
 * approve it (the organization's only member, its owner, is recorded as a solo-owner acceptance instead; the
 * rollout solo-approval rule, `soloApproval` in ./rollout.ts). Status is computed on read, so an expired
 * acceptance stops applying with no job.
 */
import type { MisconfigSeverity } from "./misconfig";
import { environmentRank, soloApproval } from "./rollout";

export const EXCEPTION_SCOPES = ["object", "release", "chart"] as const;
export type ExceptionScope = (typeof EXCEPTION_SCOPES)[number];

export const REASON_KINDS = ["compensating_control", "false_positive", "accepted_risk", "does_not_apply"] as const;
export type ReasonKind = (typeof REASON_KINDS)[number];
export const REASON_LABEL: Record<ReasonKind, string> = { compensating_control: "Compensating control", false_positive: "False positive", accepted_risk: "Accepted risk", does_not_apply: "Doesn't apply" };

/** What a reason must at least say. */
export const MIN_REASON = 20;

const DAY = 24 * 60 * 60 * 1000;
/** "Expires soon" in the list from this close. */
export const EXPIRES_SOON_MS = 14 * DAY;
/** The Issues inbox raises "acceptance expires in 7 days" from this close. */
export const EXPIRY_ISSUE_MS = 7 * DAY;
/** An acceptance that matches nothing (the fix landed) closes itself after this long. */
export const FIXED_CLOSES_AFTER_MS = 7 * DAY;

export const SECOND_APPROVER_RULES = ["high_in_production", "high_everywhere", "never"] as const;
export type SecondApproverRule = (typeof SECOND_APPROVER_RULES)[number];

export type ExceptionPolicy = {
  /** Longest acceptance for High and critical findings, in days. */
  maxDaysHigh: number;
  /** Longest acceptance for medium and low findings, in days. */
  maxDaysOther: number;
  secondApprover: SecondApproverRule;
  /** Who may accept chart-wide (every cluster). */
  chartScope: "admins" | "members";
};

export const DEFAULT_EXCEPTION_POLICY: ExceptionPolicy = { maxDaysHigh: 90, maxDaysOther: 180, secondApprover: "high_in_production", chartScope: "admins" };
/** Bounds for the policy itself. */
export const POLICY_MAX_DAYS = 365;

export const isHigh = (s: MisconfigSeverity): boolean => s === "critical" || s === "high";
/** Same production ranking as Issues and rollouts. */
export const isProductionEnvironment = (env: string | null): boolean => env !== null && environmentRank(env) >= 5;

export function maxDays(severity: MisconfigSeverity, policy: ExceptionPolicy): number {
  return isHigh(severity) ? policy.maxDaysHigh : policy.maxDaysOther;
}

/** The expiry Charthouse proposes: 90 days, or the policy's maximum when that is shorter. */
export function defaultDays(severity: MisconfigSeverity, policy: ExceptionPolicy): number {
  return Math.min(90, maxDays(severity, policy));
}

/** Does accepting this need a second owner or admin? */
export function needsSecondApprover(severity: MisconfigSeverity, production: boolean, policy: ExceptionPolicy): boolean {
  if (!isHigh(severity)) return false;
  if (policy.secondApprover === "never") return false;
  return policy.secondApprover === "high_everywhere" || production;
}

/**
 * The expiry date for `days` from now or an explicit date, or a problem: in the future, and no later than
 * the policy allows for the severity.
 */
export function resolveExpiry(input: { days?: number; expiresAt?: Date }, severity: MisconfigSeverity, policy: ExceptionPolicy, now: Date): { expiresAt: Date } | { problem: string } {
  const max = maxDays(severity, policy);
  const at = input.expiresAt ?? (input.days !== undefined ? new Date(now.getTime() + input.days * DAY) : null);
  if (!at || Number.isNaN(at.getTime())) return { problem: "Pick when it expires" };
  if (at.getTime() <= now.getTime()) return { problem: "The expiry has to be in the future" };
  // A day of slack so "90 days" picked late in the day isn't refused against a 90-day maximum.
  if (at.getTime() > now.getTime() + max * DAY + DAY) return { problem: `${isHigh(severity) ? "High and critical findings" : "Findings of this severity"} can be accepted for ${max} days at most (a policy setting)` };
  return { expiresAt: at };
}

/** A problem with the reason, or null. */
export function reasonProblem(reason: string): string | null {
  return reason.trim().length < MIN_REASON ? `Say why, in at least ${MIN_REASON} characters: people see it next to the finding and in the audit log` : null;
}

/**
 * How an acceptance that needs a second approver is recorded when the actor accepts it: pending, or
 * active as a solo-owner acceptance when the actor is the organization's only member and its owner (never
 * through an API token). Same rule as a rollout's solo-owner approval.
 */
export function acceptanceApproval(input: { needsSecond: boolean; members: number; actorRole: string | null; viaToken: boolean }): { status: "active" | "pending"; solo: boolean } {
  if (!input.needsSecond) return { status: "active", solo: false };
  if (input.viaToken) return { status: "pending", solo: false };
  const solo = soloApproval({ members: input.members, actorRole: input.actorRole, actorIsDrafter: true, drivers: [] });
  return solo.allowed ? { status: "active", solo: true } : { status: "pending", solo: false };
}

/** May this actor approve a pending acceptance (or renewal)? Owners and admins, never the requester unless solo owner. */
export function approvalProblem(input: { actorId: string; requestedBy: string; actorRole: string | null; members: number; viaToken: boolean }): { solo: boolean } | { problem: string } {
  if (input.actorRole !== "owner" && input.actorRole !== "admin") return { problem: "Only owners and admins approve acceptances" };
  if (input.actorId !== input.requestedBy) return { solo: false };
  if (input.viaToken) return { problem: "You asked for it: a solo-owner acceptance can't be approved with an API token" };
  const solo = soloApproval({ members: input.members, actorRole: input.actorRole, actorIsDrafter: true, drivers: [] });
  return solo.allowed ? { solo: true } : { problem: "You asked for it: another owner or admin has to approve it" };
}

// ---------------------------------------------------------------------------
// Status

export const EXCEPTION_STATUSES = ["active", "expires_soon", "pending_approval", "fixed", "expired", "revoked", "closed"] as const;
export type ExceptionStatus = (typeof EXCEPTION_STATUSES)[number];

export type StatusFacts = {
  state: "pending" | "active" | "revoked";
  expiresAt: Date | null;
  /** Findings it covers right now; null when not known (it isn't checked). */
  matches: number | null;
  /** When it stopped matching anything; null while it matches. */
  unmatchedSince: Date | null;
};

/** The status in force now. Expiry wins over everything but revocation, so nothing expired ever applies. */
export function exceptionStatus(e: StatusFacts, now: Date): ExceptionStatus {
  if (e.state === "revoked") return "revoked";
  if (e.expiresAt && e.expiresAt.getTime() <= now.getTime()) return "expired";
  if (e.state === "pending") return "pending_approval";
  if (e.matches === 0) return e.unmatchedSince && now.getTime() - e.unmatchedSince.getTime() >= FIXED_CLOSES_AFTER_MS ? "closed" : "fixed";
  if (e.expiresAt && e.expiresAt.getTime() - now.getTime() <= EXPIRES_SOON_MS) return "expires_soon";
  return "active";
}

/** Does it keep findings from failing and from holding rollouts? Only an approved, unexpired, unrevoked one. */
export function applies(e: Pick<StatusFacts, "state" | "expiresAt">, now: Date): boolean {
  return e.state === "active" && (!e.expiresAt || e.expiresAt.getTime() > now.getTime());
}

// ---------------------------------------------------------------------------
// Matching

export type ExceptionTarget = {
  rule: string;
  /** digest: a signature exception (core/signatures), never a misconfiguration acceptance. */
  scope: ExceptionScope | "digest";
  /** chart scope: the chart's name. */
  chart: string | null;
  /** object and release scope. */
  clusterId: string | null;
  namespace: string | null;
  release: string | null;
  /** object scope. */
  objectKind: string | null;
  objectName: string | null;
  objectNamespace: string | null;
  container: string | null;
};

export type FindingOccurrence = {
  rule: string;
  release: { clusterId: string; namespace: string; name: string; chart: string };
  object: { kind: string; name: string; namespace: string | null };
  container: string | null;
};

/** Does the acceptance cover this finding? (Applicability, expiry and approval are `applies`'s job.) */
export function covers(e: ExceptionTarget, f: FindingOccurrence): boolean {
  if (e.rule !== f.rule || e.scope === "digest") return false;
  if (e.scope === "chart") return e.chart === f.release.chart;
  if (e.clusterId !== f.release.clusterId || e.namespace !== f.release.namespace || e.release !== f.release.name) return false;
  if (e.scope === "release") return true;
  // The object's namespace isn't compared: inside one release, kind and name identify it, and a chart rendered
  // with its defaults (the version's scan) puts objects in a scratch namespace rather than the release's.
  return e.objectKind === f.object.kind && e.objectName === f.object.name && (e.container ?? null) === (f.container ?? null);
}

/** The first acceptance that covers the finding, or null. */
export function coveringException<E extends ExceptionTarget>(exceptions: readonly E[], f: FindingOccurrence): E | null {
  return exceptions.find((e) => covers(e, f)) ?? null;
}

/** "in 83 days", "in 6 days", "today", "3 days ago". */
export function relativeDays(at: Date, now: Date): string {
  const days = Math.round((at.getTime() - now.getTime()) / DAY);
  if (days === 0) return "today";
  if (days > 0) return `in ${days} day${days === 1 ? "" : "s"}`;
  return `${-days} day${days === -1 ? "" : "s"} ago`;
}
