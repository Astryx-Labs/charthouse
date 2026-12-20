/**
 * Single-operator mode: a one-person organization on direct drivers (helm, managed).
 *
 * Direct drivers have no Git review behind them, so Charthouse's approvals are their only gate (AGENTS.md):
 * normally the drafter of a plan never approves it, and solo-owner approval (core/rollout soloApproval) stays
 * GitOps-only. A one-person organization on helm/managed would then never be able to ship, remove or adopt.
 *
 * Single-operator mode is the explicit way through, and it keeps the gate a gate:
 * - off by default; only the owner turns it on, never through an API token, and only while the organization
 *   has exactly one member and no pending invitation; turning it on or off is audited;
 * - every direct plan shows a warning banner while it's on;
 * - the owner approves their own direct plan only after re-entering their password (or, without a password, a
 *   fresh sign-in) and typing the plan's direct cluster names, every time; never through an API token;
 * - each such approval is recorded in command_audit (per cluster) and the audit log as `soloOperator: true`;
 * - inviting someone, or a second member joining, turns it off, with the reason kept for the Settings notice.
 */
import { isDirectDriver, soloApproval, soloConfirmPhrase } from "@charthouse/core/rollout";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, gt } from "drizzle-orm";

import { tryRecordAudit, type AuditActor } from "./audit";
import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { orgDirectSettings, member, invitation, account, rolloutTargets, clusters, commandAudit } = schema;

type Actor = { id: string; name: string };

async function settingsRow(db: Db, orgId: OrgId) {
  const [row] = await db.select().from(orgDirectSettings).where(eq(orgDirectSettings.organizationId, orgId));
  return row ?? null;
}

export async function singleOperatorEnabled(db: Db, orgId: OrgId): Promise<boolean> {
  return (await settingsRow(db, orgId))?.singleOperator ?? false;
}

async function members(db: Db, orgId: OrgId) {
  return db.select({ userId: member.userId, role: member.role }).from(member).where(eq(member.organizationId, orgId));
}

async function pendingInvitations(db: Db, orgId: OrgId, now = new Date()) {
  return db
    .select({ id: invitation.id })
    .from(invitation)
    .where(and(eq(invitation.organizationId, orgId), eq(invitation.status, "pending"), gt(invitation.expiresAt, now)));
}

/** Why the actor can't turn single-operator mode on right now, or null. */
function enableProblem(input: { members: number; actorRole: string | null; pending: number; viaToken: boolean }): string | null {
  if (input.viaToken) return "Single-operator mode can't be changed with an API token";
  if (input.actorRole !== "owner") return "Only the organization's owner can turn on single-operator mode";
  if (input.members !== 1) return `Single-operator mode needs the organization to have exactly one member (it has ${input.members})`;
  if (input.pending) return "An invitation is pending: revoke it first, or let the second person approve direct plans";
  return null;
}

/** For Settings: the mode, who set it, and whether this viewer may turn it on. */
export async function getSingleOperator(db: Db, orgId: OrgId, viewer: { id: string; viaToken?: boolean }) {
  const row = await settingsRow(db, orgId);
  const list = await members(db, orgId);
  const pending = await pendingInvitations(db, orgId);
  const problem = enableProblem({ members: list.length, actorRole: list.find((m) => m.userId === viewer.id)?.role ?? null, pending: pending.length, viaToken: !!viewer.viaToken });
  return {
    enabled: row?.singleOperator ?? false,
    by: row?.singleOperatorBy ?? null,
    at: row?.singleOperatorAt?.toISOString() ?? null,
    offReason: row?.singleOperator ? null : (row?.offReason ?? null),
    members: list.length,
    canEnable: problem === null,
    problem,
  };
}

/** Turn single-operator mode on or off (owner only, never via a token; on needs exactly one member). Returns the new view; the API audits it. */
export async function setSingleOperator(db: Db, orgId: OrgId, enabled: boolean, actor: Actor, opts: { viaToken?: boolean } = {}) {
  const list = await members(db, orgId);
  const role = list.find((m) => m.userId === actor.id)?.role ?? null;
  if (opts.viaToken) throw new DomainError("CONFLICT", "Single-operator mode can't be changed with an API token");
  if (role !== "owner") throw new DomainError("CONFLICT", "Only the organization's owner can change single-operator mode");
  if (enabled) {
    const problem = enableProblem({ members: list.length, actorRole: role, pending: (await pendingInvitations(db, orgId)).length, viaToken: false });
    if (problem) throw new DomainError("CONFLICT", problem);
  }
  const values = { singleOperator: enabled, singleOperatorBy: actor.name, singleOperatorAt: new Date(), offReason: null };
  await db.insert(orgDirectSettings).values({ organizationId: orgId, ...values }).onConflictDoUpdate({ target: orgDirectSettings.organizationId, set: values });
  return getSingleOperator(db, orgId, { id: actor.id });
}

/**
 * Someone was invited, or a second member joined: single-operator mode turns off, with the reason kept for the
 * Settings notice and an audit entry. Never throws (it runs in auth hooks). Returns whether it was on.
 */
export async function turnOffForNewMember(db: Db, orgId: OrgId, reason: string, actor: AuditActor): Promise<boolean> {
  try {
    const row = await settingsRow(db, orgId);
    if (!row?.singleOperator) return false;
    await db.update(orgDirectSettings).set({ singleOperator: false, singleOperatorBy: "charthouse", singleOperatorAt: new Date(), offReason: reason }).where(eq(orgDirectSettings.organizationId, orgId));
    await tryRecordAudit(db, orgId, {
      actor,
      action: "organization.single_operator",
      resourceType: "organization",
      resourceId: orgId,
      summary: `Single-operator mode turned off: ${reason}. Direct-driver plans need a second approver again`,
      before: { singleOperator: true },
      after: { singleOperator: false },
    });
    return true;
  } catch (err) {
    console.error("[single-operator] could not turn off", (err as Error).message);
    return false;
  }
}

/**
 * Solo approval for this actor on this rollout (core/rollout soloApproval), with what a single-operator approval
 * of a direct plan must confirm: the phrase (direct cluster names) and the clusters it covers.
 */
export async function soloFor(db: Db, r: { id: string; organizationId: OrgId; createdBy: string }, actorId: string | null) {
  const list = await members(db, r.organizationId);
  const targets = await db
    .select({ clusterId: clusters.id, name: clusters.name, driver: clusters.driver })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id));
  const direct = targets.filter((t) => isDirectDriver(t.driver));
  const out = soloApproval({
    members: list.length,
    actorRole: list.find((m) => m.userId === actorId)?.role ?? null,
    actorIsDrafter: r.createdBy === actorId,
    drivers: [...new Set(targets.map((t) => t.driver))],
    singleOperator: await singleOperatorEnabled(db, r.organizationId),
  });
  return { allowed: out.allowed, reason: out.reason, confirm: !!out.confirm, phrase: out.confirm ? soloConfirmPhrase(direct.map((d) => d.name)) : null, clusters: direct.map((d) => d.name), clusterIds: direct.map((d) => d.clusterId) };
}

/** Does this user sign in with a password (Better Auth's credential account)? Without one, a fresh sign-in confirms instead. */
export async function hasPassword(db: Db, userId: string): Promise<boolean> {
  const [row] = await db.select({ id: account.id }).from(account).where(and(eq(account.userId, userId), eq(account.providerId, "credential"))).limit(1);
  return !!row;
}

/** What the rollout page needs: may the viewer approve their own plan, and what must they confirm. */
export async function soloView(db: Db, r: { id: string; organizationId: OrgId; createdBy: string }, viewerId: string | null) {
  const s = await soloFor(db, r, viewerId);
  return { allowed: s.allowed, reason: s.reason, confirm: s.confirm && s.phrase && viewerId ? { phrase: s.phrase, password: await hasPassword(db, viewerId) } : null };
}

/** command_audit, one entry per direct cluster: a single-operator approval (`soloOperator: true`). */
export async function recordSoloOperatorApproval(db: Db, r: { id: string; ref: string; organizationId: OrgId }, actor: Actor, clusterIds: string[]) {
  for (const clusterId of clusterIds) {
    await db.insert(commandAudit).values({
      organizationId: r.organizationId,
      clusterId,
      rolloutId: r.id,
      actor: actor.name,
      action: "solo_approved",
      message: `soloOperator: true. ${actor.name} approved their own plan ${r.ref} in single-operator mode, after re-entering their password and typing the cluster names`,
    });
  }
}

/** Wrong passwords on re-authentication: at most 5 per person per 15 minutes, then refused until the window passes. */
export function reauthLimiter(max = 5, windowMs = 15 * 60_000, clock: () => number = Date.now) {
  const fails = new Map<string, number[]>();
  const recent = (key: string) => (fails.get(key) ?? []).filter((t) => clock() - t < windowMs);
  return {
    allowed: (key: string) => recent(key).length < max,
    fail: (key: string) => void fails.set(key, [...recent(key), clock()]),
  };
}
