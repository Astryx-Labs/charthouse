/**
 * The setup wizard against a real database: step states computed from real
 * data (and scoped to the organization), skips and dismissal, the bootstrap
 * pull request through the local GitOps writer, and the GitHub App ID saved
 * per organization with the key file re-read when it changes.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { parse } from "yaml";

import { createCluster } from "./clusters";
import { appIdFor, githubAppKeyFile, githubAppResolver, githubAppStatus, saveAppId } from "./github-app";
import { createRepo, resolveGithubApp, setClusterRepo, type GitOpsDeps } from "./gitops";
import { ensureEnvironments, loadPipeline } from "./policies";
import { confirmBootstrap, dismissSetup, openBootstrap, previewBootstrap, refreshBootstrap, saveChoices, setupNeedsAttention, setupStatus, skipStep } from "./setup";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { cluster, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";

// Real git clones: slower than bun's 5 s default on CI runners.
setDefaultTimeout(30_000);

const state = async (db: Db, orgId: string, deps: GitOpsDeps) => Object.fromEntries((await setupStatus(db, orgId, deps)).steps.map((s) => [s.id, s.state]));

describe.skipIf(!hasTestDb)("setup status (database)", () => {
  let db: Db;
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("computed from real data, step by step, per organization (Flux)", async () => {
    const o = await org(db);
    const other = await org(db);
    const deps = gitRepo.deps;
    // Nothing chosen yet: every driver step is undecided (shown), secrets and publishing not needed.
    expect(await state(db, o.id, deps)).toEqual({ owner: "done", delivery: "todo", git: "todo", repo: "todo", signing: "todo", cluster: "todo", agent: "todo", existing: "todo", secrets: "not_needed", publishing: "not_needed" });
    expect((await setupStatus(db, o.id, deps)).current).toBe("delivery");

    await saveChoices(db, o.id, { drivers: ["flux"], teamSize: "solo", chartSecrets: false, authoring: false }, "Owner");
    expect(await state(db, o.id, deps)).toMatchObject({ delivery: "done", git: "todo", signing: "not_needed" });
    expect((await setupStatus(db, o.id, deps)).current).toBe("git");

    // Another organization's progress never counts here.
    const theirs = await createRepo(db, other.id, { name: "infra", provider: "local", url: gitRepo.url });
    const theirCluster = await cluster(db, other.id, { name: "elsewhere" });
    await setClusterRepo(db, other.id, theirCluster.id, theirs.id);
    expect(await state(db, o.id, deps)).toMatchObject({ git: "todo", repo: "todo", cluster: "todo", agent: "todo" });

    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, pathPrefix: "charthouse" });
    expect(await state(db, o.id, deps)).toMatchObject({ git: "done", repo: "done", cluster: "todo" });

    const c = await createCluster(db, o.id, { name: "k8s-prod", environment: "prod", driver: "flux" });
    expect(await state(db, o.id, deps)).toMatchObject({ cluster: "todo" });
    await setClusterRepo(db, o.id, c.id, repo.id);
    expect(await state(db, o.id, deps)).toMatchObject({ cluster: "done", agent: "todo" });

    await cluster(db, o.id, { name: "reporting" }, [{ chart: "podinfo", version: "6.0.0", owner: "repo" }]);
    const s = await setupStatus(db, o.id, deps);
    expect(Object.fromEntries(s.steps.map((x) => [x.id, x.state]))).toMatchObject({ agent: "done", existing: "todo" });
    expect(s.clusters.find((x) => x.name === "reporting")).toMatchObject({ releases: 1, undelivered: 1, kubeVersion: expect.any(String) });
    // Existing releases are optional and registries aren't needed (no authored charts): complete.
    expect(s.complete).toBe(true);
    expect(s.steps.find((x) => x.id === "publishing")).toMatchObject({ state: "not_needed", notNeeded: "Only for authored charts" });
    expect(await setupNeedsAttention(db, o.id, deps)).toBe(false);
    // A fresh organization still needs setup.
    expect(await setupNeedsAttention(db, (await org(db)).id, deps)).toBe(true);
  });

  test("Helm only: complete without Git, a repo or a registry; the signing key is the API's", async () => {
    const o = await org(db);
    const deps = gitRepo.deps;
    await saveChoices(db, o.id, { drivers: ["helm"], teamSize: "solo", chartSecrets: false, authoring: false }, "Owner");
    await cluster(db, o.id, { name: "edge", driver: "helm" }, [{ chart: "podinfo", version: "6.0.0" }]);
    const without = await setupStatus(db, o.id, deps);
    expect(Object.fromEntries(without.steps.map((x) => [x.id, x.state]))).toMatchObject({ git: "not_needed", repo: "not_needed", signing: "todo", cluster: "done", agent: "done" });
    expect(without.complete).toBe(false);
    expect(without.defaults.offerSingleOperator).toBe(true);
    const signed = await setupStatus(db, o.id, deps, { signingEnabled: true });
    expect(signed.complete).toBe(true);
    expect(signed.steps.find((x) => x.id === "git")!.notNeeded).toBe("Only for Flux or Argo CD");
  });

  test("chart secrets and publishing apply only when chosen; an organization hides the wizard", async () => {
    const o = await org(db);
    const deps = gitRepo.deps;
    await saveChoices(db, o.id, { drivers: ["managed"], teamSize: "organization", chartSecrets: true, authoring: true }, "Owner");
    await cluster(db, o.id, { name: "edge", driver: "managed" }, []);
    const s = await setupStatus(db, o.id, deps, { signingEnabled: true });
    expect(Object.fromEntries(s.steps.map((x) => [x.id, x.state]))).toMatchObject({ secrets: "todo", publishing: "todo" });
    expect(s.complete).toBe(false);
    expect(s.defaults).toEqual({ offerSingleOperator: false, wizardHidden: true });
    // Incomplete, but an organization gets Settings › Setup health checks, not the wizard after sign-in.
    expect(await setupNeedsAttention(db, o.id, deps, { signingEnabled: true })).toBe(false);
    await db.insert(schema.ociRegistries).values({ organizationId: o.id, name: "ghcr", url: "oci://ghcr.io/acme/charts" });
    await db.insert(schema.ageKeys).values({ organizationId: o.id, scopeKind: "environment", scopeValue: "prod", name: "prod", recipient: "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p", createdBy: "Owner" });
    expect((await setupStatus(db, o.id, deps, { signingEnabled: true })).complete).toBe(true);
    await expect(saveChoices(db, o.id, { drivers: [], teamSize: "solo", chartSecrets: false, authoring: false }, "Owner")).rejects.toThrow(/at least one/);
  });

  test("an organization that finished the earlier wizard stays complete (no choices saved)", async () => {
    const o = await org(db);
    const deps = gitRepo.deps;
    // The earlier wizard: git, repo, cluster, agent done; registries skipped. A helm cluster too, and no signing key.
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const c = await cluster(db, o.id, { name: "k8s-prod", driver: "flux" }, [{ chart: "podinfo", version: "6.0.0" }]);
    await setClusterRepo(db, o.id, c.id, repo.id);
    await cluster(db, o.id, { name: "edge", driver: "helm" }, []);
    await skipStep(db, o.id, "registries" as never, true);
    const s = await setupStatus(db, o.id, deps);
    expect(s.choices).toMatchObject({ drivers: ["flux", "helm"], chosen: false });
    expect(s.steps.find((x) => x.id === "signing")!.state).toBe("todo");
    expect(s.complete).toBe(true);
    expect(await setupNeedsAttention(db, o.id, deps)).toBe(false);
  });

  test("environments: none seeded without clusters; the template is an opt-in; a new cluster's environment is placed in order", async () => {
    const o = await org(db);
    expect(await loadPipeline(db, o.id)).toEqual([]);
    await saveChoices(db, o.id, { drivers: ["flux"], teamSize: "team", chartSecrets: false, authoring: false, environmentTemplate: true }, "Owner");
    expect((await loadPipeline(db, o.id)).map((s) => s.name)).toEqual(["dev", "staging", "prod"]);

    const p = await org(db);
    await createCluster(db, p.id, { name: "a", environment: "prod", driver: "flux" });
    expect((await loadPipeline(db, p.id)).map((s) => s.name)).toEqual(["prod"]);
    expect(await ensureEnvironments(db, p.id, ["staging", "prod"], "Owner")).toEqual(["staging"]);
    const stages = await loadPipeline(db, p.id);
    expect(stages.map((s) => s.name)).toEqual(["staging", "prod"]);
    // The new first stage has no promotion rule; prod keeps its own.
    expect(stages[0]!.promotion).toBeNull();
  });

  test("skips and dismissal are per organization", async () => {
    const o = await org(db);
    const deps = gitRepo.deps;
    await saveChoices(db, o.id, { drivers: ["flux"], teamSize: "team", chartSecrets: false, authoring: false }, "Owner");
    for (const step of ["git", "repo", "cluster", "agent"] as const) await skipStep(db, o.id, step, true);
    const s = await setupStatus(db, o.id, deps);
    expect(s.steps.filter((x) => x.state === "skipped").map((x) => x.id)).toEqual(["git", "repo", "cluster", "agent"]);
    expect(s.complete).toBe(true);
    await skipStep(db, o.id, "git", false);
    expect(await setupNeedsAttention(db, o.id, deps)).toBe(true);
    await dismissSetup(db, o.id, true, "Owner");
    expect(await setupNeedsAttention(db, o.id, deps)).toBe(false);
    await expect(skipStep(db, o.id, "owner", true)).rejects.toThrow(/can't be skipped/);
    await expect(skipStep(db, o.id, "delivery", true)).rejects.toThrow(/Choose how you deliver/);
  });
});

describe.skipIf(!hasTestDb)("bootstrap pull request (database + local GitOps repo)", () => {
  let db: Db;
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  async function fluxCluster(opts: { pathPrefix?: string; driver?: "flux" | "argocd" | "helm" } = {}) {
    const o = await org(db);
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, pathPrefix: opts.pathPrefix ?? "charthouse" });
    const c = await createCluster(db, o.id, { name: "k8s-prod", environment: "prod", driver: opts.driver ?? "flux" });
    if (opts.driver !== "helm") await setClusterRepo(db, o.id, c.id, repo.id);
    return { o, clusterId: c.id };
  }

  test("Flux: one branch with the index, the Kustomization and namespaces; base untouched; merged detected from the repo", async () => {
    const { o, clusterId } = await fluxCluster();
    const out = await openBootstrap(db, o.id, gitRepo.deps, clusterId, { namespaces: ["charthouse-test"] }, "Owner");
    expect(out).toMatchObject({ branch: "charthouse/bootstrap-k8s-prod", changed: true, mergedAt: null });
    expect(await gitRepo.files("main")).toEqual(["README.md"]);

    const files = await gitRepo.files(out.branch);
    expect(files).toEqual(expect.arrayContaining(["charthouse/clusters/k8s-prod/kustomization.yaml", "charthouse/bootstrap/k8s-prod.yaml", "charthouse/namespaces/charthouse-test.yaml"]));
    const index = parse((await gitRepo.show(out.branch, "charthouse/clusters/k8s-prod/kustomization.yaml"))!);
    expect(index).toEqual({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: ["../../namespaces/charthouse-test.yaml"] });
    const ks = parse((await gitRepo.show(out.branch, "charthouse/bootstrap/k8s-prod.yaml"))!);
    expect(ks).toMatchObject({ kind: "Kustomization", metadata: { name: "charthouse-k8s-prod", namespace: "flux-system" }, spec: { path: "./charthouse/clusters/k8s-prod", prune: true, sourceRef: { kind: "GitRepository", name: "flux-system" } } });
    expect(ks.spec.decryption).toBeUndefined();

    // Not merged yet.
    expect((await refreshBootstrap(db, o.id, gitRepo.deps, clusterId))!.mergedAt).toBeNull();
    await gitRepo.merge(out.branch);
    const merged = (await refreshBootstrap(db, o.id, gitRepo.deps, clusterId))!;
    expect([merged.mergedVia, typeof merged.mergedAt]).toEqual(["repo", "string"]);
    const ready = await confirmBootstrap(db, o.id, clusterId, "ready", "Owner");
    expect(ready.readyBy).toBe("Owner");
    const status = await setupStatus(db, o.id, gitRepo.deps);
    expect(status.clusters[0]!.bootstrap).toMatchObject({ mergedVia: "repo", readyBy: "Owner" });
  });

  test("Flux: an existing index is merged, not replaced; SOPS decryption with age keys", async () => {
    await gitRepo.commitToMain({ "charthouse/clusters/k8s-prod/kustomization.yaml": "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - podinfo.flux.yaml\n" });
    const { o, clusterId } = await fluxCluster();
    await db.insert(schema.ageKeys).values({ organizationId: o.id, scopeKind: "environment", scopeValue: "prod", name: "prod", recipient: "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p", createdBy: "Owner" });
    const plan = await previewBootstrap(db, o.id, gitRepo.deps, clusterId, { namespaces: [] });
    const index = parse(plan.files.find((f) => f.path.endsWith("kustomization.yaml"))!.content);
    expect(index.resources).toEqual(["podinfo.flux.yaml"]);
    expect(parse(plan.files.find((f) => f.path.endsWith("bootstrap/k8s-prod.yaml"))!.content).spec.decryption).toEqual({ provider: "sops", secretRef: { name: "sops-age" } });
  });

  test("Argo CD: the app-of-apps Application", async () => {
    const { o, clusterId } = await fluxCluster({ driver: "argocd" });
    const out = await openBootstrap(db, o.id, gitRepo.deps, clusterId, { namespaces: [] }, "Owner");
    const app = parse((await gitRepo.show(out.branch, "charthouse/bootstrap/k8s-prod.yaml"))!);
    expect(app).toMatchObject({ kind: "Application", metadata: { name: "charthouse-k8s-prod", namespace: "argocd" }, spec: { source: { path: "charthouse/clusters/k8s-prod", targetRevision: "main" } } });
  });

  test("refused for direct drivers, bad namespaces and other organizations' clusters", async () => {
    const helm = await fluxCluster({ driver: "helm" });
    await expect(openBootstrap(db, helm.o.id, gitRepo.deps, helm.clusterId, { namespaces: [] }, "Owner")).rejects.toThrow(/doesn't deliver through Git/);
    await resetDb(db);
    const { o, clusterId } = await fluxCluster();
    await expect(previewBootstrap(db, o.id, gitRepo.deps, clusterId, { namespaces: ["kube-system"] })).rejects.toThrow(/system namespace/);
    const other = await org(db);
    await expect(openBootstrap(db, other.id, gitRepo.deps, clusterId, { namespaces: [] }, "Owner")).rejects.toThrow(/not found/i);
    await expect(confirmBootstrap(db, o.id, clusterId, "merged", "Owner")).rejects.toThrow(/Open the bootstrap/);
  });
});

describe.skipIf(!hasTestDb)("GitHub App ID per organization + key file reload (database)", () => {
  let db: Db;
  let dir: string;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
    dir = await mkdtemp(join(tmpdir(), "ch-app-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  test("not configured until both halves exist; the key is picked up and rotated without a restart; env wins", async () => {
    const o = await org(db);
    const other = await org(db);
    const path = join(dir, "private-key.pem");
    const source = { envAppId: null, key: githubAppKeyFile(path) };
    const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: null, githubApp: githubAppResolver(db, source), githubAppSource: source };

    expect(await resolveGithubApp(deps, o.id)).toBeNull();
    expect((await githubAppStatus(db, o.id, source)).key.state).toBe("missing");

    await saveAppId(db, o.id, { appId: "123456", slug: "charthouse-acme", htmlUrl: "https://github.com/apps/charthouse-acme" }, "Owner");
    expect(await resolveGithubApp(deps, o.id)).toBeNull(); // no key yet
    const first = rsa();
    await writeFile(path, first);
    expect(await resolveGithubApp(deps, o.id)).toEqual({ appId: "123456", privateKey: first });
    expect(await resolveGithubApp(deps, other.id)).toBeNull(); // the ID is per organization
    const status = await githubAppStatus(db, o.id, source);
    expect(status).toMatchObject({ configured: true, appIdFrom: "settings", installUrl: "https://github.com/apps/charthouse-acme/installations/new" });

    const second = rsa();
    await writeFile(path, second);
    await utimes(path, new Date(), new Date(Date.now() + 5_000));
    expect((await resolveGithubApp(deps, o.id))!.privateKey).toBe(second);

    expect(await appIdFor(db, o.id, { ...source, envAppId: "999" })).toMatchObject({ appId: "999", from: "env" });
    await expect(saveAppId(db, o.id, { appId: "12a" }, "Owner")).rejects.toThrow(/number/);
  });
});
