/**
 * The first-run setup wizard (/setup): where an organization stands, computed
 * from real data wherever possible, plus what only the wizard knows (delivery
 * choices, skipped steps, dismissed, bootstrap pull requests per cluster;
 * setup_progress). Which steps apply comes from the delivery choices
 * (core/setup-steps): the four drivers are equal, each brings what it needs.
 *
 *   owner       a user exists (always true once anyone can ask)
 *   delivery    the drivers and team size are chosen (or inferred from registered clusters)
 *   git         the GitHub App is usable (App ID + key), or a repo uses a token secret      Flux / Argo CD
 *   repo        a GitOps repo is connected                                                  Flux / Argo CD
 *   signing     the API has a command-signing key                                           Helm / managed
 *   cluster     a Flux / Argo CD cluster has a repo, or a Helm / Managed cluster exists
 *   agent       an agent has reported
 *   existing    every release the agents report is delivered by Charthouse (optional)
 *   secrets     an age key or an External Secrets store exists                              if charts use secrets
 *   publishing  a registry is configured                                                    if charts are authored
 *
 * An organization that finished setup under the earlier seven-step wizard
 * (git, repo, cluster, agent, registries each done or skipped) stays
 * complete: the wizard never comes back for it.
 *
 * Bootstrap (cluster step, Flux and Argo CD): one pull request per cluster through
 * proposeChange (never the base branch) with the cluster's index, the
 * bootstrap Kustomization / Application and optional Namespace objects
 * (core/bootstrap.ts). Merged is detected by reading the bootstrap file from
 * the base branch (every writer can), or confirmed by a person. Ready is
 * always a person's confirmation: the agent doesn't report Flux
 * Kustomizations or Argo CD Applications, so the wizard shows the kubectl
 * command to check.
 */
import { expectedManagedBy, type ReleaseOrigin } from "@charthouse/core/adoption";
import { argoSettings } from "@charthouse/core/argocd";
import { renderBootstrap, type BootstrapPlan } from "@charthouse/core/bootstrap";
import { FLUX_INDEX_FILE } from "@charthouse/core/flux-index";
import { importHref } from "@charthouse/core/import-prefill";
import { ENVIRONMENT_TEMPLATE, choiceDefaults, notNeededBecause, setupProgressOf, SETUP_STEP_IDS, type SetupChoices, type SetupDriver, type SetupStep, type TeamSize } from "@charthouse/core/setup-steps";
import type { Db } from "@charthouse/db";
import { schema, type BootstrapState } from "@charthouse/db";
import { and, asc, count, eq, inArray, ne } from "drizzle-orm";

import { installSettingsRow } from "./agent-install";
import { deliveredBy, type DeliveryTarget } from "./cluster-page";
import { DomainError } from "./errors";
import { earlierEntries } from "./flux-index";
import { githubAppStatus } from "./github-app";
import { releaseAutomation } from "./keep-current";
import { proposeChange, readBaseFiles, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { deliveriesOn } from "./ownership";
import { ensureEnvironments } from "./policies";
import { clusterInOrg, inOrgFleet, inVisibleFleet, repoInOrg, sees, type OrgId, type Visible } from "./scope";

const { setupProgress, gitopsRepos, clusters, observedReleases, observedCrds, ociRegistries, charts, chartVersions, ageKeys, secretStores } = schema;

export const SETUP_STEPS = SETUP_STEP_IDS;
export type SetupStepId = SetupStep;
/** Steps that can't be skipped: the owner, and the delivery choice everything else depends on. */
const UNSKIPPABLE = new Set<SetupStepId>(["owner", "delivery"]);
/** The earlier wizard's required steps; an organization that finished them stays complete. */
const LEGACY_REQUIRED = ["git", "repo", "cluster", "agent", "registries"] as const;

async function progress(db: Db, orgId: OrgId) {
  const [row] = await db.select().from(setupProgress).where(eq(setupProgress.organizationId, orgId));
  return (
    row ?? {
      organizationId: orgId,
      skipped: [] as string[],
      dismissedAt: null,
      dismissedBy: null,
      bootstrap: {} as Record<string, BootstrapState>,
      drivers: [] as SetupDriver[],
      teamSize: null as TeamSize | null,
      chartSecrets: false,
      authoring: false,
      updatedAt: new Date(0),
    }
  );
}

type ProgressPatch = Partial<{ skipped: string[]; dismissedAt: Date | null; dismissedBy: string | null; bootstrap: Record<string, BootstrapState>; drivers: SetupDriver[]; teamSize: TeamSize | null; chartSecrets: boolean; authoring: boolean }>;

async function saveProgress(db: Db, orgId: OrgId, patch: ProgressPatch) {
  const values = { ...patch, updatedAt: new Date() };
  await db
    .insert(setupProgress)
    .values({ organizationId: orgId, ...values })
    .onConflictDoUpdate({ target: setupProgress.organizationId, set: values });
}

export type SetupStepState = "done" | "skipped" | "todo" | "not_needed";
/** The API's command-signing key state (apps/api command-signing.ts): re-read when the key file changes. */
export type SigningKeyStatus = { state: "ok" | "missing" | "unreadable" | "invalid" | "off" | "dev"; message: string };
export type SetupStatusOptions = { signingEnabled?: boolean; signingStatus?: SigningKeyStatus | null };

/** Releases the agents report that Charthouse doesn't deliver (cluster-page deliveredBy), per cluster. */
async function undeliveredCounts(db: Db, orgId: OrgId, clusterIds: string[]) {
  const out = new Map<string, number>();
  if (!clusterIds.length) return out;
  const [rels, targets] = await Promise.all([
    db.select({ clusterId: observedReleases.clusterId, namespace: observedReleases.namespace, name: observedReleases.name, chart: observedReleases.chart, managedBy: observedReleases.managedBy, origin: observedReleases.origin }).from(observedReleases).where(inArray(observedReleases.clusterId, clusterIds)),
    deliveriesOn(db, orgId, clusterIds),
  ]);
  for (const r of rels) {
    if (deliveredBy(r, targets.filter((t) => t.clusterId === r.clusterId) as DeliveryTarget[]).kind !== "charthouse") out.set(r.clusterId, (out.get(r.clusterId) ?? 0) + 1);
  }
  return out;
}

/** Everything the wizard shows, for one organization. */
export async function setupStatus(db: Db, orgId: OrgId, deps: GitOpsDeps, opts: SetupStatusOptions = {}) {
  const [p, repos, cs, registryCount, chartCount, keyCount, storeCount, app] = await Promise.all([
    progress(db, orgId),
    db.select().from(gitopsRepos).where(eq(gitopsRepos.organizationId, orgId)).orderBy(asc(gitopsRepos.name)),
    db.select().from(clusters).where(inOrgFleet(orgId)).orderBy(asc(clusters.createdAt)),
    db.select({ n: count() }).from(ociRegistries).where(eq(ociRegistries.organizationId, orgId)),
    db.select({ n: count() }).from(charts).where(eq(charts.organizationId, orgId)),
    db.select({ n: count() }).from(ageKeys).where(eq(ageKeys.organizationId, orgId)),
    db.select({ n: count() }).from(secretStores).where(eq(secretStores.organizationId, orgId)),
    deps.githubAppSource ? githubAppStatus(db, orgId, deps.githubAppSource) : Promise.resolve(null),
  ]);
  const ids = cs.map((c) => c.id);
  const [rel, crd, undelivered] = ids.length
    ? await Promise.all([
        db.select({ id: observedReleases.clusterId, n: count() }).from(observedReleases).where(inArray(observedReleases.clusterId, ids)).groupBy(observedReleases.clusterId),
        db.select({ id: observedCrds.clusterId, n: count() }).from(observedCrds).where(inArray(observedCrds.clusterId, ids)).groupBy(observedCrds.clusterId),
        undeliveredCounts(db, orgId, cs.filter((c) => c.lastSeenAt).map((c) => c.id)),
      ])
    : [[], [], new Map<string, number>()];
  const relN = new Map(rel.map((r) => [r.id, r.n]));
  const crdN = new Map(crd.map((r) => [r.id, r.n]));

  const fixedApp = !!deps.githubApp && typeof deps.githubApp !== "function";
  const appConfigured = app?.configured ?? fixedApp;
  const tokenRepos = repos.filter((r) => r.provider !== "local" && r.auth === "token" && r.credentialsRef);
  const connected = cs.filter((c) => ((c.driver === "flux" || c.driver === "argocd") && c.gitopsRepoId) || c.driver === "helm" || c.driver === "managed");
  const reporting = cs.filter((c) => c.lastSeenAt);
  // Not chosen yet: the drivers of the clusters already registered decide (organizations from before the choice existed).
  const chosen = p.drivers.length > 0;
  const choices: SetupChoices = {
    drivers: chosen ? p.drivers : [...new Set(cs.map((c) => c.driver))],
    teamSize: p.teamSize,
    chartSecrets: p.chartSecrets,
    authoring: p.authoring,
  };
  const registries = registryCount[0]!.n > 0;
  const gitDone = appConfigured || tokenRepos.length > 0 || repos.some((r) => r.provider === "local");
  const done: Record<SetupStepId, boolean> = {
    owner: true,
    delivery: choices.drivers.length > 0,
    git: gitDone,
    repo: repos.length > 0,
    signing: !!opts.signingEnabled,
    cluster: connected.length > 0,
    agent: reporting.length > 0,
    existing: reporting.length > 0 && [...undelivered.values()].every((n) => n === 0),
    secrets: keyCount[0]!.n > 0 || storeCount[0]!.n > 0,
    publishing: registries,
  };
  // "registries" (the earlier wizard's registries-and-secrets step) skipped: both of its successors are.
  const skipped = new Set(p.skipped.flatMap((s) => (s === "registries" ? ["registries", "secrets", "publishing"] : [s])));
  const computed = setupProgressOf(choices, done, skipped);
  const legacyDone: Record<(typeof LEGACY_REQUIRED)[number], boolean> = { git: gitDone, repo: done.repo, cluster: done.cluster, agent: done.agent, registries };
  const legacyComplete = LEGACY_REQUIRED.every((s) => legacyDone[s] || skipped.has(s));
  const defaults = choiceDefaults(choices);
  return {
    steps: computed.steps.map((s) => ({ id: s.id, state: s.state as SetupStepState, optional: s.optional, notNeeded: notNeededBecause(s.id, choices) })),
    current: computed.current,
    complete: computed.complete || legacyComplete,
    dismissed: !!p.dismissedAt,
    choices: { ...choices, drivers: [...choices.drivers], chosen },
    defaults,
    signing: { enabled: !!opts.signingEnabled, state: opts.signingStatus?.state ?? null, message: opts.signingStatus?.message ?? null },
    githubApp: app ?? { appId: fixedApp ? (deps.githubApp as { appId: string }).appId : null, appIdFrom: fixedApp ? ("env" as const) : null, slug: null, htmlUrl: null, installUrl: null, key: { state: fixedApp ? ("ok" as const) : ("missing" as const), path: "", message: "" }, configured: fixedApp },
    repos: repos.map((r) => ({ id: r.id, name: r.name, provider: r.provider, url: r.url, baseBranch: r.baseBranch, pathPrefix: r.pathPrefix, auth: r.auth, credentialsRef: r.credentialsRef })),
    clusters: cs.map((c) => ({
      id: c.id,
      name: c.name,
      environment: c.environment,
      driver: c.driver,
      repoId: c.gitopsRepoId,
      lastSeenAt: c.lastSeenAt?.toISOString() ?? null,
      kubeVersion: c.kubeVersion,
      agentVersion: c.agentVersion,
      releases: relN.get(c.id) ?? 0,
      crds: crdN.get(c.id) ?? 0,
      undelivered: undelivered.get(c.id) ?? 0,
      bootstrap: p.bootstrap[c.id] ?? null,
      argocd: c.driver === "argocd" ? argoSettings(c.argocd) : null,
    })),
    registries: registryCount[0]!.n,
    charts: chartCount[0]!.n,
    ageKeys: keyCount[0]!.n,
    secretStores: storeCount[0]!.n,
  };
}

/**
 * Owners and admins get sent to /setup after signing in while this is true. Never for an organization that
 * finished (or dismissed) setup, nor for one that chose "an organization" (Settings › Setup shows health checks).
 */
export async function setupNeedsAttention(db: Db, orgId: OrgId, deps: GitOpsDeps, opts: SetupStatusOptions = {}) {
  const s = await setupStatus(db, orgId, deps, opts);
  return !s.complete && !s.dismissed && !s.defaults.wizardHidden;
}

export async function skipStep(db: Db, orgId: OrgId, step: SetupStepId, skip: boolean) {
  if (UNSKIPPABLE.has(step)) throw new DomainError("CONFLICT", step === "owner" ? "The first owner can't be skipped" : "Choose how you deliver first: the other steps depend on it");
  const p = await progress(db, orgId);
  const next = new Set(p.skipped);
  if (skip) next.add(step);
  else next.delete(step);
  await saveProgress(db, orgId, { skipped: [...SETUP_STEPS, "registries"].filter((s) => next.has(s)) });
}

export async function dismissSetup(db: Db, orgId: OrgId, dismissed: boolean, by: string) {
  await saveProgress(db, orgId, dismissed ? { dismissedAt: new Date(), dismissedBy: by } : { dismissedAt: null, dismissedBy: null });
}

export type SetupChoicesInput = { drivers: SetupDriver[]; teamSize: TeamSize; chartSecrets: boolean; authoring: boolean; environmentTemplate?: boolean };

/**
 * Save how the organization delivers (at least one driver) and who uses it. These decide which steps apply and
 * the defaults (single-operator mode offer, the wizard hidden for an organization). With `environmentTemplate`, the
 * dev → staging → prod stages are created now (otherwise environments come from the clusters registered).
 */
export async function saveChoices(db: Db, orgId: OrgId, input: SetupChoicesInput, by: string) {
  const drivers = (["flux", "argocd", "helm", "managed"] as const).filter((d) => input.drivers.includes(d));
  if (!drivers.length) throw new DomainError("INVALID_CHART", "Pick at least one delivery driver", { problems: [{ field: "drivers", message: "Pick at least one" }] });
  await saveProgress(db, orgId, { drivers, teamSize: input.teamSize, chartSecrets: input.chartSecrets, authoring: input.authoring });
  if (input.environmentTemplate) await ensureEnvironments(db, orgId, [...ENVIRONMENT_TEMPLATE], by);
  return { drivers, teamSize: input.teamSize };
}

// ---------------------------------------------------------------------------
// Bootstrap pull request (Flux / Argo CD)

async function gitopsCluster(db: Db, orgId: OrgId, clusterId: string): Promise<{ cluster: typeof clusters.$inferSelect; repo: GitopsRepo; driver: "flux" | "argocd" }> {
  const cluster = await clusterInOrg(db, orgId, clusterId);
  if (cluster.driver !== "flux" && cluster.driver !== "argocd") throw new DomainError("CONFLICT", `${cluster.name} uses the ${cluster.driver} driver: it doesn't deliver through Git, so there's nothing to bootstrap`);
  if (!cluster.gitopsRepoId) throw new DomainError("CONFLICT", `Connect ${cluster.name} to a GitOps repo first`);
  return { cluster, repo: await repoInOrg(db, orgId, cluster.gitopsRepoId), driver: cluster.driver };
}

/** The bootstrap files for a cluster, merged with what its repo's base branch holds. Reads the repo; writes nothing. */
export async function previewBootstrap(db: Db, orgId: OrgId, deps: GitOpsDeps, clusterId: string, input: { namespaces: string[] }): Promise<BootstrapPlan> {
  const { cluster, repo, driver } = await gitopsCluster(db, orgId, clusterId);
  const prefix = repo.pathPrefix;
  const dir = prefix ? `${prefix}/clusters/${cluster.name}` : `clusters/${cluster.name}`;
  let existingIndex: string | null = null;
  let seedEntries: string[] = [];
  if (driver === "flux") {
    existingIndex = (await readBaseFiles(repo, deps, [`${dir}/${FLUX_INDEX_FILE}`])).get(`${dir}/${FLUX_INDEX_FILE}`) ?? null;
    if (existingIndex === null) seedEntries = await earlierEntries(db, repo, deps, dir);
  }
  const [[keys], settings] = await Promise.all([db.select({ n: count() }).from(ageKeys).where(eq(ageKeys.organizationId, orgId)), installSettingsRow(db, orgId, cluster.id)]);
  try {
    return renderBootstrap({
      driver,
      cluster: cluster.name,
      prefix,
      namespaces: input.namespaces,
      sops: keys!.n > 0,
      sopsSecret: settings?.sopsSecret ?? undefined,
      source: settings ? { namespace: settings.fluxSourceNamespace, name: settings.fluxSourceName } : undefined,
      existingIndex,
      seedEntries,
      repo: { url: repo.url, branch: repo.baseBranch },
      argocd: cluster.argocd,
    });
  } catch (err) {
    throw new DomainError("INVALID_CHART", (err as Error).message, { problems: [{ field: "namespaces", message: (err as Error).message }] });
  }
}

/** Open (or update) the bootstrap pull request. Never touches the base branch. */
export async function openBootstrap(db: Db, orgId: OrgId, deps: GitOpsDeps, clusterId: string, input: { namespaces: string[] }, by: string) {
  const { repo } = await gitopsCluster(db, orgId, clusterId);
  const plan = await previewBootstrap(db, orgId, deps, clusterId, input);
  const res = await proposeChange(repo, deps, { branch: plan.branch, files: plan.files.map(({ path, content }) => ({ path, content })), title: plan.title, body: plan.body });
  const p = await progress(db, orgId);
  const prev = p.bootstrap[clusterId];
  const state: BootstrapState = {
    branch: res.branch,
    prUrl: res.prUrl ?? prev?.prUrl ?? null,
    namespaces: input.namespaces,
    openedAt: new Date().toISOString(),
    openedBy: by,
    // Nothing changed against the base: it's already there (merged earlier or committed by hand).
    mergedAt: res.changed ? null : (prev?.mergedAt ?? new Date().toISOString()),
    mergedVia: res.changed ? null : (prev?.mergedVia ?? "repo"),
    readyAt: res.changed ? null : (prev?.readyAt ?? null),
    readyBy: res.changed ? null : (prev?.readyBy ?? null),
  };
  await saveProgress(db, orgId, { bootstrap: { ...p.bootstrap, [clusterId]: state } });
  return { ...state, changed: res.changed, files: plan.files.map((f) => f.path), rootLine: plan.rootLine, applyCommand: plan.applyCommand, readyCommand: plan.readyCommand };
}

/**
 * Has the bootstrap PR been merged? Reads the bootstrap file from the base
 * branch and records it when it's there. A repo that can't be read leaves
 * the state as is (the person can confirm by hand).
 */
export async function refreshBootstrap(db: Db, orgId: OrgId, deps: GitOpsDeps, clusterId: string, visible?: Visible): Promise<BootstrapState | null> {
  if (!sees(visible, clusterId)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const p = await progress(db, orgId);
  const state = p.bootstrap[clusterId];
  if (!state || state.mergedAt) return state ?? null;
  const { cluster, repo } = await gitopsCluster(db, orgId, clusterId);
  const path = `${repo.pathPrefix ? `${repo.pathPrefix}/` : ""}bootstrap/${cluster.name}.yaml`;
  try {
    const onBase = (await readBaseFiles(repo, deps, [path])).get(path);
    if (onBase == null) return state;
  } catch {
    return state;
  }
  const next: BootstrapState = { ...state, mergedAt: new Date().toISOString(), mergedVia: "repo" };
  await saveProgress(db, orgId, { bootstrap: { ...p.bootstrap, [clusterId]: next } });
  return next;
}

/** A person says the PR is merged, or that the Kustomization / Application is Ready. */
export async function confirmBootstrap(db: Db, orgId: OrgId, clusterId: string, what: "merged" | "ready", by: string): Promise<BootstrapState> {
  await clusterInOrg(db, orgId, clusterId);
  const p = await progress(db, orgId);
  const state = p.bootstrap[clusterId];
  if (!state) throw new DomainError("CONFLICT", "Open the bootstrap pull request first");
  const now = new Date().toISOString();
  const next: BootstrapState = what === "merged" ? { ...state, mergedAt: state.mergedAt ?? now, mergedVia: state.mergedVia ?? "manual" } : { ...state, mergedAt: state.mergedAt ?? now, mergedVia: state.mergedVia ?? "manual", readyAt: now, readyBy: by };
  await saveProgress(db, orgId, { bootstrap: { ...p.bootstrap, [clusterId]: next } });
  return next;
}

// ---------------------------------------------------------------------------
// Existing releases (after the agent reports)

/**
 * Releases the agents report that Charthouse doesn't deliver (cluster-page deliveredBy: the GitOps repo's, or
 * installed outside Git), per reporting cluster, with what adopting each takes: whether its controller matches
 * the cluster's driver, whether the chart (and the running version) is in the catalog, and any image automation
 * keep-current detected. Nothing is changed; adopting goes through the existing adoption flow and its approvals.
 */
export async function existingReleases(db: Db, orgId: OrgId, clusterId?: string, visible?: Visible) {
  if (clusterId) await clusterInOrg(db, orgId, clusterId, visible);
  const cs = await db
    .select({ id: clusters.id, name: clusters.name, driver: clusters.driver, lastSeenAt: clusters.lastSeenAt })
    .from(clusters)
    .where(clusterId ? and(inVisibleFleet(orgId, visible), eq(clusters.id, clusterId)) : inVisibleFleet(orgId, visible))
    .orderBy(asc(clusters.createdAt));
  const reporting = cs.filter((c) => c.lastSeenAt);
  const clusterList = cs.map((c) => ({ id: c.id, name: c.name, driver: c.driver, reporting: !!c.lastSeenAt }));
  if (!reporting.length) return { clusters: clusterList, releases: [] };
  const ids = reporting.map((c) => c.id);
  const [rels, targets] = await Promise.all([
    db
      .select({ clusterId: observedReleases.clusterId, namespace: observedReleases.namespace, name: observedReleases.name, chart: observedReleases.chart, version: observedReleases.version, managedBy: observedReleases.managedBy, origin: observedReleases.origin })
      .from(observedReleases)
      .where(inArray(observedReleases.clusterId, ids))
      .orderBy(asc(observedReleases.namespace), asc(observedReleases.name)),
    deliveriesOn(db, orgId, ids),
  ]);
  const byId = new Map(reporting.map((c) => [c.id, c]));
  const undelivered = rels.map((r) => ({ r, by: deliveredBy(r, targets.filter((t) => t.clusterId === r.clusterId) as DeliveryTarget[]) })).filter((x) => x.by.kind !== "charthouse");
  const names = [...new Set(undelivered.map((x) => x.r.chart))];
  const catalog = names.length ? await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), inArray(charts.name, names), eq(charts.archived, false))) : [];
  const versions = catalog.length
    ? await db
        .select({ chartId: chartVersions.chartId, version: chartVersions.version })
        .from(chartVersions)
        .where(and(inArray(chartVersions.chartId, catalog.map((c) => c.id)), ne(chartVersions.status, "draft")))
    : [];
  const automation = await releaseAutomation(db, orgId, ids);
  return {
    clusters: clusterList,
    releases: undelivered.map(({ r, by }) => {
      const cluster = byId.get(r.clusterId)!;
      const chart = catalog.find((c) => c.name === r.chart) ?? null;
      const origin = r.origin as ReleaseOrigin | null;
      return {
        clusterId: r.clusterId,
        cluster: cluster.name,
        driver: cluster.driver,
        namespace: r.namespace,
        name: r.name,
        chart: r.chart,
        version: r.version,
        managedBy: r.managedBy,
        deliveredBy: by.kind as "gitops" | "outside",
        /** The cluster's driver adopts this controller's releases (core/adoption expectedManagedBy). */
        adoptable: expectedManagedBy(cluster.driver) === r.managedBy,
        chartId: chart?.id ?? null,
        versionInCatalog: !!chart && versions.some((v) => v.chartId === chart.id && v.version === r.version),
        importHref: importHref({ chart: r.chart, version: r.version, repo: origin?.chartUrl ?? null }),
        automation: automation.get(`${r.clusterId}|${r.namespace}|${r.name}`) ?? null,
      };
    }),
  };
}
