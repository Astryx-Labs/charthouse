/**
 * Roles and access over the database: who someone is (their grants), teams,
 * role bindings, SSO group mappings, and the checks every procedure runs.
 * The rules themselves are pure (core/access.ts); this loads what they need.
 *
 * A person's grants are the union of their organization role (Better Auth
 * member.role; "member" reads as Operator) and every role binding given to
 * them directly or to a team they're in. An API token is checked as its level
 * and scope intersected with its creator's CURRENT grants, so shrinking a
 * person's access shrinks their tokens at once.
 *
 * Everything takes the organization; teams, bindings, mappings and clusters
 * of another organization are NOT_FOUND.
 */
import {
  ACTIONS,
  bindingProblem,
  check,
  decide,
  describeScope,
  describeSource,
  isClusterAction,
  isWholeOrg,
  normalizeScope,
  rolesFromMember,
  selfApprovalRule,
  visibleClusterIds,
  type AccessResult,
  type Action,
  type BindableRole,
  type ClusterFacts,
  type Decision,
  type ExplainContext,
  type Grant,
  type Role,
  type Scope,
  type Subject,
  type TokenLevel,
} from "@charthouse/core/access";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import { DomainError } from "./errors";
import type { OrgId, Visible } from "./scope";
import { soloFor } from "./single-operator";

const { apiTokens, clusters, member, organization, roleBindings, rollouts, rolloutTargets, ssoGroupMappings, teamMembers, teams, user } = schema;

// ---------------------------------------------------------------------------
// Grants

type BindingRow = typeof roleBindings.$inferSelect;

const scopeOf = (b: Pick<BindingRow, "environment" | "labels" | "clusterId">): Scope => normalizeScope({ environment: b.environment, labels: b.labels, clusterId: b.clusterId });

/** A person's grants in the organization; null when they aren't a member of it. */
export async function userGrants(db: Db, orgId: OrgId, userId: string): Promise<{ name: string; email: string; memberRole: string; grants: Grant[] } | null> {
  const [m] = await db
    .select({ role: member.role, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
  if (!m) return null;
  const grants: Grant[] = rolesFromMember(m.role).map((role) => ({ role, scope: {}, source: { kind: "member", memberRole: m.role } }));
  const direct = await db.select().from(roleBindings).where(and(eq(roleBindings.organizationId, orgId), eq(roleBindings.userId, userId)));
  for (const b of direct) grants.push({ role: b.role, scope: scopeOf(b), securityOnly: b.securityOnly, source: { kind: "person", bindingId: b.id } });
  const viaTeams = await db
    .select({ b: roleBindings, team: teams.name, source: teamMembers.source })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .innerJoin(roleBindings, eq(roleBindings.teamId, teams.id))
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.userId, userId), eq(teams.organizationId, orgId), eq(roleBindings.organizationId, orgId)));
  for (const { b, team, source } of viaTeams) grants.push({ role: b.role, scope: scopeOf(b), securityOnly: b.securityOnly, source: { kind: "team", teamId: b.teamId!, team, sso: source === "sso", bindingId: b.id } });
  return { name: m.name, email: m.email, memberRole: m.role, grants };
}

/** Every team binding in the organization, for "Approver here comes from team payments-leads". */
export async function teamGrants(db: Db, orgId: OrgId): Promise<Grant[]> {
  const rows = await db
    .select({ b: roleBindings, team: teams.name })
    .from(roleBindings)
    .innerJoin(teams, eq(teams.id, roleBindings.teamId))
    .where(and(eq(roleBindings.organizationId, orgId), eq(teams.organizationId, orgId)));
  return rows.map(({ b, team }) => ({ role: b.role, scope: scopeOf(b), securityOnly: b.securityOnly, source: { kind: "team", teamId: b.teamId!, team, bindingId: b.id } }));
}

export type Caller = { userId: string; name: string; tokenId?: string | null };

/** The subject a caller is: a person, or an API token standing in for its creator. */
export async function subjectFor(db: Db, orgId: OrgId, caller: Caller): Promise<Subject> {
  const person = await userGrants(db, orgId, caller.userId);
  const grants = person?.grants ?? [];
  const name = person?.name ?? caller.name;
  if (!caller.tokenId) return { kind: "user", name, grants };
  const [t] = await db
    .select({ name: apiTokens.name, level: apiTokens.level, scope: apiTokens.scope })
    .from(apiTokens)
    .where(and(eq(apiTokens.id, caller.tokenId), eq(apiTokens.organizationId, orgId), eq(apiTokens.userId, caller.userId)));
  // A token row that vanished acts as nothing at all.
  if (!t) return { kind: "token", token: { name: "unknown token", level: "read", scope: { clusterId: "00000000-0000-0000-0000-000000000000" } }, creator: { name, grants: [] } };
  return { kind: "token", token: { name: t.name, level: t.level as TokenLevel, scope: normalizeScope(t.scope) }, creator: { name, grants } };
}

/** Does the exceptions policy let members (Operators) make chart-wide security decisions? */
export async function operatorOrgSecurity(db: Db, orgId: OrgId): Promise<boolean> {
  const [row] = await db.select({ chartScope: schema.exceptionPolicies.chartScope }).from(schema.exceptionPolicies).where(eq(schema.exceptionPolicies.organizationId, orgId));
  return row?.chartScope === "members";
}

// ---------------------------------------------------------------------------
// Targets

const facts = (c: { id: string; name: string; environment: string | null; labels: Record<string, string> | null }): ClusterFacts => ({ id: c.id, name: c.name, environment: c.environment, labels: c.labels ?? {} });

/** Clusters of the organization by id (deregistered ones too: rollout targets keep pointing at them). NOT_FOUND for any other id. */
export async function clustersById(db: Db, orgId: OrgId, ids: string[]): Promise<ClusterFacts[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await db
    .select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels })
    .from(clusters)
    .where(and(eq(clusters.organizationId, orgId), inArray(clusters.id, unique)));
  if (rows.length !== unique.length) throw new DomainError("NOT_FOUND", "Cluster not found");
  return rows.map(facts);
}

/** The registered clusters of an environment. */
export async function environmentClusters(db: Db, orgId: OrgId, environment: string): Promise<ClusterFacts[]> {
  const rows = await db
    .select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels })
    .from(clusters)
    .where(and(eq(clusters.organizationId, orgId), eq(clusters.environment, environment), isNull(clusters.deregisteredAt)));
  return rows.map(facts);
}

/** Every cluster a rollout targets. NOT_FOUND outside the organization. */
export async function rolloutClusters(db: Db, orgId: OrgId, ref: string): Promise<{ rollout: typeof rollouts.$inferSelect; clusters: ClusterFacts[] }> {
  const [r] = await db.select().from(rollouts).where(and(eq(rollouts.organizationId, orgId), eq(rollouts.ref, ref)));
  if (!r) throw new DomainError("NOT_FOUND", "Rollout not found");
  const rows = await db
    .select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id));
  const seen = new Map(rows.map((c) => [c.id, facts(c)]));
  return { rollout: r, clusters: [...seen.values()] };
}

async function allClusterNames(db: Db, orgId: OrgId): Promise<Map<string, string>> {
  const rows = await db.select({ id: clusters.id, name: clusters.name }).from(clusters).where(eq(clusters.organizationId, orgId));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ---------------------------------------------------------------------------
// Visibility

/**
 * The clusters a subject may see, resolved once per request and passed into every per-cluster read (scope.ts
 * Visible): null for whole-organization readers (nothing is filtered), otherwise the ids of the organization's
 * clusters (deregistered ones too, for rollout and audit history) its grants let it read.
 */
export async function visibleClusters(db: Db, orgId: OrgId, subject: Subject): Promise<Visible> {
  const rows = await db
    .select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels })
    .from(clusters)
    .where(eq(clusters.organizationId, orgId));
  const ids = visibleClusterIds(subject, rows.map(facts));
  return ids ? new Set(ids) : null;
}

// ---------------------------------------------------------------------------
// Checks

export type Target = { clusterIds?: string[]; rolloutRef?: string; environment?: string; securityApproval?: boolean };
export type AccessCheck = AccessResult & { rules: string[] };

async function explainContext(db: Db, orgId: OrgId, target: Target = {}): Promise<ExplainContext> {
  const [orgGrants, names, opOrg] = await Promise.all([teamGrants(db, orgId), allClusterNames(db, orgId), operatorOrgSecurity(db, orgId)]);
  return { orgGrants, clusterName: (id) => names.get(id), operatorOrgSecurity: opOrg, securityApproval: target.securityApproval };
}

async function targetClusters(db: Db, orgId: OrgId, target: Target): Promise<{ clusters: ClusterFacts[] | null; rollout: typeof rollouts.$inferSelect | null }> {
  if (target.rolloutRef) {
    const r = await rolloutClusters(db, orgId, target.rolloutRef);
    return { clusters: r.clusters, rollout: r.rollout };
  }
  if (target.clusterIds) return { clusters: await clustersById(db, orgId, target.clusterIds), rollout: null };
  if (target.environment) return { clusters: await environmentClusters(db, orgId, target.environment), rollout: null };
  return { clusters: null, rollout: null };
}

/**
 * Check one action for a subject, with the reasons. A rollout target checks every cluster it touches, plus the
 * approval rules (nobody approves their own plan except under the solo-owner and single-operator rules).
 */
export async function checkSubject(db: Db, orgId: OrgId, subject: Subject, action: Action, target: Target = {}, subjectUserId?: string): Promise<AccessCheck> {
  const ctx = await explainContext(db, orgId, target);
  const { clusters: list, rollout } = await targetClusters(db, orgId, target);
  const result = list && isClusterAction(action) ? check(subject, action, { kind: "clusters", clusters: list }, ctx) : check(subject, action, { kind: "org" }, ctx);
  const rules: string[] = [];
  if (action === "approve" && rollout && subjectUserId && rollout.createdBy === subjectUserId) {
    if (subject.kind === "token") rules.push(selfApprovalRule(rollout.ref, "an API token can't approve a plan its owner drafted"));
    else {
      const solo = await soloFor(db, rollout, subjectUserId);
      if (!solo.allowed) rules.push(selfApprovalRule(rollout.ref, solo.reason));
      else rules.push(`Rule: as the organization's only member, ${subject.name} may approve their own plan (${solo.confirm ? "single-operator mode, with password and cluster names" : "solo-owner rule"})`);
      if (!solo.allowed) return { ...result, allowed: false, summary: `Can't approve ${rollout.ref}: they drafted it`, rules };
    }
    if (subject.kind === "token") return { ...result, allowed: false, rules };
  }
  return { ...result, rules };
}

/** Check an action for a caller (person or token); throws FORBIDDEN with the reason when it isn't allowed. */
export async function assertCan(db: Db, orgId: OrgId, subject: Subject, action: Action, target: Target = {}): Promise<void> {
  const r = await checkSubject(db, orgId, subject, action, target);
  if (r.allowed) return;
  const reason = r.clusters.find((c) => !c.allowed)?.reason ?? r.org?.reason ?? r.summary;
  const denied = r.clusters.filter((c) => !c.allowed).map((c) => c.cluster);
  throw new DomainError("FORBIDDEN", denied.length ? `${r.summary} (${denied.join(", ")}). ${reason}` : reason);
}

/** Quick check on known clusters (no explanation context): for filtering, e.g. auto-publish rights. */
export function allows(subject: Subject, action: Action, clusterList: ClusterFacts[] | null): boolean {
  if (clusterList && isClusterAction(action)) return clusterList.length > 0 && clusterList.every((c) => decide(subject, action, c).allowed);
  return decide(subject, action, null).allowed;
}

// ---------------------------------------------------------------------------
// Who can check whom

/** People and tokens the check panel offers. Owners and admins see everyone; others see themselves and their tokens. */
export async function checkSubjects(db: Db, orgId: OrgId, viewer: { userId: string; seeAll: boolean }) {
  const people = await db
    .select({ id: user.id, name: user.name, email: user.email, role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(viewer.seeAll ? eq(member.organizationId, orgId) : and(eq(member.organizationId, orgId), eq(member.userId, viewer.userId)))
    .orderBy(asc(user.name));
  const tokens = await db
    .select({ id: apiTokens.id, name: apiTokens.name, level: apiTokens.level, userId: apiTokens.userId, creator: user.name, revokedAt: apiTokens.revokedAt, expiresAt: apiTokens.expiresAt })
    .from(apiTokens)
    .innerJoin(user, eq(user.id, apiTokens.userId))
    .where(viewer.seeAll ? eq(apiTokens.organizationId, orgId) : and(eq(apiTokens.organizationId, orgId), eq(apiTokens.userId, viewer.userId)))
    .orderBy(asc(apiTokens.name));
  const now = Date.now();
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, email: p.email, memberRole: p.role })),
    tokens: tokens.filter((t) => !t.revokedAt && (!t.expiresAt || t.expiresAt.getTime() > now)).map((t) => ({ id: t.id, name: t.name, level: t.level as TokenLevel, creatorId: t.userId, creator: t.creator })),
  };
}

/** The subject for a check-panel choice. NOT_FOUND outside the organization. */
export async function subjectById(db: Db, orgId: OrgId, s: { kind: "user"; userId: string } | { kind: "token"; tokenId: string }): Promise<{ subject: Subject; userId: string }> {
  if (s.kind === "user") {
    const p = await userGrants(db, orgId, s.userId);
    if (!p) throw new DomainError("NOT_FOUND", "Not a member of this organization");
    return { subject: { kind: "user", name: p.name, grants: p.grants }, userId: s.userId };
  }
  const [t] = await db.select({ userId: apiTokens.userId }).from(apiTokens).where(and(eq(apiTokens.id, s.tokenId), eq(apiTokens.organizationId, orgId)));
  if (!t) throw new DomainError("NOT_FOUND", "Token not found");
  return { subject: await subjectFor(db, orgId, { userId: t.userId, name: "", tokenId: s.tokenId }), userId: t.userId };
}

// ---------------------------------------------------------------------------
// Teams

export type TeamView = {
  id: string;
  name: string;
  description: string | null;
  members: { userId: string; name: string; email: string; source: "manual" | "sso" }[];
  ssoGroups: string[];
};

export async function listTeams(db: Db, orgId: OrgId): Promise<TeamView[]> {
  const rows = await db.select().from(teams).where(eq(teams.organizationId, orgId)).orderBy(asc(teams.name));
  if (!rows.length) return [];
  const ids = rows.map((t) => t.id);
  const people = await db
    .select({ teamId: teamMembers.teamId, userId: teamMembers.userId, source: teamMembers.source, name: user.name, email: user.email })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(and(eq(teamMembers.organizationId, orgId), inArray(teamMembers.teamId, ids)))
    .orderBy(asc(user.name));
  const groups = await db.select({ teamId: ssoGroupMappings.teamId, group: ssoGroupMappings.groupName }).from(ssoGroupMappings).where(and(eq(ssoGroupMappings.organizationId, orgId), inArray(ssoGroupMappings.teamId, ids)));
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    members: people.filter((p) => p.teamId === t.id).map((p) => ({ userId: p.userId, name: p.name, email: p.email, source: p.source })),
    ssoGroups: groups.filter((g) => g.teamId === t.id).map((g) => g.group),
  }));
}

const TEAM_NAME = /^[a-z0-9]([-a-z0-9_.]{0,61}[a-z0-9])?$/;

async function teamInOrg(db: Db, orgId: OrgId, teamId: string) {
  const [t] = await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, orgId)));
  if (!t) throw new DomainError("NOT_FOUND", "Team not found");
  return t;
}

async function memberInOrg(db: Db, orgId: OrgId, userId: string) {
  const [m] = await db
    .select({ userId: member.userId, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
  if (!m) throw new DomainError("NOT_FOUND", "Not a member of this organization");
  return m;
}

export async function createTeam(db: Db, orgId: OrgId, input: { name: string; description?: string | null }, by: string): Promise<{ id: string; name: string }> {
  const name = input.name.trim().toLowerCase();
  if (!TEAM_NAME.test(name)) throw new DomainError("CONFLICT", "Name the team in lowercase letters, digits and dashes (e.g. payments-leads)");
  const [exists] = await db.select({ id: teams.id }).from(teams).where(and(eq(teams.organizationId, orgId), eq(teams.name, name)));
  if (exists) throw new DomainError("CONFLICT", `There's already a team ${name}`);
  const [row] = await db
    .insert(teams)
    .values({ organizationId: orgId, name, description: input.description?.trim() || null, createdBy: by })
    .returning({ id: teams.id, name: teams.name });
  return row!;
}

/** Delete a team with its bindings, memberships and SSO mappings (cascade). */
export async function deleteTeam(db: Db, orgId: OrgId, teamId: string): Promise<{ name: string; bindings: number; members: number }> {
  const t = await teamInOrg(db, orgId, teamId);
  const bindings = await db.select({ id: roleBindings.id }).from(roleBindings).where(and(eq(roleBindings.organizationId, orgId), eq(roleBindings.teamId, teamId)));
  const people = await db.select({ id: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.teamId, teamId)));
  await db.delete(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, orgId)));
  return { name: t.name, bindings: bindings.length, members: people.length };
}

export async function addTeamMember(db: Db, orgId: OrgId, teamId: string, userId: string): Promise<{ team: string; person: string }> {
  const t = await teamInOrg(db, orgId, teamId);
  const m = await memberInOrg(db, orgId, userId);
  const done = await db.insert(teamMembers).values({ teamId, organizationId: orgId, userId, source: "manual" }).onConflictDoNothing().returning({ userId: teamMembers.userId });
  if (!done.length) throw new DomainError("CONFLICT", `${m.name} is already in team ${t.name}`);
  return { team: t.name, person: m.email };
}

export async function removeTeamMember(db: Db, orgId: OrgId, teamId: string, userId: string): Promise<{ team: string; person: string; source: "manual" | "sso" }> {
  const t = await teamInOrg(db, orgId, teamId);
  const m = await memberInOrg(db, orgId, userId);
  const done = await db
    .delete(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId), eq(teamMembers.organizationId, orgId)))
    .returning({ source: teamMembers.source });
  if (!done.length) throw new DomainError("NOT_FOUND", `${m.name} isn't in team ${t.name}`);
  return { team: t.name, person: m.email, source: done[0]!.source };
}

// ---------------------------------------------------------------------------
// Role bindings

export type BindingView = {
  /** Null for the organization-role rows (from Better Auth membership; change those in People and roles). */
  id: string | null;
  who: { kind: "person"; userId: string; name: string; email: string } | { kind: "team"; teamId: string; name: string };
  role: Role;
  securityOnly: boolean;
  scope: Scope;
  scopeText: string;
  /** "member", "invited"… for organization roles; "binding" for grants made here; "SSO group x" for teams fed by SSO. */
  from: string;
  createdAt: string | null;
};

/** Everyone's access: organization roles first, then team and person bindings. */
export async function listBindings(db: Db, orgId: OrgId): Promise<BindingView[]> {
  const names = await allClusterNames(db, orgId);
  const members = await db
    .select({ userId: member.userId, role: member.role, name: user.name, email: user.email, createdAt: member.createdAt })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, orgId))
    .orderBy(asc(member.createdAt));
  const order: Role[] = ["owner", "admin", "operator", "approver", "viewer"];
  const out: BindingView[] = [];
  for (const m of members) {
    for (const role of rolesFromMember(m.role)) {
      out.push({ id: null, who: { kind: "person", userId: m.userId, name: m.name, email: m.email }, role, securityOnly: false, scope: {}, scopeText: "the whole organization", from: m.role === "member" ? "member (reads as Operator)" : "member", createdAt: m.createdAt.toISOString() });
    }
  }
  out.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  const rows = await db
    .select({ b: roleBindings, teamName: teams.name, personName: user.name, personEmail: user.email })
    .from(roleBindings)
    .leftJoin(teams, eq(teams.id, roleBindings.teamId))
    .leftJoin(user, eq(user.id, roleBindings.userId))
    .where(eq(roleBindings.organizationId, orgId))
    .orderBy(asc(roleBindings.createdAt));
  const groups = await db.select({ teamId: ssoGroupMappings.teamId, group: ssoGroupMappings.groupName }).from(ssoGroupMappings).where(eq(ssoGroupMappings.organizationId, orgId));
  for (const { b, teamName, personName, personEmail } of rows) {
    const scope = scopeOf(b);
    const g = b.teamId ? groups.filter((x) => x.teamId === b.teamId).map((x) => x.group) : [];
    out.push({
      id: b.id,
      who: b.teamId ? { kind: "team", teamId: b.teamId, name: teamName ?? "team" } : { kind: "person", userId: b.userId!, name: personName ?? "person", email: personEmail ?? "" },
      role: b.role,
      securityOnly: b.securityOnly,
      scope,
      scopeText: describeScope(scope, (id) => names.get(id)),
      from: g.length ? `SSO group ${g.join(", ")}` : "grant",
      createdAt: b.createdAt.toISOString(),
    });
  }
  return out;
}

export type BindingInput = { teamId?: string | null; userId?: string | null; role: BindableRole; scope: Scope; securityOnly?: boolean };

export async function createBinding(db: Db, orgId: OrgId, input: BindingInput, by: string): Promise<{ id: string; who: string; role: BindableRole; scopeText: string; scope: Scope }> {
  if (!!input.teamId === !!input.userId) throw new DomainError("CONFLICT", "Grant access to a team or to a person");
  const scope = normalizeScope(input.scope);
  const problem = bindingProblem({ role: input.role, scope, securityOnly: input.securityOnly });
  if (problem) throw new DomainError("CONFLICT", problem);
  let who: string;
  if (input.teamId) who = `team ${(await teamInOrg(db, orgId, input.teamId)).name}`;
  else who = (await memberInOrg(db, orgId, input.userId!)).email;
  let clusterName: string | undefined;
  if (scope.clusterId) clusterName = (await clustersById(db, orgId, [scope.clusterId]))[0]!.name;
  const [row] = await db
    .insert(roleBindings)
    .values({
      organizationId: orgId,
      teamId: input.teamId ?? null,
      userId: input.userId ?? null,
      role: input.role,
      environment: scope.environment ?? null,
      labels: scope.labels ?? null,
      clusterId: scope.clusterId ?? null,
      securityOnly: !!input.securityOnly,
      createdBy: by,
    })
    .returning({ id: roleBindings.id });
  return { id: row!.id, who, role: input.role, scope, scopeText: describeScope(scope, () => clusterName) };
}

export async function deleteBinding(db: Db, orgId: OrgId, id: string): Promise<{ who: string; role: string; scopeText: string }> {
  const [row] = await db
    .select({ b: roleBindings, teamName: teams.name, email: user.email })
    .from(roleBindings)
    .leftJoin(teams, eq(teams.id, roleBindings.teamId))
    .leftJoin(user, eq(user.id, roleBindings.userId))
    .where(and(eq(roleBindings.id, id), eq(roleBindings.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Grant not found");
  const names = await allClusterNames(db, orgId);
  await db.delete(roleBindings).where(and(eq(roleBindings.id, id), eq(roleBindings.organizationId, orgId)));
  return { who: row.b.teamId ? `team ${row.teamName}` : (row.email ?? "a person"), role: row.b.role, scopeText: describeScope(scopeOf(row.b), (cid) => names.get(cid)) };
}

// ---------------------------------------------------------------------------
// SSO group → team

export async function listSsoMappings(db: Db, orgId: OrgId) {
  const rows = await db
    .select({ id: ssoGroupMappings.id, group: ssoGroupMappings.groupName, teamId: ssoGroupMappings.teamId, team: teams.name })
    .from(ssoGroupMappings)
    .innerJoin(teams, eq(teams.id, ssoGroupMappings.teamId))
    .where(and(eq(ssoGroupMappings.organizationId, orgId), eq(teams.organizationId, orgId)))
    .orderBy(asc(ssoGroupMappings.groupName));
  return rows;
}

export async function createSsoMapping(db: Db, orgId: OrgId, input: { group: string; teamId: string }, by: string): Promise<{ id: string; group: string; team: string }> {
  const group = input.group.trim();
  if (!group || group.length > 256 || /[\u0000-\u001f]/.test(group)) throw new DomainError("CONFLICT", "Enter the group as your identity provider sends it");
  const t = await teamInOrg(db, orgId, input.teamId);
  const done = await db.insert(ssoGroupMappings).values({ organizationId: orgId, groupName: group, teamId: t.id, createdBy: by }).onConflictDoNothing().returning({ id: ssoGroupMappings.id });
  if (!done.length) throw new DomainError("CONFLICT", `Group ${group} already maps to team ${t.name}`);
  return { id: done[0]!.id, group, team: t.name };
}

export async function deleteSsoMapping(db: Db, orgId: OrgId, id: string): Promise<{ group: string; team: string }> {
  const [row] = await db
    .select({ group: ssoGroupMappings.groupName, team: teams.name, teamId: ssoGroupMappings.teamId })
    .from(ssoGroupMappings)
    .innerJoin(teams, eq(teams.id, ssoGroupMappings.teamId))
    .where(and(eq(ssoGroupMappings.id, id), eq(ssoGroupMappings.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Mapping not found");
  await db.delete(ssoGroupMappings).where(and(eq(ssoGroupMappings.id, id), eq(ssoGroupMappings.organizationId, orgId)));
  return { group: row.group, team: row.team };
}

/**
 * At an SSO sign-in: for every organization the person already belongs to, put them in each team whose mapped
 * group is in their groups claim, and take them out of SSO-added teams whose group they no longer have.
 * Hand-added memberships are never touched. Never creates a user or a membership: unmapped or uninvited people
 * still can't get in (sign-up stays invitation only).
 */
export async function syncSsoGroups(db: Db, userId: string, groups: string[]): Promise<{ organizationId: string; added: string[]; removed: string[] }[]> {
  const have = new Set(groups.map((g) => g.trim()).filter(Boolean));
  const orgs = await db.select({ organizationId: member.organizationId }).from(member).innerJoin(organization, eq(organization.id, member.organizationId)).where(eq(member.userId, userId));
  const out: { organizationId: string; added: string[]; removed: string[] }[] = [];
  for (const { organizationId: orgId } of orgs) {
    const mappings = await listSsoMappings(db, orgId);
    if (!mappings.length) continue;
    const want = new Map<string, string>();
    for (const m of mappings) if (have.has(m.group)) want.set(m.teamId, m.team);
    const current = await db.select({ teamId: teamMembers.teamId, source: teamMembers.source }).from(teamMembers).where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.userId, userId)));
    const added: string[] = [];
    const removed: string[] = [];
    for (const [teamId, team] of want) {
      if (current.some((c) => c.teamId === teamId)) continue;
      await db.insert(teamMembers).values({ teamId, organizationId: orgId, userId, source: "sso" }).onConflictDoNothing();
      added.push(team);
    }
    const mappedTeams = new Set(mappings.map((m) => m.teamId));
    for (const c of current) {
      if (c.source !== "sso" || want.has(c.teamId) || !mappedTeams.has(c.teamId)) continue;
      await db.delete(teamMembers).where(and(eq(teamMembers.teamId, c.teamId), eq(teamMembers.userId, userId), eq(teamMembers.organizationId, orgId)));
      removed.push(mappings.find((m) => m.teamId === c.teamId)?.team ?? c.teamId);
    }
    if (added.length || removed.length) out.push({ organizationId: orgId, added, removed });
  }
  return out;
}

/** The groups in an OIDC ID token's claim (a JWT the API just got from the IdP's token endpoint). */
export function groupsFromIdToken(idToken: string | null | undefined, claim = "groups"): string[] | null {
  if (!idToken) return null;
  const part = idToken.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
    const v = payload[claim];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
    if (typeof v === "string") return v.split(/[,\s]+/).filter(Boolean);
    return [];
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The viewer's own access (the web app disables buttons with these reasons)

export type ViewerAccess = {
  roles: Role[];
  grants: { role: Role; securityOnly: boolean; scopeText: string; from: string }[];
  /** Per action: allowed for the whole organization (or, for cluster actions, anywhere), with the reason. */
  can: Record<Action, Decision>;
};

export async function viewerAccess(db: Db, orgId: OrgId, subject: Subject): Promise<ViewerAccess> {
  const ctx = await explainContext(db, orgId);
  const grants = subject.kind === "user" ? subject.grants : subject.creator.grants;
  const can = Object.fromEntries(
    ACTIONS.map((a) => {
      const r = check(subject, a, { kind: "org" }, ctx);
      return [a, r.org ?? { allowed: r.allowed, reason: r.summary }];
    }),
  ) as Record<Action, Decision>;
  return {
    roles: [...new Set(grants.map((g) => g.role))],
    grants: grants.map((g) => ({ role: g.role, securityOnly: !!g.securityOnly, scopeText: describeScope(g.scope, ctx.clusterName), from: describeSource(g.source) })),
    can,
  };
}

export { isWholeOrg };
