/**
 * Rollouts (Phase 4): one chart version change across a fleet slice.
 *
 * A plan groups the slice's clusters by the version they run now, grades each
 * upgrade path's CRD changes, diffs each cluster's merged values between the
 * two versions, holds back clusters the upgrade would hurt, and cuts the rest
 * into waves. Breaking plans need an acknowledgement and two approvers; the
 * drafter never approves their own plan. Waves deliver through each cluster's
 * driver: GitOps drivers get the change proposed on a branch (never `main`);
 * direct drivers get signed commands through the spoke agent (commands.ts). Health comes from what
 * the spoke agents report.
 */
import { storageVersion, toCrd, type Crd } from "@charthouse/core/crd";
import { migrationsBeforeUpgrade, type PathCrd } from "@charthouse/core/paths";
import { STORAGE_MIGRATION_WARNING, type StorageMigration } from "@charthouse/core/storage-migration";
import { releaseHealth } from "@charthouse/core/health";
import { argoSettings, argoTargetsCluster, type ArgoAppFacts } from "@charthouse/core/argocd";
import { DIRECT_APPROVAL_NOTE, directApprovalFloor, doneOutcome, heldGateMessage, INSTALL_FROM, installCollision, installNote, installProblem, isDirectDriver, planWaves, requiredApprovals, skippableHeld, SOLO_APPROVAL_EVENT, SOLO_OPERATOR_EVENT, soloApproved, strandedVersions, throughGate, waveGate, type InstallInput, type Severity, type Wave, type WaveStrategy } from "@charthouse/core/rollout";
import { plural } from "@charthouse/core/format";
import { adoptedPaths } from "@charthouse/core/adoption";
import { removalRollbackRows, type RolloutKind } from "@charthouse/core/removal";
import { secretDelivery } from "@charthouse/core/secrets";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import { applicableLayers, diffValues, mergeValues, type Values, type ValuesChange } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, exists, inArray, ne } from "drizzle-orm";
import { parse } from "yaml";

import { cancelQueued, commandsForTargets, deliverDirect, expireCommands, migrateBeforeProposing, migrationStates, SECRETS_HOLD_REF } from "./commands";
import { DomainError } from "./errors";
import { getRepo, proposeChange, type FileChange, type GitOpsDeps } from "./gitops";
import { fluxIndexFiles } from "./flux-index";
import { describeConflicts, reconcileWithRepo, recordWritten } from "./handedits";
import { checkLocks, supersedeRollouts } from "./locks";
import { prTracking } from "./pull-requests";
import { notifyRolloutEvent } from "./notify";
import { publishedSource } from "./oci";
import { publishRollout } from "./realtime";
import { adoptionRollbackRows, deliverAdoptionWave, refreshAdoptionTargets } from "./adoption";
import { deliverRemovalWave, refreshRemovalTargets } from "./removal";
import type { RendererDeps } from "./render";
import { applyRenderedChecks, type RenderedChecks, type TargetObjectDiff } from "./rendered-checks";
import { checkRolloutPolicies } from "./policies";
import { misconfigChecks } from "./exceptions";
import { vulnerabilityChecks } from "./scanning";
import { liveCrds, pathFinder, type UpgradePath } from "./paths";
import { enforceFailureBudget, recordLastKnownGood, rollbackPlanFor } from "./rollback";
import { deliverRollbackWave, rollbackOffer, type RollbackInfo } from "./rollback-release";
import { rollbackRolloutRows } from "@charthouse/core/rollback";
import { applyKeepCurrentImages, type KeepCurrentOrigin } from "./keep-current";
import { assertClustersInOrg, inOrgFleet, rolloutByRef, sees, visibleIn, type OrgId, type Visible } from "./scope";
import { planSignatures, prBodyLines, signatureWaveBlocks, type PlanSignaturesSection } from "./signatures";
import { secretPlansFor } from "./secrets";
import { allHeldMessage, ownershipHolds, rolloutOwnershipHolds, type OwnershipHold } from "./ownership";
import { recordSoloOperatorApproval, singleOperatorEnabled, soloFor, soloView } from "./single-operator";
import { OWNERSHIP_HOLD_REF, type AdoptRef } from "@charthouse/core/ownership";
import { effectiveValues, listLayers, parseLayer, versionSchemaValidator } from "./values";
import { compareCrdSets, loadVersionCrds } from "./versions";
import { releaseKey } from "./release-key";

export { revertWave, rollbackTarget } from "./rollback";
export { createRollback, planRollback } from "./rollback-release";
export { createRemoval, planRemoval } from "./removal";
export { createAdoption, planAdoption } from "./adoption";
import { previewRollback as previewRollbackAll, type RollbackInput } from "./rollback-release";
import { previewRemoval as previewRemovalAll, type RemovalInput } from "./removal";
import { importHints as importHintsAll } from "./adoption";
import type { ReleaseOrigin } from "@charthouse/core/adoption";

const { rollouts, rolloutTargets, rolloutApprovals, rolloutEvents, charts, chartVersions, clusters, observedReleases, observedCrds, member } = schema;

/** People skipped held clusters in a wave (skipHeld): who, when, which clusters. Kept in the rollout's plan. */
export type SkippedWave = { wave: number; clusters: string[]; by: string; at: string };
const skippedOf = (r: typeof rollouts.$inferSelect): SkippedWave[] => ((r.plan as { skipped?: SkippedWave[] }).skipped ?? []);

export type Slice = {
  environment?: string;
  environments?: string[];
  driver?: "flux" | "argocd" | "helm" | "managed";
  label?: string;
  clusterIds?: string[];
  waves?: WaveStrategy;
};

const WAVE_LABEL: Record<WaveStrategy, string> = { environments: "waves by environment", canary: "canary, then the rest", single: "all at once", each: "one cluster at a time" };
export type Actor = { id: string; name: string };

const RANK: Record<Severity, number> = { safe: 0, warning: 1, breaking: 2 };
const worse = (a: Severity, b: Severity): Severity => (RANK[b] > RANK[a] ? b : a);
const MAX_VALUES_CHANGES = 40;

export type PlanPath = {
  /** The starting version; INSTALL_FROM ("new install") for the install path. */
  from: string;
  /** A new install: every CRD the version ships counts as added. */
  install?: boolean;
  clusters: number;
  inCatalog: boolean;
  severity: Severity;
  crds: { name: string; status: "added" | "changed"; severity: Severity; changes: { severity: Severity; path: string; message: string }[] }[];
  removedCrds: string[];
  irreversible: string | null;
};

export type PlanTarget = {
  clusterId: string;
  name: string;
  environment: string | null;
  region: string | null;
  driver: "flux" | "argocd" | "helm" | "managed";
  /** null: a new install (the chart doesn't run there yet). */
  fromVersion: string | null;
  release: { name: string; namespace: string };
  wave: number;
  /** Upgrades: merged values before vs. after. New installs: what the layers set over the version's defaults. */
  valuesChanges: ValuesChange[];
  valuesChangesTotal: number;
  /** Layer overrides that set keys the new version's defaults no longer have (likely ignored after the upgrade). */
  overrideWarnings: string[];
  /** How the chart's secrets reach this cluster (Git, or the agent before helm upgrade); null: the chart has none here. */
  secrets?: { via: "git" | "agent"; summary: string } | null;
  /** Rendered objects now vs. after (rendered-checks.ts); absent when not computed. */
  objectDiff?: TargetObjectDiff;
  /** Storage-version migrations that run before the upgrade (irreversible), one per CRD; absent: none. */
  migrations?: StorageMigration[];
};

export type Plan = {
  /** upgrade (first installs included) or remove (removal.ts). */
  kind: RolloutKind;
  chart: { id: string; name: string };
  /** Upgrades: the target version. Removals: a reference version (the newest catalog version the targets run). */
  toVersion: { id: string; version: string };
  /** Removals: what stays behind (null for upgrades). */
  removal: { crdsLeft: string[] } | null;
  slice: Slice;
  /** First install where the chart isn't running; null: the plan only upgrades. */
  install: InstallInput | null;
  severity: Severity;
  approvalsRequired: number;
  inSlice: number;
  /** Clusters in the slice that don't run the chart (install targets included). */
  notRunning: number;
  paths: PlanPath[];
  targets: PlanTarget[];
  /** blocked: the upgrade would hurt it; current: nothing to do (already there, or newer). */
  /** `path`: for a cluster held back by stranded stored versions, the safe way there (or why there's none). */
  /** `adopt`: held because Charthouse doesn't deliver the release (core/ownership): the release to adopt first. */
  excluded: { clusterId: string; name: string; fromVersion: string | null; reason: string; blocked: boolean; path?: UpgradePath; adopt?: AdoptRef }[];
  waves: Wave[];
  notes: string[];
  /** Checks on rendered manifests (rendered-checks.ts), set by applyPolicies. */
  renderedChecks?: RenderedChecks;
  /** Rollbacks: what it rolls back and what it can't undo (rollback-release.ts). */
  rollback?: import("./rollback-release").RollbackInfo;
  /** Restores (release drift): the release it restores, and why. Delivery overwrites hand edits in Charthouse's files. */
  restore?: RestoreInput;
  /** Signature verification of what the version runs, judged per wave (signatures.ts planSignatures), set by applyPolicies. */
  signatures?: PlanSignaturesSection | null;
};

export function matchesSlice(c: typeof clusters.$inferSelect, slice: Slice): boolean {
  if (slice.clusterIds?.length && !slice.clusterIds.includes(c.id)) return false;
  if (slice.environment && c.environment !== slice.environment) return false;
  if (slice.environments?.length && !slice.environments.includes(c.environment ?? "")) return false;
  if (slice.driver && c.driver !== slice.driver) return false;
  if (slice.label) {
    const [k, v = ""] = slice.label.split("=");
    if (!k || c.labels[k] !== v) return false;
  }
  return true;
}

export function describeSlice(slice: Slice): string {
  const envs = [...new Set([...(slice.environment ? [slice.environment] : []), ...(slice.environments ?? [])])];
  const parts = [envs.length && `env=${envs.join(",")}`, slice.driver && `driver=${slice.driver}`, slice.label, slice.clusterIds?.length && `${slice.clusterIds.length} picked clusters`].filter(Boolean);
  const what = parts.length ? parts.join(" · ") : "every cluster";
  return slice.waves && slice.waves !== "environments" ? `${what} · ${WAVE_LABEL[slice.waves]}` : what;
}

/**
 * `restore` (release drift, release-drift.ts): deliver `toVersionId` to this one release even when it already runs
 * that version or a newer one, overwriting hand edits in Charthouse's files instead of merging them. The usual
 * ownership, CRD storage, schema, secrets, lock, policy and approval checks still apply.
 */
export type RestoreInput = { release: { namespace: string; name: string }; why: string };
export type PlanInput = { chartId: string; toVersionId: string; slice: Slice; install?: InstallInput | null; restore?: RestoreInput | null };

/**
 * Compute the plan for moving a slice of the organization's fleet to one chart version. Nothing is stored.
 * With `install`, clusters in the slice that don't run the chart become install targets (fromVersion null,
 * the given release); without it they're only counted (`notRunning`).
 * The chart, the version and any picked clusters must all be the organization's (NOT_FOUND otherwise).
 */
export async function planRollout(db: Db, orgId: OrgId, input: PlanInput): Promise<Plan> {
  const install = input.install ?? null;
  if (install) {
    const problem = installProblem(install);
    if (problem) throw new DomainError("CONFLICT", `Can't install: ${problem}`);
  }
  const [chart] = await db
    .select({ id: charts.id, name: charts.name })
    .from(charts)
    .where(and(eq(charts.id, input.chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  const catalog = await db
    .select({ id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft")));
  const to = catalog.find((v) => v.id === input.toVersionId);
  if (!to) throw new DomainError("NOT_FOUND", "Pick a published version of this chart");
  const toSemVer = parseSemVer(to.version);

  if (input.slice.clusterIds?.length) await assertClustersInOrg(db, orgId, input.slice.clusterIds);
  const inSlice = (await db.select().from(clusters).where(inOrgFleet(orgId)).orderBy(asc(clusters.name))).filter((c) => matchesSlice(c, input.slice));
  // Each cluster's release of the chart, by the key Charthouse plans on (release-key.ts: the Helm release for Argo CD,
  // the object for Flux and Helm). Argo CD Applications that deliver to another cluster aren't this cluster's releases.
  const clusterOf = new Map(inSlice.map((c) => [c.id, c]));
  const releases = inSlice.length
    ? (
        await db
          .select({ clusterId: observedReleases.clusterId, name: releaseKey.name, namespace: releaseKey.namespace, version: observedReleases.version, managedBy: observedReleases.managedBy, argo: observedReleases.argo })
          .from(observedReleases)
          .where(and(eq(observedReleases.chart, chart.name), inArray(observedReleases.clusterId, inSlice.map((c) => c.id))))
          .orderBy(asc(releaseKey.namespace), asc(releaseKey.name))
      ).filter((r) => r.managedBy !== "argocd" || argoTargetsCluster(r.argo?.destination, argoSettings(clusterOf.get(r.clusterId)?.argocd)))
    : [];
  const releaseOf = new Map<string, (typeof releases)[number]>();
  const restore = input.restore ?? null;
  for (const r of releases) if (!releaseOf.has(r.clusterId) && (!restore || (r.namespace === restore.release.namespace && r.name === restore.release.name))) releaseOf.set(r.clusterId, r);
  const running = inSlice.filter((c) => releaseOf.has(c.id));
  // First install: the clusters that don't run the chart, when asked for.
  const installing = install ? inSlice.filter((c) => !releaseOf.has(c.id)) : [];
  // Other charts' releases already at the install's namespace/name on those clusters.
  const occupied = install && installing.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, namespace: releaseKey.namespace, name: releaseKey.name, chart: observedReleases.chart })
        .from(observedReleases)
        .where(and(inArray(observedReleases.clusterId, installing.map((c) => c.id)), eq(releaseKey.namespace, install.namespace), eq(releaseKey.name, install.releaseName)))
    : [];

  // CRDs: the target version's set, each starting version's set, and what each cluster still stores.
  const fromVersions = [...new Set(running.map((c) => releaseOf.get(c.id)!.version))];
  const byVersion = new Map(catalog.map((v) => [v.version, v]));
  const sets = await loadVersionCrds(db, [to.id, ...fromVersions.map((v) => byVersion.get(v)?.id).filter((id): id is string => !!id && id !== to.id)]);
  const parsed = new Map<string, Crd>();
  const toCrds = new Map((sets.get(to.id) ?? []).map((r) => [r.name, toCrd(parse(r.manifest))]));
  const watched = [...running, ...installing];
  const stored = watched.length
    ? await db
        .select({ clusterId: observedCrds.clusterId, name: observedCrds.name, group: observedCrds.group, scope: observedCrds.scope, served: observedCrds.servedVersions, storage: observedCrds.storageVersion, storedVersions: observedCrds.storedVersions, objects: observedCrds.objectCount })
        .from(observedCrds)
        .where(inArray(observedCrds.clusterId, watched.map((c) => c.id)))
    : [];
  const strandedOn = (clusterId: string) =>
    stored.filter((s) => s.clusterId === clusterId && toCrds.has(s.name)).flatMap((s) => strandedVersions(s.storedVersions, toCrds.get(s.name)!).map((v) => `${s.name} ${v}`));
  // Stranded stored versions a migration can fix first (core/paths migrationsBeforeUpgrade): the cluster becomes a target with migration steps.
  const toPathCrds: PathCrd[] = [...toCrds.values()].map((c) => ({ name: c.name, served: c.versions.filter((v) => v.served).map((v) => v.name), storage: storageVersion(c) }));
  const migrationsByCluster = new Map<string, StorageMigration[]>();
  const migrationsFor = (clusterId: string): StorageMigration[] | null => {
    const mine = stored.filter((s) => s.clusterId === clusterId);
    const r = migrationsBeforeUpgrade({ live: mine.map((s) => ({ name: s.name, served: s.served, storage: s.storage })), storedVersions: Object.fromEntries(mine.map((s) => [s.name, s.storedVersions])), target: toPathCrds });
    if (!r.ok || !r.migrations.length) return null;
    return r.migrations.map((m) => {
      const s = mine.find((x) => x.name === m.crd)!;
      return { ...m, group: s.group, resource: s.name.slice(0, s.name.length - s.group.length - 1), scope: s.scope === "Cluster" ? "Cluster" : "Namespaced", objects: s.objects };
    });
  };

  // Values: every layer of the chart, both versions' defaults, the target's schema.
  const layers = await listLayers(db, orgId, chart.id);
  const defaultsOf = (yaml: string | undefined): Values => {
    try {
      return (yaml ? (parse(yaml) as Values) : null) ?? {};
    } catch {
      return {};
    }
  };
  const toDefaults = defaultsOf(to.valuesYaml);
  const validate = await versionSchemaValidator(db, to.id);

  const excluded: Plan["excluded"] = [];
  // Ownership (core/ownership): Charthouse delivers only to releases it delivers. A release the GitOps repo
  // applies, or one installed outside Git, is held with the release to adopt; so is an install whose
  // name/namespace another owner's release already takes. Delivery checks again.
  const holds = await ownershipHolds(db, orgId, [
    ...running.map((c) => ({ key: c.id, clusterId: c.id, cluster: c.name, namespace: releaseOf.get(c.id)!.namespace, name: releaseOf.get(c.id)!.name, chart: chart.name, action: "upgrade" as const })),
    ...installing.map((c) => ({ key: c.id, clusterId: c.id, cluster: c.name, namespace: install!.namespace, name: install!.releaseName, chart: chart.name, action: "install" as const, toVersion: to.version })),
  ]);
  const ownershipHeld = (c: { id: string; name: string }, fromVersion: string | null) => {
    const hold = holds.get(c.id);
    if (!hold) return false;
    excluded.push({ clusterId: c.id, name: c.name, fromVersion, reason: hold.reason, blocked: true, ...(hold.adopt ? { adopt: hold.adopt } : {}) });
    return true;
  };
  const findPath = pathFinder(db, catalog, to.version);
  const eligible: (typeof running)[number][] = [];
  const valuesByCluster = new Map<string, ValuesChange[]>();
  const warningsByCluster = new Map<string, string[]>();
  const removedDefaults = new Map<string, string[]>();
  const removedFor = (fromRow: { version: string; valuesYaml: string }) => {
    let r = removedDefaults.get(fromRow.version);
    if (!r) {
      r = diffValues(defaultsOf(fromRow.valuesYaml), toDefaults).filter((ch) => ch.kind === "removed").map((ch) => ch.path);
      removedDefaults.set(fromRow.version, r);
    }
    return r;
  };
  for (const c of running) {
    const from = releaseOf.get(c.id)!.version;
    const fromSemVer = parseSemVer(from);
    if (from === to.version && !restore) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: from, reason: `already on ${to.version}`, blocked: false });
      continue;
    }
    if (fromSemVer && toSemVer && compareSemVer(fromSemVer, toSemVer) > 0 && !restore) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: from, reason: `runs a newer version; rollouts don't downgrade`, blocked: false });
      continue;
    }
    if (ownershipHeld(c, from)) continue;
    const stranded = strandedOn(c.id);
    const migrations = stranded.length ? migrationsFor(c.id) : null;
    if (migrations) migrationsByCluster.set(c.id, migrations);
    else if (stranded.length) {
      const path = await findPath({ from, ...(await liveCrds(db, c.id)) });
      const next = path.ok ? `upgrade via ${path.summary}` : "run a storage-version migration first";
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: from, reason: `still stores ${stranded.join(", ")}, which ${to.version} stops serving: ${next}`, blocked: true, path });
      continue;
    }
    const overrides = applicableLayers(layers, { id: c.id, name: c.name, environment: c.environment, labels: c.labels }).reduce<Values>((acc, l) => mergeValues(acc, parseLayer(l.valuesYaml)), {});
    const after = mergeValues(toDefaults, overrides);
    const schemaErrors = validate?.(after) ?? [];
    if (schemaErrors.length) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: from, reason: `merged values fail ${to.version}'s values.schema.json (${schemaErrors[0]!.path}: ${schemaErrors[0]!.message})`, blocked: true });
      continue;
    }
    const fromRow = byVersion.get(from);
    valuesByCluster.set(c.id, fromRow ? diffValues(mergeValues(defaultsOf(fromRow.valuesYaml), overrides), after) : []);
    if (fromRow) {
      const removed = removedFor(fromRow);
      const set = diffValues({}, overrides).map((ch) => ch.path);
      warningsByCluster.set(
        c.id,
        set.filter((path) => removed.some((r) => path === r || path.startsWith(`${r}.`))).map((path) => `${path}: overridden here, but ${to.version} no longer has this key`),
      );
    }
    eligible.push(c);
  }

  // New installs: the same CRD storage and values schema checks, plus a release-name collision check.
  const installs: typeof installing = [];
  for (const c of installing) {
    const collision = installCollision(install!, chart.name, occupied.filter((r) => r.clusterId === c.id));
    if (collision) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: null, reason: collision, blocked: true });
      continue;
    }
    if (ownershipHeld(c, null)) continue;
    const stranded = strandedOn(c.id);
    const migrations = stranded.length ? migrationsFor(c.id) : null;
    if (migrations) migrationsByCluster.set(c.id, migrations);
    else if (stranded.length) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: null, reason: `still stores ${stranded.join(", ")}, which ${to.version}'s CRDs don't serve, and its live CRDs don't already store a version ${to.version} serves: install a version that does first`, blocked: true });
      continue;
    }
    const overrides = applicableLayers(layers, { id: c.id, name: c.name, environment: c.environment, labels: c.labels }).reduce<Values>((acc, l) => mergeValues(acc, parseLayer(l.valuesYaml)), {});
    const after = mergeValues(toDefaults, overrides);
    const schemaErrors = validate?.(after) ?? [];
    if (schemaErrors.length) {
      excluded.push({ clusterId: c.id, name: c.name, fromVersion: null, reason: `merged values fail ${to.version}'s values.schema.json (${schemaErrors[0]!.path}: ${schemaErrors[0]!.message})`, blocked: true });
      continue;
    }
    // Nothing to compare against: show what this cluster's layers set over the version's defaults.
    valuesByCluster.set(c.id, diffValues(toDefaults, after));
    installs.push(c);
  }

  // Chart secrets: a cluster whose secrets can't reach it is held back, the same for every driver (delivery checks again).
  const releaseFor = (c: (typeof inSlice)[number]) => {
    const r = releaseOf.get(c.id);
    return r ? { name: r.name, namespace: r.namespace } : { name: install!.releaseName, namespace: install!.namespace };
  };
  const secretPlans = await secretPlansFor(db, orgId, chart.id, [...eligible, ...installs].map((c) => ({ clusterId: c.id, release: releaseFor(c) })));
  const secretsHeld = (c: (typeof inSlice)[number]) => {
    const holds = secretPlans.get(c.id)?.holds ?? [];
    if (!holds.length) return false;
    excluded.push({ clusterId: c.id, name: c.name, fromVersion: releaseOf.get(c.id)?.version ?? null, reason: `chart secrets: ${holds.join("; ")}`, blocked: true });
    return true;
  };
  for (const list of [eligible, installs]) {
    const held = list.filter(secretsHeld);
    for (const c of held) list.splice(list.indexOf(c), 1);
  }

  // One path per starting version.
  const paths: PlanPath[] = [];
  if (installs.length) {
    // Every CRD the version ships is added; new CRDs aren't destructive (compareCrdSets against an empty set).
    const cmp = compareCrdSets([], sets.get(to.id) ?? [], parsed);
    paths.push({
      from: INSTALL_FROM,
      install: true,
      clusters: installs.length,
      inCatalog: true,
      severity: cmp.summary.worst ?? "safe",
      crds: cmp.crds.map((x) => ({ name: x.name, status: "added" as const, severity: x.severity, changes: [] })),
      removedCrds: [],
      irreversible: null,
    });
  }
  for (const from of fromVersions) {
    const count = eligible.filter((c) => releaseOf.get(c.id)!.version === from).length;
    if (!count) continue;
    const fromRow = byVersion.get(from);
    if (!fromRow) {
      paths.push({ from, clusters: count, inCatalog: false, severity: "warning", crds: [], removedCrds: [], irreversible: null });
      continue;
    }
    const cmp = compareCrdSets(sets.get(fromRow.id) ?? [], sets.get(to.id) ?? [], parsed);
    const changed = cmp.crds.filter((x) => x.status !== "unchanged") as (Omit<(typeof cmp.crds)[number], "status"> & { status: "added" | "changed" })[];
    const storageMove = changed.find((x) => x.changes.some((ch) => ch.path === "storage"));
    paths.push({
      from,
      clusters: count,
      inCatalog: true,
      severity: cmp.summary.worst ?? "safe",
      crds: changed.map((x) => ({ name: x.name, status: x.status, severity: x.severity, changes: x.changes.map((ch) => ({ severity: ch.severity, path: ch.path, message: ch.message })) })),
      removedCrds: cmp.removed.map((r) => r.name),
      irreversible: storageMove ? `${storageMove.name} changes storage version: objects rewritten after this can't be read by ${from}` : null,
    });
  }
  paths.sort((a, b) => b.clusters - a.clusters || a.from.localeCompare(b.from));
  const severity = paths.reduce<Severity>((w, p) => worse(w, p.severity), "safe");

  const targetClusters = [...eligible, ...installs];
  const waves = planWaves(
    targetClusters.map((c) => ({ clusterId: c.id, name: c.name, environment: c.environment, region: c.region })),
    { strategy: input.slice.waves },
  );
  const waveOf = new Map(waves.flatMap((w) => w.clusterIds.map((id) => [id, w.n] as const)));

  const notes: string[] = [];
  if (paths.some((p) => !p.install && (p.crds.length || p.removedCrds.length))) notes.push("helm rollback doesn't revert CRDs: once a wave applies them, rolling back the release leaves the new CRDs in place.");
  if (paths.some((p) => p.irreversible)) notes.push("A storage-version change can't be undone safely once objects are rewritten. Abort stops new clusters; migrated clusters stay on the new version.");
  if (paths.some((p) => !p.inCatalog)) notes.push("Some clusters run a version that isn't in the catalog, so their CRD changes can't be graded. Import that version to see them.");
  if (paths.some((p) => p.removedCrds.length)) notes.push("Helm never deletes CRDs: ones this version drops stay on the cluster until removed by hand.");
  const [source] = await db.select({ url: schema.chartSources.url }).from(charts).innerJoin(schema.chartSources, eq(schema.chartSources.id, charts.sourceId)).where(eq(charts.id, chart.id));
  if (!source?.url && !(await publishedSource(db, to.id))) {
    notes.push(`${chart.name} ${to.version} isn't published to a registry or a Helm repo, so clusters can't pull it. Publish it from the version page before delivering; until then Flux and Argo CD targets are held.`);
  }
  if (install && installs.length) notes.push(installNote(install));
  if (restore) {
    notes.push(`Restore what Charthouse delivered (${restore.why}): this overwrites the changes made outside Charthouse, in the cluster and in Charthouse's files in the repo. Helm keeps the out-of-band revisions in its history.`);
    if (eligible.some((c) => { const f = parseSemVer(releaseOf.get(c.id)!.version); return !!(f && toSemVer && compareSemVer(f, toSemVer) > 0); })) notes.push(`Going back to ${to.version} from a newer version: CRDs are applied only where every stored version is still served (others are held), and helm rollback never reverts CRDs.`);
  }
  // Argo CD with manual sync: merging the PR isn't enough; the rollout waits for a person to sync in Argo CD.
  const manualArgo = targetClusters.filter((c) => c.driver === "argocd" && !argoSettings(c.argocd).sync.automated);
  if (manualArgo.length) notes.push(`${manualArgo.map((c) => c.name).join(", ")} ${manualArgo.length === 1 ? "uses" : "use"} manual sync in Argo CD: after each pull request is merged, a person must sync the Application in Argo CD. The rollout waits until Argo CD reports it Synced at ${to.version} and Healthy.`);
  // Storage-version migrations: said before anything runs, with the clusters whose opt-in is still off (held at delivery).
  const migrating = targetClusters.filter((c) => migrationsByCluster.has(c.id));
  if (migrating.length) {
    const optedIn = new Set(
      (await db.select({ clusterId: schema.clusterDirectSettings.clusterId }).from(schema.clusterDirectSettings).where(and(inArray(schema.clusterDirectSettings.clusterId, migrating.map((c) => c.id)), eq(schema.clusterDirectSettings.migrateStorage, true)))).map((x) => x.clusterId),
    );
    notes.push(`${plural(migrating.length, "cluster")} first ${migrating.length === 1 ? "runs a storage-version migration" : "run storage-version migrations"} (${migrating.map((c) => c.name).join(", ")}): the agent rewrites the objects in the current storage version and trims status.storedVersions before the new CRDs stop serving the old version. ${STORAGE_MIGRATION_WARNING}`);
    const off = migrating.filter((c) => !optedIn.has(c.id));
    if (off.length) notes.push(`"Storage-version migrations" is off for ${off.map((c) => c.name).join(", ")}: ${off.length === 1 ? "it is" : "they are"} held at delivery until an owner or admin turns it on in the cluster's Settings tab.`);
  }

  return {
    kind: "upgrade",
    ...(restore ? { restore } : {}),
    chart,
    toVersion: { id: to.id, version: to.version },
    removal: null,
    slice: input.slice,
    install,
    severity,
    approvalsRequired: requiredApprovals(severity),
    inSlice: inSlice.length,
    notRunning: inSlice.length - running.length,
    paths,
    targets: targetClusters.map((c) => {
      const changes = valuesByCluster.get(c.id) ?? [];
      const r = releaseOf.get(c.id);
      return {
        clusterId: c.id,
        name: c.name,
        environment: c.environment,
        region: c.region,
        driver: c.driver,
        fromVersion: r ? r.version : null,
        release: r ? { name: r.name, namespace: r.namespace } : { name: install!.releaseName, namespace: install!.namespace },
        wave: waveOf.get(c.id)!,
        valuesChanges: changes.slice(0, MAX_VALUES_CHANGES),
        valuesChangesTotal: changes.length,
        overrideWarnings: warningsByCluster.get(c.id) ?? [],
        secrets: (() => {
          const p = secretPlans.get(c.id);
          return p ? secretDelivery(p, c.driver) : null;
        })(),
        ...(migrationsByCluster.has(c.id) ? { migrations: migrationsByCluster.get(c.id)! } : {}),
      };
    })
      .sort((a, b) => a.wave - b.wave || a.name.localeCompare(b.name)),
    excluded,
    waves,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Stored rollouts

export type EventKind = (typeof rolloutEvents.$inferInsert)["kind"];

/** The one place rollout events are written (rollback.ts mirrors it); subscribed kinds are queued as notifications. */
/** The next rollout ref of the organization (R-0001, R-0002, …). */
export async function nextRef(db: Db, orgId: OrgId): Promise<string> {
  const [last] = await db.select({ ref: rollouts.ref }).from(rollouts).where(eq(rollouts.organizationId, orgId)).orderBy(desc(rollouts.createdAt)).limit(1);
  const n = (last ? Number(last.ref.slice(2)) : 0) + 1;
  return `R-${String(n).padStart(4, "0")}`;
}

export async function log(db: Db, rolloutId: string, actor: string, message: string, tone: "info" | "breaking" | "safe", kind: EventKind) {
  await db.insert(rolloutEvents).values({ rolloutId, actor, message, tone, kind });
  await notifyRolloutEvent(db, { rolloutId, kind, actor, message });
  // Live updates: every activity entry marks a change of the rollout's state or targets (best-effort).
  await publishRollout(db, rolloutId);
}

/**
 * Apply the lifecycle policies (policies.ts) to a plan, in place: freezes, promotion evidence judged per
 * wave, fleet version policy, drivers allowed per environment (held clusters), and approvals. Returns what
 * blocks it outright. Used by the preview and by createRollout, so both say the same thing.
 */
export async function applyPolicies(db: Db, orgId: OrgId, plan: Plan, renderer?: RendererDeps | null): Promise<{ blockedBy: string[]; bakeMinutesByEnvironment: Record<string, number> }> {
  // Rendered checks (sandboxed renderer): removed APIs, ownership conflicts, missing dependencies hold clusters; object diffs per target.
  await applyRenderedChecks(db, orgId, plan, renderer);
  // Lifecycle policies (policies.ts): freezes, promotion evidence, fleet version policy, drivers, approvals.
  const policy = await checkRolloutPolicies(db, orgId, {
    chartId: plan.chart.id,
    toVersionId: plan.toVersion.id,
    environments: [...new Set(plan.targets.map((t) => t.environment))],
    severity: plan.severity,
    targets: plan.targets.map((t) => ({ clusterId: t.clusterId, name: t.name, environment: t.environment, driver: t.driver })),
  });
  // Promotion is judged per wave: an environment may count on evidence from environments in earlier waves
  // (advance enforces it before the later wave), never from its own wave or later ones. So "all at once"
  // or a hand-picked slice can't skip a promotion policy.
  const envOf = new Map(plan.targets.map((t) => [t.clusterId, t.environment]));
  const policyBlocks = new Set(policy.blocked);
  const earlier: (string | null)[] = [];
  for (const w of plan.waves) {
    const here = [...new Set(w.clusterIds.map((id) => envOf.get(id) ?? null))];
    for (const env of here) {
      const check = await checkRolloutPolicies(db, orgId, { chartId: plan.chart.id, toVersionId: plan.toVersion.id, environments: [env, ...earlier], severity: plan.severity });
      for (const b of check.blocked) policyBlocks.add(`wave ${w.n}: ${b}`);
    }
    earlier.push(...here);
  }
  if (policy.heldTargets.length) {
    const held = new Map(policy.heldTargets.map((h) => [h.clusterId, h.reason]));
    for (const t of plan.targets.filter((x) => held.has(x.clusterId))) plan.excluded.push({ clusterId: t.clusterId, name: t.name, fromVersion: t.fromVersion, reason: held.get(t.clusterId)!, blocked: true });
    plan.targets = plan.targets.filter((t) => !held.has(t.clusterId));
    // Renumber waves without the held clusters.
    const kept = plan.waves.map((w) => ({ ...w, clusterIds: w.clusterIds.filter((id) => !held.has(id)) })).filter((w) => w.clusterIds.length);
    const renumber = new Map(kept.map((w, i) => [w.n, i + 1]));
    plan.waves = kept.map((w, i) => ({ ...w, n: i + 1 }));
    plan.targets = plan.targets.map((t) => ({ ...t, wave: renumber.get(t.wave)! }));
    if (!plan.targets.length) policyBlocks.add(`every cluster is held by policy (${[...new Set(held.values())].join("; ")})`);
  }
  // Vulnerability scan policies (scanning.ts), per target environment; the same for every delivery driver.
  const vulns = await vulnerabilityChecks(db, orgId, plan.toVersion.id, [...new Set(plan.targets.map((t) => t.environment))]);
  for (const b of vulns.blocked) policyBlocks.add(b);
  // Critical or high misconfigurations (scan policy rule block-misconfig-high), minus accepted ones (exceptions.ts);
  // notes which acceptance let a finding through, and warns when one expires before the bake times are done.
  const misconfig = plan.kind === "remove" ? { blocked: [], warnings: [] } : await misconfigChecks(db, orgId, { chartVersionId: plan.toVersion.id, targets: plan.targets, bakeMinutesByEnvironment: policy.bakeMinutesByEnvironment });
  for (const b of misconfig.blocked) policyBlocks.add(b);
  // Signatures (signatures.ts): every image and the OCI chart against each wave's environment. Require blocks
  // the wave (and later waves in that environment), Warn is a note; the same for every delivery driver.
  const sigs = await planSignatures(db, orgId, plan);
  plan.signatures = sigs.section;
  for (const b of sigs.blocked) policyBlocks.add(b);
  if (policy.approvalsRequired !== undefined) plan.approvalsRequired = policy.approvalsRequired;
  // Direct drivers (helm, managed): Charthouse's approval is their only gate, so never fewer than one,
  // whatever the environment asks for (AGENTS.md). Upgrades, installs and rollbacks all come through here.
  const floor = directApprovalFloor(plan.approvalsRequired, plan.targets.map((t) => t.driver));
  plan.approvalsRequired = floor.approvals;
  if (floor.direct && !plan.notes.includes(DIRECT_APPROVAL_NOTE)) plan.notes.push(DIRECT_APPROVAL_NOTE);
  plan.notes.push(...policy.warnings, ...vulns.warnings, ...misconfig.warnings, ...sigs.warnings);
  return { blockedBy: [...policyBlocks], bakeMinutesByEnvironment: policy.bakeMinutesByEnvironment };
}

/** The plan as createRollout would store it, policies applied, plus what blocks it. */
/** `visible` (scope.ts): only the clusters the caller sees are planned (a picked cluster outside it is NOT_FOUND); policies are judged as createRollout judges them. */
export async function previewRollout(db: Db, orgId: OrgId, input: PlanInput, renderer?: RendererDeps | null, visible?: Visible) {
  const slice = scopeSlice(input.slice, visible);
  const plan = await planRollout(db, orgId, { ...input, slice: slice ?? input.slice });
  if (!slice) return { ...emptied(plan), slice: input.slice, blockedBy: [] as string[] };
  const { blockedBy } = await applyPolicies(db, orgId, plan, renderer);
  return { ...plan, slice: input.slice, blockedBy };
}

/** A removal preview over the clusters the caller sees (`visible`, as previewRollout). */
export async function previewRemoval(db: Db, orgId: OrgId, input: RemovalInput, visible?: Visible) {
  const slice = scopeSlice(input.slice, visible);
  const plan = await previewRemovalAll(db, orgId, { ...input, slice: slice ?? input.slice });
  if (!slice) return { ...emptied(plan), slice: input.slice, blockedBy: [] as string[] };
  return { ...plan, slice: input.slice };
}

/** A rollback preview of the targets the caller sees (`visible`): the rollout must have one (NOT_FOUND), and picked clusters must be visible. */
export async function previewRollback(db: Db, orgId: OrgId, input: RollbackInput, renderer?: RendererDeps | null, visible?: Visible) {
  if (!visible) return previewRollbackAll(db, orgId, input, renderer);
  if (input.clusterIds?.some((id) => !sees(visible, id))) throw new DomainError("NOT_FOUND", "Cluster not found");
  const mine = await visibleTargetsOf(db, await load(db, orgId, input.ref), visible);
  return previewRollbackAll(db, orgId, { ...input, clusterIds: input.clusterIds?.length ? input.clusterIds : [...mine!] }, renderer);
}

/**
 * The slice narrowed to the clusters the caller sees: picked clusters must all be visible (NOT_FOUND), else the
 * visible clusters become the pick. undefined: nothing visible (the plan is emptied). `visible` null: unchanged.
 */
function scopeSlice(slice: Slice, visible: Visible | undefined): Slice | undefined {
  if (!visible) return slice;
  if (slice.clusterIds?.length) {
    if (slice.clusterIds.some((id) => !visible.has(id))) throw new DomainError("NOT_FOUND", "Cluster not found");
    return slice;
  }
  return visible.size ? { ...slice, clusterIds: [...visible] } : undefined;
}

/** A plan with no clusters in it (the caller sees none). */
function emptied<P extends Plan>(plan: P): P {
  return { ...plan, inSlice: 0, notRunning: 0, paths: [], targets: [], excluded: [], waves: [], notes: [], severity: "safe", approvalsRequired: requiredApprovals("safe"), renderedChecks: undefined };
}

/**
 * The rollout's target clusters the caller sees (`visible`, scope.ts). A rollout is visible when any of its targets
 * is; NOT_FOUND ("Rollout X not found") otherwise, a rollout with no targets included. null: no filtering.
 */
export async function visibleTargetsOf(db: Db, r: { id: string; ref: string }, visible: Visible | undefined): Promise<Set<string> | null> {
  if (!visible) return null;
  const rows = await db.select({ clusterId: rolloutTargets.clusterId }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), visibleIn(rolloutTargets.clusterId, visible)));
  if (!rows.length) throw new DomainError("NOT_FOUND", `Rollout ${r.ref} not found`);
  return new Set(rows.map((x) => x.clusterId));
}

/** SQL: the rollout (rollouts.id) has a target the caller sees; undefined when nothing is filtered (`visible` null). */
export const rolloutSeen = (db: Db, visible: Visible | undefined) =>
  visible ? exists(db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, rollouts.id), visibleIn(rolloutTargets.clusterId, visible)))) : undefined;

/** Text (notes, events) that names a cluster the caller doesn't see is left out. */
export const namesNone = (hidden: string[]) => (text: string) => !hidden.some((n) => text.includes(n));

/** What the organization's agents report about these charts (adoption.ts), from the clusters the caller sees (`visible`). */
export async function importHints(db: Db, orgId: OrgId, names: string[], visible?: Visible) {
  const all = await importHintsAll(db, orgId, names);
  if (!visible || !all.length) return all;
  const rels = await db
    .select({ chart: observedReleases.chart, version: observedReleases.version, origin: observedReleases.origin })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inOrgFleet(orgId), visibleIn(clusters.id, visible), inArray(observedReleases.chart, all.map((h) => h.chart))));
  return all.map((h) => {
    const mine = rels.filter((r) => r.chart === h.chart);
    const urls = new Map<string, number>();
    for (const r of mine) {
      const u = (r.origin as ReleaseOrigin | null)?.chartUrl;
      if (u) urls.set(u, (urls.get(u) ?? 0) + 1);
    }
    const versions = new Set(mine.map((r) => r.version));
    return {
      ...h,
      versions: h.versions.filter((v) => versions.has(v)),
      chartUrls: [...urls].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u]) => u),
      releases: mine.length,
    };
  });
}

/** `minApprovals`: automation-proposed rollouts pass 1, so they always wait for a person even where an environment needs none. */
/** `authorize`: called with every target cluster before anything is written; throw to refuse (API access checks). */
export type Authorize = (clusterIds: string[]) => Promise<void> | void;

export async function createRollout(db: Db, orgId: OrgId, input: PlanInput & { supersede?: boolean; supersedeOnly?: string[] }, actor: Actor, opts: { minApprovals?: number; renderer?: RendererDeps | null; authorize?: Authorize } = {}) {
  const plan = await planRollout(db, orgId, { chartId: input.chartId, toVersionId: input.toVersionId, slice: input.slice, install: input.install, restore: input.restore });
  if (!plan.targets.length) {
    const held = plan.excluded.filter((e) => e.adopt);
    throw new DomainError("CONFLICT", held.length ? `Nothing to roll out: every cluster that needs it is held. ${held.map((e) => e.reason).join(" ")}` : `Nothing to roll out: no cluster in this slice needs the upgrade${plan.install ? " or the install" : ""}`);
  }
  // Access (the API's check): planning needs the role on every cluster the plan touches.
  await opts.authorize?.(plan.targets.map((t) => t.clusterId));
  // Locks: one active rollout per (cluster, release); shared CRDs count too.
  const superseded = await checkLocks(db, orgId, { chartId: plan.chart.id, toVersionId: plan.toVersion.id, targets: plan.targets }, { supersede: input.supersede, only: input.supersedeOnly });

  const { blockedBy, bakeMinutesByEnvironment } = await applyPolicies(db, orgId, plan, opts.renderer);
  if (blockedBy.length) throw new DomainError("CONFLICT", `Blocked by policy: ${blockedBy.join("; ")}`);
  plan.approvalsRequired = Math.max(plan.approvalsRequired, opts.minApprovals ?? 0);

  // Refs are numbered per organization.
  const ref = await nextRef(db, orgId);
  if (superseded.length) await supersedeRollouts(db, superseded, { ref, actor: actor.name });

  const { targets, ...rest } = plan;
  const [row] = await db
    .insert(rollouts)
    .values({
      organizationId: orgId,
      ref,
      chartId: plan.chart.id,
      toVersionId: plan.toVersion.id,
      slice: plan.slice,
      severity: plan.severity,
      approvalsRequired: plan.approvalsRequired,
      status: plan.approvalsRequired === 0 ? "approved" : "planned",
      plan: { ...rest, bakeMinutesByEnvironment, targets: targets.map(({ clusterId, valuesChanges, valuesChangesTotal, overrideWarnings, objectDiff, secrets, migrations }) => ({ clusterId, valuesChanges, valuesChangesTotal, overrideWarnings, ...(objectDiff ? { objectDiff } : {}), ...(secrets ? { secrets } : {}), ...(migrations?.length ? { migrations } : {}) })) },
      createdBy: actor.id,
      createdByName: actor.name,
    })
    .returning({ id: rollouts.id });
  await db.insert(rolloutTargets).values(
    targets.map((t) => ({ rolloutId: row!.id, clusterId: t.clusterId, wave: t.wave, fromVersion: t.fromVersion, releaseName: t.release.name, releaseNamespace: t.release.namespace })),
  );
  const installs = targets.filter((t) => t.fromVersion === null).length;
  const installing = installs && plan.install ? `, ${installs} new ${installs === 1 ? "install" : "installs"} as ${plan.install.namespace}/${plan.install.releaseName}` : "";
  await log(db, row!.id, actor.name, `Planned ${plan.chart.name} → ${plan.toVersion.version} for ${plural(targets.length, "cluster")} in ${plural(plan.waves.length, "wave")} (${describeSlice(plan.slice)}${installing})`, "info", "planned");
  const blocked = plan.excluded.filter((e) => e.blocked);
  if (blocked.length) await log(db, row!.id, "charthouse", `${plural(blocked.length, "cluster")} held back: ${blocked.map((e) => e.name).join(", ")}`, "breaking", "held_back");
  if (plan.approvalsRequired === 0) await log(db, row!.id, "charthouse", "No approvals required for these environments (environment pipeline): ready to start", "safe", "ready");
  if (superseded.length) await log(db, row!.id, actor.name, `Supersedes ${superseded.map((o) => o.ref).join(", ")}, which had delivered nothing`, "info", "superseded");
  return { ref };
}

/** `visible` (scope.ts): rollouts with a target the caller sees, their target counts over those targets only. */
export async function listRollouts(db: Db, orgId: OrgId, visible?: Visible) {
  const all = await db
    .select({ r: rollouts, chart: charts.name, toVersion: chartVersions.version })
    .from(rollouts)
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(eq(rollouts.organizationId, orgId))
    .orderBy(desc(rollouts.createdAt));
  const allIds = all.map((x) => x.r.id);
  const targets = (allIds.length ? await db.select({ rolloutId: rolloutTargets.rolloutId, clusterId: rolloutTargets.clusterId, status: rolloutTargets.status }).from(rolloutTargets).where(inArray(rolloutTargets.rolloutId, allIds)) : []).filter((t) => sees(visible, t.clusterId));
  const seen = new Set(targets.map((t) => t.rolloutId));
  const rows = visible ? all.filter((x) => seen.has(x.r.id)) : all;
  return rows.map(({ r, chart, toVersion }) => {
    const mine = targets.filter((t) => t.rolloutId === r.id);
    const waves = (r.plan.waves as Wave[] | undefined) ?? [];
    return {
      id: r.id,
      ref: r.ref,
      kind: r.kind,
      chart,
      toVersion,
      slice: describeSlice(r.slice as Slice),
      status: r.status,
      severity: r.severity,
      /** Removals: CRDs Helm leaves behind (their severity is the removal's, not a CRD change). Upgrades: null. */
      crdsLeft: r.kind === "remove" ? ((r.plan as { removal?: { crdsLeft?: string[] } }).removal?.crdsLeft?.length ?? 0) : null,
      targets: mine.length,
      healthy: mine.filter((t) => t.status === "healthy").length,
      failed: mine.filter((t) => t.status === "failed").length,
      currentWave: r.currentWave,
      waves: waves.length,
      createdByName: r.createdByName,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

const load = rolloutByRef;

/** A rollout's kind (upgrade or remove), for audit entries. */
export async function rolloutKind(db: Db, orgId: OrgId, ref: string): Promise<RolloutKind> {
  return (await load(db, orgId, ref)).kind;
}

/**
 * Bring delivered targets up to date from what the agents last reported:
 * the release on the target version and deployed is healthy, failed is failed.
 * When every wave is through, the rollout is done.
 */
async function refreshHealth(db: Db, r: typeof rollouts.$inferSelect) {
  if (r.status !== "running" && r.status !== "paused") return;
  const [{ chartName, toVersion }] = (await db
    .select({ chartName: charts.name, toVersion: chartVersions.version })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(chartVersions.id, r.toVersionId))) as [{ chartName: string; toVersion: string }];
  // Failed targets are re-checked too: a fix merged later turns them healthy.
  const delivered = await db.select().from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), inArray(rolloutTargets.status, ["delivered", "failed"])));
  let newlyFailed = false;
  // Removals: done when the agent no longer reports the release (removal.ts).
  if (r.kind === "remove") newlyFailed = await refreshRemovalTargets(db, r, chartName, delivered);
  // Adoptions: done when the agent reports the release applied by Charthouse's own object (adoption.ts).
  else if (r.kind === "adopt") newlyFailed = await refreshAdoptionTargets(db, r, delivered);
  else if (delivered.length) {
    const seen = await db
      .select({ clusterId: observedReleases.clusterId, name: releaseKey.name, namespace: releaseKey.namespace, version: observedReleases.version, status: observedReleases.status, health: observedReleases.health, revision: observedReleases.revision, argo: observedReleases.argo, valuesFingerprint: observedReleases.valuesFingerprint })
      .from(observedReleases)
      .where(and(eq(observedReleases.chart, chartName), inArray(observedReleases.clusterId, delivered.map((t) => t.clusterId))));
    for (const t of delivered) {
      const rel = seen.find((s) => s.clusterId === t.clusterId && s.name === t.releaseName && s.namespace === t.releaseNamespace);
      if (!rel || rel.version !== toVersion) continue;
      // Health gate: the release's workloads, as the agent reports them (core/health). Older agents report
      // no workloads ("unknown"); then the release status alone decides, as before. Argo CD: Synced at this
      // version and Healthy first (an OutOfSync Application still runs the old version's workloads).
      const h = releaseHealth({ status: rel.status, health: rel.health as Parameters<typeof releaseHealth>[0]["health"], argo: (rel.argo ?? null) as ArgoAppFacts | null, version: toVersion });
      const fallback = /fail/i.test(rel.status) ? "failed" : /deployed|ready|healthy|synced/i.test(rel.status) ? "healthy" : null;
      const status = h.state === "healthy" ? "healthy" : h.state === "degraded" ? "failed" : h.state === "progressing" ? null : fallback;
      const why = h.state === "unknown" ? null : h.reasons.map((x) => x.message).join("; ");
      if (!status || status === t.status) continue;
      await db.update(rolloutTargets).set({ status, ...(why ? { note: why } : {}) }).where(eq(rolloutTargets.id, t.id));
      if (status === "failed") newlyFailed = true;
      else {
        const release = { namespace: t.releaseNamespace, name: t.releaseName };
        await recordLastKnownGood(db, { clusterId: t.clusterId, release, chartId: r.chartId, chartVersionId: r.toVersionId, version: toVersion, files: t.files ?? [], rolloutId: r.id, revision: rel.revision, valuesFingerprint: rel.valuesFingerprint });
      }
      const [c] = await db.select({ name: clusters.name }).from(clusters).where(eq(clusters.id, t.clusterId));
      await log(db, r.id, "agent", `${c?.name ?? "cluster"} reports ${chartName} ${toVersion} ${status === "healthy" ? "healthy" : "failed"}${why ? ` (${why})` : ""}`, status === "healthy" ? "safe" : "breaking", status === "healthy" ? "healthy" : "failed");
    }
  }
  // Failure budget: a new failure can pause the rollout on its own.
  if (newlyFailed && r.status === "running" && (await enforceFailureBudget(db, r.id))) return;
  const all = await db
    .select({ wave: rolloutTargets.wave, status: rolloutTargets.status, driver: clusters.driver, deliveryRef: rolloutTargets.deliveryRef })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id));
  const lastWave = Math.max(...all.map((t) => t.wave));
  if (r.status === "running" && r.currentWave === lastWave && all.every(throughGate)) {
    await db.update(rollouts).set({ status: "done" }).where(eq(rollouts.id, r.id));
    const skipped = all.filter((t) => t.status === "skipped").length;
    const notOurs = all.filter((t) => t.status === "held").length;
    const noun = r.kind === "remove" ? "Removal" : r.kind === "adopt" ? "Adoption" : r.kind === "rollback" ? "Rollback" : "Rollout";
    const what = r.kind === "remove" ? `Removal done: ${chartName} is gone from every cluster` : r.kind === "adopt" ? "Adoption done: Charthouse delivers this release from now on" : r.kind === "rollback" ? `Rollback done: every cluster back on ${chartName} ${toVersion}` : "Rollout done: every cluster healthy";
    const parts = [skipped ? `${plural(skipped, "cluster")} skipped (never delivered)` : "", notOurs ? `${plural(notOurs, "cluster")} held: not delivered by Charthouse (adopt first)` : ""].filter(Boolean);
    await log(db, r.id, "charthouse", parts.length ? `${noun} done with ${skipped ? "skipped clusters" : "held clusters"}: ${parts.join("; ")}` : what, skipped ? "breaking" : "safe", "done");
  }
}

/**
 * After an agent report: bring the active rollouts with delivered (or failed) targets on this cluster up to
 * date, so an install, upgrade or removal shows done (and signals live pages) without anyone opening the
 * rollout. Returns the refs it looked at. A failure here never fails the report.
 */
export async function refreshClusterRollouts(db: Db, clusterId: string): Promise<string[]> {
  const active = await db
    .selectDistinct({ id: rollouts.id })
    .from(rollouts)
    .innerJoin(rolloutTargets, eq(rolloutTargets.rolloutId, rollouts.id))
    .where(and(eq(rolloutTargets.clusterId, clusterId), inArray(rolloutTargets.status, ["delivered", "failed"]), inArray(rollouts.status, ["running", "paused"])));
  const refs: string[] = [];
  for (const { id } of active) {
    try {
      const [r] = await db.select().from(rollouts).where(eq(rollouts.id, id));
      if (!r) continue;
      await refreshHealth(db, r);
      refs.push(r.ref);
    } catch (err) {
      console.error("[rollouts] refresh after report failed", id, err);
    }
  }
  return refs;
}

/**
 * `visible` (scope.ts): NOT_FOUND unless a target is a cluster the caller sees; targets, waves, held-back clusters,
 * paths, the rollback plan, skipped clusters, notes and events are trimmed to those clusters.
 */
export async function getRollout(db: Db, orgId: OrgId, ref: string, viewerId: string | null = null, visible?: Visible) {
  let r = await load(db, orgId, ref);
  const mine = await visibleTargetsOf(db, r, visible);
  const shown = (clusterId: string) => !mine || mine.has(clusterId);
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const [to] = await db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.id, r.toVersionId));
  await expireCommands(db, { rolloutId: r.id });
  await refreshHealth(db, r);
  r = await load(db, orgId, ref);
  const commandsByTarget = await commandsForTargets(db, r.id);

  const allTargets = await db
    .select({ t: rolloutTargets, name: clusters.name, environment: clusters.environment, region: clusters.region, driver: clusters.driver })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id))
    .orderBy(asc(rolloutTargets.wave), asc(clusters.name));
  const targets = allTargets.filter(({ t }) => shown(t.clusterId));
  const approvals = await db.select().from(rolloutApprovals).where(eq(rolloutApprovals.rolloutId, r.id)).orderBy(asc(rolloutApprovals.createdAt));
  const allEvents = await db.select().from(rolloutEvents).where(eq(rolloutEvents.rolloutId, r.id)).orderBy(desc(rolloutEvents.createdAt));

  const stored = r.plan as unknown as Omit<Plan, "targets"> & { targets: { clusterId: string; valuesChanges: ValuesChange[]; valuesChangesTotal: number; overrideWarnings?: string[]; objectDiff?: TargetObjectDiff; secrets?: PlanTarget["secrets"]; migrations?: StorageMigration[] }[] };
  // Scoped (visible): only what concerns the clusters the caller sees; text naming another cluster is left out.
  const hiddenNames = mine ? [...new Set([...allTargets.filter(({ t }) => !mine.has(t.clusterId)).map((x) => x.name), ...(stored.excluded ?? []).filter((e) => !mine.has(e.clusterId)).map((e) => e.name)])] : [];
  const named = namesNone(hiddenNames);
  const plan: typeof stored = mine
    ? {
        ...stored,
        targets: stored.targets.filter((t) => shown(t.clusterId)),
        waves: stored.waves.map((w) => ({ ...w, clusterIds: w.clusterIds.filter(shown) })),
        excluded: stored.excluded.filter((e) => shown(e.clusterId)),
        paths: (stored.paths ?? []).map((p) => ({ ...p, clusters: targets.filter(({ t }) => (t.fromVersion ?? INSTALL_FROM) === p.from).length })).filter((p) => p.clusters),
        notRunning: hiddenNames.length ? 0 : stored.notRunning,
        notes: (stored.notes ?? []).filter(named),
        ...(stored.renderedChecks ? { renderedChecks: { ...stored.renderedChecks, clusters: stored.renderedChecks.clusters.filter((c) => shown(c.clusterId)) } } : {}),
      }
    : stored;
  const events = mine ? allEvents.filter((e) => named(e.message)) : allEvents;
  const valuesOf = new Map(plan.targets.map((t) => [t.clusterId, t]));
  const migrationsOf = await migrationStates(db, r, targets.map(({ t }) => t));
  // Ownership (ownership.ts): targets whose release Charthouse doesn't deliver show held, whenever they were planned; delivery never sends them.
  const heldOf = r.status === "done" || r.status === "aborted" ? new Map<string, OwnershipHold>() : await rolloutOwnershipHolds(db, r, targets.map(({ t, name }) => ({ ...t, cluster: name })));
  const rollbackTargets = targets.map(({ t, name, driver }) => ({ clusterId: t.clusterId, name, wave: t.wave, fromVersion: t.fromVersion, driver, release: { namespace: t.releaseNamespace, name: t.releaseName }, migrations: valuesOf.get(t.clusterId)?.migrations }));
  // A removal can't be reverted: every wave says so instead of a last known good.
  const rollbackPlan =
    r.kind === "remove"
      ? removalRollbackRows(plan.waves, rollbackTargets).map((row) => ({ ...row, lastKnownGood: rollbackTargets.filter((t) => t.wave === row.wave).map((t) => ({ cluster: t.name, version: null })) }))
      : r.kind === "rollback"
        ? rollbackRolloutRows(plan.waves, rollbackTargets).map((row) => ({ ...row, lastKnownGood: rollbackTargets.filter((t) => t.wave === row.wave).map((t) => ({ cluster: t.name, version: null })) }))
        : r.kind === "adopt"
        ? adoptionRollbackRows(plan.waves, rollbackTargets)
        : await rollbackPlanFor(db, { waves: plan.waves, paths: plan.paths, toVersion: to!.version, targets: rollbackTargets });
  return {
    id: r.id,
    ref: r.ref,
    kind: r.kind,
    chart: chart!,
    toVersion: to!,
    removal: r.kind === "remove" ? (plan.removal ?? { crdsLeft: [] }) : null,
    slice: describeSlice(r.slice as Slice),
    status: r.status,
    severity: r.severity,
    approvalsRequired: r.approvalsRequired,
    acknowledged: r.acknowledgedBy ? { by: r.acknowledgedBy, at: r.acknowledgedAt!.toISOString() } : null,
    currentWave: r.currentWave,
    createdBy: { id: r.createdBy, name: r.createdByName },
    createdAt: r.createdAt.toISOString(),
    paths: plan.paths,
    excluded: plan.excluded,
    notRunning: plan.notRunning,
    install: plan.install ?? null,
    waves: plan.waves,
    notes: plan.notes,
    renderedChecks: plan.renderedChecks ?? null,
    signatures: (plan as { signatures?: PlanSignaturesSection | null }).signatures ?? null,
    rollbackPlan,
    /** Rollbacks: what it rolls back and what it can't undo (null for other kinds). */
    rollback: r.kind === "rollback" ? ((plan as { rollback?: RollbackInfo }).rollback ?? null) : null,
    /** Done upgrades: whether "Roll back" can be planned from here (rollback-release.ts). */
    rollbackOffer: await rollbackOffer(db, r, targets.map(({ t }) => t)),
    targets: targets.map(({ t, ...c }) => {
      const hold = heldOf.get(t.id);
      const ownershipHeld = !!hold || (t.status === "held" && t.deliveryRef === OWNERSHIP_HOLD_REF);
      return {
      id: t.id,
      clusterId: t.clusterId,
      name: c.name,
      environment: c.environment,
      region: c.region,
      driver: c.driver,
      wave: t.wave,
      fromVersion: t.fromVersion,
      release: { name: t.releaseName, namespace: t.releaseNamespace },
      status: hold ? ("held" as const) : t.status,
      deliveryRef: hold ? OWNERSHIP_HOLD_REF : t.deliveryRef,
      prUrl: t.prUrl,
      pr: t.prUrl && t.prState ? { state: t.prState, mergeCommit: t.prMergeCommit, checks: t.prChecks, checkedAt: t.prCheckedAt?.toISOString() ?? null } : null,
      note: hold ? hold.reason : t.note,
      /** Held because Charthouse doesn't deliver the release: the release to adopt first. */
      adopt: hold?.adopt ?? null,
      /** false: Charthouse doesn't deliver the running release, so it doesn't know its values (the diff is against its own layers only). */
      valuesKnown: !ownershipHeld,
      files: t.files ?? [],
      valuesChanges: valuesOf.get(t.clusterId)?.valuesChanges ?? [],
      valuesChangesTotal: valuesOf.get(t.clusterId)?.valuesChangesTotal ?? 0,
      overrideWarnings: valuesOf.get(t.clusterId)?.overrideWarnings ?? [],
      objectDiff: valuesOf.get(t.clusterId)?.objectDiff,
      secrets: valuesOf.get(t.clusterId)?.secrets ?? null,
      commands: commandsByTarget.get(t.id) ?? [],
      migrations: migrationsOf.get(t.id),
      };
    }),
    approvals: approvals.map((a) => ({ userId: a.userId, name: a.userName, at: a.createdAt.toISOString() })),
    soloApproval: r.status === "planned" ? await soloView(db, r, viewerId) : { allowed: false, reason: null, confirm: null },
    soloApproved: soloApproved(allEvents),
    /** The organization is in single-operator mode and this plan has direct-driver targets: the page warns. */
    singleOperator: (await singleOperatorEnabled(db, r.organizationId)) && targets.some((t) => isDirectDriver(t.driver)),
    /** The approval floor raised what the environments ask for (direct drivers need at least one). */
    directApprovalFloor: (plan.notes ?? []).includes(DIRECT_APPROVAL_NOTE),
    skipped: mine ? skippedOf(r).map((s) => ({ ...s, clusters: s.clusters.filter((n) => !hiddenNames.includes(n)) })).filter((s) => s.clusters.length) : skippedOf(r),
    outcome: r.status === "done" ? doneOutcome(targets.filter(({ t }) => t.status === "skipped").length) : null,
    keepCurrent: (plan as { keepCurrent?: KeepCurrentOrigin }).keepCurrent ?? null,
    events: events.map((e) => ({ actor: e.actor, message: e.message, tone: e.tone, at: e.createdAt.toISOString() })),
  };
}

export async function acknowledge(db: Db, orgId: OrgId, ref: string, actor: Actor) {
  const r = await load(db, orgId, ref);
  if (r.severity !== "breaking") throw new DomainError("CONFLICT", "Only plans with breaking CRD changes need an acknowledgement");
  if (r.status !== "planned") throw new DomainError("CONFLICT", `Rollout is ${r.status}`);
  if (r.acknowledgedBy) return;
  await db.update(rollouts).set({ acknowledgedBy: actor.name, acknowledgedAt: new Date() }).where(eq(rollouts.id, r.id));
  await log(db, r.id, actor.name, "Acknowledged the breaking CRD changes", "breaking", "acknowledged");
}

/**
 * `allowSolo`: false for API tokens, so a token never approves a plan its own owner drafted.
 * `confirm`: a single-operator approval of a direct plan (single-operator.ts): `reauthenticated` is the API's
 * word that the owner re-entered their password (or signed in afresh) on this request; `phrase` is what they typed.
 */
export async function approve(db: Db, orgId: OrgId, ref: string, actor: Actor, opts: { allowSolo?: boolean; confirm?: { reauthenticated: boolean; phrase: string } } = {}) {
  const r = await load(db, orgId, ref);
  if (r.status !== "planned") throw new DomainError("CONFLICT", `Rollout is ${r.status}; only planned rollouts take approvals`);
  const solo = r.createdBy === actor.id ? (opts.allowSolo === false ? { allowed: false, reason: "an API token can't approve a plan its owner drafted", confirm: false, phrase: null, clusters: [] as string[], clusterIds: [] as string[] } : await soloFor(db, r, actor.id)) : null;
  if (solo && !solo.allowed) throw new DomainError("CONFLICT", `You drafted this plan: ${solo.reason ?? "someone else has to approve it"}`);
  if (solo?.confirm) {
    // Single-operator mode, direct-driver plan: password (or fresh sign-in) and the cluster names typed, every time.
    if (!opts.confirm?.reauthenticated) throw new DomainError("CONFLICT", "Single-operator approval of a direct-driver plan needs your password re-entered");
    if (opts.confirm.phrase.trim() !== solo.phrase) throw new DomainError("CONFLICT", `Type the cluster ${solo.clusters.length === 1 ? "name" : "names"} exactly to confirm: ${solo.phrase}`);
  }
  if (r.severity === "breaking" && !r.acknowledgedBy) throw new DomainError("CONFLICT", "Acknowledge the breaking CRD changes before approving");
  await assertNotAllHeld(db, r);
  const existing = await db.select({ userId: rolloutApprovals.userId }).from(rolloutApprovals).where(eq(rolloutApprovals.rolloutId, r.id));
  if (existing.some((a) => a.userId === actor.id)) throw new DomainError("CONFLICT", "You already approved this rollout");
  await db.insert(rolloutApprovals).values({ rolloutId: r.id, userId: actor.id, userName: actor.name });
  if (solo?.allowed) {
    if (solo.confirm) {
      await log(db, r.id, actor.name, `${SOLO_OPERATOR_EVENT}: single-operator mode is on and the organization has one member, so the owner approved their own direct-driver plan after re-entering their password and typing ${solo.phrase} (stands in for the ${r.approvalsRequired} required)`, "breaking", "approved");
      await recordSoloOperatorApproval(db, r, actor, solo.clusterIds);
    } else await log(db, r.id, actor.name, `${SOLO_APPROVAL_EVENT}: the organization has one member, so the drafter's approval stands in for the ${r.approvalsRequired} required`, "breaking", "approved");
    await db.update(rollouts).set({ status: "approved" }).where(eq(rollouts.id, r.id));
    await log(db, r.id, "charthouse", "Approvals complete: ready to start", "safe", "ready");
    return { solo: true, soloOperator: !!solo.confirm };
  }
  const count = existing.length + 1;
  await log(db, r.id, actor.name, `Approved (${count} of ${r.approvalsRequired})`, "safe", "approved");
  if (count >= r.approvalsRequired) {
    await db.update(rollouts).set({ status: "approved" }).where(eq(rollouts.id, r.id));
    await log(db, r.id, "charthouse", "Approvals complete: ready to start", "safe", "ready");
  }
  return { solo: false, soloOperator: false };
}

/** Refuse a stored rollout whose every target Charthouse must not deliver to (ownership.ts): approving or starting it would deliver nothing. */
async function assertNotAllHeld(db: Db, r: typeof rollouts.$inferSelect) {
  const targets = await db
    .select({ t: rolloutTargets, cluster: clusters.name })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id));
  const rows = targets.map(({ t, cluster }) => ({ ...t, cluster }));
  const msg = allHeldMessage(r.ref, rows, await rolloutOwnershipHolds(db, r, rows));
  if (msg) throw new DomainError("CONFLICT", msg);
}

const isGitOps = (d: string) => d === "flux" || d === "argocd";
// The wave gate is core/rollout throughGate: healthy, skipped by a person, or an ownership hold (never delivered,
// left out). Every other hold blocks it on every driver, direct ones included: a person re-delivers or skips them.

/**
 * Deliver a wave (or re-deliver its targets that aren't healthy) through each
 * target's driver. GitOps targets are grouped by repo: one charthouse/ branch
 * and one pull request per repo per wave, never a commit to the base branch.
 */
async function deliverWave(db: Db, deps: GitOpsDeps, r: typeof rollouts.$inferSelect, wave: number, actor: Actor, opts: { retry?: boolean; only?: string[] } = {}) {
  // Removals delete instead of write: their own delivery, through the same drivers (removal.ts).
  if (r.kind === "remove") return deliverRemovalWave(db, deps, r, wave, actor, opts);
  // Adoptions move one release's existing object under Charthouse, unchanged (adoption.ts).
  if (r.kind === "adopt") return deliverAdoptionWave(db, deps, r, wave, actor, opts);
  // Rollbacks go back to the version before a done rollout: exact files or signed helm rollback (rollback-release.ts).
  if (r.kind === "rollback") return deliverRollbackWave(db, deps, r, wave, actor, opts);
  const [{ chartName, toVersion }] = (await db
    .select({ chartName: charts.name, toVersion: chartVersions.version })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(chartVersions.id, r.toVersionId))) as [{ chartName: string; toVersion: string }];
  const targets = (
    await db
      .select({ t: rolloutTargets, name: clusters.name, driver: clusters.driver, repoId: clusters.gitopsRepoId })
      .from(rolloutTargets)
      .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
      .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)))
  ).filter((x) => (!opts.retry || (x.t.status !== "healthy" && x.t.status !== "skipped")) && (!opts.only || opts.only.includes(x.t.id)));
  const branch = `charthouse/${r.ref.toLowerCase()}/wave-${wave}`;
  const set = (id: string, v: Partial<typeof rolloutTargets.$inferInsert>) => db.update(rolloutTargets).set(v).where(eq(rolloutTargets.id, id));
  const summary: string[] = [];
  // Keep current: image overrides that only repeated the old chart's defaults move to the new ones (the cluster's own values layer), before rendering.
  const keep = (r.plan as { keepCurrent?: KeepCurrentOrigin }).keepCurrent;
  if (keep) await applyKeepCurrentImages(db, r, keep, targets.map((x) => x.t.clusterId));

  const byRepo = new Map<string, { t: typeof rolloutTargets.$inferSelect; name: string; files: FileChange[] }[]>();
  let noRepo = 0;
  let noSource = 0;
  const direct = { queued: 0, held: 0, secrets: 0, busy: 0 };
  const migrations = { held: 0, queued: 0, busy: 0 };
  // Ownership, again at delivery (it can change after planning): never deliver to a release Charthouse doesn't deliver.
  const owned = await rolloutOwnershipHolds(db, r, targets.map(({ t, name }) => ({ ...t, cluster: name })));
  let notOurs = 0;
  // Agent commands (direct drivers, and storage-version migrations on any driver) need the rollout running before they can be leased.
  if (targets.some((x) => !isGitOps(x.driver) || ((r.plan as { targets?: { clusterId: string; migrations?: unknown[] }[] }).targets ?? []).some((p) => p.clusterId === x.t.clusterId && p.migrations?.length))) {
    await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));
  }
  for (const { t, name, driver, repoId } of targets) {
    const hold = owned.get(t.id);
    if (hold) {
      await set(t.id, { status: "held", files: [], deliveryRef: OWNERSHIP_HOLD_REF, prUrl: null, note: hold.reason });
      notOurs++;
      continue;
    }
    if (!isGitOps(driver)) {
      direct[await deliverDirect(db, { ...r, status: "running", currentWave: wave }, t, name, actor)]++;
      continue;
    }
    const eff = await effectiveValues(db, r.organizationId, { chartId: r.chartId, clusterId: t.clusterId, chartVersionId: r.toVersionId, release: { name: t.releaseName, namespace: t.releaseNamespace } });
    if (eff.secretHolds.length) {
      // Same holds as the direct drivers: nothing goes to Git while the chart's secrets can't reach the cluster.
      await set(t.id, { status: "held", files: eff.delivery, deliveryRef: SECRETS_HOLD_REF, prUrl: null, note: `Chart secrets: ${eff.secretHolds.join("; ")}` });
      direct.secrets++;
    } else if (!eff.chartSource) {
      await set(t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: `${chartName} ${toVersion} isn't published to a registry or a Helm repo, so the cluster can't pull it. Publish it from the version page, then re-deliver.` });
      noSource++;
    } else if (!repoId) {
      await set(t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: "No GitOps repo connected: connect one on the cluster page, then re-deliver this wave" });
      noRepo++;
    } else {
      // Storage-version migrations run in the cluster first (the agent, with the cluster's opt-in); the change is proposed once they're done.
      const mig = await migrateBeforeProposing(db, r, t, name, actor, eff.delivery);
      if (mig === "proceed") byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), { t, name, files: eff.delivery }]);
      else migrations[mig]++;
    }
  }

  for (const [repoId, group] of byRepo) {
    const repo = await getRepo(db, r.organizationId, repoId);
    // Shared files (the version's release base, CRDs, layer value files) must agree across clusters.
    const files = new Map<string, string>();
    let conflict: string | null = null;
    for (const g of group) {
      for (const f of g.files) {
        const prev = files.get(f.path);
        if (prev !== undefined && prev !== f.content) conflict = f.path;
        files.set(f.path, f.content);
      }
    }
    const plan = r.plan as { notes?: string[] };
    try {
      if (conflict) throw new DomainError("CONFLICT", `${conflict} differs between clusters in this wave`);
      // Hand edits: three-way merge what a person changed in the repo since Charthouse last wrote it; conflicts hold the clusters that need the file.
      const rec = await reconcileWithRepo(db, repo, deps, [...files].map(([path, content]) => ({ path, content })));
      // Restores (release drift) put back what Charthouse delivered: hand edits are overwritten, not merged (the plan says so).
      if ((r.plan as { restore?: unknown }).restore) {
        rec.files = [...files].map(([path, content]) => ({ path, content }));
        rec.merged = [];
        rec.conflicts = [];
      }
      const conflictPaths = new Set(rec.conflicts.map((c) => c.path));
      const held = group.filter((g) => g.files.some((f) => conflictPaths.has(f.path)));
      const going = group.filter((g) => !held.includes(g));
      if (held.length) {
        const lines = describeConflicts(rec.conflicts);
        for (const g of held) {
          const mine = lines.filter((l) => g.files.some((f) => l.startsWith(`${f.path}:`)));
          await set(g.t.id, {
            status: "held",
            files: g.files,
            deliveryRef: null,
            prUrl: null,
            note: `Hand edits in ${repo.name} conflict with the new render, so nothing was overwritten. Resolve them in the repo (or carry the change into a values layer), then re-deliver. ${mine.join(" · ")}`,
          });
        }
        await log(db, r.id, "charthouse", `Wave ${wave}: ${held.length} held in ${repo.name}, hand edits conflict: ${lines.join(" · ")}`, "breaking", "delivery_failed");
        summary.push(`${held.length} held: hand edits conflict in ${repo.name}`);
      }
      if (going.length) {
        const keep = new Set(going.flatMap((g) => g.files.map((f) => f.path)));
        const toWrite = rec.files.filter((f) => keep.has(f.path));
        const merged = rec.merged.filter((p) => keep.has(p));
        const title = `${chartName} ${toVersion} on ${going.length} ${going.length === 1 ? "cluster" : "clusters"} (${r.ref} wave ${wave})`;
        const body = [
          `Charthouse rollout ${r.ref}, wave ${wave}: ${chartName} → ${toVersion}.`,
          "",
          "Clusters:",
          ...going.map((g) => (g.t.fromVersion === null ? `- ${g.name} (new install: ${g.t.releaseNamespace}/${g.t.releaseName}; the namespace must already exist)` : `- ${g.name} (from ${g.t.fromVersion})`)),
          "",
          `CRD plan: ${r.severity}. CRDs are applied ahead of the release; Helm's own CRD handling is off.`,
          ...(plan.notes ?? []).map((n) => `> ${n}`),
          ...prBodyLines((plan as { signatures?: PlanSignaturesSection | null }).signatures, await waveEnvironments(db, r.id, wave)),
          ...(merged.length ? ["", "Edited by hand since Charthouse last wrote them; the edits are kept (three-way merge, line based). Review:", ...merged.map((p) => `- ${p}`)] : []),
          ...(held.length ? ["", `Held back, hand edits conflict: ${held.map((g) => g.name).join(", ")}`] : []),
          "",
          "Merging this deploys it. Health is reported back to Charthouse by each cluster's agent.",
        ].join("\n");
        // Flux: the cluster index lists every <chart>.flux.yaml, merged with the base branch (flux-index.ts).
        const index = await fluxIndexFiles(db, repo, deps, toWrite);
        // A release Charthouse adopted keeps its HelmRelease in the overlay (adoption.ts) until this first upgrade: the overlay now points at the version base instead.
        const overlays = going.map((g) => adoptedPaths({ prefix: repo.pathPrefix, cluster: g.name, chart: chartName }));
        const writing = new Set(toWrite.map((f) => f.path));
        const adopted = overlays.filter((p) => writing.has(p.overlayKustomization) && !writing.has(p.helmRelease)).map((p) => p.helmRelease);
        const out = await proposeChange(repo, deps, { branch, files: [...toWrite, ...index], deletes: adopted, title, body });
        await recordWritten(db, repo, { rolloutId: r.id, branch, files: toWrite, baseSha: rec.baseSha });
        const note = out.prUrl
          ? "Proposed in a pull request; merging it deploys"
          : out.changed
            ? `Pushed ${branch} to ${repo.name}; merging it into ${repo.baseBranch} deploys`
            : `${repo.name} already has this change`;
        for (const g of going) {
          const mergedHere = merged.filter((p) => g.files.some((f) => f.path === p));
          await set(g.t.id, { status: "delivered", files: g.files, deliveryRef: `${repo.name}:${branch}`, ...prTracking(out.prUrl), note: mergedHere.length ? `${note}. Hand edits merged in: ${mergedHere.join(", ")}` : note });
        }
        summary.push(out.prUrl ? `PR ${out.prUrl} (${going.length})` : `${repo.name} ${branch} (${going.length})`);
      }
    } catch (err) {
      const msg = (err as Error).message;
      for (const g of group) await set(g.t.id, { status: "held", files: g.files, note: `Couldn't propose to ${repo.name}: ${msg}. Re-deliver once fixed.` });
      await log(db, r.id, "charthouse", `Couldn't propose wave ${wave} to ${repo.name}: ${msg}`, "breaking", "delivery_failed");
    }
  }

  await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));
  if (notOurs) summary.push(`${notOurs} held: not delivered by Charthouse (adopt first)`);
  if (noRepo) summary.push(`${noRepo} held: no GitOps repo`);
  if (noSource) summary.push(`${noSource} held: version not published`);
  if (direct.queued) summary.push(`${direct.queued} queued for the agent (signed commands)`);
  if (direct.held) summary.push(`${direct.held} held: direct apply not ready`);
  if (direct.secrets) summary.push(`${direct.secrets} held: chart secrets not ready`);
  if (direct.busy) summary.push(`${direct.busy} still running a command`);
  if (migrations.queued) summary.push(`${migrations.queued} migrating storage first (signed commands; the change follows)`);
  if (migrations.held) summary.push(`${migrations.held} held: storage-version migration not enabled or agent not ready`);
  if (migrations.busy) summary.push(`${migrations.busy} still migrating storage`);
  await log(db, r.id, actor.name, `Wave ${wave} ${opts.retry ? "re-delivered" : "delivered"}: ${summary.join(", ") || "nothing to deliver"}`, "info", "delivered");
}

async function waveTargets(db: Db, rolloutId: string, wave: number) {
  return db
    .select({ status: rolloutTargets.status, driver: clusters.driver, deliveryRef: rolloutTargets.deliveryRef })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, rolloutId), eq(rolloutTargets.wave, wave)));
}

/** Environments of a wave's clusters. */
async function waveEnvironments(db: Db, rolloutId: string, wave: number) {
  const rows = await db
    .select({ environment: clusters.environment })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, rolloutId), eq(rolloutTargets.wave, wave)));
  return [...new Set(rows.map((x) => x.environment))];
}

/** Freezes and promotion evidence for the wave about to be delivered (policies.ts). */
async function assertWaveAllowed(db: Db, r: typeof rollouts.$inferSelect, wave: number) {
  const blocked: string[] = [];
  // Removals and adoptions bring no new version: freezes and approvals apply, the version gates don't.
  const removal = r.kind === "remove" || r.kind === "adopt";
  for (const env of await waveEnvironments(db, r.id, wave)) {
    const check = await checkRolloutPolicies(db, r.organizationId, { chartId: r.chartId, toVersionId: r.toVersionId, environments: [env], severity: r.severity, removal });
    blocked.push(...check.blocked);
  }
  // Scan results and feeds change after planning: the vulnerability gate is checked again before each wave
  // (not for removals: they take images off the cluster, they don't bring any).
  if (!removal) blocked.push(...(await vulnerabilityChecks(db, r.organizationId, r.toVersionId, await waveEnvironments(db, r.id, wave))).blocked);
  // Acceptances expire: a finding that was let through at planning holds the wave once its acceptance is gone.
  if (!removal) {
    const targets = await db
      .select({ clusterId: rolloutTargets.clusterId, name: clusters.name, environment: clusters.environment, namespace: rolloutTargets.releaseNamespace, release: rolloutTargets.releaseName })
      .from(rolloutTargets)
      .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
      .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)));
    blocked.push(...(await misconfigChecks(db, r.organizationId, { chartVersionId: r.toVersionId, targets: targets.map((t) => ({ clusterId: t.clusterId, name: t.name, environment: t.environment, release: { namespace: t.namespace, name: t.release } })) })).blocked);
    // Signatures: results, the trust policy and exceptions change after planning (an exception may have expired).
    blocked.push(...(await signatureWaveBlocks(db, r, wave)));
  }
  if (blocked.length) throw new DomainError("CONFLICT", `Wave ${wave} is blocked by policy: ${[...new Set(blocked)].join("; ")}`);
}

/** Bake time: the current wave must have stayed healthy for its environment's bake time before the next starts. */
async function assertBaked(db: Db, r: typeof rollouts.$inferSelect, now = new Date()) {
  const bake = ((r.plan as { bakeMinutesByEnvironment?: Record<string, number> }).bakeMinutesByEnvironment ?? {}) as Record<string, number>;
  const rows = await db
    .select({ environment: clusters.environment, status: rolloutTargets.status, updatedAt: rolloutTargets.updatedAt })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, r.currentWave)));
  const minutes = Math.max(0, ...rows.map((x) => (x.environment ? (bake[x.environment] ?? 0) : 0)));
  const healthyAt = rows.filter((x) => x.status === "healthy").map((x) => x.updatedAt.getTime());
  if (!minutes || !healthyAt.length) return;
  const left = Math.ceil((Math.max(...healthyAt) + minutes * 60_000 - now.getTime()) / 60_000);
  if (left > 0) throw new DomainError("CONFLICT", `Wave ${r.currentWave} is baking: ${left} more min of the ${minutes} min bake time before the next wave`);
}

/** Start an approved rollout (wave 1), or promote a running one past its gate to the next wave. */
export async function advance(db: Db, orgId: OrgId, deps: GitOpsDeps, ref: string, actor: Actor) {
  await refreshHealth(db, await load(db, orgId, ref));
  const r = await load(db, orgId, ref);
  if (r.status === "approved") {
    await assertDirectApproved(db, r);
    await assertNotAllHeld(db, r);
    await assertWaveAllowed(db, r, 1);
    return deliverWave(db, deps, r, 1, actor);
  }
  if (r.status !== "running") throw new DomainError("CONFLICT", `Rollout is ${r.status}`);
  const gate = waveGate(await waveTargets(db, r.id, r.currentWave));
  // Held clusters never pass on their own (auto-advance stops here): a person re-delivers or skips them.
  if (gate.held) throw new DomainError("CONFLICT", heldGateMessage(r.currentWave, gate.held));
  if (gate.waiting) throw new DomainError("CONFLICT", `Wave ${r.currentWave} isn't through its gate: ${plural(gate.waiting, "cluster")} not healthy yet`);
  const next = await db.select({ wave: rolloutTargets.wave }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, r.currentWave + 1))).limit(1);
  if (!next.length) throw new DomainError("CONFLICT", "That was the last wave");
  await assertBaked(db, r);
  await assertWaveAllowed(db, r, r.currentWave + 1);
  return deliverWave(db, deps, r, r.currentWave + 1, actor);
}

/**
 * A rollout with a direct-driver target never starts without a person's approval: the environment may ask for
 * none, keep-current may have approved it as a system actor, or a cluster may have switched to helm/managed
 * after planning. Without one, the rollout goes back to planned (needing one approval) and the start is refused.
 */
async function assertDirectApproved(db: Db, r: typeof rollouts.$inferSelect) {
  const direct = await db
    .select({ name: clusters.name })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), inArray(clusters.driver, ["helm", "managed"])));
  if (!direct.length) return;
  const approvals = await db.select({ userId: rolloutApprovals.userId }).from(rolloutApprovals).where(eq(rolloutApprovals.rolloutId, r.id));
  if (approvals.length) return;
  await db.update(rollouts).set({ status: "planned", approvalsRequired: Math.max(1, r.approvalsRequired) }).where(and(eq(rollouts.id, r.id), eq(rollouts.status, "approved")));
  await log(db, r.id, "charthouse", `Back to planned: ${DIRECT_APPROVAL_NOTE} (${direct.map((d) => d.name).join(", ")})`, "breaking", "held_back");
  throw new DomainError("CONFLICT", `${r.ref} has direct-driver clusters (${direct.map((d) => d.name).join(", ")}) and no person has approved it. Direct delivery needs at least one approval: it's back to planned`);
}

/**
 * "Skip held clusters in wave N": a person explicitly lets the current wave through without its held clusters
 * (they're never delivered; queued commands for them are cancelled). Ownership holds aren't affected (they never
 * block). Recorded on the rollout (plan.skipped and its activity); the API records the audit entry. Automation
 * never skips. Returns the skipped clusters' names.
 */
export async function skipHeld(db: Db, orgId: OrgId, ref: string, wave: number, actor: Actor): Promise<{ skipped: string[] }> {
  const r = await load(db, orgId, ref);
  if (r.status !== "running" && r.status !== "paused") throw new DomainError("CONFLICT", `Rollout is ${r.status}; only a running or paused rollout's held clusters can be skipped`);
  if (wave !== r.currentWave) throw new DomainError("CONFLICT", `Only the current wave (${r.currentWave}) can skip its held clusters`);
  const rows = await db
    .select({ id: rolloutTargets.id, status: rolloutTargets.status, deliveryRef: rolloutTargets.deliveryRef, note: rolloutTargets.note, driver: clusters.driver, name: clusters.name })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)));
  const held = skippableHeld(rows);
  if (!held.length) throw new DomainError("CONFLICT", `Wave ${wave} has no held clusters to skip`);
  for (const t of held) {
    await cancelQueued(db, { targetId: t.id }, actor.name, `skipped in wave ${wave}`);
    await db.update(rolloutTargets).set({ status: "skipped", note: `Skipped by ${actor.name}: never delivered. It was held: ${t.note ?? "no reason recorded"}` }).where(eq(rolloutTargets.id, t.id));
  }
  const names = held.map((t) => t.name).sort((a, b) => a.localeCompare(b));
  const entry: SkippedWave = { wave, clusters: names, by: actor.name, at: new Date().toISOString() };
  await db.update(rollouts).set({ plan: { ...r.plan, skipped: [...skippedOf(r), entry] } }).where(eq(rollouts.id, r.id));
  await log(db, r.id, actor.name, `Skipped ${plural(names.length, "held cluster")} in wave ${wave}: ${names.join(", ")}. They stay on what they run now; the rollout ends "done with skipped clusters"`, "breaking", "skipped");
  return { skipped: names };
}

/** Deliver the current wave again to its clusters that aren't healthy (after connecting a repo, fixing credentials, or a failed release). */
export async function redeliver(db: Db, orgId: OrgId, deps: GitOpsDeps, ref: string, actor: Actor) {
  const r = await load(db, orgId, ref);
  if (r.status !== "running") throw new DomainError("CONFLICT", `Rollout is ${r.status}`);
  return deliverWave(db, deps, r, r.currentWave, actor, { retry: true });
}

/**
 * A GitOps target's storage-version migrations are done (commands.recordResult's followUp): propose its change now,
 * through the same delivery as its wave. Only while the rollout runs and the target is in the current wave; otherwise a
 * person re-delivers later (and the finished migrations aren't run again).
 */
export async function deliverAfterMigration(db: Db, deps: GitOpsDeps, followUp: { rolloutId: string; targetId: string }) {
  const [r] = await db.select().from(rollouts).where(eq(rollouts.id, followUp.rolloutId));
  const [t] = await db.select().from(rolloutTargets).where(and(eq(rolloutTargets.id, followUp.targetId), eq(rolloutTargets.rolloutId, followUp.rolloutId)));
  if (!r || !t || r.status !== "running" || t.wave !== r.currentWave) return false;
  await deliverWave(db, deps, r, t.wave, { id: "charthouse", name: "charthouse" }, { retry: true, only: [t.id] });
  return true;
}

export async function setPaused(db: Db, orgId: OrgId, ref: string, paused: boolean, actor: Actor) {
  const r = await load(db, orgId, ref);
  if (paused && r.status !== "running") throw new DomainError("CONFLICT", `Only a running rollout can pause (this one is ${r.status})`);
  if (!paused && r.status !== "paused") throw new DomainError("CONFLICT", "Rollout isn't paused");
  await db.update(rollouts).set({ status: paused ? "paused" : "running" }).where(eq(rollouts.id, r.id));
  await log(db, r.id, actor.name, paused ? "Paused: no new waves until resumed" : "Resumed", "info", paused ? "paused" : "resumed");
}

export async function abort(db: Db, orgId: OrgId, ref: string, actor: Actor) {
  const r = await load(db, orgId, ref);
  if (r.status === "done" || r.status === "aborted") throw new DomainError("CONFLICT", `Rollout is already ${r.status}`);
  await db.update(rollouts).set({ status: "aborted" }).where(eq(rollouts.id, r.id));
  await cancelQueued(db, { rolloutId: r.id, }, actor.name, `${r.ref} was aborted`);
  const stay = r.kind === "remove" ? "clusters the release was already removed from stay that way" : r.kind === "adopt" ? "a move already merged stays merged; the release runs as before either way" : r.kind === "rollback" ? "clusters already rolled back stay rolled back" : "clusters already upgraded stay where they are";
  await log(db, r.id, actor.name, `Aborted: no new clusters get the change; ${stay}`, "breaking", "aborted");
}
