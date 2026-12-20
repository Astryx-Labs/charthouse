/**
 * Clusters and what their spoke agents report (Phase 3, read-only).
 *
 * The agent authenticates with a per-cluster token; only its sha256 is
 * stored. Each report rewrites only the sections that changed since the
 * last one (ingestReport). Drift compares each live CRD's normalized spec with the revisions of the
 * chart that owns it on that cluster (packages/core/src/drift.ts).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { stripUrlCredentials, type ReleaseOrigin } from "@charthouse/core/adoption";
import { argoSettings, checkArgoSettings, describeArgoSettings, releaseKeyOf, type ArgoAppFacts, type ArgoClusterSettings } from "@charthouse/core/argocd";
import { countUniqueCves } from "@charthouse/core/cve-counts";
import { classifyDrift, type CrdDriftStatus } from "@charthouse/core/drift";
import { driftKindsText } from "@charthouse/core/release-drift";
import { releaseHealth, type WorkloadHealth } from "@charthouse/core/health";
import type { ReleaseResource } from "@charthouse/core/resource-tree";
import { compareSemVer, parseSemVer, splitFluxArtifact } from "@charthouse/core/semver";
import type { Db, ReportDigests } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { ACTIVE_STATUSES } from "@charthouse/core/locks";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { recordAudit, type AuditActor } from "./audit";
import { specDigestsFor } from "./crd-spec-digests";
import { clusterAttention, crdShippedBy, deliveredBy, type AttentionItem } from "./cluster-page";
import { releaseRollback } from "@charthouse/core/rollback";
import { clearOptIns, isDirectDriver } from "./commands";
import { recordApiResources } from "./rendering";
import { storeResourceSnapshots } from "./resource-tree";
import { releaseKey, storeRunningImages, type ReportedImage } from "./running-images";
import { runningVersions } from "./running-versions";
import { currencyInput, releaseCurrency } from "./currency";
import { isBehind } from "@charthouse/core/chart-currency";
import { runningKey, runningReleaseSecurity, storeClusterVulnerabilities, vulnerabilityDigest, type ReportedVulnerabilities } from "./scanning";
import { recordAdmissionEngines } from "./signatures";
import { DomainError } from "./errors";
import { markIssuesDirty, publishRealtime } from "./realtime";
import { refreshClusterRollouts } from "./rollouts";
import { clusterReleaseDrift, recomputeClusterDrift } from "./release-drift";
import { activeCluster, clusterInOrg, inOrgFleet, inVisibleFleet, repoInOrg, requireManager, sees, type OrgId, type Visible } from "./scope";
import { compareCrdSets, loadVersionCrds, sortBySemVerDesc } from "./versions";

const { clusters, observedReleases, observedCrds, charts, chartVersions, crdRevisions, crds, rollouts, rolloutTargets, rolloutEvents, auditEvents } = schema;

export type Driver = "flux" | "argocd" | "helm" | "managed";
type DriftCounts = Record<CrdDriftStatus, number>;
const emptyDrift = (): DriftCounts => ({ in_sync: 0, behind: 0, ahead: 0, modified: 0, untracked: 0 });

// ---------------------------------------------------------------------------
// Tokens

const TOKEN_PREFIX = "chagent_";
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = () => TOKEN_PREFIX + randomBytes(32).toString("base64url");

/** The cluster an agent token belongs to (and so its organization), or null. Constant-time on the hash. */
export async function authenticateAgent(db: Db, token: string | null | undefined): Promise<{ clusterId: string; organizationId: OrgId } | null> {
  if (!token?.startsWith(TOKEN_PREFIX) || token.length > 128) return null;
  const hash = hashToken(token);
  const [row] = await db.select({ id: clusters.id, organizationId: clusters.organizationId, hash: clusters.agentTokenHash }).from(clusters).where(eq(clusters.agentTokenHash, hash));
  if (!row?.hash) return null;
  return timingSafeEqual(Buffer.from(row.hash), Buffer.from(hash)) ? { clusterId: row.id, organizationId: row.organizationId } : null;
}

export async function createCluster(
  db: Db,
  orgId: OrgId,
  input: { name: string; environment?: string; region?: string; labels?: Record<string, string>; driver: Driver; argocd?: ArgoClusterSettings },
): Promise<{ id: string; agentToken: string }> {
  // Argo CD settings: only for an Argo CD cluster; omitted means the defaults (core/argocd).
  const argocd = input.driver === "argocd" && input.argocd ? input.argocd : null;
  const bad = argocd ? checkArgoSettings(argocd) : null;
  if (bad) throw new DomainError("CONFLICT", bad);
  const [existing] = await db
    .select({ id: clusters.id })
    .from(clusters)
    .where(and(inOrgFleet(orgId), eq(clusters.name, input.name)));
  if (existing) throw new DomainError("CONFLICT", `A cluster named ${input.name} already exists`);
  const agentToken = newToken();
  const [row] = await db
    .insert(clusters)
    .values({
      organizationId: orgId,
      name: input.name,
      environment: input.environment || null,
      region: input.region || null,
      labels: input.labels ?? {},
      driver: input.driver,
      argocd,
      agentTokenHash: hashToken(agentToken),
    })
    .returning({ id: clusters.id });
  return { id: row!.id, agentToken };
}

export async function rotateAgentToken(db: Db, orgId: OrgId, id: string): Promise<string> {
  const agentToken = newToken();
  const rows = await db
    .update(clusters)
    .set({ agentTokenHash: hashToken(agentToken) })
    .where(and(eq(clusters.id, id), eq(clusters.organizationId, orgId), activeCluster()))
    .returning({ id: clusters.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Cluster not found");
  return agentToken;
}

// ---------------------------------------------------------------------------
// Settings and deregistration (owners/admins; each change is an audit entry)

export const MANAGERS_ONLY = "Only owners and admins can change or deregister a cluster";

const requireClusterManager = (db: Db, orgId: OrgId, actor: AuditActor) => requireManager(db, orgId, actor.id, MANAGERS_ONLY);

/** Rollouts (planned, approved, running or paused) with a target on this cluster. */
export async function activeRolloutsOn(db: Db, orgId: OrgId, clusterId: string): Promise<{ ref: string; status: string }[]> {
  return db
    .selectDistinct({ ref: rollouts.ref, status: rollouts.status })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .where(and(eq(rolloutTargets.clusterId, clusterId), eq(rollouts.organizationId, orgId), inArray(rollouts.status, [...ACTIVE_STATUSES])))
    .orderBy(asc(rollouts.ref));
}

async function refuseWhileRolloutsTarget(db: Db, orgId: OrgId, c: { id: string; name: string }, what: string) {
  const active = await activeRolloutsOn(db, orgId, c.id);
  if (!active.length) return;
  const one = active.length === 1;
  const list = active.map((r) => `${r.ref} (${r.status})`).join(", ");
  throw new DomainError("CONFLICT", `Can't ${what} while ${one ? "a rollout targets" : "rollouts target"} ${c.name}: ${list}. Let ${one ? "it" : "them"} finish, or cancel ${one ? "it" : "them"}, first.`, {
    rollouts: active.map((r) => r.ref),
  });
}

const isGitopsDriver = (d: Driver) => d === "flux" || d === "argocd";
const DRIVER_NAME: Record<Driver, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };

export type ClusterChanges = {
  /** null or "" clears it. */
  environment?: string | null;
  region?: string | null;
  /** Set (or overwrite) these labels. */
  setLabels?: Record<string, string>;
  /** Remove these label keys. */
  removeLabels?: string[];
  driver?: Driver;
  /** With a driver change to flux / argocd: the GitOps repo its changes go to (required then, ignored otherwise). */
  gitopsRepoId?: string | null;
  /** Argo CD clusters: Argo CD's namespace, project, destination and sync policy (null: back to the defaults). */
  argocd?: ArgoClusterSettings | null;
};

/**
 * Edit a cluster's environment, region, labels or delivery driver. A driver or environment change is refused
 * while a rollout targets the cluster (its plan, gates and delivery were made for the old ones). Moving to flux
 * or argocd needs a GitOps repo of the organization; moving to helm or managed detaches the repo and starts
 * with direct apply off, so the explicit opt-in (commands.setOptIn) is still needed before anything is applied.
 * Leaving a direct driver turns its opt-ins off and cancels queued commands.
 */
export async function updateCluster(db: Db, orgId: OrgId, id: string, changes: ClusterChanges, actor: AuditActor, context?: Record<string, unknown>): Promise<{ changed: boolean }> {
  const c = await clusterInOrg(db, orgId, id);
  await requireClusterManager(db, orgId, actor);
  const norm = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const environment = norm(changes.environment);
  const region = norm(changes.region);
  const remove = [...new Set(changes.removeLabels ?? [])];
  const set = changes.setLabels ?? {};
  const both = remove.filter((k) => k in set);
  if (both.length) throw new DomainError("CONFLICT", `Label ${both[0]} is both set and removed`);

  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const said: string[] = [];
  const patch: Partial<typeof clusters.$inferInsert> = {};

  if (environment !== undefined && environment !== c.environment) {
    await refuseWhileRolloutsTarget(db, orgId, c, "change the environment");
    patch.environment = environment;
    before.environment = c.environment;
    after.environment = environment;
    said.push(`environment ${c.environment ?? "none"} → ${environment ?? "none"}`);
  }
  if (region !== undefined && region !== c.region) {
    patch.region = region;
    before.region = c.region;
    after.region = region;
    said.push(`region ${c.region ?? "none"} → ${region ?? "none"}`);
  }

  const labels = { ...c.labels };
  const added = Object.entries(set).filter(([k, v]) => labels[k] !== v);
  const removed = remove.filter((k) => k in labels);
  for (const [k, v] of added) labels[k] = v;
  for (const k of removed) delete labels[k];
  if (added.length || removed.length) {
    patch.labels = labels;
    before.labels = c.labels;
    after.labels = labels;
    said.push(`labels ${[...added.map(([k, v]) => `+${k}=${v}`), ...removed.map((k) => `−${k}`)].join(" ")}`);
  }

  const to = changes.driver !== undefined && changes.driver !== c.driver ? changes.driver : null;
  if (to) {
    await refuseWhileRolloutsTarget(db, orgId, c, "change the delivery driver");
    if (isGitopsDriver(to)) {
      if (!changes.gitopsRepoId) throw new DomainError("CONFLICT", `Pick the GitOps repo ${DRIVER_NAME[to]} will propose ${c.name}'s changes to`);
      patch.gitopsRepoId = (await repoInOrg(db, orgId, changes.gitopsRepoId)).id;
    } else {
      patch.gitopsRepoId = null;
    }
    before.driver = c.driver;
    after.driver = to;
    before.gitopsRepoId = c.gitopsRepoId;
    after.gitopsRepoId = patch.gitopsRepoId;
    patch.driver = to;
    said.push(`driver ${DRIVER_NAME[c.driver]} → ${DRIVER_NAME[to]}`);
  }

  // Argo CD settings: they change what every later delivery renders, so not while a rollout targets the cluster.
  if (changes.argocd !== undefined) {
    const driver = to ?? c.driver;
    if (driver !== "argocd") throw new DomainError("CONFLICT", `Argo CD settings apply to Argo CD clusters; ${c.name} delivers through ${DRIVER_NAME[driver]}`);
    const next = changes.argocd === null ? null : changes.argocd;
    const bad = next ? checkArgoSettings(next) : null;
    if (bad) throw new DomainError("CONFLICT", bad);
    const was = argoSettings(c.argocd);
    const now = argoSettings(next);
    if (JSON.stringify(was) !== JSON.stringify(now) || (next === null) !== (c.argocd === null)) {
      if (!to) await refuseWhileRolloutsTarget(db, orgId, c, "change the Argo CD settings");
      patch.argocd = next;
      before.argocd = c.argocd;
      after.argocd = next;
      said.push(`Argo CD settings: ${describeArgoSettings(now)}`);
    }
  }

  if (!said.length) return { changed: false };
  await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    await tx
      .update(clusters)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(clusters.id, c.id), eq(clusters.organizationId, orgId)));
    if (to && isDirectDriver(c.driver)) await clearOptIns(t, orgId, c, actor.label, `the driver changed to ${DRIVER_NAME[to]}`);
    await recordAudit(t, orgId, {
      actor,
      action: to ? "cluster.driver" : "cluster.update",
      resourceType: "cluster",
      resourceId: c.id,
      resourceLabel: c.name,
      summary: `Changed ${c.name}: ${said.join(", ")}${to && isDirectDriver(to) ? " (direct apply stays off until an owner or admin opts in)" : ""}`,
      before,
      after,
      context,
      clusterId: c.id,
    });
  });
  await publishRealtime(db, orgId, { type: "cluster", id: c.id });
  return { changed: true };
}

/**
 * Deregister a cluster (soft delete), refused while a rollout targets it. Revokes the agent token, turns
 * direct-delivery opt-ins off and cancels queued commands, clears what the agent reported, and takes the
 * cluster out of every list, slice and page. The row stays so finished rollouts and the audit log keep their
 * history (a hard delete would cascade away rollout targets); the name can be registered again.
 * `confirmName` must be the cluster's name.
 */
export async function deregisterCluster(db: Db, orgId: OrgId, id: string, confirmName: string, actor: AuditActor, context?: Record<string, unknown>): Promise<{ name: string }> {
  const c = await clusterInOrg(db, orgId, id);
  await requireClusterManager(db, orgId, actor);
  if (confirmName.trim() !== c.name) throw new DomainError("CONFLICT", `Type the cluster's name (${c.name}) to confirm`);
  await refuseWhileRolloutsTarget(db, orgId, c, "deregister");
  const now = new Date();
  await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    await tx
      .update(clusters)
      .set({ deregisteredAt: now, deregisteredBy: actor.label, agentTokenHash: null, imageAutomation: null, reportDigests: null, fluxSources: null, updatedAt: now })
      .where(and(eq(clusters.id, c.id), eq(clusters.organizationId, orgId)));
    await clearOptIns(t, orgId, c, actor.label, "the cluster was deregistered", { all: true });
    // What the agent last reported: nothing reads it for a deregistered cluster, and joins through it stay clean.
    await tx.delete(observedReleases).where(eq(observedReleases.clusterId, c.id));
    await tx.delete(observedCrds).where(eq(observedCrds.clusterId, c.id));
    await tx.delete(schema.observedReleaseImages).where(eq(schema.observedReleaseImages.clusterId, c.id));
    await tx.delete(schema.releaseResourceSnapshots).where(eq(schema.releaseResourceSnapshots.clusterId, c.id));
    await tx.delete(schema.clusterVulnerabilities).where(eq(schema.clusterVulnerabilities.clusterId, c.id));
    await tx.delete(schema.clusterApiResources).where(eq(schema.clusterApiResources.clusterId, c.id));
    await tx.delete(schema.renderedReleases).where(eq(schema.renderedReleases.clusterId, c.id));
    await recordAudit(t, orgId, {
      actor,
      action: "cluster.deregister",
      resourceType: "cluster",
      resourceId: c.id,
      resourceLabel: c.name,
      summary: `Deregistered cluster ${c.name}: the agent token was revoked and it left the fleet (rollout and audit history stay)`,
      before: { name: c.name, environment: c.environment, region: c.region, driver: c.driver, labels: c.labels },
      context,
      clusterId: c.id,
    });
  });
  await publishRealtime(db, orgId, { type: "cluster", id: c.id });
  return { name: c.name };
}

// ---------------------------------------------------------------------------
// Reports

export type AgentReportInput = {
  agentVersion: string;
  kubeVersion: string;
  releases: { namespace: string; name: string; chart: string; version: string; appVersion: string | null; status: string; revision: number | null; managedBy: "helm" | "flux" | "argocd"; updatedAt: string | null; health?: WorkloadHealth; resources?: ReleaseResource[]; resourcesTruncated?: boolean; images?: ReportedImage[]; origin?: ReleaseOrigin; release?: { name: string; namespace: string }; argo?: ArgoAppFacts;
    /** Drift inputs from newer (Go) agents (contracts AgentReport); stored on the observed release as they come. */
    valuesFingerprint?: string;
    flux?: { suspended: boolean; ready: boolean | null; reason: string | null; driftDetection: "enabled" | "warn" | "disabled" | null };
    objectDrift?: { revision: number | null; objects: { kind: string; namespace: string | null; name: string; fieldPaths: string[]; pathsTruncated?: boolean }[]; truncated?: boolean; compared: number; skipped?: number };
    argoOutOfSync?: { kind: string; namespace: string | null; name: string }[];
  }[];
  crds: { name: string; group: string; kind: string; scope: "Namespaced" | "Cluster"; servedVersions: string[]; storageVersion: string | null; storedVersions: string[]; specDigest: string; objects?: number }[];
  /** Served group/versions (optional; newer agents). Kept for rendered checks (rendering.ts). */
  apiResources?: string[];
  /** In-cluster image vulnerability reports (Trivy Operator), stored with the report when they changed (scanning.storeClusterVulnerabilities). */
  vulnerabilityReports?: ReportedVulnerabilities;
  /** Flux image automation objects (optional; newer agents with the read rules). Absent: nothing detected (keep-current.ts). */
  imageAutomation?: { policies: { namespace: string; name: string; image: string | null }[]; automations: { namespace: string; name: string; path: string | null; source?: { kind: string; namespace: string; name: string; url: string | null } | null; checkoutBranch?: string | null; pushBranch?: string | null }[] };
  /** Flux GitRepositories (optional; newer agents): the setup's Flux source default (agent-install.ts). */
  fluxSources?: { namespace: string; name: string; url: string | null }[];
  /** For the Go agent: admission engines installed in the cluster (signatures.ts admission overview). Absent: unknown. */
  admission?: { engines: { name: "policy-controller" | "kyverno"; version: string | null }[] };
};

/** A report's sections, each with its own digest in clusters.report_digests. */
export type ReportSection = keyof ReportDigests;

/** Why a report did (or didn't) write: the sections it rewrote; empty means only last_seen_at moved. */
export type IngestOutcome = { changed: ReportSection[]; signalled: boolean };

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const byKey = <T>(rows: T[], key: (r: T) => string) => [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/**
 * One digest per section of a (de-duplicated) report, over exactly what that section stores, so equal digests
 * mean applying the section again would write the same rows. Order-insensitive (sorted by key). A section the
 * report leaves out (apiResources, vulnerabilities from older agents) has no digest and keeps what was stored.
 */
export function reportSectionDigests(report: AgentReportInput, releases = dedupeReleases(report), liveCrds = dedupeCrds(report)): ReportDigests {
  const sorted = byKey(releases, releaseKey);
  return {
    meta: sha({ k: report.kubeVersion, a: report.agentVersion, i: report.imageAutomation ?? null, f: report.fluxSources ?? null }),
    // Everything an observed_releases row is built from: status, health, origin, the Helm release identity
    // (`release`) and Argo CD's sync/health (`argo`) included, so any of them changing rewrites the rows.
    releases: sha(sorted.map(({ resources: _r, resourcesTruncated: _t, images: _i, ...r }) => r)),
    crds: sha(byKey(liveCrds, (c) => c.name)),
    trees: sha(sorted.filter((r) => r.resources).map((r) => [releaseKey(r), r.resources, r.resourcesTruncated === true])),
    // Every release's key rides along: a release gone from the report loses its images (running-images.ts).
    images: sha(sorted.map((r) => [releaseKey(r), r.images ?? null])),
    ...(report.apiResources ? { apiResources: sha([...report.apiResources].sort()) } : {}),
    ...(report.vulnerabilityReports ? { vulnerabilities: vulnerabilityDigest(report.vulnerabilityReports) } : {}),
  };
}

// De-duplicate on the unique keys; the last entry wins.
const dedupeReleases = (report: AgentReportInput) => [...new Map(report.releases.map((r) => [releaseKey(r), r])).values()];
const dedupeCrds = (report: AgentReportInput) => [...new Map(report.crds.map((c) => [c.name, c])).values()];

/**
 * Apply an agent report. `clusterId` comes from its agent token (authenticateAgent).
 *
 * Agents report every minute and a fleet mostly reports the same thing, so each section (releases, CRDs,
 * resource trees, running images, API resources, in-cluster vulnerabilities, cluster metadata) is compared with
 * the digest of the last report applied (clusters.report_digests, so every API replica agrees): an unchanged
 * section writes nothing, a changed one replaces only its own rows, and an unchanged report only moves
 * last_seen_at. The cluster row is locked for the report, so two reports of one cluster apply one after the
 * other. Observed rows' observed_at is therefore when their section last changed; "seen" is last_seen_at.
 *
 * Live pages (and the issue cache) hear about it only when a section changed, or the agent was silent for a while.
 */
export async function ingestReport(db: Db, clusterId: string, report: AgentReportInput): Promise<IngestOutcome> {
  const now = new Date();
  const releases = dedupeReleases(report);
  const liveCrds = dedupeCrds(report);
  const digests = reportSectionDigests(report, releases, liveCrds);
  const applied = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [before] = await tx
      .select({ organizationId: clusters.organizationId, lastSeenAt: clusters.lastSeenAt, reportDigests: clusters.reportDigests })
      .from(clusters)
      .where(eq(clusters.id, clusterId))
      .for("update");
    if (!before) return null;
    const stored = before.reportDigests ?? {};
    const changed = (Object.keys(digests) as ReportSection[]).filter((k) => digests[k] !== stored[k]);
    const has = (k: ReportSection) => changed.includes(k);
    if (has("releases")) {
      await tx.delete(observedReleases).where(eq(observedReleases.clusterId, clusterId));
      if (releases.length) {
        await tx.insert(observedReleases).values(
          releases.map(({ health, resources: _resources, resourcesTruncated: _truncated, images: _images, origin, release, argo, ...r }) => {
            // The Helm release the object manages; older agents: the origin's, else the object's own name.
            const helm = release ?? origin?.helmRelease ?? { name: r.name, namespace: r.namespace };
            return { clusterId, ...r, valuesFingerprint: r.valuesFingerprint ?? null, flux: r.managedBy === "flux" ? (r.flux ?? null) : null, objectDrift: r.objectDrift ?? null, argoOutOfSync: r.managedBy === "argocd" ? (r.argoOutOfSync ?? null) : null, ...splitFluxArtifact(r.version), releaseName: helm.name, releaseNamespace: helm.namespace, argo: r.managedBy === "argocd" ? (argo ?? null) : null, health: health ?? null, origin: cleanOrigin(origin), updatedAt: r.updatedAt ? new Date(r.updatedAt) : null, observedAt: now };
          }),
        );
      }
    }
    if (has("crds")) {
      await tx.delete(observedCrds).where(eq(observedCrds.clusterId, clusterId));
      if (liveCrds.length) await tx.insert(observedCrds).values(liveCrds.map(({ objects, ...c }) => ({ clusterId, ...c, objectCount: objects ?? null, observedAt: now })));
    }
    if (has("trees")) await storeResourceSnapshots(t, clusterId, releases, now);
    if (has("images")) await storeRunningImages(t, clusterId, releases, now);
    if (has("apiResources")) await recordApiResources(t, clusterId, report.apiResources);
    if (has("vulnerabilities")) await storeClusterVulnerabilities(t, before.organizationId, clusterId, report.vulnerabilityReports!, now);
    await tx
      .update(clusters)
      .set({
        lastSeenAt: now,
        ...(has("meta") ? { kubeVersion: report.kubeVersion, agentVersion: report.agentVersion, imageAutomation: report.imageAutomation ?? null, fluxSources: report.fluxSources ? report.fluxSources.map((f) => ({ namespace: f.namespace, name: f.name, url: f.url ? stripUrlCredentials(f.url) : null })) : null } : {}),
        ...(changed.length ? { reportDigests: { ...stored, ...digests } } : {}),
      })
      .where(eq(clusters.id, clusterId));
    return { before, changed };
  });
  if (!applied) return { changed: [], signalled: false };
  const { before, changed } = applied;
  if (report.admission) await recordAdmissionEngines(db, clusterId, report.admission, now).catch((err: unknown) => console.error("[clusters] admission engines not recorded", err));
  // Rollout health is otherwise computed when someone opens the rollout: do it now, so live pages see
  // an install or removal finish (each change logs, and so signals, the rollout itself).
  const refreshed = await refreshClusterRollouts(db, clusterId).catch((err: unknown) => (console.error("[clusters] rollout refresh failed", err), [] as string[]));
  // Release drift: what changed in the report (or a rollout that just turned healthy, a new baseline) is compared again.
  const driftChanged = changed.length || refreshed.length ? await recomputeClusterDrift(db, clusterId, { now }).catch((err: unknown) => (console.error("[clusters] drift recompute failed", err), false)) : false;
  // Live pages of the cluster (and Overview, Issues) refetch only when the report changed something,
  // or the agent was silent for a while (pages show it as stale until it's back).
  const silent = !before.lastSeenAt || now.getTime() - before.lastSeenAt.getTime() > SIGNAL_AFTER_SILENCE_MS;
  const signalled = silent || changed.length > 0 || driftChanged;
  if (signalled) {
    await markIssuesDirty(db, before.organizationId, now);
    await publishRealtime(db, before.organizationId, { type: "cluster", id: clusterId });
  }
  return { changed, signalled };
}

/** What's kept of a reported origin: URLs without credentials (the agent strips them too; this is the hub's own guard). */
function cleanOrigin(o: ReleaseOrigin | undefined): ReleaseOrigin | null {
  if (!o) return null;
  return { ...o, chartUrl: stripUrlCredentials(o.chartUrl), owner: o.owner ? { ...o.owner, sourceUrl: stripUrlCredentials(o.owner.sourceUrl) } : null };
}

/** A report after this long without one signals live pages even when nothing else changed. */
const SIGNAL_AFTER_SILENCE_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// State: releases against the catalog, CRDs against their revisions

type Catalog = {
  /** chart name → its catalog entries (a name can come from several sources). */
  byName: Map<string, { chartId: string; versions: { id: string; version: string; createdAt: Date }[]; latest: string | null }[]>;
  /** chart version id → revisions it ships, by CRD name. */
  revisionsByVersion: Map<string, Map<string, { id: string; digest: string }>>;
};

/** The organization's catalog entries for these chart names: releases only ever match charts of their cluster's organization. */
async function loadCatalog(db: Db, orgId: OrgId, chartNames: string[]): Promise<Catalog> {
  const byName: Catalog["byName"] = new Map();
  const revisionsByVersion: Catalog["revisionsByVersion"] = new Map();
  if (!chartNames.length) return { byName, revisionsByVersion };
  const rows = await db
    .select({ chartId: charts.id, name: charts.name, versionId: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt })
    .from(charts)
    .innerJoin(chartVersions, eq(chartVersions.chartId, charts.id))
    .where(and(eq(charts.organizationId, orgId), inArray(charts.name, [...new Set(chartNames)])));
  const grouped = new Map<string, { chartId: string; name: string; versions: { id: string; version: string; createdAt: Date }[] }>();
  for (const r of rows) {
    const g = grouped.get(r.chartId) ?? { chartId: r.chartId, name: r.name, versions: [] };
    g.versions.push({ id: r.versionId, version: r.version, createdAt: r.createdAt });
    grouped.set(r.chartId, g);
  }
  for (const g of grouped.values()) {
    const versions = sortBySemVerDesc(g.versions);
    const list = byName.get(g.name) ?? [];
    list.push({ chartId: g.chartId, versions, latest: versions[0]?.version ?? null });
    byName.set(g.name, list);
  }
  const versionIds = rows.map((r) => r.versionId);
  if (versionIds.length) {
    // Spec digests, not manifests (crd-spec-digests.ts); a revision not backfilled yet is digested from its manifest once.
    const revs = await db
      .select({ id: crdRevisions.id, versionId: crdRevisions.chartVersionId, name: crds.name, specDigest: crdRevisions.specDigest })
      .from(crdRevisions)
      .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
      .where(inArray(crdRevisions.chartVersionId, versionIds));
    const missing = await specDigestsFor(
      db,
      revs.filter((r) => !r.specDigest).map((r) => r.id),
    );
    for (const r of revs) {
      if (!r.versionId) continue;
      const m = revisionsByVersion.get(r.versionId) ?? new Map();
      m.set(r.name, { id: r.id, digest: r.specDigest ?? missing.get(r.id)! });
      revisionsByVersion.set(r.versionId, m);
    }
  }
  return { byName, revisionsByVersion };
}

/** The catalog chart a release runs: prefer the entry that has its exact version. */
function matchChart(catalog: Catalog, chart: string, version: string) {
  const entries = catalog.byName.get(chart) ?? [];
  const exact = entries.find((e) => e.versions.some((v) => v.version === version));
  const entry = exact ?? entries[0];
  if (!entry) return null;
  const versionRow = entry.versions.find((v) => v.version === version) ?? null;
  const a = parseSemVer(version);
  const b = entry.latest ? parseSemVer(entry.latest) : null;
  return { entry, versionRow, behind: !!(a && b && compareSemVer(a, b) < 0) };
}

type ClusterRow = typeof clusters.$inferSelect;
type ReleaseRow = typeof observedReleases.$inferSelect;
type LiveCrdRow = typeof observedCrds.$inferSelect;

function clusterState(catalog: Catalog, releases: ReleaseRow[], liveCrds: LiveCrdRow[]) {
  const matched = releases.map((r) => ({ r, m: matchChart(catalog, r.chart, r.version) }));
  const crdsOut = liveCrds.map((c) => {
    // The release whose chart version ships this CRD.
    let owner: { r: ReleaseRow; entry: NonNullable<ReturnType<typeof matchChart>>["entry"]; versionId: string; revisionId: string } | null = null;
    for (const { r, m } of matched) {
      const rev = m?.versionRow ? catalog.revisionsByVersion.get(m.versionRow.id)?.get(c.name) : undefined;
      if (m?.versionRow && rev) {
        owner = { r, entry: m.entry, versionId: m.versionRow.id, revisionId: rev.id };
        break;
      }
    }
    let drift: CrdDriftStatus = "untracked";
    if (owner) {
      // This chart's revisions of the CRD, newest first (versions are already in upgrade order).
      const revs = owner.entry.versions.map((v) => ({ versionId: v.id, rev: catalog.revisionsByVersion.get(v.id)?.get(c.name) })).filter((x) => x.rev);
      drift = classifyDrift(
        c.specDigest,
        revs.map((x) => ({ digest: x.rev!.digest })),
        revs.findIndex((x) => x.versionId === owner!.versionId),
      );
    }
    return { c, drift, owner };
  });
  const drift = emptyDrift();
  for (const x of crdsOut) drift[x.drift]++;
  return { matched, crdsOut, drift, releasesBehind: matched.filter((x) => x.m?.behind).length };
}

function summary(c: ClusterRow, state: ReturnType<typeof clusterState>, releaseCount: number) {
  return {
    id: c.id,
    name: c.name,
    environment: c.environment,
    region: c.region,
    labels: c.labels,
    driver: c.driver,
    kubeVersion: c.kubeVersion,
    agentVersion: c.agentVersion,
    lastSeenAt: c.lastSeenAt?.toISOString() ?? null,
    releaseCount,
    releasesBehind: state.releasesBehind,
    drift: state.drift,
  };
}

/** Each cluster's releases against the catalog, its live CRDs against their revisions, and drift (also read by issues.ts and fleet-table.ts). */
export async function loadState(db: Db, orgId: OrgId, clusterRows: ClusterRow[]) {
  const ids = clusterRows.map((c) => c.id);
  const [rels, live] = ids.length
    ? await Promise.all([
        db.select().from(observedReleases).where(inArray(observedReleases.clusterId, ids)),
        db.select().from(observedCrds).where(inArray(observedCrds.clusterId, ids)),
      ])
    : [[], []];
  const catalog = await loadCatalog(
    db,
    orgId,
    rels.map((r) => r.chart),
  );
  return clusterRows.map((c) => {
    const releases = rels.filter((r) => r.clusterId === c.id);
    const state = clusterState(
      catalog,
      releases,
      live.filter((x) => x.clusterId === c.id),
    );
    return { c, releases, state };
  });
}

export async function listClusters(db: Db, orgId: OrgId, visible?: Visible) {
  const rows = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  return (await loadState(db, orgId, rows)).map(({ c, releases, state }) => summary(c, state, releases.length));
}

/**
 * The organization's clusters where the agents report a CRD (by metadata.name), each with its drift against the
 * revision the running chart version ships, stored versions and object count. Clusters named first.
 */
export async function crdOnClusters(db: Db, orgId: OrgId, name: string, visible?: Visible) {
  const rows = await db
    .select({ c: clusters })
    .from(observedCrds)
    .innerJoin(clusters, eq(clusters.id, observedCrds.clusterId))
    .where(and(inVisibleFleet(orgId, visible), eq(observedCrds.name, name)))
    .orderBy(asc(clusters.name));
  const states = await loadState(
    db,
    orgId,
    rows.map((r) => r.c),
  );
  return states.flatMap(({ c, state }) => {
    const x = state.crdsOut.find((o) => o.c.name === name);
    if (!x) return [];
    const owner = x.owner;
    return [
      {
        clusterId: c.id,
        cluster: c.name,
        environment: c.environment,
        driver: c.driver,
        drift: x.drift,
        storageVersion: x.c.storageVersion,
        storedVersions: x.c.storedVersions,
        objects: x.c.objectCount ?? null,
        ownedBy: owner ? { release: owner.r.name, namespace: owner.r.namespace, chart: owner.r.chart, version: owner.r.version, managedBy: owner.r.managedBy } : null,
        // As of the agent's last report (the row's observed_at is when the CRD list last changed).
        observedAt: (c.lastSeenAt ?? x.c.observedAt).toISOString(),
      },
    ];
  });
}

export async function getCluster(db: Db, orgId: OrgId, id: string, visible?: Visible) {
  if (!sees(visible, id)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const [c] = await db
    .select()
    .from(clusters)
    .where(and(eq(clusters.id, id), inOrgFleet(orgId)));
  if (!c) throw new DomainError("NOT_FOUND", "Cluster not found");
  const [{ releases, state }] = (await loadState(db, orgId, [c])) as [Awaited<ReturnType<typeof loadState>>[number]];
  const [repo] = c.gitopsRepoId
    ? await db
        .select({ id: schema.gitopsRepos.id, name: schema.gitopsRepos.name, url: schema.gitopsRepos.url, baseBranch: schema.gitopsRepos.baseBranch, pathPrefix: schema.gitopsRepos.pathPrefix })
        .from(schema.gitopsRepos)
        .where(and(eq(schema.gitopsRepos.id, c.gitopsRepoId), eq(schema.gitopsRepos.organizationId, orgId)))
    : [];
  const untrackedNames = state.crdsOut.filter((x) => !x.owner).map((x) => x.c.name);
  const versionInputs = state.matched.map((x) => currencyInput(c.id, x));
  const [targets, shippers, security, setup, auditRows, imageVersions] = await Promise.all([
    clusterTargets(db, orgId, c.id),
    catalogCrdShippers(db, orgId, untrackedNames),
    runningReleaseSecurity(
      db,
      orgId,
      state.matched.map(({ r, m }) => ({ clusterId: c.id, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chartId: m?.entry.chartId ?? null })),
    ),
    db.select({ bootstrap: schema.setupProgress.bootstrap }).from(schema.setupProgress).where(eq(schema.setupProgress.organizationId, orgId)),
    db
      .select({ at: auditEvents.occurredAt, actor: auditEvents.actorLabel, summary: auditEvents.summary })
      .from(auditEvents)
      .where(and(eq(auditEvents.organizationId, orgId), eq(auditEvents.clusterId, c.id)))
      .orderBy(desc(auditEvents.occurredAt))
      .limit(ACTIVITY_LIMIT),
    runningVersions(db, orgId, versionInputs),
  ]);
  // Behind, or app-current via image automation (core/chart-currency): only the former counts as behind.
  const currency = await releaseCurrency(db, orgId, versionInputs, imageVersions);
  const drifting = await clusterReleaseDrift(db, c.id);
  const rolloutIds = [...new Set(targets.map((t) => t.rolloutId))];
  const eventRows = rolloutIds.length
    ? await db
        .select({ at: rolloutEvents.createdAt, actor: rolloutEvents.actor, message: rolloutEvents.message, tone: rolloutEvents.tone, rolloutId: rolloutEvents.rolloutId })
        .from(rolloutEvents)
        .where(inArray(rolloutEvents.rolloutId, rolloutIds))
        .orderBy(desc(rolloutEvents.createdAt))
        .limit(ACTIVITY_LIMIT)
    : [];
  const refById = new Map(targets.map((t) => [t.rolloutId, t.ref]));
  const deliveries = targets.map((t) => ({ ...t, status: t.targetStatus }));

  const outReleases = state.matched
    .map(({ r, m }) => ({
      namespace: r.namespace,
      name: r.name,
      chart: r.chart,
      version: r.version,
      artifact: r.artifact,
      appVersion: r.appVersion,
      status: r.status,
      managedBy: r.managedBy,
      health: { ...releaseHealth({ status: r.status, health: r.health, argo: (r.argo ?? null) as ArgoAppFacts | null }), workloads: r.health ?? null },
      catalog: m
        ? (() => {
            const cur = currency.get(runningKey(c.id, r)) ?? null;
            return { chartId: m.entry.chartId, chartVersionId: m.versionRow?.id ?? null, latestVersion: m.entry.latest, latestVersionId: m.entry.versions[0]?.id ?? null, behind: cur ? isBehind(cur) : m.behind, currency: cur };
          })()
        : null,
      runningImages: imageVersions.get(runningKey(c.id, r)) ?? null,
      deliveredBy: deliveredBy(r, deliveries),
      rollback: releaseRollback({ ...r, ...releaseKeyOf(r) }, targets),
      security: security.get(runningKey(c.id, r)) ?? null,
      origin: (r.origin ?? null) as ReleaseOrigin | null,
      drift: (() => {
        const k = releaseKeyOf(r);
        return drifting.get(`${k.namespace}/${k.name}`) ?? null;
      })(),
    }))
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
  const scanned = outReleases.filter((r) => r.security);
  // Unique CVEs across the cluster's releases (core/cve-counts): a CVE two releases run counts once.
  const clusterCves = scanned.length ? countUniqueCves(scanned.flatMap((r) => r.security!.cves)) : null;
  const vulnerabilities = clusterCves
    ? { kev: clusterCves.kev, critical: clusterCves.critical, high: clusterCves.high, medium: clusterCves.medium, low: clusterCves.low, releasesScanned: scanned.length }
    : null;
  const running = state.matched.map(({ r, m }) => ({ chart: r.chart, version: r.version, inCatalog: !!m }));
  const boot = repo ? setup[0]?.bootstrap[c.id] : undefined;
  const prefix = repo?.pathPrefix.replace(/^\/+|\/+$/g, "") ?? "";

  return {
    ...summary(c, state, releases.length),
    argocd: c.driver === "argocd" ? argoSettings(c.argocd) : null,
    gitopsRepo: repo ? { id: repo.id, name: repo.name, url: repo.url, baseBranch: repo.baseBranch, clusterPath: `${prefix ? `${prefix}/` : ""}clusters/${c.name}` } : null,
    bootstrap: boot ? { name: `charthouse-${c.name}`, prUrl: boot.prUrl, mergedAt: boot.mergedAt, readyAt: boot.readyAt } : null,
    releases: outReleases,
    crds: state.crdsOut
      .map(({ c: x, drift, owner }) => ({
        name: x.name,
        group: x.group,
        kind: x.kind,
        scope: x.scope,
        servedVersions: x.servedVersions,
        storageVersion: x.storageVersion,
        storedVersions: x.storedVersions,
        drift,
        objects: x.objectCount ?? null,
        ownedBy: owner ? { release: owner.r.name, namespace: owner.r.namespace, chart: owner.r.chart, version: owner.r.version } : null,
        expectedRevisionId: owner?.revisionId ?? null,
        shippedBy: owner
          ? { kind: "release" as const, name: owner.r.chart, version: owner.r.version, chartId: owner.entry.chartId }
          : crdShippedBy(x, shippers.get(x.name) ?? [], running),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    vulnerabilities,
    attention: <AttentionItem[]>[
      ...clusterAttention({
        lastSeenAt: c.lastSeenAt,
        releases: state.matched.map(({ r, m }) => ({ namespace: r.namespace, name: r.name, chart: r.chart, managedBy: r.managedBy, inCatalog: !!m, health: r.health })),
        drift: state.drift,
        vulnerabilities,
      }),
      ...outReleases
        .filter((r) => r.drift)
        .map((r) => ({
          kind: "drift" as const,
          tone: r.drift!.severity === "breaking" ? ("breaking" as const) : r.drift!.severity === "warning" ? ("warning" as const) : ("info" as const),
          message: `${r.name} (${r.namespace}) drifted from what Charthouse delivered: ${driftKindsText(r.drift!.kinds)}`,
          release: { namespace: r.namespace, name: r.name, managedBy: r.managedBy },
        })),
    ],
    rollouts: targets.slice(0, ROLLOUTS_LIMIT).map(({ rolloutId: _id, createdAt, updatedAt, ...t }) => ({ ...t, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })),
    activity: [
      ...eventRows.map((e) => ({ at: e.at, source: "rollout" as const, actor: e.actor, message: e.message, tone: e.tone, rolloutRef: refById.get(e.rolloutId) ?? null })),
      ...auditRows.map((e) => ({ at: e.at, source: "audit" as const, actor: e.actor, message: e.summary, tone: "info" as const, rolloutRef: null })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, ACTIVITY_LIMIT)
      .map((e) => ({ ...e, at: e.at.toISOString() })),
  };
}

const ROLLOUTS_LIMIT = 50;
const ACTIVITY_LIMIT = 40;

/** Every rollout target on this cluster (rollouts of the organization), newest rollout first. */
async function clusterTargets(db: Db, orgId: OrgId, clusterId: string) {
  const rows = await db
    .select({
      rolloutId: rollouts.id,
      ref: rollouts.ref,
      kind: rollouts.kind,
      status: rollouts.status,
      chart: charts.name,
      chartId: charts.id,
      toVersion: chartVersions.version,
      fromVersion: rolloutTargets.fromVersion,
      releaseNamespace: rolloutTargets.releaseNamespace,
      releaseName: rolloutTargets.releaseName,
      wave: rolloutTargets.wave,
      targetStatus: rolloutTargets.status,
      prUrl: rolloutTargets.prUrl,
      prState: rolloutTargets.prState,
      createdAt: rollouts.createdAt,
      updatedAt: rolloutTargets.updatedAt,
    })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(and(eq(rolloutTargets.clusterId, clusterId), eq(rollouts.organizationId, orgId)))
    .orderBy(desc(rollouts.createdAt));
  return rows;
}

/** Catalog charts (of the organization) that ship a CRD of each name, in any version. */
async function catalogCrdShippers(db: Db, orgId: OrgId, names: string[]): Promise<Map<string, { chart: string; chartId: string }[]>> {
  const out = new Map<string, { chart: string; chartId: string }[]>();
  if (!names.length) return out;
  const rows = await db
    .selectDistinct({ name: crds.name, chart: charts.name, chartId: charts.id })
    .from(crds)
    .innerJoin(crdRevisions, eq(crdRevisions.crdId, crds.id))
    .innerJoin(chartVersions, eq(chartVersions.id, crdRevisions.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(crds.organizationId, orgId), eq(charts.organizationId, orgId), inArray(crds.name, [...new Set(names)])))
    .orderBy(asc(charts.name));
  for (const r of rows) out.set(r.name, [...(out.get(r.name) ?? []), { chart: r.chart, chartId: r.chartId }]);
  return out;
}

// ---------------------------------------------------------------------------
// Fleet

const NOT_SEEN_MS = 60 * 60 * 1000;

export async function fleetOverview(db: Db, orgId: OrgId, filter: { chart?: string; environment?: string; driver?: Driver }, visible?: Visible) {
  const all = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  const states = await loadState(db, orgId, all);
  const inScope = states.filter(({ c }) => (!filter.environment || c.environment === filter.environment) && (!filter.driver || c.driver === filter.driver));
  const charts = [...new Set(states.flatMap((s) => s.releases.map((r) => r.chart)))].sort();
  const now = Date.now();

  const totals = {
    clusters: inScope.length,
    environments: new Set(inScope.map((s) => s.c.environment).filter(Boolean)).size,
    crdsAhead: inScope.reduce((n, s) => n + s.state.drift.ahead, 0),
    crdsBehind: inScope.reduce((n, s) => n + s.state.drift.behind, 0),
    crdsModified: inScope.reduce((n, s) => n + s.state.drift.modified, 0),
    notSeen: inScope.filter((s) => !s.c.lastSeenAt || now - s.c.lastSeenAt.getTime() > NOT_SEEN_MS).length,
  };

  const chart = filter.chart ?? null;
  const rows = inScope
    .map(({ c, releases, state }) => ({ ...summary(c, state, releases.length), chartVersion: chart ? (releases.find((r) => r.chart === chart)?.version ?? null) : null }))
    .filter((r) => !chart || r.chartVersion);

  let latest: string | null = null;
  let spread: { version: string; clusters: number; severity: "safe" | "warning" | "breaking" | null; inCatalog: boolean }[] = [];
  if (chart) {
    const catalog = await loadCatalog(db, orgId, [chart]);
    const entry = catalog.byName.get(chart)?.[0];
    latest = entry?.latest ?? null;
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.chartVersion!, (counts.get(r.chartVersion!) ?? 0) + 1);
    const latestRow = entry?.versions[0];
    const sets = entry ? await loadVersionCrds(db, entry.versions.map((v) => v.id)) : new Map();
    spread = [...counts]
      .map(([version, n]) => {
        const row = entry?.versions.find((v) => v.version === version);
        let severity: "safe" | "warning" | "breaking" | null = null;
        if (row && latestRow && row.id !== latestRow.id) severity = compareCrdSets(sets.get(row.id) ?? [], sets.get(latestRow.id) ?? []).summary.worst ?? "safe";
        return { version, clusters: n, severity, inCatalog: !!row };
      })
      .sort((a, b) => b.clusters - a.clusters);
  }
  return { totals, charts, chart, latest, spread, clusters: rows };
}
