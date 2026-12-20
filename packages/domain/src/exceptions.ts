/**
 * Exceptions ("accept with a reason"), over packages/db/src/schema/exceptions.ts; the rules are pure
 * (@charthouse/core/exceptions).
 *
 * A misconfiguration finding can be accepted for one object, every object of a release on its cluster, or a
 * chart on every cluster, with a reason and an expiry. An acceptance in force keeps the findings it covers out
 * of the failing counts (misconfig-rollup.ts) and out of the "critical or high misconfigurations" rollout hold
 * (`misconfigChecks`, called by rollouts.ts for every delivery driver). High and critical findings in
 * production wait for a second owner or admin (the only member, an owner, is recorded as a solo-owner
 * acceptance instead).
 *
 * Expiry is computed on read: nothing applies after `expires_at`. The first read after an expiry records it
 * once (history and audit log, `settleExpired`). Listing also records when an acceptance stopped matching
 * anything (the fix landed): it shows as fixed and closes itself 7 days later.
 *
 * CVE "not affected" decisions stay in vulnerability_exceptions (scanning.ts reads them on every gate and
 * fleet query) and are listed beside acceptances through the same shape, with no expiry.
 */
import {
  acceptanceApproval,
  applies,
  approvalProblem,
  coveringException,
  covers,
  DEFAULT_EXCEPTION_POLICY,
  exceptionStatus,
  isHigh,
  isProductionEnvironment,
  needsSecondApprover,
  POLICY_MAX_DAYS,
  reasonProblem,
  REASON_LABEL,
  resolveExpiry,
  type ExceptionPolicy,
  type ExceptionStatus,
  type FindingOccurrence,
  type ReasonKind,
} from "@charthouse/core/exceptions";
import { MISCONFIG_SEVERITY, type MisconfigRule, type MisconfigSeverity } from "@charthouse/core/misconfig";
import { misconfigRuleTitle, type RolledFinding } from "@charthouse/core/misconfig-rollup";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne } from "drizzle-orm";

import { tryRecordAudit } from "./audit";
import { signatureExceptionViews } from "./signatures";
import { DomainError } from "./errors";
import { releaseFindings } from "./misconfig-findings";
import { listExceptions as listCveDecisions, misconfigsChecked, policyRows } from "./scanning";
import { chartVersionInOrg, inOrgFleet, sees, type OrgId, type Visible } from "./scope";

const { exceptions, exceptionEvents, exceptionPolicies, clusters, charts, observedReleases, member, chartVersionScans } = schema;

export type Actor = { id: string; name: string };
type Row = typeof exceptions.$inferSelect;
/** Misconfiguration acceptances only: signature exceptions (kind "signature") are signatures.ts's. */
const MISCONFIG = eq(exceptions.kind, "misconfiguration");

const DAY = 24 * 60 * 60 * 1000;
/** Expired acceptances stay in the current list this long (failing again, the old reason shown). */
const EXPIRED_LISTED_MS = 30 * DAY;
const SYSTEM = { kind: "automation" as const, label: "Charthouse" };

const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const day = (d: Date) => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Policy

export async function getPolicy(db: Db, orgId: OrgId): Promise<ExceptionPolicy & { updatedBy: string | null; updatedAt: string | null }> {
  const [r] = await db.select().from(exceptionPolicies).where(eq(exceptionPolicies.organizationId, orgId));
  if (!r) return { ...DEFAULT_EXCEPTION_POLICY, updatedBy: null, updatedAt: null };
  return { maxDaysHigh: r.maxDaysHigh, maxDaysOther: r.maxDaysOther, secondApprover: r.secondApprover, chartScope: r.chartScope, updatedBy: r.updatedBy, updatedAt: r.updatedAt.toISOString() };
}

async function policyOf(db: Db, orgId: OrgId): Promise<ExceptionPolicy> {
  const { updatedBy: _b, updatedAt: _a, ...p } = await getPolicy(db, orgId);
  return p;
}

export async function savePolicy(db: Db, orgId: OrgId, p: ExceptionPolicy, actor: Actor): Promise<void> {
  for (const [field, v] of [["maxDaysHigh", p.maxDaysHigh], ["maxDaysOther", p.maxDaysOther]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > POLICY_MAX_DAYS) throw problem(field, `Between 1 and ${POLICY_MAX_DAYS} days`);
  }
  if (p.maxDaysHigh > p.maxDaysOther) throw problem("maxDaysHigh", "High and critical findings can't be accepted for longer than the others");
  const values = { maxDaysHigh: p.maxDaysHigh, maxDaysOther: p.maxDaysOther, secondApprover: p.secondApprover, chartScope: p.chartScope, updatedBy: actor.name, updatedAt: new Date() };
  await db
    .insert(exceptionPolicies)
    .values({ organizationId: orgId, ...values })
    .onConflictDoUpdate({ target: exceptionPolicies.organizationId, set: values });
}

/** Roles that may accept, renew and revoke chart-wide acceptances (the API guards with these). */
export async function chartScopeRoles(db: Db, orgId: OrgId): Promise<string[]> {
  return (await policyOf(db, orgId)).chartScope === "members" ? ["owner", "admin", "member"] : ["owner", "admin"];
}

/** An acceptance's scope; NOT_FOUND outside the organization. */
export async function scopeOf(db: Db, orgId: OrgId, id: string): Promise<Row["scope"]> {
  return (await rowInOrg(db, orgId, id)).scope;
}

/** What an acceptance covers, for access checks: chart-wide, or one cluster's release or object. NOT_FOUND outside the organization. */
export async function targetOf(db: Db, orgId: OrgId, id: string): Promise<{ scope: Row["scope"]; clusterId: string | null }> {
  const r = await rowInOrg(db, orgId, id);
  return { scope: r.scope, clusterId: r.clusterId };
}

async function rowInOrg(db: Db, orgId: OrgId, id: string): Promise<Row> {
  const [r] = await db
    .select()
    .from(exceptions)
    .where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), MISCONFIG));
  if (!r) throw new DomainError("NOT_FOUND", "Acceptance not found");
  return r;
}

async function membership(db: Db, orgId: OrgId, userId: string): Promise<{ members: number; role: string | null }> {
  const rows = await db.select({ userId: member.userId, role: member.role }).from(member).where(eq(member.organizationId, orgId));
  return { members: rows.length, role: rows.find((m) => m.userId === userId)?.role ?? null };
}

// ---------------------------------------------------------------------------
// Reading

const severityOf = (rule: string): MisconfigSeverity | null => MISCONFIG_SEVERITY[rule as MisconfigRule] ?? null;

function coversLabel(r: Row, clusterName: string | null): string {
  if (r.scope === "chart") return `chart ${r.chart} · every cluster`;
  const where = clusterName ? ` on ${clusterName}` : "";
  if (r.scope === "release") return `${r.release} · every object${where}`;
  return `${r.release} · ${r.objectKind}/${r.objectName}${r.container ? ` · ${r.container}` : ""}${where}`;
}

const statusFacts = (r: Row, matches: number | null) => ({ state: r.state, expiresAt: r.expiresAt, matches, unmatchedSince: r.unmatchedSince });

/** Record each expiry once: a history event and an audit entry. Idempotent under concurrent reads. */
export async function settleExpired(db: Db, orgId: OrgId, now = new Date()): Promise<number> {
  const due = await db
    .update(exceptions)
    .set({ expiryRecordedAt: now })
    .where(and(eq(exceptions.organizationId, orgId), MISCONFIG, ne(exceptions.state, "revoked"), lte(exceptions.expiresAt, now), isNull(exceptions.expiryRecordedAt)))
    .returning();
  if (!due.length) return 0;
  await db.insert(exceptionEvents).values(due.map((d) => ({ exceptionId: d.id, kind: "expired" as const, actorName: SYSTEM.label, expiresAt: d.expiresAt, at: d.expiresAt })));
  for (const d of due) {
    await tryRecordAudit(db, orgId, {
      actor: SYSTEM,
      action: "misconfig.acceptance.expired",
      resourceType: "exception",
      resourceId: d.id,
      resourceLabel: `${d.rule} · ${coversLabel(d, null)}`,
      summary: `Acceptance of "${misconfigRuleTitle(d.rule)}" on ${coversLabel(d, null)} expired on ${day(d.expiresAt)}: it counts as failing again`,
      before: { state: d.state, expiresAt: d.expiresAt.toISOString() },
      environment: d.environment,
    });
  }
  return due.length;
}

/** Acceptances in force now (approved, unexpired, unrevoked), for the rollup and rollout checks. */
export async function applyingExceptions(db: Db, orgId: OrgId, now = new Date()): Promise<Row[]> {
  await settleExpired(db, orgId, now);
  return db
    .select()
    .from(exceptions)
    .where(and(eq(exceptions.organizationId, orgId), MISCONFIG, eq(exceptions.state, "active"), gt(exceptions.expiresAt, now)));
}

/**
 * What each release fails now, for telling what an acceptance still matches: rendered with your values where
 * that's been done, else the chart's defaults. Releases neither way checked are `unchecked`.
 */
async function currentFindings(db: Db, orgId: OrgId): Promise<{ occurrences: FindingOccurrence[]; checked: Set<string>; checkedCharts: Set<string> }> {
  const { inputs } = await releaseFindings(db, orgId);
  const occurrences: FindingOccurrence[] = [];
  const checked = new Set<string>();
  const checkedCharts = new Set<string>();
  for (const i of inputs) {
    const findings = i.deployed ?? i.defaults;
    if (!findings) continue;
    checked.add(releaseKey(i.release.clusterId, i.release.namespace, i.release.name));
    checkedCharts.add(i.release.chart);
    for (const f of findings) occurrences.push({ rule: f.rule, release: { clusterId: i.release.clusterId, namespace: i.release.namespace, name: i.release.name, chart: i.release.chart }, object: { kind: f.object.kind, name: f.object.name, namespace: f.object.namespace }, container: f.container });
  }
  return { occurrences, checked, checkedCharts };
}

const releaseKey = (clusterId: string, namespace: string, name: string) => `${clusterId}\u0000${namespace}/${name}`;

/** Findings an acceptance covers now; null when what it covers isn't checked (nothing can be said). */
function matchesOf(r: Row, f: Awaited<ReturnType<typeof currentFindings>>): number | null {
  if (r.scope === "chart" ? !f.checkedCharts.has(r.chart) : !f.checked.has(releaseKey(r.clusterId ?? "", r.namespace ?? "", r.release ?? ""))) return null;
  return f.occurrences.filter((o) => covers(r, o)).length;
}

function toView(r: Row, clusterName: string | null, matches: number | null, now: Date) {
  const pr = r.pendingRenewal;
  return {
    id: r.id,
    kind: "misconfiguration" as const,
    finding: r.rule,
    title: misconfigRuleTitle(r.rule),
    severity: r.severity,
    scope: r.scope,
    covers: {
      label: coversLabel(r, clusterName),
      chart: r.chart,
      cluster: r.clusterId ? { id: r.clusterId, name: clusterName ?? r.clusterId } : null,
      release: r.clusterId && r.managedBy && r.namespace && r.release ? { clusterId: r.clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.release } : null,
      object: r.scope === "object" && r.objectKind && r.objectName ? { kind: r.objectKind, name: r.objectName, namespace: r.objectNamespace } : null,
      container: r.container,
      image: null,
    },
    reasonKind: r.reasonKind,
    reason: r.reason,
    requestedBy: r.requestedByName,
    createdAt: r.createdAt.toISOString(),
    approvedBy: r.approvedByName,
    approvedAt: iso(r.approvedAt),
    soloOwner: r.soloOwner,
    secondApprover: r.secondApprover,
    environment: r.environment,
    production: r.production,
    expiresAt: r.expiresAt.toISOString(),
    status: exceptionStatus(statusFacts(r, matches), now),
    matches,
    pendingRenewal: pr ? { reasonKind: pr.reasonKind as ReasonKind, reason: pr.reason, expiresAt: pr.expiresAt, requestedBy: pr.requestedByName } : null,
    revokedAt: iso(r.revokedAt),
    revokedBy: r.revokedByName,
    revokeNote: r.revokeNote,
  };
}
export type ExceptionView = ReturnType<typeof toView> | ReturnType<typeof cveView> | Awaited<ReturnType<typeof signatureExceptionViews>>[number];

type CveDecision = Awaited<ReturnType<typeof listCveDecisions>>[number];
function cveView(e: CveDecision) {
  return {
    id: e.id,
    kind: "cve" as const,
    finding: e.cve,
    title: e.cve,
    severity: null,
    scope: e.scope,
    covers: {
      label: e.scope === "chart" ? `chart ${e.chart?.name ?? "(deleted)"}` : `${e.image ?? ""} image`,
      chart: e.chart?.name ?? null,
      cluster: null,
      release: null,
      object: null,
      container: null,
      image: e.image,
    },
    reasonKind: "not_affected" as const,
    reason: e.reason,
    requestedBy: e.decidedBy,
    createdAt: e.decidedAt,
    approvedBy: null,
    approvedAt: null,
    soloOwner: false,
    secondApprover: false,
    environment: null,
    production: false,
    expiresAt: null,
    status: (e.revokedAt ? "revoked" : "active") as ExceptionStatus,
    matches: null,
    pendingRenewal: null,
    revokedAt: e.revokedAt,
    revokedBy: e.revokedBy,
    revokeNote: null,
  };
}

/** Misconfiguration acceptances as views, with what each matches now (and `unmatched_since` kept in step). */
async function misconfigViews(db: Db, orgId: OrgId, now: Date) {
  await settleExpired(db, orgId, now);
  const rows = await db
    .select({ e: exceptions, cluster: clusters.name })
    .from(exceptions)
    .leftJoin(clusters, eq(clusters.id, exceptions.clusterId))
    .where(and(eq(exceptions.organizationId, orgId), MISCONFIG))
    .orderBy(desc(exceptions.createdAt));
  if (!rows.length) return [];
  const findings = await currentFindings(db, orgId);
  const nowUnmatched: string[] = [];
  const matchedAgain: string[] = [];
  const out = rows.map(({ e, cluster }) => {
    const matches = e.state === "revoked" ? null : matchesOf(e, findings);
    if (matches === 0 && !e.unmatchedSince) {
      nowUnmatched.push(e.id);
      e.unmatchedSince = now;
    } else if (matches !== null && matches > 0 && e.unmatchedSince) {
      matchedAgain.push(e.id);
      e.unmatchedSince = null;
    }
    return toView(e, cluster, matches, now);
  });
  if (nowUnmatched.length) await db.update(exceptions).set({ unmatchedSince: now }).where(and(eq(exceptions.organizationId, orgId), inArray(exceptions.id, nowUnmatched), isNull(exceptions.unmatchedSince)));
  if (matchedAgain.length) await db.update(exceptions).set({ unmatchedSince: null }).where(and(eq(exceptions.organizationId, orgId), inArray(exceptions.id, matchedAgain)));
  return out;
}

const isCurrent = (v: ExceptionView, now: Date) => v.status !== "revoked" && v.status !== "closed" && !(v.status === "expired" && v.expiresAt && now.getTime() - new Date(v.expiresAt).getTime() > EXPIRED_LISTED_MS);

/**
 * Every exception: misconfiguration acceptances and CVE "not affected" decisions, one shape. `visible` (scope.ts):
 * acceptances for a release or object on a cluster the caller doesn't see are left out (and out of the totals);
 * chart-wide acceptances and CVE decisions (chart or image) stay.
 */
export async function listAllExceptions(db: Db, orgId: OrgId, filter: { kind?: "all" | "misconfiguration" | "cve" | "signature"; status?: "current" | "all" } = {}, now = new Date(), visible?: Visible) {
  const misconfig = visible ? (await misconfigViews(db, orgId, now)).filter((v) => !v.covers.cluster || sees(visible, v.covers.cluster.id)) : await misconfigViews(db, orgId, now);
  const cves = (await listCveDecisions(db, orgId, { includeRevoked: true })).map(cveView);
  // Signature exceptions (signatures.ts): per digest and environment, not per cluster, so everyone in the org sees them (like CVE decisions).
  const sigs = await signatureExceptionViews(db, orgId, now);
  const all: ExceptionView[] = [...misconfig, ...cves, ...sigs];
  const current = all.filter((v) => isCurrent(v, now));
  const pool = filter.status === "all" ? all : current;
  const kind = filter.kind ?? "all";
  const items = pool.filter((v) => kind === "all" || v.kind === kind);
  const applying = misconfig.filter((v) => v.status === "active" || v.status === "expires_soon" || v.status === "fixed");
  return {
    items,
    totals: {
      all: current.length,
      misconfiguration: current.filter((v) => v.kind === "misconfiguration").length,
      cve: current.filter((v) => v.kind === "cve").length,
      signature: current.filter((v) => v.kind === "signature").length,
      applying: applying.length,
      expiresSoon: [...misconfig, ...sigs].filter((v) => v.status === "expires_soon").length,
      pendingApproval: [...misconfig, ...sigs].filter((v) => v.status === "pending_approval").length,
    },
    policy: await policyOf(db, orgId),
  };
}

/** One acceptance with its history and what the viewer may do with it. One on a cluster outside `visible` (scope.ts) is NOT_FOUND. */
export async function getException(db: Db, orgId: OrgId, id: string, viewer: { id: string; viaToken?: boolean }, now = new Date(), visible?: Visible) {
  const found = await rowInOrg(db, orgId, id);
  if (found.clusterId && !sees(visible, found.clusterId)) throw new DomainError("NOT_FOUND", "Acceptance not found");
  const view = (await misconfigViews(db, orgId, now)).find((v) => v.id === id)!;
  const row = await rowInOrg(db, orgId, id);
  const history = await db.select().from(exceptionEvents).where(eq(exceptionEvents.exceptionId, id)).orderBy(asc(exceptionEvents.at));
  const { members, role } = await membership(db, orgId, viewer.id);
  const waiting = view.status === "pending_approval" ? row.requestedBy : row.pendingRenewal && view.status !== "revoked" && view.status !== "expired" ? row.pendingRenewal.requestedBy : null;
  const check = waiting ? approvalProblem({ actorId: viewer.id, requestedBy: waiting, actorRole: role, members, viaToken: !!viewer.viaToken }) : null;
  const changeRoles = row.scope === "chart" ? await chartScopeRoles(db, orgId) : ["owner", "admin", "member"];
  return {
    ...view,
    history: history.map((h) => ({ kind: h.kind, actor: h.actorName, note: h.note, expiresAt: iso(h.expiresAt), at: h.at.toISOString() })),
    viewer: {
      canApprove: !!check && !("problem" in check),
      approveProblem: check && "problem" in check ? check.problem : null,
      canChange: view.status !== "revoked" && !!role && changeRoles.includes(role),
    },
  };
}

/** Acceptances in force that expire within 7 days and still cover something (the Issues inbox). */
export async function expiringAcceptances(db: Db, orgId: OrgId, now = new Date()) {
  const views = await misconfigViews(db, orgId, now);
  return views.filter((v) => (v.status === "active" || v.status === "expires_soon") && new Date(v.expiresAt).getTime() - now.getTime() <= 7 * DAY);
}

// ---------------------------------------------------------------------------
// Writing

export type AcceptInput = {
  rule: string;
  scope: "object" | "release" | "chart";
  release?: { clusterId: string; managedBy: "helm" | "flux" | "argocd"; namespace: string; name: string };
  object?: { kind: string; name: string; namespace: string | null };
  container?: string | null;
  chart?: string;
  reasonKind: ReasonKind;
  reason: string;
  days?: number;
  expiresAt?: string;
};

/** Is production in scope: the release's cluster, or (chart scope) any cluster running the chart. */
async function productionFor(db: Db, orgId: OrgId, r: Pick<Row, "scope" | "chart" | "environment" | "clusterId">): Promise<boolean> {
  if (r.scope !== "chart") {
    if (!r.clusterId) return isProductionEnvironment(r.environment);
    const [c] = await db.select({ environment: clusters.environment }).from(clusters).where(and(eq(clusters.id, r.clusterId), eq(clusters.organizationId, orgId)));
    return isProductionEnvironment(c?.environment ?? r.environment);
  }
  const envs = await db
    .selectDistinct({ environment: clusters.environment })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(eq(clusters.organizationId, orgId), eq(observedReleases.chart, r.chart)));
  return envs.some((e) => isProductionEnvironment(e.environment));
}

const sameTarget = (a: Row, b: Omit<Row, "id">) =>
  a.rule === b.rule && a.scope === b.scope && a.chart === b.chart && a.clusterId === b.clusterId && a.namespace === b.namespace && a.release === b.release && a.objectKind === b.objectKind && a.objectName === b.objectName && a.objectNamespace === b.objectNamespace && a.container === b.container;

/** Accept a misconfiguration finding. The API checks chart scope against `chartScopeRoles` first. */
export async function accept(db: Db, orgId: OrgId, input: AcceptInput, actor: Actor, opts: { viaToken?: boolean } = {}, now = new Date()): Promise<{ id: string; status: ExceptionStatus; soloOwner: boolean }> {
  const severity = severityOf(input.rule);
  if (!severity) throw problem("rule", `Unknown misconfiguration rule ${input.rule}`);
  const rp = reasonProblem(input.reason);
  if (rp) throw problem("reason", rp);
  const policy = await policyOf(db, orgId);

  let target: Pick<Row, "scope" | "chart" | "chartId" | "clusterId" | "managedBy" | "namespace" | "release" | "objectKind" | "objectName" | "objectNamespace" | "container" | "environment">;
  if (input.scope === "chart") {
    if (!input.chart) throw problem("chart", "Name the chart this acceptance covers");
    const [c] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), eq(charts.name, input.chart)));
    if (!c) throw new DomainError("NOT_FOUND", "Chart not found");
    target = { scope: "chart", chart: c.name, chartId: c.id, clusterId: null, managedBy: null, namespace: null, release: null, objectKind: null, objectName: null, objectNamespace: null, container: null, environment: null };
  } else {
    const rel = input.release;
    if (!rel) throw problem("release", "Name the release this acceptance covers");
    const [c] = await db.select({ id: clusters.id, environment: clusters.environment }).from(clusters).where(and(eq(clusters.id, rel.clusterId), inOrgFleet(orgId)));
    if (!c) throw new DomainError("NOT_FOUND", "Cluster not found");
    const [o] = await db
      .select({ chart: observedReleases.chart, managedBy: observedReleases.managedBy })
      .from(observedReleases)
      .where(and(eq(observedReleases.clusterId, c.id), eq(observedReleases.namespace, rel.namespace), eq(observedReleases.name, rel.name)));
    if (!o) throw new DomainError("NOT_FOUND", "Release not found on that cluster");
    if (input.scope === "object" && !input.object) throw problem("object", "Name the object this acceptance covers");
    const [catalog] = await db.select({ id: charts.id }).from(charts).where(and(eq(charts.organizationId, orgId), eq(charts.name, o.chart)));
    const obj = input.scope === "object" ? input.object! : null;
    target = {
      scope: input.scope,
      chart: o.chart,
      chartId: catalog?.id ?? null,
      clusterId: c.id,
      managedBy: o.managedBy,
      namespace: rel.namespace,
      release: rel.name,
      objectKind: obj?.kind ?? null,
      objectName: obj?.name ?? null,
      objectNamespace: obj ? (obj.namespace ?? null) : null,
      container: obj ? (input.container ?? null) : null,
      environment: c.environment,
    };
  }

  const expiry = resolveExpiry({ days: input.days, expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined }, severity, policy, now);
  if ("problem" in expiry) throw problem("expires", expiry.problem);
  const production = await productionFor(db, orgId, target);
  const needsSecond = needsSecondApprover(severity, production, policy);
  const { members, role } = await membership(db, orgId, actor.id);
  const approval = acceptanceApproval({ needsSecond, members, actorRole: role, viaToken: !!opts.viaToken });

  const values = {
    organizationId: orgId,
    kind: "misconfiguration" as const,
    rule: input.rule,
    severity,
    ...target,
    reasonKind: input.reasonKind,
    reason: input.reason.trim(),
    production,
    secondApprover: needsSecond,
    state: approval.status,
    expiresAt: expiry.expiresAt,
    requestedBy: actor.id,
    requestedByName: actor.name,
    approvedBy: approval.solo ? actor.id : null,
    approvedByName: approval.solo ? actor.name : null,
    approvedAt: approval.solo ? now : null,
    soloOwner: approval.solo,
    createdAt: now,
    updatedAt: now,
  };
  const existing = await db
    .select()
    .from(exceptions)
    .where(and(eq(exceptions.organizationId, orgId), eq(exceptions.rule, input.rule), eq(exceptions.scope, target.scope), ne(exceptions.state, "revoked"), gt(exceptions.expiresAt, now)));
  if (existing.some((e) => sameTarget(e, values as unknown as Omit<Row, "id">))) throw new DomainError("CONFLICT", "This finding is already accepted at that scope: renew or revoke that acceptance instead");

  const [row] = await db.insert(exceptions).values(values).returning();
  await db.insert(exceptionEvents).values([
    { exceptionId: row!.id, kind: "accepted" as const, actorId: actor.id, actorName: actor.name, note: `${REASON_LABEL[input.reasonKind]}: ${values.reason}`, expiresAt: expiry.expiresAt, at: now },
    ...(approval.solo ? [{ exceptionId: row!.id, kind: "approved" as const, actorId: actor.id, actorName: actor.name, note: "Solo-owner acceptance: the organization's only member", at: now }] : []),
  ]);
  return { id: row!.id, status: exceptionStatus(statusFacts(row!, null), now), soloOwner: approval.solo };
}

/** Approve a pending acceptance, or a renewal waiting for its second approver. */
export async function approve(db: Db, orgId: OrgId, id: string, actor: Actor, opts: { viaToken?: boolean } = {}, now = new Date()): Promise<{ status: ExceptionStatus; soloOwner: boolean; renewal: boolean; row: Row }> {
  const r = await rowInOrg(db, orgId, id);
  if (r.state === "revoked") throw new DomainError("CONFLICT", "It was revoked");
  const expired = r.expiresAt.getTime() <= now.getTime();
  const renewal = r.state === "active" && !!r.pendingRenewal;
  if (r.state !== "pending" && !renewal) throw new DomainError("CONFLICT", "Nothing about it waits for approval");
  if (r.state === "pending" && expired) throw new DomainError("CONFLICT", "It expired before anyone approved it: accept it again");
  const { members, role } = await membership(db, orgId, actor.id);
  const check = approvalProblem({ actorId: actor.id, requestedBy: renewal ? r.pendingRenewal!.requestedBy : r.requestedBy, actorRole: role, members, viaToken: !!opts.viaToken });
  if ("problem" in check) throw new DomainError("CONFLICT", check.problem);
  const approved = { approvedBy: actor.id, approvedByName: actor.name, approvedAt: now, soloOwner: check.solo, updatedAt: now };
  const done = renewal
    ? await db
        .update(exceptions)
        .set({ ...approved, reasonKind: r.pendingRenewal!.reasonKind as ReasonKind, reason: r.pendingRenewal!.reason, expiresAt: new Date(r.pendingRenewal!.expiresAt), pendingRenewal: null, expiryRecordedAt: null, unmatchedSince: null })
        .where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), eq(exceptions.state, "active")))
        .returning()
    : await db
        .update(exceptions)
        .set({ ...approved, state: "active" })
        .where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), eq(exceptions.state, "pending")))
        .returning();
  if (!done.length) throw new DomainError("CONFLICT", "Someone else changed it first: reload");
  await db.insert(exceptionEvents).values({
    exceptionId: id,
    kind: renewal ? "renewed" : "approved",
    actorId: actor.id,
    actorName: actor.name,
    note: [renewal ? "Approved the renewal" : null, check.solo ? "Solo-owner approval: the organization's only member" : null].filter(Boolean).join(" · ") || null,
    expiresAt: renewal ? new Date(r.pendingRenewal!.expiresAt) : null,
    at: now,
  });
  return { status: exceptionStatus(statusFacts(done[0]!, null), now), soloOwner: check.solo, renewal, row: done[0]! };
}

/** Renew: the reason again, a new expiry; a second approver again where the rule needs one (it applies meanwhile until its current expiry). */
export async function renew(db: Db, orgId: OrgId, id: string, input: { reasonKind: ReasonKind; reason: string; days?: number; expiresAt?: string }, actor: Actor, opts: { viaToken?: boolean } = {}, now = new Date()): Promise<{ status: ExceptionStatus; pendingApproval: boolean; row: Row }> {
  const r = await rowInOrg(db, orgId, id);
  if (r.state === "revoked") throw new DomainError("CONFLICT", "It was revoked: accept the finding again instead");
  if (r.state === "pending") throw new DomainError("CONFLICT", "It's still waiting for its second approver");
  const rp = reasonProblem(input.reason);
  if (rp) throw problem("reason", rp);
  const policy = await policyOf(db, orgId);
  const expiry = resolveExpiry({ days: input.days, expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined }, r.severity, policy, now);
  if ("problem" in expiry) throw problem("expires", expiry.problem);
  const production = await productionFor(db, orgId, r);
  const needsSecond = needsSecondApprover(r.severity, production, policy);
  const { members, role } = await membership(db, orgId, actor.id);
  const approval = acceptanceApproval({ needsSecond, members, actorRole: role, viaToken: !!opts.viaToken });
  const reason = input.reason.trim();
  const note = `${REASON_LABEL[input.reasonKind]}: ${reason}`;
  if (approval.status === "pending") {
    const pendingRenewal = { reasonKind: input.reasonKind, reason, expiresAt: expiry.expiresAt.toISOString(), requestedBy: actor.id, requestedByName: actor.name, requestedAt: now.toISOString() };
    const [row] = await db.update(exceptions).set({ pendingRenewal, production, secondApprover: true, updatedAt: now }).where(eq(exceptions.id, id)).returning();
    await db.insert(exceptionEvents).values({ exceptionId: id, kind: "renewal_requested", actorId: actor.id, actorName: actor.name, note, expiresAt: expiry.expiresAt, at: now });
    return { status: exceptionStatus(statusFacts(row!, null), now), pendingApproval: true, row: row! };
  }
  const [row] = await db
    .update(exceptions)
    .set({
      reasonKind: input.reasonKind,
      reason,
      expiresAt: expiry.expiresAt,
      production,
      secondApprover: needsSecond,
      pendingRenewal: null,
      expiryRecordedAt: null,
      unmatchedSince: null,
      ...(approval.solo ? { approvedBy: actor.id, approvedByName: actor.name, approvedAt: now, soloOwner: true } : {}),
      updatedAt: now,
    })
    .where(eq(exceptions.id, id))
    .returning();
  await db.insert(exceptionEvents).values({ exceptionId: id, kind: "renewed", actorId: actor.id, actorName: actor.name, note: approval.solo ? `${note} · Solo-owner acceptance` : note, expiresAt: expiry.expiresAt, at: now });
  return { status: exceptionStatus(statusFacts(row!, null), now), pendingApproval: false, row: row! };
}

export async function revoke(db: Db, orgId: OrgId, id: string, note: string, actor: Actor, now = new Date()): Promise<Row> {
  const text = note.trim();
  if (text.length < 3) throw problem("note", "Add a short note: it's kept in the history and the audit log");
  await rowInOrg(db, orgId, id);
  const done = await db
    .update(exceptions)
    .set({ state: "revoked", revokedAt: now, revokedByName: actor.name, revokeNote: text, pendingRenewal: null, updatedAt: now })
    .where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), ne(exceptions.state, "revoked")))
    .returning();
  if (!done.length) throw new DomainError("CONFLICT", "It was already revoked");
  await db.insert(exceptionEvents).values({ exceptionId: id, kind: "revoked", actorId: actor.id, actorName: actor.name, note: text, at: now });
  return done[0]!;
}

/** A one-line label for audit entries. */
export const auditLabel = (r: Row) => `${r.rule} · ${coversLabel(r, null)}`;

// ---------------------------------------------------------------------------
// Rollout gate: "critical or high misconfigurations" (scan policy rule block-misconfig-high)

export type MisconfigCheckTarget = { clusterId: string; name: string; environment: string | null; release: { namespace: string; name: string } };

/**
 * What environments whose scan policy holds critical or high misconfigurations say about rolling this chart
 * version out to these targets: the version's findings (rendered with its defaults) not covered by an
 * acceptance in force hold the plan (block mode) or warn (warn mode); each acceptance that let a finding
 * through is noted, with a warning when it expires before the rollout's bake times are done. The same for
 * every delivery driver: called before any driver is involved.
 */
export async function misconfigChecks(
  db: Db,
  orgId: OrgId,
  input: { chartVersionId: string; targets: MisconfigCheckTarget[]; bakeMinutesByEnvironment?: Record<string, number> },
  now = new Date(),
): Promise<{ blocked: string[]; warnings: string[] }> {
  const envs = [...new Set(input.targets.map((t) => t.environment).filter((e): e is string => !!e))];
  if (!envs.length) return { blocked: [], warnings: [] };
  const policies = (await policyRows(db, orgId)).filter((p) => envs.includes(p.environment) && p.rules.includes("block-misconfig-high"));
  if (!policies.length) return { blocked: [], warnings: [] };
  const version = await chartVersionInOrg(db, orgId, input.chartVersionId);
  const [scan] = await db.select().from(chartVersionScans).where(eq(chartVersionScans.chartVersionId, input.chartVersionId));
  const blocked: string[] = [];
  const warnings: string[] = [];
  if (!scan || !misconfigsChecked(scan)) {
    for (const p of policies) warnings.push(`misconfiguration policy: ${p.environment}: ${version.chart} ${version.version} hasn't been rendered with its defaults, so its misconfigurations weren't checked`);
    return { blocked, warnings };
  }
  const findings = ((scan.misconfigurations ?? []) as RolledFinding[]).filter((f) => isHigh(severityOf(f.rule) ?? f.severity));
  if (!findings.length) return { blocked, warnings };
  const applying = await applyingExceptions(db, orgId, now);
  const bake = input.bakeMinutesByEnvironment ?? {};
  const endsAt = new Date(now.getTime() + envs.reduce((n, e) => n + (bake[e] ?? 0), 0) * 60_000);
  for (const p of policies) {
    const held: string[] = [];
    const through = new Map<string, Row>();
    for (const t of input.targets.filter((x) => x.environment === p.environment)) {
      for (const f of findings) {
        const occ: FindingOccurrence = { rule: f.rule, release: { clusterId: t.clusterId, namespace: t.release.namespace, name: t.release.name, chart: version.chart }, object: { kind: f.object.kind, name: f.object.name, namespace: f.object.namespace }, container: f.container };
        const e = coveringException(applying, occ);
        if (e && applies(e, now)) through.set(e.id, e);
        else held.push(`${t.name}: ${misconfigRuleTitle(f.rule)} (${f.object.kind}/${f.object.name}${f.container ? ` · ${f.container}` : ""})`);
      }
    }
    if (held.length) {
      const list = `${held.slice(0, 5).join("; ")}${held.length > 5 ? `; ${held.length - 5} more` : ""}`;
      if (p.mode === "block") blocked.push(`misconfiguration policy: ${p.environment}: critical or high misconfigurations not accepted: ${list}`);
      else warnings.push(`misconfiguration policy: ${p.environment}: critical or high misconfigurations (policy warns only): ${list}`);
    }
    for (const e of through.values()) {
      const by = e.soloOwner ? `solo-owner acceptance by ${e.requestedByName}` : e.approvedByName ? `accepted by ${e.requestedByName}, approved by ${e.approvedByName}` : `accepted by ${e.requestedByName}`;
      warnings.push(`misconfiguration policy: ${p.environment}: "${misconfigRuleTitle(e.rule)}" in ${version.chart} is accepted until ${day(e.expiresAt)} (${by}): not held`);
      if (e.expiresAt.getTime() <= endsAt.getTime()) warnings.push(`misconfiguration policy: the acceptance of "${misconfigRuleTitle(e.rule)}" expires ${day(e.expiresAt)}, during this rollout's bake: renew it first, or the next wave holds`);
    }
  }
  return { blocked: [...new Set(blocked)], warnings: [...new Set(warnings)] };
}
