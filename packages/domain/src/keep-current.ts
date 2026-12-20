/**
 * Keep current (rules in @charthouse/core/keep-current): per chart and environment, plan the rollout when a
 * newer chart version reaches the catalog, under the environment's own gates, on every delivery driver.
 *
 * - Triggers: source sync importing a version (automation.ts), an authored chart publishing one
 *   (automation.chartVersionPublished), and a person's "plan now" (the catch-up offer after saving a policy).
 *   Nothing re-plans in the background: a version refused at import (a freeze, a lock) shows as "behind" on
 *   the Keep current page until a person plans it or the next version arrives.
 * - One rollout per chart × environment, for the clusters of that environment running the chart and delivered
 *   by Charthouse (its own rollouts or adopted). Releases a repo Charthouse doesn't own delivers (or plain
 *   Helm outside Git) are listed as skipped: adopt first.
 * - It plans through createRollout like a person: locks, freezes, promotion evidence, fleet policy, drivers,
 *   scan and misconfiguration policies all apply. Delivery is the normal rollout delivery per driver (Flux /
 *   Argo CD PRs, signed helm upgrade commands for helm and managed): no new path.
 * - Propose: the plan waits for a person (at least one approval, even where the environment needs none).
 * - Auto-start: only for non-breaking, no-CRD-change, scan-passing versions, the keep-current system actor
 *   approves it (recorded as such in the rollout's activity, the automation log and the audit log; never as a
 *   person) and auto-advance starts it and delivers each wave; waves, bake time, freezes and failures still
 *   stop it. Anything else falls back to propose.
 * - A newer version supersedes a pending (planned or approved, nothing delivered) keep-current plan for the
 *   same chart and environment instead of queueing behind it; a person's own plans are never superseded.
 * - Image tags: overrides that only repeat the old chart's default move to the new default (in the cluster's
 *   own values layer, at delivery); pinned ones stay and are flagged; tags owned by Flux image automation or
 *   Argo CD Image Updater are left to them until a person hands them over (handOverImages).
 * - Auto-merge: an environment may let Charthouse merge its keep-current PRs once the forge reports the
 *   required checks passing (keepCurrentAutoMerge, from the PR tracking job).
 */
import { deliveredBy, type DeliveryTarget } from "./cluster-page";
import {
  applyOverrideUpdates,
  detectImageAutomation,
  followAllows,
  FOLLOW_LABEL,
  imageOverrideUpdates,
  KEEP_CURRENT_ACTOR,
  keepDecision,
  markerPolicies,
  pickTarget,
  supersedeDecision,
  type ImageAutomation,
  type KeepFollow,
  type KeepMode,
} from "@charthouse/core/keep-current";
import { appCurrentLabel, templatesBehindLabel } from "@charthouse/core/chart-currency";
import { plural } from "@charthouse/core/format";
import { inFreeze } from "@charthouse/core/lifecycle";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, exists, inArray, ne, sql } from "drizzle-orm";
import { parse, stringify } from "yaml";

import { tryRecordAudit } from "./audit";
import { markOnce, record } from "./automation";
import { DomainError } from "./errors";
import { mergePull, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { notifyRolloutEvent } from "./notify";
import { listFreezes, loadPipeline } from "./policies";
import { publishRollout } from "./realtime";
import { createRollout, log } from "./rollouts";
import { releaseCurrency } from "./currency";
import { ownershipHolds } from "./ownership";
import { runningVersions } from "./running-versions";
import { runningKey, vulnerabilityGate } from "./scanning";
import { chartInOrg, clusterInOrg, inOrgFleet, inVisibleFleet, visibleIn, type OrgId, type Visible } from "./scope";
import { releaseKeyOf } from "./release-key";

const { keepCurrentPolicies, charts, chartVersions, clusters, observedReleases, observedReleaseImages, rollouts, rolloutTargets, rolloutAutomation, rolloutEvents, valuesLayers, releaseImageOwnership } = schema;

export type Actor = { id: string; name: string };
export type KeepTrigger = { kind: "source-sync" | "publish" | "policy" | "plan-now"; text: string };
export type KeepCurrentOrigin = {
  trigger: KeepTrigger["kind"];
  triggerText: string;
  environment: string;
  mode: KeepMode;
  follow: KeepFollow;
  decision: "propose" | "auto";
  reasons: string[];
  skipped: { clusterId: string; cluster: string; reason: string }[];
  images: { clusterId: string; cluster: string; updates: { path: string; from: string; to: string }[]; pinned: { path: string; value: string; oldDefault: string | null; newDefault: string }[]; automation: "flux" | "argocd-image-updater" | null }[];
  autoMerge: boolean;
};

const ACTIVE = ["planned", "approved", "running", "paused"] as const;
/** How the system actor appears in rollout timelines: never a person's name. */
const SYSTEM = `${KEEP_CURRENT_ACTOR.name} (system)`;
const AUDIT_ACTOR = { kind: "automation" as const, id: KEEP_CURRENT_ACTOR.id, label: SYSTEM };

const defaultsOf = (yaml: string | null | undefined): Values => {
  try {
    return ((yaml ? parse(yaml) : null) as Values) ?? {};
  } catch {
    return {};
  }
};

const newestFirst = (vs: string[]) => [...new Set(vs)].sort((a, b) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(y, x) : b.localeCompare(a);
});

// ---------------------------------------------------------------------------
// Facts: releases in an environment, who delivers them, who owns their images

type ReleaseRow = {
  clusterId: string;
  cluster: string;
  environment: string | null;
  driver: "flux" | "argocd" | "helm" | "managed";
  namespace: string;
  name: string;
  /** The Helm release the object manages (Argo CD: the key targets and image ownership use; release-key.ts). */
  releaseNamespace: string;
  releaseName: string;
  chart: string;
  version: string;
  managedBy: "helm" | "flux" | "argocd";
  origin: { imageUpdater?: Record<string, string>; owner?: { kind: string; name: string; namespace: string } | null } | null;
  imageAutomation: { policies: { namespace: string; name: string; image: string | null }[] } | null;
};

async function releasesOf(db: Db, orgId: OrgId, chartNames: string[], visible?: Visible): Promise<ReleaseRow[]> {
  if (!chartNames.length) return [];
  return (await db
    .select({
      clusterId: clusters.id,
      cluster: clusters.name,
      environment: clusters.environment,
      driver: clusters.driver,
      namespace: observedReleases.namespace,
      name: observedReleases.name,
      releaseNamespace: observedReleases.releaseNamespace,
      releaseName: observedReleases.releaseName,
      chart: observedReleases.chart,
      version: observedReleases.version,
      managedBy: observedReleases.managedBy,
      origin: observedReleases.origin,
      imageAutomation: clusters.imageAutomation,
    })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inVisibleFleet(orgId, visible), inArray(observedReleases.chart, chartNames)))
    .orderBy(asc(clusters.name), asc(observedReleases.namespace), asc(observedReleases.name))) as ReleaseRow[];
}

const relKey = (clusterId: string, namespace: string, name: string) => `${clusterId}|${namespace}|${name}`;
/** Image ownership rows are keyed like rollout targets: by the release key (release-key.ts; the Helm release for Argo CD). */
const ownKey = (r: ReleaseRow) => {
  const k = releaseKeyOf(r);
  return relKey(r.clusterId, k.namespace, k.name);
};

/** Who delivers each release (cluster-page deliveredBy): Charthouse when one of its upgrades, adoptions or rollbacks reached it. */
async function deliveryOf(db: Db, orgId: OrgId, releases: ReleaseRow[]) {
  const out = new Map<string, { kind: "charthouse" | "gitops" | "outside"; rolloutRef: string | null }>();
  const clusterIds = [...new Set(releases.map((r) => r.clusterId))];
  if (!clusterIds.length) return out;
  const targets = await db
    .select({ clusterId: rolloutTargets.clusterId, ref: rollouts.ref, kind: rollouts.kind, chart: charts.name, releaseNamespace: rolloutTargets.releaseNamespace, releaseName: rolloutTargets.releaseName, status: rolloutTargets.status, createdAt: rollouts.createdAt })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .where(and(eq(rollouts.organizationId, orgId), inArray(rolloutTargets.clusterId, clusterIds)));
  for (const r of releases) {
    const by = deliveredBy(r, targets.filter((t) => t.clusterId === r.clusterId) as DeliveryTarget[]);
    out.set(relKey(r.clusterId, r.namespace, r.name), { kind: by.kind, rolloutRef: by.rolloutRef ?? null });
  }
  return out;
}

async function ownershipOf(db: Db, orgId: OrgId, clusterIds: string[]) {
  const out = new Map<string, typeof releaseImageOwnership.$inferSelect>();
  if (!clusterIds.length) return out;
  const rows = await db.select().from(releaseImageOwnership).where(and(eq(releaseImageOwnership.organizationId, orgId), inArray(releaseImageOwnership.clusterId, clusterIds)));
  for (const r of rows) out.set(relKey(r.clusterId, r.releaseNamespace, r.releaseName), r);
  return out;
}

/** Each release's running image version (running-versions.ts) and detected image automation (core detectImageAutomation). */
async function imagesOf(db: Db, orgId: OrgId, releases: ReleaseRow[], catalog: Map<string, { id: string; version: string }[]>) {
  const versionId = (r: ReleaseRow) => catalog.get(r.chart)?.find((v) => v.version === r.version)?.id ?? null;
  const latestId = (r: ReleaseRow) => catalog.get(r.chart)?.[0]?.id ?? null;
  const running = await runningVersions(
    db,
    orgId,
    releases.map((r) => ({ clusterId: r.clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chartVersionId: versionId(r), appVersion: null, latestVersionId: latestId(r) !== versionId(r) ? latestId(r) : null })),
  );
  const clusterIds = [...new Set(releases.map((r) => r.clusterId))];
  const imgs = clusterIds.length
    ? await db.select({ clusterId: observedReleaseImages.clusterId, managedBy: observedReleaseImages.managedBy, namespace: observedReleaseImages.namespace, name: observedReleaseImages.name, image: observedReleaseImages.image }).from(observedReleaseImages).where(inArray(observedReleaseImages.clusterId, clusterIds))
    : [];
  const out = new Map<string, { running: ReturnType<typeof running.get>; automation: ImageAutomation }>();
  for (const r of releases) {
    const rv = running.get(runningKey(r.clusterId, r));
    const automation = detectImageAutomation({
      managedBy: r.managedBy,
      annotations: r.origin?.imageUpdater ?? null,
      differsFromChartDefaults: rv?.differsFromChartDefaults ?? null,
      runningImages: imgs.filter((i) => i.clusterId === r.clusterId && i.managedBy === r.managedBy && i.namespace === r.namespace && i.name === r.name).map((i) => i.image),
      policies: r.imageAutomation?.policies ?? null,
    });
    out.set(relKey(r.clusterId, r.namespace, r.name), { running: rv, automation });
  }
  return out;
}

/** Published catalog versions per chart name (of these chart ids), newest first. */
async function catalogOf(db: Db, chartIds: string[]) {
  const byChart = new Map<string, { id: string; version: string; valuesYaml: string }[]>();
  if (!chartIds.length) return byChart;
  const rows = await db
    .select({ chartId: chartVersions.chartId, id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml })
    .from(chartVersions)
    .where(and(inArray(chartVersions.chartId, chartIds), ne(chartVersions.status, "draft")));
  for (const r of rows) byChart.set(r.chartId, [...(byChart.get(r.chartId) ?? []), r]);
  for (const [k, list] of byChart) {
    const order = newestFirst(list.map((x) => x.version));
    byChart.set(k, order.map((v) => list.find((x) => x.version === v)!));
  }
  return byChart;
}

async function pendingKeep(db: Db, orgId: OrgId, chartId: string, environment: string) {
  return db
    .select({ id: rollouts.id, ref: rollouts.ref, status: rollouts.status, version: chartVersions.version, currentWave: rollouts.currentWave })
    .from(rollouts)
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(and(eq(rollouts.organizationId, orgId), eq(rollouts.chartId, chartId), inArray(rollouts.status, [...ACTIVE]), sql`${rollouts.plan}->'keepCurrent'->>'environment' = ${environment}`))
    .orderBy(desc(rollouts.createdAt));
}

async function policyOf(db: Db, orgId: OrgId, chartId: string, environment: string) {
  const [p] = await db.select().from(keepCurrentPolicies).where(and(eq(keepCurrentPolicies.organizationId, orgId), eq(keepCurrentPolicies.chartId, chartId), eq(keepCurrentPolicies.environment, environment)));
  return p ?? null;
}

// ---------------------------------------------------------------------------
// The Keep current page

type Row = {
  chartId: string;
  chart: string;
  environment: string;
  mode: KeepMode;
  follow: KeepFollow;
  saved: boolean;
  updatedBy: string | null;
  running: string[];
  runningImages: string[];
  clusters: number;
  delivered: number;
  notDelivered: number;
  target: string | null;
  behind: number;
  imageAutomation: { cluster: string; kind: "flux" | "argocd-image-updater"; owner: "automation" | "charthouse" | null }[];
  pending: { ref: string; version: string; status: string } | null;
  note: string | null;
};

/** `visible` (scope.ts): releases on the clusters the caller sees, and pending keep-current rollouts with a target among them. */
async function rowsFor(db: Db, orgId: OrgId, chartRows: { id: string; name: string }[], visible?: Visible): Promise<Row[]> {
  if (!chartRows.length) return [];
  const chartIds = chartRows.map((c) => c.id);
  const [catalog, releases, policies] = await Promise.all([
    catalogOf(db, chartIds),
    releasesOf(db, orgId, [...new Set(chartRows.map((c) => c.name))], visible),
    db.select().from(keepCurrentPolicies).where(and(eq(keepCurrentPolicies.organizationId, orgId), inArray(keepCurrentPolicies.chartId, chartIds))),
  ]);
  const byName = new Map(chartRows.map((c) => [c.name, (catalog.get(c.id) ?? []).map((v) => ({ id: v.id, version: v.version }))]));
  const [delivery, images, owners] = await Promise.all([deliveryOf(db, orgId, releases), imagesOf(db, orgId, releases, byName), ownershipOf(db, orgId, [...new Set(releases.map((r) => r.clusterId))])]);
  const keepRollouts = await db
    .select({ chartId: rollouts.chartId, ref: rollouts.ref, status: rollouts.status, version: chartVersions.version, environment: sql<string | null>`${rollouts.plan}->'keepCurrent'->>'environment'` })
    .from(rollouts)
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(
      and(
        eq(rollouts.organizationId, orgId),
        inArray(rollouts.chartId, chartIds),
        inArray(rollouts.status, [...ACTIVE]),
        sql`${rollouts.plan} ? 'keepCurrent'`,
        visible ? exists(db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, rollouts.id), visibleIn(rolloutTargets.clusterId, visible)))) : undefined,
      ),
    )
    .orderBy(desc(rollouts.createdAt));

  const out: Row[] = [];
  for (const chart of chartRows) {
    const versions = (catalog.get(chart.id) ?? []).map((v) => v.version);
    const mine = releases.filter((r) => r.chart === chart.name && r.environment);
    const envs = [...new Set([...mine.map((r) => r.environment!), ...policies.filter((p) => p.chartId === chart.id).map((p) => p.environment)])].sort();
    for (const env of envs) {
      const here = mine.filter((r) => r.environment === env);
      const p = policies.find((x) => x.chartId === chart.id && x.environment === env);
      const follow = (p?.follow ?? "minor") as KeepFollow;
      const delivered = here.filter((r) => delivery.get(relKey(r.clusterId, r.namespace, r.name))?.kind === "charthouse");
      const target = pickTarget(delivered.map((r) => r.version), versions, follow);
      const behind = target ? new Set(delivered.filter((r) => followAllows(r.version, target, follow)).map((r) => r.clusterId)).size : 0;
      const automation = here.flatMap((r) => {
        const a = images.get(relKey(r.clusterId, r.namespace, r.name))?.automation;
        const own = owners.get(ownKey(r));
        const kind = a?.kind ?? (own?.automation as "flux" | "argocd-image-updater" | null | undefined) ?? null;
        return kind ? [{ cluster: r.cluster, kind, owner: own?.owner ?? null }] : [];
      });
      const runningImages = [...new Set(here.flatMap((r) => {
        const rv = images.get(relKey(r.clusterId, r.namespace, r.name))?.running;
        return rv?.differsFromChartDefaults && rv.version ? [rv.version] : [];
      }))];
      const pend = keepRollouts.find((k) => k.chartId === chart.id && k.environment === env);
      const notDelivered = here.length - delivered.length;
      let note: string | null = null;
      if (!here.length) note = `Not running in ${env} any more`;
      else if (!delivered.length) note = "Not adopted yet: keep-current starts after adoption";
      else if (notDelivered) note = `${plural(notDelivered, "release")} not adopted yet: skipped until adopted`;
      const flux = automation.find((a) => a.owner !== "charthouse");
      if (flux && here.length) note = [note, `${flux.kind === "flux" ? "Flux image automation" : "Argo CD Image Updater"} also changes its tags${delivered.length ? ": hand that over to move images with the chart" : ": hand that over after adopting"}`].filter(Boolean).join(". ");
      out.push({
        chartId: chart.id,
        chart: chart.name,
        environment: env,
        mode: (p?.mode ?? "off") as KeepMode,
        follow,
        saved: !!p,
        updatedBy: p?.updatedBy ?? null,
        running: newestFirst(here.map((r) => r.version)),
        runningImages,
        clusters: new Set(here.map((r) => r.clusterId)).size,
        delivered: delivered.length,
        notDelivered,
        target,
        behind,
        imageAutomation: automation,
        pending: pend ? { ref: pend.ref, version: pend.version, status: pend.status } : null,
        note,
      });
    }
  }
  return out;
}

/** Every application chart × environment where it runs (or has a policy), with the environments' gates. `visible`: over the clusters the caller sees. */
export async function listKeepCurrent(db: Db, orgId: OrgId, now = new Date(), visible?: Visible) {
  const [chartRows, pipeline, freezes, fleet] = await Promise.all([
    db
      .select({ id: charts.id, name: charts.name })
      .from(charts)
      .where(and(eq(charts.organizationId, orgId), eq(charts.archived, false), eq(charts.type, "application")))
      .orderBy(asc(charts.name)),
    loadPipeline(db, orgId),
    listFreezes(db, orgId, { now }),
    db.select({ environment: clusters.environment }).from(clusters).where(inVisibleFleet(orgId, visible)),
  ]);
  const rows = await rowsFor(db, orgId, chartRows, visible);
  const catalog = await catalogOf(db, chartRows.map((c) => c.id));
  const withRows = new Set(rows.map((r) => r.chartId));
  const active = freezes.map((f) => ({ environment: f.environment, startsAt: new Date(f.startsAt), endsAt: new Date(f.endsAt), reason: f.reason }));
  return {
    rows,
    environments: pipeline.map((s) => {
      const f = inFreeze(now, active, s.name)[0];
      return {
        name: s.name,
        approvalsRequired: s.approvalsRequired,
        bakeMinutes: s.bakeMinutes,
        autoMergeKeepCurrent: s.autoMergeKeepCurrent,
        freeze: f ? { endsAt: f.endsAt.toISOString(), reason: f.reason } : null,
        clusters: fleet.filter((c) => c.environment === s.name).length,
      };
    }),
    notDeployed: chartRows.filter((c) => !withRows.has(c.id) && (catalog.get(c.id) ?? []).length).map((c) => ({ chartId: c.id, chart: c.name, latest: catalog.get(c.id)?.[0]?.version ?? null })),
  };
}

/** The same rows for one chart (NOT_FOUND outside the organization); `visible` as listKeepCurrent. */
export async function chartKeepCurrent(db: Db, orgId: OrgId, chartId: string, visible?: Visible) {
  const chart = await chartInOrg(db, orgId, chartId);
  return rowsFor(db, orgId, [{ id: chart.id, name: chart.name }], visible);
}

/** Save a policy. Returns the catch-up offer: Charthouse-delivered clusters behind the newest version the policy follows to. */
export async function saveKeepCurrent(db: Db, orgId: OrgId, input: { chartId: string; environment: string; mode: KeepMode; follow: KeepFollow }, actor: Actor) {
  const chart = await chartInOrg(db, orgId, input.chartId);
  const env = input.environment.trim();
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(env)) throw new DomainError("CONFLICT", "Environment names are lowercase letters, digits and dashes");
  const before = await policyOf(db, orgId, chart.id, env);
  const values = { mode: input.mode, follow: input.follow, updatedBy: actor.name };
  await db
    .insert(keepCurrentPolicies)
    .values({ organizationId: orgId, chartId: chart.id, environment: env, ...values })
    .onConflictDoUpdate({ target: [keepCurrentPolicies.chartId, keepCurrentPolicies.environment], set: values });
  const row = (await rowsFor(db, orgId, [{ id: chart.id, name: chart.name }])).find((r) => r.environment === env);
  const releases = row && row.target ? (await releasesOf(db, orgId, [chart.name])).filter((r) => r.environment === env) : [];
  const delivery = await deliveryOf(db, orgId, releases);
  const behind = row?.target ? [...new Set(releases.filter((r) => delivery.get(relKey(r.clusterId, r.namespace, r.name))?.kind === "charthouse" && followAllows(r.version, row.target!, input.follow)).map((r) => r.cluster))] : [];
  return { before: before ? { mode: before.mode, follow: before.follow } : null, behind: input.mode === "off" ? 0 : behind.length, target: input.mode === "off" ? null : (row?.target ?? null), clusters: input.mode === "off" ? [] : behind };
}

// ---------------------------------------------------------------------------
// Planning

export type PlanOutcome = { ref: string | null; version: string | null; decision: "propose" | "auto" | null; message: string; skipped: { cluster: string; reason: string }[] };

/**
 * Plan one chart × environment under its policy: the newest version the follow range allows, for the
 * Charthouse-delivered clusters of the environment running the chart; skipped clusters are listed. `force`
 * (a person's "plan now") plans even when this version was planned before (and aborted); triggers don't.
 */
export async function planKeepCurrent(db: Db, orgId: OrgId, input: { chartId: string; environment: string }, trigger: KeepTrigger, opts: { force?: boolean } = {}): Promise<PlanOutcome> {
  const chart = await chartInOrg(db, orgId, input.chartId);
  const env = input.environment;
  const policy = await policyOf(db, orgId, chart.id, env);
  const none = (message: string, skipped: PlanOutcome["skipped"] = []): PlanOutcome => ({ ref: null, version: null, decision: null, message, skipped });
  if (!policy || policy.mode === "off") return none(`Keep current is off for ${chart.name} in ${env}`);
  const follow = policy.follow as KeepFollow;
  const catalog = (await catalogOf(db, [chart.id])).get(chart.id) ?? [];
  const releases = (await releasesOf(db, orgId, [chart.name])).filter((r) => r.environment === env);
  if (!releases.length) return none(`${chart.name} doesn't run in ${env}`);
  // planRollout takes one release per cluster (the first by namespace/name): judge the same one here.
  const perCluster = new Map<string, ReleaseRow>();
  for (const r of releases) if (!perCluster.has(r.clusterId)) perCluster.set(r.clusterId, r);
  // Ownership (ownership.ts, the planner's own holds): only releases Charthouse delivers; the rest are skipped with the reason and an adopt link on the release.
  const holds = await ownershipHolds(db, orgId, [...perCluster.values()].map((r) => ({ key: r.clusterId, clusterId: r.clusterId, cluster: r.cluster, ...releaseKeyOf(r), chart: chart.name, action: "upgrade" as const })));
  const skipped: KeepCurrentOrigin["skipped"] = [];
  const ownedRels: ReleaseRow[] = [];
  for (const r of perCluster.values()) {
    const hold = holds.get(r.clusterId);
    if (hold) skipped.push({ clusterId: r.clusterId, cluster: r.cluster, reason: `adopt first: ${hold.reason}` });
    else ownedRels.push(r);
  }
  // Effectively current (currency.ts): images already the newest version's defaults and the chart differs only in image tags.
  const newest = catalog.find((v) => !parseSemVer(v.version)?.prerelease.length) ?? null;
  const currency = newest
    ? await releaseCurrency(
        db,
        orgId,
        ownedRels.map((r) => ({ clusterId: r.clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chartVersionId: catalog.find((v) => v.version === r.version)?.id ?? null, appVersion: null, latestVersionId: newest.id, behind: r.version !== newest.version && followAllows(r.version, newest.version, "any") })),
      )
    : new Map();
  const delivered: ReleaseRow[] = [];
  for (const r of ownedRels) {
    const c = currency.get(runningKey(r.clusterId, r));
    if (c?.state === "app-current") skipped.push({ clusterId: r.clusterId, cluster: r.cluster, reason: `effectively current: ${appCurrentLabel(c, r.version)}` });
    else delivered.push(r);
  }
  const target = pickTarget(delivered.map((r) => r.version), catalog.map((v) => v.version), follow);
  const skippedOut = () => skipped.map(({ cluster, reason }) => ({ cluster, reason }));
  if (!delivered.length) return none(`Nothing to plan: no release of ${chart.name} in ${env} is delivered by Charthouse yet (adopt first)`, skippedOut());
  if (!target) return none(`${chart.name} is current in ${env} (follow: ${FOLLOW_LABEL[follow]})`, skippedOut());
  const version = catalog.find((v) => v.version === target)!;
  const eligible = delivered.filter((r) => followAllows(r.version, target, follow));
  for (const r of delivered) if (!eligible.includes(r) && r.version !== target) skipped.push({ clusterId: r.clusterId, cluster: r.cluster, reason: `runs ${r.version}: ${target} is outside the follow range (${FOLLOW_LABEL[follow]})` });

  // A newer version replaces pending keep-current plans; the same or a newer one already planned: nothing to do.
  const pending = await pendingKeep(db, orgId, chart.id, env);
  const sup = supersedeDecision(pending.map((p) => ({ ref: p.ref, version: p.version, status: p.status })), target);
  if (sup.skip) return none(`Already planned: ${sup.skip}`, skippedOut());
  const markKey = `keep-current:${version.id}:${env}`;
  if (!opts.force && trigger.kind !== "plan-now") {
    const [seen] = await db.select({ key: schema.automationMarks.key }).from(schema.automationMarks).where(eq(schema.automationMarks.key, markKey));
    if (seen) return none(`${chart.name} ${target} was planned for ${env} before (${seen.key}); plan it again from the Keep current page`, skippedOut());
  }

  // Image overrides per target (cluster-scoped layers only; shared layers are never edited for one cluster).
  const owners = await ownershipOf(db, orgId, eligible.map((r) => r.clusterId));
  const imgs = await imagesOf(db, orgId, eligible, new Map([[chart.name, catalog.map((v) => ({ id: v.id, version: v.version }))]]));
  const layers = eligible.length
    ? await db.select({ scopeValue: valuesLayers.scopeValue, valuesYaml: valuesLayers.valuesYaml }).from(valuesLayers).where(and(eq(valuesLayers.chartId, chart.id), eq(valuesLayers.scopeKind, "cluster"), inArray(valuesLayers.scopeValue, eligible.map((r) => r.clusterId))))
    : [];
  const newDefaults = defaultsOf(version.valuesYaml);
  const images: KeepCurrentOrigin["images"] = eligible.map((r) => {
    const own = owners.get(ownKey(r));
    const detected = imgs.get(relKey(r.clusterId, r.namespace, r.name))?.automation ?? null;
    const automation = own ? (own.owner === "automation" ? own.automation : null) : (detected?.kind ?? null);
    const oldDefaults = defaultsOf(catalog.find((v) => v.version === r.version)?.valuesYaml);
    const layer = defaultsOf(layers.find((l) => l.scopeValue === r.clusterId)?.valuesYaml);
    const out = imageOverrideUpdates(oldDefaults, newDefaults, layer, { automation: !!automation });
    return { clusterId: r.clusterId, cluster: r.cluster, ...out, automation };
  });

  const env0 = (await loadPipeline(db, orgId)).find((s) => s.name === env);
  let ref: string;
  try {
    ({ ref } = await createRollout(
      db,
      orgId,
      { chartId: chart.id, toVersionId: version.id, slice: { environment: env, clusterIds: eligible.map((r) => r.clusterId) }, supersede: sup.supersede.length > 0, supersedeOnly: sup.supersede },
      KEEP_CURRENT_ACTOR,
      // Propose waits for a person even where the environment needs no approval; auto-start approves below.
      { minApprovals: 1 },
    ));
  } catch (err) {
    if (err instanceof DomainError && (err.code === "CONFLICT" || err.code === "NOT_FOUND")) return none(err.message, skippedOut());
    throw err;
  }
  const [row] = await db.select().from(rollouts).where(and(eq(rollouts.organizationId, orgId), eq(rollouts.ref, ref)));
  const plan = row!.plan as { paths?: { crds: unknown[]; removedCrds: string[] }[] };
  const crdChanges = (plan.paths ?? []).some((p) => p.crds.length || p.removedCrds.length);
  const scan = (await vulnerabilityGate(db, orgId, version.id, env)).decision;
  const drivers = [...new Set(eligible.map((r) => r.driver))];
  const decision = keepDecision({ mode: policy.mode as KeepMode, severity: row!.severity, crdChanges, scan, drivers });
  const chosen: "propose" | "auto" = decision.action === "auto" ? "auto" : "propose";
  const reasons = decision.action === "auto" ? [decision.reason] : decision.action === "propose" ? decision.reasons : [];
  const origin: KeepCurrentOrigin = {
    trigger: trigger.kind,
    triggerText: trigger.text,
    environment: env,
    mode: policy.mode as KeepMode,
    follow,
    decision: chosen,
    reasons,
    skipped,
    images,
    // Argo CD: never auto-merged for now (core AUTO_START_LIMITS.argocd).
    autoMerge: (env0?.autoMergeKeepCurrent ?? false) && !drivers.includes("argocd"),
  };
  await db.update(rollouts).set({ plan: { ...(row!.plan as Record<string, unknown>), keepCurrent: origin } }).where(eq(rollouts.id, row!.id));
  await markOnce(db, markKey, ref);

  await log(db, row!.id, SYSTEM, `Started by keep-current: ${trigger.text}`, "info", null);
  await log(db, row!.id, SYSTEM, `Keep-current planned ${ref} for ${plural(eligible.length, "cluster")} in ${env} (follow: ${FOLLOW_LABEL[follow]}, mode: ${policy.mode === "auto" ? "Auto-start" : "Propose"})`, "info", null);
  if (skipped.length) await log(db, row!.id, SYSTEM, `Skipped ${plural(skipped.length, "cluster")}: ${skipped.map((s) => `${s.cluster} (${s.reason})`).join("; ")}`, "info", null);
  const pinned = images.flatMap((i) => i.pinned.map((p) => `${i.cluster} ${p.path}=${p.value}`));
  if (pinned.length) await log(db, row!.id, SYSTEM, `Pinned image overrides left alone (they don't repeat the old chart default): ${pinned.join(", ")}`, "breaking", null);
  const owned = images.filter((i) => i.automation);
  if (owned.length) await log(db, row!.id, SYSTEM, `Moves only the chart on ${owned.map((i) => `${i.cluster} (images by ${i.automation === "flux" ? "Flux image automation" : "Argo CD Image Updater"})`).join(", ")}`, "info", null);
  for (const old of sup.supersede) {
    const [o] = await db.select({ id: rollouts.id }).from(rollouts).where(and(eq(rollouts.organizationId, orgId), eq(rollouts.ref, old)));
    if (o) await log(db, o.id, SYSTEM, `Superseded by keep-current: ${chart.name} ${target} is newer; ${ref} plans it instead of queueing behind this one`, "info", null);
  }

  if (chosen === "auto") {
    await autoApprove(db, orgId, { id: row!.id, ref, env, reason: reasons[0]! });
  } else if (policy.mode === "auto") {
    await log(db, row!.id, SYSTEM, `Falls back to Propose: ${reasons.join("; ")}. A person approves it as usual.`, "breaking", null);
  }
  await record(db, orgId, "keep-current", ref, `Planned ${chart.name} ${target} for ${env} (${chosen === "auto" ? "auto-approved, starts by itself" : "proposed, waits for approval"}): ${trigger.text}`);
  await tryRecordAudit(db, orgId, {
    actor: AUDIT_ACTOR,
    action: "rollout.plan",
    resourceType: "rollout",
    resourceId: row!.id,
    resourceLabel: ref,
    summary: `keep-current planned ${chart.name} → ${target} in ${env} for ${plural(eligible.length, "cluster")} (${trigger.text})`,
    after: { decision: chosen, reasons, skipped: skipped.length },
  });
  return { ref, version: target, decision: chosen, message: chosen === "auto" ? `${ref} planned and auto-approved: ${reasons[0]}` : `${ref} planned; it waits for approval${reasons.length && policy.mode === "auto" ? ` (${reasons.join("; ")})` : ""}`, skipped: skippedOut() };
}

/**
 * Auto-start: the keep-current system actor approves the plan (recorded as itself, never as a person) and turns
 * on auto-advance with auto-start, so the normal auto-advance job starts it and delivers each wave through its
 * gate, bake time and freezes, stopping at the first refusal or failure.
 */
async function autoApprove(db: Db, orgId: OrgId, r: { id: string; ref: string; env: string; reason: string }) {
  const done = await db.update(rollouts).set({ status: "approved" }).where(and(eq(rollouts.id, r.id), eq(rollouts.status, "planned"))).returning({ id: rollouts.id });
  if (!done.length) return;
  await log(db, r.id, SYSTEM, `Auto-approved by keep-current, a system actor (not a person): ${r.reason}; ${r.env}'s policy is Auto-start`, "safe", "approved");
  await log(db, r.id, "charthouse", "Approvals complete: ready to start", "safe", "ready");
  const values = { autoAdvance: true, autoStart: true, stoppedReason: null, stoppedAt: null, updatedBy: SYSTEM };
  await db.insert(rolloutAutomation).values({ rolloutId: r.id, ...values }).onConflictDoUpdate({ target: rolloutAutomation.rolloutId, set: values });
  await log(db, r.id, SYSTEM, "Auto-advance on: starts once approved, delivers each wave after its gate and bake time, and stops at the first refusal (freeze, policy) or failure", "info", null);
  await tryRecordAudit(db, orgId, { actor: AUDIT_ACTOR, action: "rollout.approve", resourceType: "rollout", resourceId: r.id, resourceLabel: r.ref, summary: `Auto-approved by keep-current (system actor): ${r.reason}`, after: { autoStart: true } });
}

/**
 * A new version reached the catalog (source sync or a publish): evaluate every policy of the chart. Never
 * throws; refusals are recorded once per version and environment in the automation log.
 */
export async function keepCurrentOnNewVersion(db: Db, orgId: OrgId, input: { chartId: string; trigger: KeepTrigger }) {
  const out: PlanOutcome[] = [];
  try {
    const policies = await db.select().from(keepCurrentPolicies).where(and(eq(keepCurrentPolicies.organizationId, orgId), eq(keepCurrentPolicies.chartId, input.chartId), ne(keepCurrentPolicies.mode, "off")));
    for (const p of policies) {
      try {
        const res = await planKeepCurrent(db, orgId, { chartId: p.chartId, environment: p.environment }, input.trigger);
        out.push(res);
        if (!res.ref && (await markOnce(db, `keep-current-skip:${p.chartId}:${p.environment}:${res.message.slice(0, 200)}`))) {
          await record(db, orgId, "keep-current", `${p.environment}`, `Nothing planned after ${input.trigger.text}: ${res.message}`, "skipped");
        }
      } catch (err) {
        await record(db, orgId, "keep-current", p.environment, `${input.trigger.text}: ${(err as Error).message}`, "failed");
      }
    }
  } catch (err) {
    console.error("[keep-current]", err);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Delivery: image overrides, auto-merge

/** Before a wave renders: move the planned image overrides in each target's own (cluster-scoped) values layer, where still unchanged. */
export async function applyKeepCurrentImages(db: Db, r: { id: string; chartId: string }, keep: KeepCurrentOrigin, clusterIds: string[]) {
  for (const img of keep.images ?? []) {
    if (!img.updates.length || !clusterIds.includes(img.clusterId)) continue;
    const [layer] = await db.select().from(valuesLayers).where(and(eq(valuesLayers.chartId, r.chartId), eq(valuesLayers.scopeKind, "cluster"), eq(valuesLayers.scopeValue, img.clusterId)));
    if (!layer) continue;
    const { values, applied } = applyOverrideUpdates(defaultsOf(layer.valuesYaml), img.updates);
    if (!applied.length) continue;
    await db.update(valuesLayers).set({ valuesYaml: stringify(values, { lineWidth: 0 }), updatedBy: SYSTEM }).where(eq(valuesLayers.id, layer.id));
    await log(db, r.id, SYSTEM, `${img.cluster}: image overrides that repeated the old chart defaults moved to the new ones (${applied.map((u) => `${u.path} ${u.from} → ${u.to}`).join(", ")})`, "info", null);
  }
}

/**
 * Auto-merge (from the PR tracking job): a keep-current upgrade's open PR whose checks pass is merged when
 * every environment it delivers to allows "auto-merge keep-current PRs". Uses the forge's merge API with the
 * repo's own credentials; the forge's branch protection still decides. Returns whether it merged.
 */
export async function keepCurrentAutoMerge(db: Db, deps: GitOpsDeps, repo: GitopsRepo, pr: { rolloutId: string; ref: string; url: string; checks: string | null; clusterIds: string[] }): Promise<boolean> {
  if (pr.checks !== "passing") return false;
  const [r] = await db.select({ kind: rollouts.kind, status: rollouts.status, plan: rollouts.plan, organizationId: rollouts.organizationId }).from(rollouts).where(eq(rollouts.id, pr.rolloutId));
  const keep = (r?.plan as { keepCurrent?: KeepCurrentOrigin } | undefined)?.keepCurrent;
  if (!r || !keep || r.kind !== "upgrade" || (r.status !== "running" && r.status !== "paused")) return false;
  if (r.status === "paused") return false;
  const envs = await db.selectDistinct({ environment: clusters.environment, driver: clusters.driver }).from(clusters).where(inArray(clusters.id, pr.clusterIds));
  // Argo CD: a merged PR can look healthy before it synced, so keep-current never merges for it (core AUTO_START_LIMITS.argocd).
  if (envs.some((e) => e.driver === "argocd")) return false;
  const pipeline = await loadPipeline(db, r.organizationId);
  const allowed = envs.every((e) => pipeline.find((s) => s.name === e.environment)?.autoMergeKeepCurrent);
  if (!allowed) return false;
  const key = `keep-current-merge:${pr.rolloutId}:${pr.url}`;
  try {
    const out = await mergePull(repo, deps, pr.url);
    await markOnce(db, key);
    await systemLog(db, pr.rolloutId, `Auto-merged by keep-current, a system actor (not a person): ${pr.url}, required checks passing; ${envs.map((e) => e.environment).join(", ")} ${envs.length === 1 ? "allows" : "allow"} auto-merging keep-current PRs${out.mergeCommit ? ` (merge commit ${out.mergeCommit.slice(0, 7)})` : ""}`, "safe");
    await record(db, r.organizationId, "keep-current", pr.ref, `Auto-merged ${pr.url}: checks passing, environment allows it`);
    await tryRecordAudit(db, r.organizationId, { actor: AUDIT_ACTOR, action: "rollout.auto_merge", resourceType: "rollout", resourceId: pr.rolloutId, resourceLabel: pr.ref, summary: `Auto-merged keep-current PR ${pr.url} (checks passing)` });
    return true;
  } catch (err) {
    if (await markOnce(db, `${key}:failed`)) {
      await systemLog(db, pr.rolloutId, `Auto-merge refused for ${pr.url}: ${(err as Error).message}. It waits for review.`, "breaking");
      await record(db, r.organizationId, "keep-current", pr.ref, `Auto-merge refused: ${(err as Error).message}`, "failed");
    }
    return false;
  }
}

async function systemLog(db: Db, rolloutId: string, message: string, tone: "info" | "safe" | "breaking") {
  await db.insert(rolloutEvents).values({ rolloutId, actor: SYSTEM, message, tone, kind: null });
  await notifyRolloutEvent(db, { rolloutId, kind: null, actor: SYSTEM, message });
  await publishRollout(db, rolloutId);
}

// ---------------------------------------------------------------------------
// The release state view and the image hand-over

type ReleaseInput = { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd" };

async function releaseOf(db: Db, orgId: OrgId, input: ReleaseInput, visible?: Visible) {
  const cluster = await clusterInOrg(db, orgId, input.clusterId, visible);
  const [rel] = (await releasesOf(db, orgId, await db.selectDistinct({ chart: observedReleases.chart }).from(observedReleases).where(and(eq(observedReleases.clusterId, cluster.id), eq(observedReleases.namespace, input.namespace), eq(observedReleases.name, input.name), eq(observedReleases.managedBy, input.managedBy))).then((x) => x.map((y) => y.chart)))).filter(
    (r) => r.clusterId === cluster.id && r.namespace === input.namespace && r.name === input.name && r.managedBy === input.managedBy,
  );
  if (!rel) throw new DomainError("NOT_FOUND", `${cluster.name}'s agent doesn't report ${input.namespace}/${input.name} (${input.managedBy})`);
  return { cluster, rel };
}

/** What runs, who changes it, and the adopt-and-keep-current steps for one release. `visible`: NOT_FOUND on a cluster the caller doesn't see. */
export async function releaseKeepState(db: Db, orgId: OrgId, input: ReleaseInput, visible?: Visible) {
  const { cluster, rel } = await releaseOf(db, orgId, input, visible);
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), eq(charts.name, rel.chart), eq(charts.archived, false)));
  const catalog = chart ? ((await catalogOf(db, [chart.id])).get(chart.id) ?? []) : [];
  const latest = catalog.find((v) => !parseSemVer(v.version)?.prerelease.length) ?? null;
  const key = relKey(rel.clusterId, rel.namespace, rel.name);
  const [by, imgs, owners] = await Promise.all([
    deliveryOf(db, orgId, [rel]).then((m) => m.get(key)!),
    imagesOf(db, orgId, [rel], new Map([[rel.chart, catalog.map((v) => ({ id: v.id, version: v.version }))]])).then((m) => m.get(key)!),
    ownershipOf(db, orgId, [rel.clusterId]).then((m) => m.get(ownKey(rel)) ?? null),
  ]);
  const policy = chart && rel.environment ? await policyOf(db, orgId, chart.id, rel.environment) : null;
  const pending = chart
    ? await db
        .select({ ref: rollouts.ref, kind: rollouts.kind, status: rollouts.status, version: chartVersions.version })
        .from(rolloutTargets)
        .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
        .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
        .where(and(eq(rollouts.organizationId, orgId), eq(rollouts.chartId, chart.id), eq(rolloutTargets.clusterId, rel.clusterId), eq(rolloutTargets.releaseNamespace, releaseKeyOf(rel).namespace), eq(rolloutTargets.releaseName, releaseKeyOf(rel).name), inArray(rollouts.status, [...ACTIVE])))
        .orderBy(desc(rollouts.createdAt))
    : [];

  const rv = imgs.running;
  const latestIsNewer = !!latest && latest.version !== rel.version && (() => {
    const a = parseSemVer(latest.version);
    const b = parseSemVer(rel.version);
    return !!a && !!b && compareSemVer(a, b) > 0;
  })();
  let status: { kind: "current" | "behind" | "templates-behind" | "unknown"; text: string };
  if (!latest) status = { kind: "unknown", text: chart ? `No published version of ${rel.chart} in the catalog` : `${rel.chart} isn't in the catalog` };
  else if (!latestIsNewer) status = { kind: "current", text: `Chart ${rel.version} is the newest in the catalog` };
  else {
    // The same currency every other page uses (currency.ts): app-current when the newer chart only moves image tags the release already runs.
    const cur = (await releaseCurrency(db, orgId, [{ clusterId: rel.clusterId, managedBy: rel.managedBy, namespace: rel.namespace, name: rel.name, chartVersionId: catalog.find((v) => v.version === rel.version)?.id ?? null, appVersion: null, latestVersionId: latest.id, behind: true }])).get(runningKey(rel.clusterId, rel));
    if (cur?.state === "app-current") status = { kind: "current", text: `${appCurrentLabel(cur, rel.version)}: ${latest.version} only changes image tags it already runs` };
    else if (cur?.state === "templates-behind") status = { kind: "templates-behind", text: `${templatesBehindLabel(rel.version, latest.version)}${cur.images ? ` (images ${cur.images} already current)` : ""}` };
    else status = { kind: "behind", text: `Chart ${rel.version}; ${latest.version} is the newest in the catalog` };
  }

  const automation = imgs.automation;
  const automationKind = automation?.kind ?? (owners?.automation as "flux" | "argocd-image-updater" | null | undefined) ?? null;
  const imageOwner = owners?.owner ?? (automation ? "automation" : null);
  const policies = automation?.kind === "flux" ? automation.policies : markerPolicies(owners?.markers ?? []);
  const adopted = by.kind === "charthouse";
  const adopting = pending.some((p) => p.kind === "adopt");
  const upgrading = pending.some((p) => p.kind === "upgrade");
  const adoptRefusals: string[] = [];
  if (!chart) adoptRefusals.push(`${rel.chart} isn't in the catalog: import it first`);
  else if (!catalog.some((v) => v.version === rel.version)) adoptRefusals.push(`${rel.chart} ${rel.version}, the version it runs, isn't imported: import it first`);
  const notes: string[] = [];
  if (automationKind && imageOwner !== "charthouse") notes.push(`Keeping image automation is fine too: Charthouse shows "images by ${automationKind === "flux" ? "Flux image automation" : "Argo CD Image Updater"}" and keep-current moves only the chart.`);
  if (imageOwner === "charthouse" && policies.length) notes.push(`Images are handed over: you can delete the ImagePolicies ${policies.join(", ")} (and their ImageUpdateAutomation, if nothing else uses it). Charthouse never deletes them.`);
  return {
    release: { clusterId: cluster.id, cluster: cluster.name, driver: cluster.driver, environment: cluster.environment, namespace: rel.namespace, name: rel.name, managedBy: rel.managedBy, chart: rel.chart, version: rel.version },
    chart: chart ?? null,
    latest: latest ? { id: latest.id, version: latest.version } : null,
    images: rv ? { version: rv.version, images: rv.images, differsFromChartDefaults: rv.differsFromChartDefaults, matchesLatestDefaults: rv.matchesLatestDefaults } : null,
    deliveredBy: { kind: by.kind, rolloutRef: by.rolloutRef, owner: rel.origin?.owner ? `${rel.origin.owner.namespace}/${rel.origin.owner.name}` : null },
    status,
    automation: automationKind ? { kind: automationKind, policies: automationKind === "flux" ? policies : [], images: automation?.kind === "argocd-image-updater" ? automation.images : null } : null,
    imageOwner: automationKind || owners ? imageOwner : null,
    handedOverPolicies: imageOwner === "charthouse" ? policies : [],
    policy: policy ? { mode: policy.mode as KeepMode, follow: policy.follow as KeepFollow, saved: true } : chart && rel.environment ? { mode: "off" as const, follow: "minor" as const, saved: false } : null,
    pending: pending.map((p) => ({ ref: p.ref, kind: p.kind, status: p.status, version: p.version })),
    steps: {
      adopt: adopted ? ("done" as const) : adopting ? ("in-progress" as const) : adoptRefusals.length ? ("blocked" as const) : ("next" as const),
      catchUp: !adopted ? ("waiting" as const) : upgrading ? ("in-progress" as const) : status.kind === "current" || status.kind === "unknown" ? ("done" as const) : ("next" as const),
      handOver: !automationKind ? ("not-needed" as const) : imageOwner === "charthouse" ? ("done" as const) : ("next" as const),
      keepCurrent: policy && policy.mode !== "off" ? ("done" as const) : !rel.environment ? ("blocked" as const) : ("next" as const),
    },
    adoptRefusals,
    notes,
  };
}

/**
 * Hand a release's image tags to Charthouse (or back to image automation). Charthouse then renders without the
 * markers / Image Updater annotations (removed in the adoption's move PR or the next keep-current PR, only in
 * its own files) and lists the ImagePolicies the user may delete; it never deletes them itself.
 */
export async function handOverImages(db: Db, orgId: OrgId, input: ReleaseInput & { handOver: boolean }, actor: Actor) {
  const { cluster, rel } = await releaseOf(db, orgId, input);
  const state = await releaseKeepState(db, orgId, input);
  if (!state.automation) throw new DomainError("CONFLICT", `No image automation detected for ${rel.namespace}/${rel.name} on ${cluster.name}: there's nothing to hand over`);
  const owner = input.handOver ? ("charthouse" as const) : ("automation" as const);
  const values = { owner, automation: state.automation.kind, updatedBy: actor.name };
  await db
    .insert(releaseImageOwnership)
    .values({ organizationId: orgId, clusterId: cluster.id, releaseNamespace: releaseKeyOf(rel).namespace, releaseName: releaseKeyOf(rel).name, ...values })
    .onConflictDoUpdate({ target: [releaseImageOwnership.clusterId, releaseImageOwnership.releaseNamespace, releaseImageOwnership.releaseName], set: values });
  return { ok: true as const, policies: state.automation.policies, release: `${rel.namespace}/${rel.name}`, cluster: cluster.name, kind: state.automation.kind };
}

/**
 * Image automation detected per release on these clusters (Flux image automation or Argo CD Image Updater, the
 * same detection keep-current uses), keyed `clusterId|namespace|name`. Releases without automation are absent.
 */
export async function releaseAutomation(db: Db, orgId: OrgId, clusterIds: string[]): Promise<Map<string, "flux" | "argocd-image-updater">> {
  const out = new Map<string, "flux" | "argocd-image-updater">();
  if (!clusterIds.length) return out;
  const names = await db
    .selectDistinct({ chart: observedReleases.chart })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inOrgFleet(orgId), inArray(observedReleases.clusterId, clusterIds)));
  const releases = (await releasesOf(db, orgId, names.map((n) => n.chart))).filter((r) => clusterIds.includes(r.clusterId));
  if (!releases.length) return out;
  const chartRows = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), inArray(charts.name, [...new Set(releases.map((r) => r.chart))])));
  const catalog = await catalogOf(db, chartRows.map((c) => c.id));
  const byName = new Map(chartRows.map((c) => [c.name, (catalog.get(c.id) ?? []).map((v) => ({ id: v.id, version: v.version }))]));
  for (const [key, v] of await imagesOf(db, orgId, releases, byName)) if (v.automation) out.set(key, v.automation.kind);
  return out;
}
