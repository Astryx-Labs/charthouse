/**
 * Adopting releases against a real database and a local GitOps repo (the
 * fake forge the rollout tests use):
 *
 * - Flux, current Kustomization prunes: step 1 PR adds only the prune guard;
 *   the move waits for the agent to report it live; the move PR keeps the
 *   HelmRelease's text and removes it from its old file in the same change;
 *   done when the agent reports it applied by Charthouse's Kustomization;
 *   the values become the cluster layer; deliveredBy says Charthouse; the
 *   first upgrade then replaces the adopted file with Charthouse's layout.
 * - Flux, prune: false: one PR.
 * - Flux chartRef: the OCIRepository moves too; the first upgrade keeps
 *   chartRef and the carried spec fields; removal deletes both.
 * - Refusals: not imported, reinstall risks, unknown owner, another repo.
 * - A transferred/renamed repo Flux reads through its old URL (fake GitHub
 *   redirect): the same repo, with a note; unresolvable stays refused.
 * - Argo CD: the finalizer refuses; otherwise the Application moves as is.
 * - helm / managed: ownership recorded, nothing sent, done at once.
 * - import hints from what the agents report.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { ReleaseOrigin } from "@charthouse/core/adoption";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";

import { getCluster, ingestReport } from "./clusters";
import { createRepo, setClusterRepo } from "./gitops";
import { clearRepoIdentityCache } from "./repo-identity";
import { advance, approve, createAdoption, createRemoval, createRollout, getRollout, importHints, planAdoption, redeliver } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { fakeGithubGitops } from "./testing/github-gitops";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

setDefaultTimeout(30_000);

const HR = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: web
spec:
  interval: 30m
  chart:
    spec:
      chart: web
      version: 0.1.0
      sourceRef:
        kind: HelmRepository
        name: charts
        namespace: flux-system
  values:
    replicaCount: 3 # three zones
`;
const SOURCE = `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: charts
  namespace: flux-system
spec:
  url: https://charts.example.com
`;
const FILE = `${SOURCE}---\n${HR}`;
const SEED = {
  "README.md": "infra\n",
  "infra/apps/web.yaml": FILE,
  "infra/apps/kustomization.yaml": "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - web.yaml\n",
  // Charthouse's bootstrap for prod is merged: its index exists.
  "clusters/prod/kustomization.yaml": "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: []\n",
};

type Rel = { name: string; namespace: string; chart: string; version: string; managedBy: "flux" | "argocd" | "helm"; origin?: ReleaseOrigin };
const reportReleases = (db: Db, clusterId: string, releases: Rel[]) =>
  ingestReport(db, clusterId, {
    agentVersion: "0.5.0",
    kubeVersion: "v1.33.5",
    releases: releases.map((r) => ({ ...r, appVersion: null, status: "deployed", revision: 1, updatedAt: new Date().toISOString() })),
    crds: [],
  });

const infraOwner = (url: string, prune = true): ReleaseOrigin["owner"] => ({ kind: "Kustomization", name: "infra-apps", namespace: "flux-system", path: "./infra/apps", prune, sourceUrl: url });

async function setup(db: Db, gitRepo: LocalGitRepo, opts: { versions?: number } = {}) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const chart = await authoredChart(db, o.id, "web", Array.from({ length: opts.versions ?? 1 }, (_, i) => ({ values: { replicaCount: i + 1 } })));
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
  const prod = await cluster(db, o.id, { name: "prod", environment: "staging" });
  await setClusterRepo(db, o.id, prod.id, repo.id);
  const rel = (origin: Partial<ReleaseOrigin> = {}): Rel => ({ name: "web", namespace: "web", chart: "web", version: "0.1.0", managedBy: "flux", origin: { chartUrl: "https://charts.example.com", owner: infraOwner(gitRepo.url), pruneDisabled: false, helmRelease: { name: "web", namespace: "web" }, ...origin } });
  await reportReleases(db, prod.id, [rel()]);
  const input = { clusterId: prod.id, namespace: "web", name: "web", managedBy: "flux" as const };
  return { o, alice, chart, repo, prod, rel, input };
}

describe.skipIf(!hasTestDb)("adoption (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo(SEED);
  });
  afterEach(() => gitRepo.cleanup());

  test("Flux, pruning Kustomization: guard first, then the move in one PR; done when Charthouse's Kustomization applies it", async () => {
    const db = await testDb();
    const { o, alice, chart, prod, rel, input } = await setup(db, gitRepo);

    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.method).toBe("pull-request");
    expect(plan.steps).toBe(2);
    expect(plan.source).toEqual({ path: "infra/apps/web.yaml", kind: "HelmRelease", name: "web" });
    expect(plan.identical).toContain("HelmRelease name and namespace: web/web");
    expect(plan.files.map((f) => f.path)).toEqual(["infra/apps/web.yaml"]);
    expect(plan.moveFiles.map((f) => f.path)).toEqual(["clusters/prod/web/helmrelease.yaml", "clusters/prod/web/kustomization.yaml", "clusters/prod/web.flux.yaml", "clusters/prod/kustomization.yaml", "infra/apps/web.yaml"]);
    expect(plan.approvalsRequired).toBe(1);

    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    let r = await getRollout(db, o.id, ref);
    expect(r.kind).toBe("adopt");
    expect(r.status).toBe("planned");
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);

    // Step 1: only the prune guard, where the HelmRelease is.
    const guardBranch = `charthouse/${ref.toLowerCase()}/guard`;
    const guarded = await gitRepo.show(guardBranch, "infra/apps/web.yaml");
    expect(guarded).toContain("kustomize.toolkit.fluxcd.io/prune: disabled");
    expect(await gitRepo.show(guardBranch, "clusters/prod/web.flux.yaml")).toBeNull();
    r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("delivered");
    expect(r.targets[0]!.note).toContain("Step 1 of 2");

    // Merged, but not live yet: re-delivering doesn't propose the move.
    await gitRepo.merge(guardBranch);
    await redeliver(db, o.id, gitRepo.deps, ref, o.owner);
    expect(await gitRepo.rev(`charthouse/${ref.toLowerCase()}/move`)).toBeNull();
    expect((await getRollout(db, o.id, ref)).targets[0]!.note).toContain("doesn't report it live yet");

    // The agent reports the guard: the move.
    await reportReleases(db, prod.id, [rel({ pruneDisabled: true })]);
    expect((await getRollout(db, o.id, ref)).targets[0]!.note).toContain("prune guard is live");
    await redeliver(db, o.id, gitRepo.deps, ref, o.owner);
    const move = `charthouse/${ref.toLowerCase()}/move`;
    expect(await gitRepo.show(move, "clusters/prod/web/helmrelease.yaml")).toBe(HR.trimEnd()); // git show trims
    expect(await gitRepo.show(move, "infra/apps/web.yaml")).toBe(SOURCE.trimEnd());
    expect(parse((await gitRepo.show(move, "clusters/prod/kustomization.yaml"))!).resources).toEqual(["web.flux.yaml"]);
    expect(parse((await gitRepo.show(move, "clusters/prod/web.flux.yaml"))!)).toMatchObject({ kind: "Kustomization", metadata: { name: "web", namespace: "flux-system" }, spec: { path: "./clusters/prod/web", prune: true } });
    // Never the base branch.
    expect(await gitRepo.show("main", "clusters/prod/web.flux.yaml")).toBeNull();
    await gitRepo.merge(move);

    // Still the infra Kustomization: not done.
    await reportReleases(db, prod.id, [rel({ pruneDisabled: true })]);
    expect((await getRollout(db, o.id, ref)).status).toBe("running");
    // Charthouse's Kustomization applies it: adopted.
    await reportReleases(db, prod.id, [rel({ owner: { kind: "Kustomization", name: "web", namespace: "flux-system", path: "./clusters/prod/web", prune: true, sourceUrl: gitRepo.url } })]);
    r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
    expect(r.targets[0]!.status).toBe("healthy");
    const layers = await db.select().from(schema.valuesLayers).where(eq(schema.valuesLayers.chartId, chart.chartId));
    expect(layers.map((l) => [l.scopeKind, l.scopeValue, parse(l.valuesYaml)])).toEqual([["cluster", prod.id, { replicaCount: 3 }]]);
    const detail = await getCluster(db, o.id, prod.id);
    expect(detail.releases[0]!.deliveredBy).toEqual({ kind: "charthouse", rolloutRef: ref });
    expect(detail.releases[0]!.origin?.chartUrl).toBe("https://charts.example.com");
  });

  test("Flux, non-pruning Kustomization: one PR; the first upgrade afterwards replaces the adopted file with Charthouse's layout", async () => {
    const db = await testDb();
    const { o, alice, chart, prod, rel, input } = await setup(db, gitRepo, { versions: 2 });
    await reportReleases(db, prod.id, [rel({ owner: infraOwner(gitRepo.url, false) })]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.steps).toBe(1);
    expect(plan.files.map((f) => f.path)).toContain("clusters/prod/web/helmrelease.yaml");
    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await gitRepo.merge(`charthouse/${ref.toLowerCase()}/move`);
    await reportReleases(db, prod.id, [rel({ owner: { kind: "Kustomization", name: "web", namespace: "flux-system", path: "./clusters/prod/web", prune: true, sourceUrl: gitRepo.url } })]);
    expect((await getRollout(db, o.id, ref)).status).toBe("done");

    // The first upgrade: same HelmRelease name, the overlay now points at the version base, the adopted file goes.
    const reg = fakeOciRegistry();
    await publish(db, o.id, reg, chart.versions[0]!.id, chart.versions[1]!.id);
    const up = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [prod.id], waves: "single" } }, o.owner);
    await approve(db, o.id, up.ref, alice);
    await advance(db, o.id, gitRepo.deps, up.ref, o.owner);
    const wave = `charthouse/${up.ref.toLowerCase()}/wave-1`;
    expect(await gitRepo.show(wave, "clusters/prod/web/helmrelease.yaml")).toBeNull();
    expect(parse((await gitRepo.show(wave, "clusters/prod/web/kustomization.yaml"))!).resources).toContain("../../../apps/web/0.2.0/release");
    expect(parse((await gitRepo.show(wave, "apps/web/0.2.0/release/helmrelease.yaml"))!)).toMatchObject({ metadata: { name: "web", namespace: "web" }, spec: { chart: { spec: { chart: "web" } } } });
    // The adopted values carried over as the cluster layer.
    expect(parse((await gitRepo.show(wave, "clusters/prod/web/values-patch.yaml"))!).spec.values).toMatchObject({ replicaCount: 3 });
  });

  test("refusals: not imported, reinstall risks, unknown owner, another repo, the guard's own Kustomization name", async () => {
    const db = await testDb();
    const { o, prod, rel, input } = await setup(db, gitRepo);
    // Not imported (another chart name).
    await reportReleases(db, prod.id, [{ ...rel(), chart: "nginx" }]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals[0]).toContain("isn't in the catalog");
    // A version that isn't imported.
    await reportReleases(db, prod.id, [{ ...rel(), version: "9.9.9" }]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("9.9.9, the version it runs, isn't imported");
    // No owner reported (older agent).
    await reportReleases(db, prod.id, [rel({ owner: null })]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("doesn't report which Flux Kustomization");
    // Applied from another repository.
    await reportReleases(db, prod.id, [rel({ owner: infraOwner("https://github.com/acme/elsewhere") })]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("within the repo it writes to");
    // The applying Kustomization already has the name Charthouse would use.
    await reportReleases(db, prod.id, [rel({ owner: { ...infraOwner(gitRepo.url)!, name: "web" } })]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("can't share a name");
    // targetNamespace in the file: the first upgrade would reinstall.
    await gitRepo.commitToMain({ "infra/apps/web.yaml": FILE.replace("  interval: 30m\n", "  interval: 30m\n  targetNamespace: other\n") });
    await reportReleases(db, prod.id, [rel()]);
    const p = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(p.refusals.join(" ")).toContain("targetNamespace");
    expect(p.files).toEqual([]);
    await expect(createAdoption(db, o.id, gitRepo.deps, input, o.owner)).rejects.toThrow(/Can't adopt/);
    // Another organization sees nothing.
    const other = await org(db);
    await expect(planAdoption(db, other.id, gitRepo.deps, input)).rejects.toThrow(/not found/i);
  });

  test("Flux reads the repo through a transferred repo's old URL: the forge's redirect makes it the same repo; unresolvable stays refused", async () => {
    const db = await testDb();
    clearRepoIdentityCache();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    await authoredChart(db, o.id, "web");
    const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files: SEED, redirects: ["billing-api/infrastructure"], repos: { "acme/elsewhere": 7 } });
    const repo = await createRepo(db, o.id, { name: "infra", provider: "github", url: gh.url, credentialsRef: "gitops-token" });
    const prod = await cluster(db, o.id, { name: "prod", environment: "staging" });
    await setClusterRepo(db, o.id, prod.id, repo.id);
    const rel = (sourceUrl: string): Rel => ({ name: "web", namespace: "web", chart: "web", version: "0.1.0", managedBy: "flux", origin: { chartUrl: "https://charts.example.com", owner: infraOwner(sourceUrl), pruneDisabled: false, helmRelease: { name: "web", namespace: "web" } } });
    const input = { clusterId: prod.id, namespace: "web", name: "web", managedBy: "flux" as const };

    // The old URL, as Flux's GitRepository still has it: GitHub redirects it to the repo Charthouse writes to.
    await reportReleases(db, prod.id, [rel("https://github.com/billing-api/infrastructure.git")]);
    const plan = await planAdoption(db, o.id, gh.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.source).toEqual({ path: "infra/apps/web.yaml", kind: "HelmRelease", name: "web" });
    expect(plan.files.map((f) => f.path)).toEqual(["infra/apps/web.yaml"]);
    expect(plan.notes).toContain("Flux reads this repo through an old URL (billing-api/infrastructure → acme/infrastructure); GitHub redirects it. Consider updating the GitRepository URL.");
    expect(gh.requests).toContain("https://api.github.com/repositories/4242");

    // Spelled differently but the same URL: no note, no lookup.
    clearRepoIdentityCache();
    await reportReleases(db, prod.id, [rel("ssh://git@github.com/Acme/infrastructure.git")]);
    const lookups = gh.requests.length;
    const same = await planAdoption(db, o.id, gh.deps, input);
    expect(same.refusals).toEqual([]);
    expect(same.notes.join(" ")).not.toContain("old URL");
    expect(gh.requests.slice(lookups).some((u) => /\/repos\/[^/]+\/[^/]+$/.test(u) || u.includes("/repositories/"))).toBe(false);

    // A genuinely different repository: refused as before, with the forge's names.
    await reportReleases(db, prod.id, [rel("https://github.com/acme/elsewhere")]);
    const other = await planAdoption(db, o.id, gh.deps, input);
    expect(other.refusals.join(" ")).toContain("acme/elsewhere and acme/infrastructure on the forge");
    expect(other.refusals.join(" ")).toContain("within the repo it writes to");

    // The forge can't say (no access to the old name, or the network): still refused, saying what to do.
    gh.redirects.clear();
    clearRepoIdentityCache();
    await reportReleases(db, prod.id, [rel("https://github.com/billing-api/infrastructure.git")]);
    const unknown = await planAdoption(db, o.id, gh.deps, input);
    const why = unknown.refusals.join(" ");
    expect(why).toContain("couldn't ask GitHub whether they're the same repository");
    expect(why).toContain("update the Flux GitRepository's URL to https://github.com/acme/infrastructure");
    expect(unknown.files).toEqual([]);
    await expect(createAdoption(db, o.id, gh.deps, input, o.owner)).rejects.toThrow(/Can't adopt/);
  });

  test("Flux chartRef: the OCIRepository moves with it; the first upgrade keeps chartRef (same chart name) and the carried spec; removal deletes both", async () => {
    const db = await testDb();
    const CHARTREF_HR = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: web
spec:
  interval: 10m
  releaseName: web
  chartRef:
    kind: OCIRepository
    name: web
  timeout: 10m
  maxHistory: 5
  install:
    crds: CreateReplace
    remediation:
      retries: 0
  upgrade:
    serverSideApply: enabled
  driftDetection:
    mode: disabled
  values:
    replicaCount: 3
`;
    const OCI = `apiVersion: source.toolkit.fluxcd.io/v1
kind: OCIRepository
metadata:
  name: web
  namespace: web
spec:
  interval: 10m
  url: oci://ghcr.io/acme/charts/web
  ref:
    semver: "0.1.0"
  secretRef:
    name: ghcr-credentials
`;
    await gitRepo.commitToMain({
      "infra/apps/web.yaml": CHARTREF_HR,
      "infra/apps/ocirepository.yaml": OCI,
      "infra/apps/sa.yaml": "apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: web\n  namespace: web\n",
      "infra/apps/kustomization.yaml": "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - sa.yaml\n  - ocirepository.yaml\n  - web.yaml\n",
    });
    const { o, alice, chart, prod, rel, input } = await setup(db, gitRepo, { versions: 2 });
    const notPruning = rel({ chartUrl: "oci://ghcr.io/acme/charts/web", owner: infraOwner(gitRepo.url, false) });
    await reportReleases(db, prod.id, [notPruning]);

    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.steps).toBe(1);
    expect(plan.notes.join(" ")).toContain("Carried into Charthouse's HelmRelease on every upgrade, as they are: spec.interval, spec.timeout, spec.install, spec.upgrade, spec.driftDetection, spec.maxHistory, spec.releaseName.");
    expect(plan.notes.join(" ")).toContain("from the OCIRepository web/web, which moves with the HelmRelease");
    expect(plan.notes.join(" ")).not.toContain("so its first upgrade drops them");
    expect(plan.files.map((f) => [f.path, f.after === null ? "deleted" : "written"])).toEqual([
      ["clusters/prod/web/ocirepository.yaml", "written"],
      ["clusters/prod/web/helmrelease.yaml", "written"],
      ["clusters/prod/web/kustomization.yaml", "written"],
      ["clusters/prod/web.flux.yaml", "written"],
      ["clusters/prod/kustomization.yaml", "written"],
      ["infra/apps/web.yaml", "deleted"],
      ["infra/apps/ocirepository.yaml", "deleted"],
      ["infra/apps/kustomization.yaml", "written"],
    ]);

    // Adopt: one PR moving both, verbatim.
    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const move = `charthouse/${ref.toLowerCase()}/move`;
    expect(await gitRepo.show(move, "clusters/prod/web/ocirepository.yaml")).toBe(OCI.trimEnd());
    expect(await gitRepo.show(move, "clusters/prod/web/helmrelease.yaml")).toBe(CHARTREF_HR.trimEnd());
    expect(parse((await gitRepo.show(move, "infra/apps/kustomization.yaml"))!).resources).toEqual(["sa.yaml"]);
    await gitRepo.merge(move);
    const charthouseOwned = rel({ chartUrl: "oci://ghcr.io/acme/charts/web", owner: { kind: "Kustomization", name: "web", namespace: "flux-system", path: "./clusters/prod/web", prune: true, sourceUrl: gitRepo.url } });
    await reportReleases(db, prod.id, [charthouseOwned]);
    expect((await getRollout(db, o.id, ref)).status).toBe("done");
    const [settings] = await db.select().from(schema.fluxReleaseSettings).where(eq(schema.fluxReleaseSettings.clusterId, prod.id));
    expect(settings).toMatchObject({ organizationId: o.id, chartForm: "chartRef", releaseNamespace: "web", releaseName: "web", ociRepository: { name: "web", namespace: "web", refKind: "semver" }, source: `adoption ${ref}` });
    expect(settings!.carriedSpec).toEqual({ interval: "10m", timeout: "10m", maxHistory: 5, releaseName: "web", install: { remediation: { retries: 0 } }, upgrade: { serverSideApply: "enabled" }, driftDetection: { mode: "disabled" } });

    // The first upgrade: the OCIRepository's ref moves to 0.2.0; the HelmRelease keeps chartRef and its own settings.
    const up = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [prod.id], waves: "single" } }, o.owner);
    await approve(db, o.id, up.ref, alice);
    await advance(db, o.id, gitRepo.deps, up.ref, o.owner);
    const wave = `charthouse/${up.ref.toLowerCase()}/wave-1`;
    const oci = parse((await gitRepo.show(wave, "clusters/prod/web/ocirepository.yaml"))!);
    expect(oci).toEqual({ apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository", metadata: { name: "web", namespace: "web" }, spec: { interval: "10m", url: "oci://ghcr.io/acme/charts/web", secretRef: { name: "ghcr-credentials" }, ref: { semver: "0.2.0" } } });
    const hr = parse((await gitRepo.show(wave, "clusters/prod/web/helmrelease.yaml"))!);
    expect(hr.metadata).toEqual({ name: "web", namespace: "web" });
    expect(hr.spec.chart).toBeUndefined();
    expect(hr.spec.chartRef).toEqual({ kind: "OCIRepository", name: "web" });
    expect(hr.spec).toMatchObject({ interval: "10m", timeout: "10m", maxHistory: 5, releaseName: "web", driftDetection: { mode: "disabled" }, install: { crds: "Skip", remediation: { retries: 0 } }, upgrade: { crds: "Skip", serverSideApply: "enabled" } });
    expect(parse((await gitRepo.show(wave, "clusters/prod/web/kustomization.yaml"))!).resources).toEqual(["ocirepository.yaml", "helmrelease.yaml"]);
    expect(parse((await gitRepo.show(wave, "clusters/prod/web/values-patch.yaml"))!).spec.values).toMatchObject({ replicaCount: 3 });
    expect(await gitRepo.show(wave, "apps/web/0.2.0/release/helmrelease.yaml")).toBeNull();
    await gitRepo.merge(wave);
    await reportReleases(db, prod.id, [{ ...charthouseOwned, version: "0.2.0" }]);

    // Removal: the overlay goes, the OCIRepository with it; the settings go once the release is gone.
    const { ref: rm } = await createRemoval(db, o.id, { chartId: chart.chartId, slice: { clusterIds: [prod.id], waves: "single" }, supersede: true }, o.owner);
    await approve(db, o.id, rm, alice);
    await advance(db, o.id, gitRepo.deps, rm, o.owner);
    const rmBranch = `charthouse/${rm.toLowerCase()}/wave-1`;
    expect(await gitRepo.show(rmBranch, "clusters/prod/web/ocirepository.yaml")).toBeNull();
    expect(await gitRepo.show(rmBranch, "clusters/prod/web/helmrelease.yaml")).toBeNull();
    expect(await gitRepo.show(rmBranch, "clusters/prod/web.flux.yaml")).toBeNull();
    expect(parse((await gitRepo.show(rmBranch, "clusters/prod/kustomization.yaml"))!).resources ?? []).not.toContain("web.flux.yaml");
    await gitRepo.merge(rmBranch);
    await reportReleases(db, prod.id, []);
    expect((await getRollout(db, o.id, rm)).status).toBe("done");
    expect(await db.select().from(schema.fluxReleaseSettings).where(eq(schema.fluxReleaseSettings.clusterId, prod.id))).toEqual([]);
  });

  test("Argo CD: the resources finalizer refuses; otherwise the Application moves as it is", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    await authoredChart(db, o.id, "web");
    const APP = "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\n  namespace: argocd\nspec:\n  project: default\n  source:\n    chart: web\n    repoURL: https://charts.example.com\n    targetRevision: 0.1.0\n    helm:\n      valuesObject:\n        replicaCount: 2\n  destination:\n    namespace: web\n";
    await gitRepo.commitToMain({ "argo/apps/web.yaml": APP, "bootstrap/stg.yaml": "kind: Application\n" });
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, pathPrefix: "" });
    const stg = await cluster(db, o.id, { name: "stg", environment: "staging", driver: "argocd" });
    await setClusterRepo(db, o.id, stg.id, repo.id);
    const rel = (origin: Partial<ReleaseOrigin>): Rel => ({ name: "web", namespace: "argocd", chart: "web", version: "0.1.0", managedBy: "argocd", origin: { chartUrl: "https://charts.example.com", owner: { kind: "Application", name: "root", namespace: "argocd", path: null, prune: null, sourceUrl: null }, deletesResources: false, helmRelease: { name: "web", namespace: "web" }, ...origin } });
    const input = { clusterId: stg.id, namespace: "argocd", name: "web", managedBy: "argocd" as const };
    // No path prefix to search: refused (Argo CD doesn't say where the Application is defined).
    await reportReleases(db, stg.id, [rel({})]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("can't tell where the Application is defined");
  });

  test("Argo CD with a repo prefix: refuses the finalizer, then one PR that moves the Application", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const alice = o.members[0]!;
    await authoredChart(db, o.id, "web");
    const APP = "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\n  namespace: argocd\nspec:\n  project: default\n  source:\n    chart: web\n    repoURL: https://charts.example.com\n    targetRevision: 0.1.0\n  destination:\n    namespace: web\n";
    await gitRepo.commitToMain({ "gitops/apps/web.yaml": APP, "gitops/bootstrap/stg.yaml": "kind: Application\n" });
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, pathPrefix: "gitops" });
    const stg = await cluster(db, o.id, { name: "stg", environment: "staging", driver: "argocd" });
    await setClusterRepo(db, o.id, stg.id, repo.id);
    const rel = (origin: Partial<ReleaseOrigin>): Rel => ({ name: "web", namespace: "argocd", chart: "web", version: "0.1.0", managedBy: "argocd", origin: { chartUrl: "https://charts.example.com", owner: { kind: "Application", name: "root", namespace: "argocd", path: null, prune: null, sourceUrl: null }, deletesResources: false, helmRelease: { name: "web", namespace: "web" }, ...origin } });
    const input = { clusterId: stg.id, namespace: "argocd", name: "web", managedBy: "argocd" as const };
    await reportReleases(db, stg.id, [rel({ deletesResources: true })]);
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals.join(" ")).toContain("resources-finalizer");
    await reportReleases(db, stg.id, [rel({})]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.files.map((f) => [f.path, f.after === null ? "deleted" : "written"])).toEqual([
      ["gitops/clusters/stg/web.application.yaml", "written"],
      ["gitops/apps/web.yaml", "deleted"],
    ]);
    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const move = `charthouse/${ref.toLowerCase()}/move`;
    expect(await gitRepo.show(move, "gitops/clusters/stg/web.application.yaml")).toBe(APP.trimEnd());
    expect(await gitRepo.show(move, "gitops/apps/web.yaml")).toBeNull();
    await reportReleases(db, stg.id, [rel({ owner: { kind: "Application", name: "charthouse-stg", namespace: "argocd", path: null, prune: null, sourceUrl: null } })]);
    expect((await getRollout(db, o.id, ref)).status).toBe("done");
  });

  test("helm / managed: ownership recorded, nothing sent, done at delivery; still needs an approval", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const alice = o.members[0]!;
    await authoredChart(db, o.id, "web");
    const edge = await cluster(db, o.id, { name: "edge", environment: "staging", driver: "managed" });
    await reportReleases(db, edge.id, [{ name: "web", namespace: "web", chart: "web", version: "0.1.0", managedBy: "helm" }]);
    const input = { clusterId: edge.id, namespace: "web", name: "web", managedBy: "helm" as const };
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.method).toBe("record");
    expect(plan.files).toEqual([]);
    expect(plan.notes.join(" ")).toContain("helm get values");
    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/planned/);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
    expect(r.targets[0]!.note).toContain("Nothing was sent to the cluster");
    expect((await getCluster(db, o.id, edge.id)).releases[0]!.deliveredBy).toEqual({ kind: "charthouse", rolloutRef: ref });
    // Adopted already: nothing to adopt.
    expect((await planAdoption(db, o.id, gitRepo.deps, input)).refusals[0]).toContain("already delivers");
  });

  test("import hints: versions and source URLs the agents report, and what's imported", async () => {
    const db = await testDb();
    const { o, prod, rel } = await setup(db, gitRepo);
    await reportReleases(db, prod.id, [rel(), { name: "cilium", namespace: "kube-system", chart: "cilium", version: "1.16.5", managedBy: "flux", origin: { chartUrl: "https://helm.cilium.io", owner: null } }]);
    const hints = await importHints(db, o.id, ["cilium", "web", "nothing"]);
    expect(hints).toEqual([
      { chart: "cilium", chartId: null, versions: ["1.16.5"], imported: [], chartUrls: ["https://helm.cilium.io"], releases: 1 },
      { chart: "web", chartId: expect.any(String), versions: ["0.1.0"], imported: ["0.1.0"], chartUrls: ["https://charts.example.com"], releases: 1 },
      { chart: "nothing", chartId: null, versions: [], imported: [], chartUrls: [], releases: 0 },
    ]);
    const other = await org(db);
    expect((await importHints(db, other.id, ["cilium"]))[0]!.releases).toBe(0);
  });
});

/**
 * Flux image automation after the move: the HelmRelease carries $imagepolicy markers; the ImageUpdateAutomation
 * that writes them covers ./infra/apps, and the move puts it under ./clusters/prod/web.
 */
describe.skipIf(!hasTestDb)("adoption: Flux image automation still reaches the moved HelmRelease", () => {
  const MARKED = FILE.replace("    replicaCount: 3 # three zones\n", '    replicaCount: 3 # three zones\n    image:\n      tag: v1.0.0 # {"$imagepolicy": "flux-system:web:tag"}\n');
  const AUTOMATION = (path: string) => `# Image automation for the apps
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImagePolicy
metadata:
  name: web
  namespace: flux-system
spec:
  imageRepositoryRef:
    name: web
---
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImageUpdateAutomation
metadata:
  name: apps
  namespace: flux-system
spec:
  sourceRef:
    kind: GitRepository
    name: flux-system
  update:
    path: ${path} # where the markers are
    strategy: Setters
`;
  type Automation = { namespace: string; name: string; path: string | null; source?: { kind: string; namespace: string; name: string; url: string | null } | null; checkoutBranch?: string | null; pushBranch?: string | null };
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo({ ...SEED, "infra/apps/web.yaml": MARKED, "infra/image-automation.yaml": AUTOMATION("./infra/apps") });
  });
  afterEach(() => gitRepo.cleanup());

  /** One PR (the Kustomization doesn't prune); the agent reports these automations (null: it can't read them). */
  async function marked(db: Db, automations: Automation[] | null) {
    const s = await setup(db, gitRepo);
    const report = () => {
      const r = s.rel({ owner: infraOwner(gitRepo.url, false) });
      return ingestReport(db, s.prod.id, {
        agentVersion: "0.5.0",
        kubeVersion: "v1.33.5",
        releases: [{ ...r, appVersion: null, status: "deployed", revision: 1, updatedAt: new Date().toISOString() }],
        crds: [],
        ...(automations ? { imageAutomation: { policies: [{ namespace: "flux-system", name: "web", image: "ghcr.io/acme/web:v1.0.0" }], automations } } : {}),
      });
    };
    await report();
    return s;
  }
  const apps = (path: string | null, extra: Partial<Automation> = {}): Automation => ({ namespace: "flux-system", name: "apps", path, source: { kind: "GitRepository", namespace: "flux-system", name: "flux-system", url: gitRepo.url }, checkoutBranch: "main", pushBranch: "main", ...extra });

  test("not covered: a warning; by default the move PR points the automation's update.path at the new folder", async () => {
    const db = await testDb();
    const { o, alice, input } = await marked(db, [apps("./infra/apps")]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.imageAutomation).toMatchObject({
      automation: "flux-system/apps",
      updatePath: { available: true, file: "infra/image-automation.yaml", from: "./infra/apps", to: "./clusters/prod/web", how: "repoint" },
      handOver: { policies: ["flux-system/web"] },
      choice: "update-path",
    });
    expect(plan.imageAutomation!.warning).toStartWith("Flux image automation flux-system/apps updates ./infra/apps; the moved HelmRelease would be outside it (clusters/prod/web/helmrelease.yaml)");
    const edit = plan.files.find((f) => f.path === "infra/image-automation.yaml")!;
    expect(edit.after).toBe(AUTOMATION("./clusters/prod/web"));
    // The markers move with the HelmRelease.
    expect(plan.files.find((f) => f.path === "clusters/prod/web/helmrelease.yaml")!.after).toContain('{"$imagepolicy": "flux-system:web:tag"}');

    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const move = `charthouse/${ref.toLowerCase()}/move`;
    expect(await gitRepo.show(move, "infra/image-automation.yaml")).toBe(AUTOMATION("./clusters/prod/web").trimEnd());
    expect(await gitRepo.show(move, "clusters/prod/web/helmrelease.yaml")).toContain("$imagepolicy");
    expect(await gitRepo.show("main", "infra/image-automation.yaml")).toBe(AUTOMATION("./infra/apps").trimEnd());
  });

  test("other markers stay under the old path: widened (here to the repository root, with a note)", async () => {
    const db = await testDb();
    await gitRepo.commitToMain({ "infra/apps/worker.yaml": 'image: ghcr.io/acme/worker:v1 # {"$imagepolicy": "flux-system:worker"}\n' });
    const { o, input } = await marked(db, [apps("./infra/apps")]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.imageAutomation?.updatePath).toMatchObject({ available: true, to: "./", how: "root" });
    const edit = plan.files.find((f) => f.path === "infra/image-automation.yaml")!;
    expect(edit.after).toContain("    path: ./ # where the markers are\n");
    expect(edit.note).toContain("repository root");
  });

  test("hand-over chosen: no change to the automation; the markers go in Charthouse's files and the images are handed over with the move", async () => {
    const db = await testDb();
    const { o, alice, prod, input } = await marked(db, [apps("./infra/apps")]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, { ...input, images: "hand-over" });
    expect(plan.imageAutomation?.choice).toBe("hand-over");
    expect(plan.files.some((f) => f.path === "infra/image-automation.yaml")).toBe(false);
    expect(plan.files.find((f) => f.path === "clusters/prod/web/helmrelease.yaml")!.after).not.toContain("$imagepolicy");

    const { ref } = await createAdoption(db, o.id, gitRepo.deps, { ...input, images: "hand-over" }, o.owner);
    // Nothing handed over before approval and delivery.
    expect(await db.select().from(schema.releaseImageOwnership)).toEqual([]);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const move = `charthouse/${ref.toLowerCase()}/move`;
    expect(await gitRepo.show(move, "clusters/prod/web/helmrelease.yaml")).not.toContain("$imagepolicy");
    expect(await gitRepo.show(move, "infra/image-automation.yaml")).toBe(AUTOMATION("./infra/apps").trimEnd());
    const [own] = await db.select().from(schema.releaseImageOwnership).where(eq(schema.releaseImageOwnership.clusterId, prod.id));
    expect(own).toMatchObject({ owner: "charthouse", automation: "flux", releaseNamespace: "web", releaseName: "web" });
  });

  test("the automation's file can't be found: only hand-over is offered, and it's the plan's choice", async () => {
    const db = await testDb();
    await gitRepo.commitToMain({ "infra/image-automation.yaml": "# moved elsewhere\n" });
    const { o, input } = await marked(db, [apps("./infra/apps")]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, { ...input, images: "update-path" });
    expect(plan.imageAutomation?.updatePath).toMatchObject({ available: false });
    expect(plan.imageAutomation?.choice).toBe("hand-over");
  });

  test("covered (update.path ./): no warning; an automation pushing to another branch is noted", async () => {
    const db = await testDb();
    const { o, input } = await marked(db, [apps("./", { pushBranch: "image-updates" })]);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.imageAutomation).toBeNull();
    expect(plan.files.some((f) => f.path === "infra/image-automation.yaml")).toBe(false);
    expect(plan.notes).toContain("Flux image automation flux-system/apps pushes its tag updates to image-updates, not main: they reach the cluster only when image-updates is merged into main.");
  });

  test("no ImageUpdateAutomations reported: an explicit note, not silence", async () => {
    const db = await testDb();
    const { o, input } = await marked(db, null);
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.imageAutomation).toBeNull();
    expect(plan.notes.some((n) => n.startsWith("Couldn't check Flux image automation: the agent can't read ImageUpdateAutomations"))).toBe(true);
  });

  test("a plan saved while the automation covered it holds at delivery once it no longer does", async () => {
    const db = await testDb();
    const { o, alice, input } = await marked(db, [apps("./")]);
    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    // The automation narrows after the plan was saved (so the plan has no choice).
    await db
      .update(schema.clusters)
      .set({ imageAutomation: { policies: [], automations: [apps("./infra/apps")] } })
      .where(eq(schema.clusters.id, input.clusterId));
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("held");
    expect(r.targets[0]!.note).toContain("Flux image automation flux-system/apps updates ./infra/apps");
    expect(await gitRepo.rev(`charthouse/${ref.toLowerCase()}/move`)).toBeNull();
  });
});
