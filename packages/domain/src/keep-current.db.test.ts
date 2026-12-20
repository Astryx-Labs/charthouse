/**
 * Keep current against a real database: a new version plans one rollout per environment for the clusters
 * Charthouse delivers (repo-delivered ones skipped: adopt first); auto-start approves as the keep-current system
 * actor only for safe versions; breaking / CRD-changing versions fall back to propose; a newer version supersedes
 * a pending plan; delivery per driver (Flux PR with image override updates, Argo CD targetRevision, signed helm
 * upgrade); auto-merge only where the environment allows it and checks pass; image automation detection; the
 * hand-over; cross-organization NOT_FOUND.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { generateSigningKey } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { autoAdvanceTick } from "./automation";
import { newDraft, publishDraft, saveDraftFile } from "./authoring";
import { ingestReport } from "./clusters";
import { commandSigner, ingestCapabilities, setOptIn, signingInfo } from "./commands";
import { createRepo, setClusterRepo, type GitOpsDeps } from "./gitops";
import { chartKeepCurrent, handOverImages, keepCurrentOnNewVersion, listKeepCurrent, planKeepCurrent, releaseKeepState, saveKeepCurrent } from "./keep-current";
import { pollPullRequests } from "./pull-requests";
import { advance, approve, createRollout, getRollout } from "./rollouts";
import { effectiveValues, saveLayer } from "./values";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, org, updateStage } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const TRIGGER = { kind: "source-sync" as const, text: "source sync imported web 0.2.0 from oci://registry.example.test/charts" };
const NO_GITOPS = { resolveToken: async () => null, localRoot: null } as GitOpsDeps;

/** Record that Charthouse delivered `version` of the chart to the cluster's release (a done upgrade, its target healthy). */
async function delivered(db: Db, orgId: string, chartId: string, versionId: string, clusterId: string, release = "web") {
  const [r] = await db
    .insert(schema.rollouts)
    .values({ organizationId: orgId, ref: `R-9${Math.floor(Math.random() * 900 + 100)}`, chartId, toVersionId: versionId, slice: {}, severity: "safe", approvalsRequired: 1, status: "done", plan: { waves: [] }, createdBy: "x", createdByName: "x" })
    .returning({ id: schema.rollouts.id });
  await db.insert(schema.rolloutTargets).values({ rolloutId: r!.id, clusterId, wave: 1, fromVersion: null, releaseName: release, releaseNamespace: release, status: "healthy" });
}

/** Publish one more version of an authored chart (as a source import would add it), with values edits. */
async function nextVersion(db: Db, orgId: string, chartId: string, values: string | null = null, files: Record<string, string> = {}) {
  const { draftId } = await newDraft(db, orgId, chartId);
  if (values !== null) await saveDraftFile(db, orgId, draftId, "values.yaml", values);
  for (const [p, c] of Object.entries(files)) await saveDraftFile(db, orgId, draftId, p, c);
  return publishDraft(db, orgId, blobs, draftId, "patch");
}

const rolloutsOf = (db: Db, orgId: string) => db.select().from(schema.rollouts).where(and(eq(schema.rollouts.organizationId, orgId), eq(schema.rollouts.kind, "upgrade")));

describe.skipIf(!hasTestDb)("keep current (database)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("a new version plans one rollout per environment for Charthouse-delivered clusters only; repo-delivered ones are skipped (adopt first)", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    const a = await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "web", version: "0.1.0" }]);
    const b = await cluster(db, o.id, { name: "prod-b", environment: "prod" }, [{ chart: "web", version: "0.1.0", owner: "repo" }]);
    const s = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, a.id);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, s.id);
    for (const env of ["prod", "staging"]) await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: env, mode: "propose", follow: "minor" }, o.owner);
    // The environment's gates apply: prod's default promotion policy (3 healthy staging clusters) refuses it.
    const refused = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "prod" }, TRIGGER);
    expect(refused.ref).toBeNull();
    expect(refused.message).toMatch(/Blocked by policy/);
    await updateStage(db, o.id, "prod", { promotion: null }, o.owner);

    const out = await keepCurrentOnNewVersion(db, o.id, { chartId: chart.chartId, trigger: TRIGGER });
    expect(out.map((x) => x.decision)).toEqual(["propose", "propose"]);
    const rows = await rolloutsOf(db, o.id);
    const planned = rows.filter((r) => r.createdBy === "system:keep-current");
    expect(planned).toHaveLength(2);
    const prod = await getRollout(db, o.id, planned.find((r) => (r.plan as { keepCurrent: { environment: string } }).keepCurrent.environment === "prod")!.ref);
    expect(prod.status).toBe("planned");
    expect(prod.targets.map((t) => t.name)).toEqual(["prod-a"]);
    expect(prod.keepCurrent).toMatchObject({ trigger: "source-sync", environment: "prod", decision: "propose", skipped: [{ cluster: "prod-b" }] });
    expect(prod.keepCurrent!.skipped[0]!.reason).toMatch(/^adopt first/);
    expect(prod.events.map((e) => e.message)).toContain(`Started by keep-current: ${TRIGGER.text}`);
    expect(prod.createdBy.name).toBe("keep-current");
    expect(b.id).toBeTruthy();

    // The same version again (another sync) doesn't plan twice.
    await keepCurrentOnNewVersion(db, o.id, { chartId: chart.chartId, trigger: TRIGGER });
    expect((await rolloutsOf(db, o.id)).filter((r) => r.createdBy === "system:keep-current")).toHaveLength(2);

    // The page: rows per environment, with the pending plan; delivered / not delivered counts.
    const page = await listKeepCurrent(db, o.id);
    const row = page.rows.find((r) => r.environment === "prod")!;
    expect(row).toMatchObject({ chart: "web", mode: "propose", delivered: 1, notDelivered: 1, target: "0.2.0", behind: 1, pending: { version: "0.2.0" } });
  });

  test("auto-start approves as the keep-current system actor (no person), auto-advance starts it, and it stops at held clusters", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    // Flux, but no GitOps repo connected: wave 1 is delivered as held.
    const c = await cluster(db, o.id, { name: "stg-flux", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "auto", follow: "patch" }, o.owner);
    // patch only: 0.1.0 → 0.2.0 is a minor; nothing.
    expect((await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER)).ref).toBeNull();
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "auto", follow: "minor" }, o.owner);

    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER);
    expect(res.decision).toBe("auto");
    const r = await getRollout(db, o.id, res.ref!);
    expect(r.status).toBe("approved");
    expect(r.approvals).toEqual([]);
    expect(r.keepCurrent).toMatchObject({ decision: "auto", reasons: ["non-breaking, no CRD changes, scan policy passing"] });
    const approvedBy = r.events.find((e) => /Auto-approved by keep-current/.test(e.message))!;
    expect(approvedBy.actor).toBe("keep-current (system)");
    const audit = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.organizationId, o.id));
    expect(audit.find((a) => a.action === "rollout.approve")).toMatchObject({ actorKind: "automation", actorLabel: "keep-current (system)" });

    const tick = await autoAdvanceTick(db, NO_GITOPS);
    expect(tick.started).toBe(1);
    const started = await getRollout(db, o.id, res.ref!);
    expect(started.currentWave).toBe(1);
    expect(started.events.some((e) => /Started wave 1: approvals complete and auto-start was set by keep-current \(system\)/.test(e.message))).toBe(true);
    expect(started.targets[0]!.status).toBe("held");
    // The next tick doesn't advance past the held cluster: auto-advance stops with the reason.
    expect((await autoAdvanceTick(db, NO_GITOPS)).stopped).toBe(1);
    expect((await getRollout(db, o.id, res.ref!)).events.some((e) => /keep-current doesn't advance past held clusters/.test(e.message))).toBe(true);
  });

  test("breaking or CRD-changing versions always fall back to propose", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web", [{}, { files: { "crds/widgets.yaml": crd("widgets.example.com") } }]);
    const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "auto", follow: "minor" }, o.owner);
    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER);
    expect(res.decision).toBe("propose");
    const r = await getRollout(db, o.id, res.ref!);
    expect(r.status).toBe("planned");
    expect(r.keepCurrent!.reasons).toEqual(["CRD changes always wait for a person"]);
    expect(r.events.some((e) => /Falls back to Propose/.test(e.message))).toBe(true);
  });

  test("a newer version supersedes a pending keep-current plan; a person's pending plan is never superseded", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 2 } }]);
    const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "propose", follow: "minor" }, o.owner);
    const first = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER);
    expect(first.version).toBe("0.2.0");

    await nextVersion(db, o.id, chart.chartId);
    const second = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, { kind: "source-sync", text: "source sync imported web 0.2.1" });
    expect(second.version).toBe("0.2.1");
    const old = await getRollout(db, o.id, first.ref!);
    expect(old.status).toBe("aborted");
    expect(old.events.some((e) => /Superseded by keep-current: web 0.2.1 is newer/.test(e.message))).toBe(true);

    // A person planned the next one by hand: keep-current leaves it alone and says why.
    const third = await nextVersion(db, o.id, chart.chartId);
    await db.update(schema.rollouts).set({ status: "aborted" }).where(eq(schema.rollouts.organizationId, o.id));
    const mine = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environment: "staging" } }, o.owner);
    const fourth = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, { kind: "source-sync", text: `imported ${third.version}` });
    expect(fourth.ref).toBeNull();
    expect(fourth.message).toMatch(new RegExp(`${mine.ref} \\(web, planned\\) already targets`));
    expect((await getRollout(db, o.id, mine.ref)).status).toBe("planned");
  });

  test("flux: the PR moves the chart, and image overrides that repeat the old defaults move to the new ones; pinned ones stay", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{ values: { "image.tag": "1.0.0", "worker.image.tag": "1.0.0" } }, { values: { "image.tag": "1.1.0", "worker.image.tag": "1.1.0" } }]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const c = await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "web", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, c.id, repo.id);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "cluster", value: c.id }, valuesYaml: "image:\n  tag: 1.0.0\nworker:\n  image:\n    tag: 0.9-fips\n", updatedBy: "Alice" });
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "prod", mode: "propose", follow: "minor" }, o.owner);
    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "prod" }, TRIGGER);
    const planned = await getRollout(db, o.id, res.ref!);
    expect(planned.keepCurrent!.images).toEqual([
      { clusterId: c.id, cluster: "prod-a", updates: [{ path: "image.tag", from: "1.0.0", to: "1.1.0" }], pinned: [{ path: "worker.image.tag", value: "0.9-fips", oldDefault: "1.0.0", newDefault: "1.1.0" }], automation: null },
    ]);

    await approve(db, o.id, res.ref!, o.members[0]!);
    await approve(db, o.id, res.ref!, o.owner);
    await advance(db, o.id, gitRepo.deps, res.ref!, o.members[0]!);
    const r = await getRollout(db, o.id, res.ref!);
    expect(r.targets[0]!.status).toBe("delivered");
    const branch = `charthouse/${res.ref!.toLowerCase()}/wave-1`;
    const patch = await gitRepo.show(branch, "clusters/prod-a/web/values-patch.yaml");
    expect(patch).toContain("tag: 1.1.0");
    expect(patch).toContain("tag: 0.9-fips");
    const overlay = await gitRepo.show(branch, "clusters/prod-a/web/kustomization.yaml");
    expect(overlay).toContain("apps/web/0.2.0/release");
    expect(r.events.some((e) => /image overrides that repeated the old chart defaults moved to the new ones \(image.tag 1.0.0 → 1.1.0\)/.test(e.message))).toBe(true);
  });

  test("argocd: the Application's targetRevision moves; Image Updater annotations are carried until handed over", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const c = await cluster(db, o.id, { name: "prod-argo", environment: "prod", driver: "argocd" });
    const annotations = { "argocd-image-updater.argoproj.io/image-list": "app=ghcr.io/acme/web", "argocd-image-updater.argoproj.io/app.update-strategy": "semver" };
    await ingestReport(db, c.id, { agentVersion: "test", kubeVersion: "v1.33.5", crds: [], releases: [{ namespace: "argocd", name: "web", chart: "web", version: "0.1.0", appVersion: null, status: "Synced / Healthy", revision: null, managedBy: "argocd", updatedAt: null, origin: { chartUrl: null, owner: null, imageUpdater: annotations } }] });
    await setClusterRepo(db, o.id, c.id, repo.id);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await db.update(schema.rolloutTargets).set({ releaseNamespace: "argocd" }).where(eq(schema.rolloutTargets.clusterId, c.id));
    await db.insert(schema.releaseImageOwnership).values({ organizationId: o.id, clusterId: c.id, releaseNamespace: "argocd", releaseName: "web", owner: "automation", automation: "argocd-image-updater", annotations });

    const state = await releaseKeepState(db, o.id, { clusterId: c.id, namespace: "argocd", name: "web", managedBy: "argocd" });
    expect(state.automation).toMatchObject({ kind: "argocd-image-updater", images: "app=ghcr.io/acme/web" });
    expect(state.steps).toMatchObject({ adopt: "done", catchUp: "next", handOver: "next" });

    await updateStage(db, o.id, "prod", { autoMergeKeepCurrent: true }, o.owner);
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "prod", mode: "auto", follow: "minor" }, o.owner);
    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "prod" }, TRIGGER);
    const argo = (await getRollout(db, o.id, res.ref!)).keepCurrent!;
    expect(argo.images[0]!.automation).toBe("argocd-image-updater");
    // Argo CD: no auto-start and no auto-merge yet, with the reason.
    expect(argo.decision).toBe("propose");
    expect(argo.autoMerge).toBe(false);
    expect(argo.reasons.join(" ")).toMatch(/aren't available for Argo CD clusters yet/);
    await approve(db, o.id, res.ref!, o.members[0]!);
    await approve(db, o.id, res.ref!, o.owner);
    await advance(db, o.id, gitRepo.deps, res.ref!, o.members[0]!);
    const app = await gitRepo.show(`charthouse/${res.ref!.toLowerCase()}/wave-1`, "clusters/prod-argo/web.application.yaml");
    expect(app).toContain("targetRevision: 0.2.0");
    expect(app).toContain("argocd-image-updater.argoproj.io/image-list: app=ghcr.io/acme/web");

    // Handed over: the next render drops the annotations.
    await handOverImages(db, o.id, { clusterId: c.id, namespace: "argocd", name: "web", managedBy: "argocd", handOver: true }, o.owner);
    const eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id, chartVersionId: chart.versions[1]!.id, release: { name: "web", namespace: "argocd" } });
    expect(eff.delivery.find((f) => f.path.endsWith(".application.yaml"))!.content).not.toContain("argocd-image-updater");
  });

  test("helm and managed: never auto-started (a person approves), then the existing signed helm-upgrade command", async () => {
    const db = await testDb();
    const o = await org(db);
    const signer = commandSigner(generateSigningKey().privateKeyPem);
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    for (const [name, driver] of [["stg-helm", "helm"], ["stg-managed", "managed"]] as const) {
      const c = await cluster(db, o.id, { name, environment: "staging", driver }, [{ chart: "web", version: "0.1.0" }]);
      await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
      await setOptIn(db, o.id, c.id, { directApply: true }, "Owner", signingInfo(signer));
      await ingestCapabilities(db, c.id, { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: true, releases: { allNamespaces: true, namespaces: {} } });
    }
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "auto", follow: "minor" }, o.owner);
    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER);
    expect(res.decision).toBe("propose");
    const planned = await getRollout(db, o.id, res.ref!);
    expect(planned.status).toBe("planned");
    expect(planned.keepCurrent!.reasons.join(" ")).toMatch(/direct drivers \(helm, managed\) always wait for a person's approval/);
    await approve(db, o.id, res.ref!, o.owner);
    await advance(db, o.id, NO_GITOPS, res.ref!, o.owner);
    const r = await getRollout(db, o.id, res.ref!);
    for (const t of r.targets.filter((x) => x.wave === r.currentWave)) expect(t.commands?.map((c) => [c.kind, c.status])).toEqual([["helm-upgrade", "queued"]]);
  });

  test("auto-merge: only when the environment allows it and the forge reports checks passing", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, c.id, repo.id);
    await delivered(db, o.id, chart.chartId, chart.versions[0]!.id, c.id);
    await saveKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging", mode: "propose", follow: "minor" }, o.owner);
    const res = await planKeepCurrent(db, o.id, { chartId: chart.chartId, environment: "staging" }, TRIGGER);
    await approve(db, o.id, res.ref!, o.members[0]!);
    await advance(db, o.id, gitRepo.deps, res.ref!, o.members[0]!);
    await db.update(schema.gitopsRepos).set({ provider: "github", url: "https://github.com/acme/infra", auth: "token", credentialsRef: "gh-token" }).where(eq(schema.gitopsRepos.id, repo.id));
    const t = (await getRollout(db, o.id, res.ref!)).targets[0]!;
    await db.update(schema.rolloutTargets).set({ prUrl: "https://github.com/acme/infra/pull/7", prState: "open" }).where(eq(schema.rolloutTargets.id, t.id));

    const calls: string[] = [];
    let mergeable = "blocked";
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      if (url === "https://api.github.com/repos/acme/infra/pulls/7" && (init.method ?? "GET") === "GET") return new Response(JSON.stringify({ state: "open", merged: false, mergeable_state: mergeable }), { status: 200 });
      if (url === "https://api.github.com/repos/acme/infra/pulls/7/merge") return new Response(JSON.stringify({ sha: "abc1234def", merged: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const deps = { ...gitRepo.deps, resolveToken: async (ref: string) => (ref === "gh-token" ? "t" : null), fetch: fetchFn } as GitOpsDeps;
    const merges = () => calls.filter((x) => x.startsWith("PUT")).length;
    let now = new Date(Date.now() + 120_000);
    const tick = async () => {
      now = new Date(now.getTime() + 120_000);
      return pollPullRequests(db, deps, { now });
    };

    // Checks pending, environment doesn't allow it: no merge.
    await tick();
    expect(merges()).toBe(0);
    // Checks passing, still not allowed: no merge.
    mergeable = "clean";
    await tick();
    expect(merges()).toBe(0);
    // Allowed and passing: merged by keep-current, recorded as the system actor.
    await updateStage(db, o.id, "staging", { autoMergeKeepCurrent: true }, o.owner);
    await tick();
    expect(merges()).toBe(1);
    const events = (await getRollout(db, o.id, res.ref!)).events;
    expect(events.find((e) => /Auto-merged by keep-current/.test(e.message))!.actor).toBe("keep-current (system)");
  });

  test("detects Flux image automation (images off the chart defaults + an ImagePolicy for them); no policies reported, no detection", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web", [{ values: { "image.tag": "v0.99.58" } }]);
    // The chart version's default images, as a scan would record them.
    await db.insert(schema.chartVersionImages).values({ chartVersionId: chart.versions[0]!.id, ref: "ghcr.io/acme/web:v0.99.58", registry: "ghcr.io", repository: "acme/web", tag: "v0.99.58" });
    const c = await cluster(db, o.id, { name: "k8s-prod", environment: "prod" });
    const release = { namespace: "web", name: "web", chart: "web", version: "0.1.0", appVersion: null, status: "deployed", revision: 1, managedBy: "flux" as const, updatedAt: null, images: [{ image: "ghcr.io/acme/web:v0.99.62", digest: null, containers: ["app"], init: false }] };
    await ingestReport(db, c.id, { agentVersion: "test", kubeVersion: "v1.33.5", crds: [], releases: [release] });
    const input = { clusterId: c.id, namespace: "web", name: "web", managedBy: "flux" as const };
    expect((await releaseKeepState(db, o.id, input)).automation).toBeNull();

    await ingestReport(db, c.id, { agentVersion: "test", kubeVersion: "v1.33.5", crds: [], releases: [release], imageAutomation: { policies: [{ namespace: "flux-system", name: "web", image: "ghcr.io/acme/web:v0.99.62" }], automations: [{ namespace: "flux-system", name: "apps", path: "./clusters/k8s-prod" }] } });
    const state = await releaseKeepState(db, o.id, input);
    expect(state.automation).toEqual({ kind: "flux", policies: ["flux-system/web"], images: null });
    expect(state.steps).toMatchObject({ adopt: "next", catchUp: "waiting", handOver: "next", keepCurrent: "next" });
    expect(state.deliveredBy.kind).toBe("gitops");

    const out = await handOverImages(db, o.id, { ...input, handOver: true }, o.owner);
    expect(out.policies).toEqual(["flux-system/web"]);
    const after = await releaseKeepState(db, o.id, input);
    expect(after.imageOwner).toBe("charthouse");
    expect(after.handedOverPolicies).toEqual(["flux-system/web"]);
    expect(after.steps.handOver).toBe("done");
    const rows = await chartKeepCurrent(db, o.id, chart.chartId);
    expect(rows[0]).toMatchObject({ environment: "prod", delivered: 0, notDelivered: 1, note: expect.stringMatching(/^Not adopted yet/) });
  });

  test("Flux markers adopted with a release are carried into Charthouse's values patch until handed over", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web", [{ values: { "image.tag": "v1" } }]);
    const c = await cluster(db, o.id, { name: "k8s-prod", environment: "prod" }, [{ chart: "web", version: "0.1.0" }]);
    await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "cluster", value: c.id }, valuesYaml: "image:\n  tag: v2\n", updatedBy: "adoption" });
    await db.insert(schema.releaseImageOwnership).values({ organizationId: o.id, clusterId: c.id, releaseNamespace: "web", releaseName: "web", owner: "automation", automation: "flux", markers: [{ path: "image.tag", policy: "flux-system:web:tag" }] });
    const render = async () => (await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id })).delivery.find((f) => f.path.endsWith("values-patch.yaml"))!.content;
    expect(await render()).toContain('tag: v2 # {"$imagepolicy": "flux-system:web:tag"}');
    await db.update(schema.releaseImageOwnership).set({ owner: "charthouse" }).where(eq(schema.releaseImageOwnership.clusterId, c.id));
    expect(await render()).not.toContain("$imagepolicy");
  });

  test("another organization's chart, cluster or release is NOT_FOUND", async () => {
    const db = await testDb();
    const mine = await org(db);
    const theirs = await org(db);
    const chart = await authoredChart(db, theirs.id, "web", [{}]);
    const c = await cluster(db, theirs.id, { name: "prod-x", environment: "prod" }, [{ chart: "web", version: "0.1.0" }]);
    await expect(saveKeepCurrent(db, mine.id, { chartId: chart.chartId, environment: "prod", mode: "auto", follow: "any" }, mine.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(planKeepCurrent(db, mine.id, { chartId: chart.chartId, environment: "prod" }, TRIGGER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(chartKeepCurrent(db, mine.id, chart.chartId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(releaseKeepState(db, mine.id, { clusterId: c.id, namespace: "web", name: "web", managedBy: "flux" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(handOverImages(db, mine.id, { clusterId: c.id, namespace: "web", name: "web", managedBy: "flux", handOver: true }, mine.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await listKeepCurrent(db, mine.id)).rows).toEqual([]);
  });
});
