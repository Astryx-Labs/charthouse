/**
 * Argo CD delivery against a real database and a local GitOps repo:
 *
 * - Release identity: the agent reports the Application (argocd/<release>-<cluster>) and the Helm release it
 *   renders (helm.releaseName in destination.namespace). Rollouts plan and match on the Helm release, so a first
 *   install is matched when the agent reports it, and an upgrade keeps the Application's name and destination
 *   namespace (never argocd).
 * - Sync gate: healthy only once Argo CD reports the Application Synced at the target version and Healthy; an
 *   OutOfSync / Missing / Progressing Application stays delivered.
 * - Per-cluster settings: Argo CD namespace, project, destination, manual sync (the plan says a person syncs).
 * - Adoption: the Application's own settings are stored and rendered on later upgrades; an ApplicationSet-generated
 *   Application is refused; another organization gets NOT_FOUND.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";

import { getCluster, ingestReport, updateCluster } from "./clusters";
import { createRepo, setClusterRepo } from "./gitops";
import { advance, approve, createAdoption, createRollout, getRollout, planAdoption, planRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, HEALTHY, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

setDefaultTimeout(30_000);

const IN_CLUSTER = "https://kubernetes.default.svc";

type AppState = {
  app?: string;
  appNamespace?: string;
  release?: { name: string; namespace: string };
  sync: "Synced" | "OutOfSync";
  health: "Healthy" | "Progressing" | "Missing" | "Degraded";
  live: string | null;
  target: string;
  owner?: string;
  applicationSet?: string | null;
  automated?: boolean;
};

/** What the agent reports for one Argo CD Application (agent collectArgoReleases). */
function reportApp(db: Db, clusterId: string, s: AppState) {
  const release = s.release ?? { name: "web", namespace: "web" };
  return ingestReport(db, clusterId, {
    agentVersion: "0.9.0",
    kubeVersion: "v1.33.5",
    releases: [
      {
        namespace: s.appNamespace ?? "argocd",
        name: s.app ?? "web-stg",
        chart: "web",
        version: s.live ?? s.target,
        appVersion: null,
        status: `${s.sync} / ${s.health}`,
        revision: null,
        managedBy: "argocd",
        updatedAt: new Date().toISOString(),
        health: HEALTHY,
        origin: { chartUrl: "oci://registry.example.com/charts/web", owner: { kind: "Application", name: s.owner ?? "charthouse-stg", namespace: "argocd", path: null, prune: null, sourceUrl: null }, deletesResources: false, helmRelease: release },
        release,
        argo: {
          project: "default",
          destination: { server: IN_CLUSTER, name: null, namespace: release.namespace },
          syncStatus: s.sync,
          healthStatus: s.health,
          targetRevision: s.target,
          liveRevision: s.live,
          automated: s.automated ?? true,
          applicationSet: s.applicationSet ?? null,
        },
      },
    ],
    crds: [],
  });
}

async function setup(db: Db, gitRepo: LocalGitRepo, opts: { pathPrefix?: string } = {}) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const chart = await authoredChart(db, o.id, "web", [{ values: { replicaCount: 1 } }, { values: { replicaCount: 2 } }]);
  const registry = fakeOciRegistry();
  for (const v of chart.versions) await publish(db, o.id, registry, v.id);
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, ...(opts.pathPrefix !== undefined ? { pathPrefix: opts.pathPrefix } : {}) });
  const stg = await cluster(db, o.id, { name: "stg", environment: "staging", driver: "argocd" });
  await setClusterRepo(db, o.id, stg.id, repo.id);
  const [v1, v2] = chart.versions as [{ id: string; version: string }, { id: string; version: string }];
  return { o, alice, chart, repo, stg, v1, v2 };
}

describe.skipIf(!hasTestDb)("Argo CD delivery (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("first install: the Application renders the Helm release; healthy only once Argo CD reports it Synced at the version and Healthy", async () => {
    const db = await testDb();
    const { o, alice, chart, stg, v1 } = await setup(db, gitRepo);
    const install = { namespace: "web", releaseName: "web" };
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: v1.id, slice: { clusterIds: [stg.id] }, install }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const app = parse((await gitRepo.show("charthouse/r-0001/wave-1", "clusters/stg/web.application.yaml"))!);
    expect(app.metadata).toEqual({ name: "web-stg", namespace: "argocd" });
    expect(app.spec.project).toBe("default");
    expect(app.spec.destination).toEqual({ server: IN_CLUSTER, namespace: "web" });
    expect(app.spec.syncPolicy.automated).toEqual({ prune: true, selfHeal: true });
    expect(app.spec.sources[0].helm.releaseName).toBe("web");

    const status = async () => (await getRollout(db, o.id, ref)).targets[0]!.status;
    // Merged, Argo CD hasn't synced: Missing, no live revision (the version falls back to what it asks for).
    await reportApp(db, stg.id, { sync: "OutOfSync", health: "Missing", live: null, target: v1.version });
    expect(await status()).toBe("delivered");
    // Synced, still progressing.
    await reportApp(db, stg.id, { sync: "Synced", health: "Progressing", live: v1.version, target: v1.version });
    expect(await status()).toBe("delivered");
    // Synced at the version and Healthy: done; the agent's report matched the Helm release, not argocd/web-stg.
    await reportApp(db, stg.id, { sync: "Synced", health: "Healthy", live: v1.version, target: v1.version });
    const r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("healthy");
    expect(r.status).toBe("done");
    const page = await getCluster(db, o.id, stg.id);
    expect(page.releases[0]).toMatchObject({ namespace: "argocd", name: "web-stg", deliveredBy: { kind: "charthouse", rolloutRef: ref } });
    expect(page.argocd).toEqual({ namespace: "argocd", project: "default", destination: { kind: "in-cluster" }, sync: { automated: true, prune: true, selfHeal: true } });
  });

  test("upgrade: the target is the Helm release; the Application keeps its name and destination namespace; healthy only after the sync", async () => {
    const db = await testDb();
    const { o, alice, chart, stg, v1, v2 } = await setup(db, gitRepo);
    await reportApp(db, stg.id, { sync: "Synced", health: "Healthy", live: v1.version, target: v1.version });
    const plan = await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: v2.id, slice: { clusterIds: [stg.id] } });
    expect(plan.targets.map((t) => [t.name, t.fromVersion, t.release])).toEqual([["stg", v1.version, { name: "web", namespace: "web" }]]);
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: v2.id, slice: { clusterIds: [stg.id] } }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const app = parse((await gitRepo.show("charthouse/r-0001/wave-1", "clusters/stg/web.application.yaml"))!);
    expect(app.metadata.name).toBe("web-stg");
    expect(app.spec.destination.namespace).toBe("web");
    expect(app.spec.sources[0]).toMatchObject({ targetRevision: v2.version, helm: { releaseName: "web" } });

    const status = async () => (await getRollout(db, o.id, ref)).targets[0]!.status;
    // Merged: Argo CD asks for v2 but still runs v1 (OutOfSync). The old workloads are healthy: not enough.
    await reportApp(db, stg.id, { sync: "OutOfSync", health: "Healthy", live: v1.version, target: v2.version });
    expect(await status()).toBe("delivered");
    await reportApp(db, stg.id, { sync: "Synced", health: "Healthy", live: v2.version, target: v2.version });
    expect(await status()).toBe("healthy");
  });

  test("per-cluster settings: namespace, project, destination by name and manual sync, in the plan and the Application", async () => {
    const db = await testDb();
    const { o, alice, chart, stg, v1, v2 } = await setup(db, gitRepo);
    const settings = { namespace: "gitops", project: "platform", destination: { kind: "name" as const, name: "stg-east" }, sync: { automated: false, prune: false, selfHeal: false } };
    await updateCluster(db, o.id, stg.id, { argocd: settings }, { kind: "person", id: o.owner.id, label: o.owner.name });
    expect((await getCluster(db, o.id, stg.id)).argocd).toEqual(settings);
    // An Application Argo CD delivers to another cluster isn't this cluster's release.
    await ingestReport(db, stg.id, {
      agentVersion: "0.9.0",
      kubeVersion: "v1.33.5",
      releases: [
        {
          namespace: "gitops",
          name: "web-stg",
          chart: "web",
          version: v1.version,
          appVersion: null,
          status: "Synced / Healthy",
          revision: null,
          managedBy: "argocd",
          updatedAt: null,
          origin: { chartUrl: null, owner: { kind: "Application", name: "charthouse-stg", namespace: "gitops", path: null, prune: null, sourceUrl: null }, helmRelease: { name: "web", namespace: "web" } },
          release: { name: "web", namespace: "web" },
          argo: { project: "platform", destination: { server: null, name: "stg-west", namespace: "web" }, syncStatus: "Synced", healthStatus: "Healthy", targetRevision: v1.version, liveRevision: v1.version, automated: false, applicationSet: null },
        },
      ],
      crds: [],
    });
    expect((await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: v2.id, slice: { clusterIds: [stg.id] } })).notRunning).toBe(1);

    const install = { namespace: "web", releaseName: "web" };
    const plan = await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: v1.id, slice: { clusterIds: [stg.id] }, install });
    expect(plan.notes.join(" ")).toContain("manual sync in Argo CD: after each pull request is merged, a person must sync");
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: v1.id, slice: { clusterIds: [stg.id] }, install }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const app = parse((await gitRepo.show("charthouse/r-0001/wave-1", "clusters/stg/web.application.yaml"))!);
    expect(app.metadata.namespace).toBe("gitops");
    expect(app.spec.project).toBe("platform");
    expect(app.spec.destination).toEqual({ name: "stg-east", namespace: "web" });
    expect(app.spec.syncPolicy).toEqual({ syncOptions: ["ServerSideApply=true"] });

    // Settings are refused for other drivers, and while a rollout targets the cluster.
    await expect(updateCluster(db, o.id, stg.id, { argocd: null }, { kind: "person", id: o.owner.id, label: o.owner.name })).rejects.toThrow(/while a rollout targets/);
  });

  test("adoption: the Application's own settings are kept on the first upgrade", async () => {
    const db = await testDb();
    const { o, alice, chart, stg, v2 } = await setup(db, gitRepo, { pathPrefix: "gitops" });
    const APP = [
      "apiVersion: argoproj.io/v1alpha1",
      "kind: Application",
      "metadata:",
      "  name: billing-app",
      "  namespace: argocd",
      "  labels:",
      "    team: payments",
      "spec:",
      "  project: payments",
      "  source:",
      "    chart: web",
      "    repoURL: https://charts.example.com",
      "    targetRevision: 0.1.0",
      "    helm:",
      "      releaseName: web",
      "  destination:",
      "    name: in-cluster",
      "    namespace: web",
      "  syncPolicy:",
      "    automated:",
      "      prune: false",
      "  ignoreDifferences:",
      "    - group: apps",
      "      kind: Deployment",
      "      jsonPointers:",
      "        - /spec/replicas",
      "",
    ].join("\n");
    await gitRepo.commitToMain({ "gitops/apps/billing.yaml": APP, "gitops/bootstrap/stg.yaml": "kind: Application\n" });
    const appState = (owner: string): AppState => ({ app: "billing-app", sync: "Synced", health: "Healthy", live: "0.1.0", target: "0.1.0", owner });
    await reportApp(db, stg.id, appState("root"));
    const input = { clusterId: stg.id, namespace: "argocd", name: "billing-app", managedBy: "argocd" as const };
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals).toEqual([]);
    expect(plan.identical).toContain("Helm release: web/web");
    expect(plan.notes.join(" ")).toContain("Kept on every upgrade: the Application's name and namespace (argocd/billing-app)");

    const { ref } = await createAdoption(db, o.id, gitRepo.deps, input, o.owner);
    // The target names the Helm release, like every other rollout of it.
    expect((await getRollout(db, o.id, ref)).targets[0]!.release).toEqual({ name: "web", namespace: "web" });
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await reportApp(db, stg.id, appState("charthouse-stg"));
    expect((await getRollout(db, o.id, ref)).status).toBe("done");
    const [kept] = await db.select().from(schema.argocdReleaseSettings).where(eq(schema.argocdReleaseSettings.clusterId, stg.id));
    expect(kept).toMatchObject({ releaseName: "web", releaseNamespace: "web", applicationName: "billing-app", applicationNamespace: "argocd", project: "payments", destination: { name: "in-cluster" }, syncPolicy: { automated: { prune: false } }, labels: { team: "payments" } });

    // The first upgrade: Charthouse delivers it now, and renders the same Application with its own sources.
    const up = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: v2.id, slice: { clusterIds: [stg.id] } }, o.owner);
    await approve(db, o.id, up.ref, alice);
    await advance(db, o.id, gitRepo.deps, up.ref, o.owner);
    const app = parse((await gitRepo.show(`charthouse/${up.ref.toLowerCase()}/wave-1`, "gitops/clusters/stg/web.application.yaml"))!);
    expect(app.metadata).toEqual({ name: "billing-app", namespace: "argocd", labels: { team: "payments" } });
    expect(app.spec.project).toBe("payments");
    expect(app.spec.destination).toEqual({ name: "in-cluster", namespace: "web" });
    expect(app.spec.syncPolicy).toEqual({ automated: { prune: false } });
    expect(app.spec.ignoreDifferences).toEqual([{ group: "apps", kind: "Deployment", jsonPointers: ["/spec/replicas"] }]);
    expect(app.spec.sources[0]).toMatchObject({ targetRevision: v2.version, helm: { releaseName: "web" } });
  });

  test("an ApplicationSet-generated Application is refused with the generator to edit; another organization gets NOT_FOUND", async () => {
    const db = await testDb();
    const { o, stg } = await setup(db, gitRepo, { pathPrefix: "gitops" });
    await reportApp(db, stg.id, { sync: "Synced", health: "Healthy", live: "0.1.0", target: "0.1.0", owner: "addons", applicationSet: "addons" });
    const input = { clusterId: stg.id, namespace: "argocd", name: "web-stg", managedBy: "argocd" as const };
    const plan = await planAdoption(db, o.id, gitRepo.deps, input);
    expect(plan.refusals.join(" ")).toContain("generated by the ApplicationSet addons");
    expect(plan.refusals.join(" ")).toContain("Edit the generator");

    const other = await org(db, { members: [] });
    await expect(planAdoption(db, other.id, gitRepo.deps, input)).rejects.toThrow(/not found/i);
    await expect(updateCluster(db, other.id, stg.id, { argocd: null }, { kind: "person", id: other.owner.id, label: other.owner.name })).rejects.toThrow(/not found/i);
    await expect(getCluster(db, other.id, stg.id)).rejects.toThrow(/not found/i);
  });
});
