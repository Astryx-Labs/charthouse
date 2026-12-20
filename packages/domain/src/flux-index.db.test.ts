/**
 * The Flux cluster index (clusters/<cluster>/kustomization.yaml) against a real
 * database and a local GitOps repo: deliveries of different charts to one
 * cluster add their <chart>.flux.yaml without dropping each other's, a
 * redelivery doesn't duplicate, and entries added by hand stay.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { parse } from "yaml";

import { createRepo, setClusterRepo } from "./gitops";
import { advance, approve, createRollout, getRollout, redeliver } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

// Real git clones per delivery: slower than bun's 5 s default on CI runners.
setDefaultTimeout(30_000);

const INDEX = "clusters/stg-a/kustomization.yaml";

/** One staging cluster running billing-api and ledger 0.1.0, both with a published 0.2.0. */
async function setup(db: Db, gitRepo: LocalGitRepo, opts: { pathPrefix?: string } = {}) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const reg = fakeOciRegistry();
  const charts: Record<string, Awaited<ReturnType<typeof authoredChart>>> = {};
  for (const name of ["billing-api", "ledger"]) {
    charts[name] = await authoredChart(db, o.id, name, [{}, { values: { replicaCount: 2 } }]);
    await publish(db, o.id, reg, charts[name].versions[0]!.id, charts[name].versions[1]!.id);
  }
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url, pathPrefix: opts.pathPrefix });
  const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [
    { chart: "billing-api", version: "0.1.0" },
    { chart: "ledger", version: "0.1.0" },
  ]);
  await setClusterRepo(db, o.id, c.id, repo.id);
  /** Plan, approve and deliver wave 1 of an upgrade of `name` to 0.2.0; returns the ref and its branch. */
  const deliver = async (name: string) => {
    const { ref } = await createRollout(db, o.id, { chartId: charts[name]!.chartId, toVersionId: charts[name]!.versions[1]!.id, slice: { environments: ["staging"], waves: "each" } }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect([t.status, t.note]).toEqual(["delivered", expect.any(String)]);
    return { ref, branch: `charthouse/${ref.toLowerCase()}/wave-1` };
  };
  return { o, deliver };
}

const resources = (yaml: string | null) => (parse(yaml ?? "") as { resources?: string[] } | null)?.resources;

describe.skipIf(!hasTestDb)("Flux cluster index (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("two charts delivered to one cluster in two rollouts: the index lists both, never the overlays", async () => {
    const db = await testDb();
    const { deliver } = await setup(db, gitRepo);

    const first = await deliver("billing-api");
    const index1 = await gitRepo.show(first.branch, INDEX);
    expect(parse(index1!)).toEqual({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: ["billing-api.flux.yaml"] });
    await gitRepo.merge(first.branch);

    const second = await deliver("ledger");
    expect(resources(await gitRepo.show(second.branch, INDEX))).toEqual(["billing-api.flux.yaml", "ledger.flux.yaml"]);
    // Every listed file exists on the branch; the overlay directories are there but not listed.
    const files = await gitRepo.files(second.branch);
    expect(files).toContain("clusters/stg-a/billing-api.flux.yaml");
    expect(files).toContain("clusters/stg-a/ledger.flux.yaml");
    expect(files).toContain("clusters/stg-a/ledger/kustomization.yaml");
  });

  test("a redelivery doesn't duplicate the entry", async () => {
    const db = await testDb();
    const { o, deliver } = await setup(db, gitRepo);
    const first = await deliver("billing-api");
    await gitRepo.merge(first.branch);

    await redeliver(db, o.id, gitRepo.deps, first.ref, o.owner);
    const after = await gitRepo.show("main", INDEX);
    expect(resources(await gitRepo.show(first.branch, INDEX))).toEqual(["billing-api.flux.yaml"]);
    expect(await gitRepo.show(first.branch, INDEX)).toBe(after);
  });

  test("entries and fields added by hand survive the next delivery", async () => {
    const db = await testDb();
    const { deliver } = await setup(db, gitRepo);
    const first = await deliver("billing-api");
    await gitRepo.merge(first.branch);
    const hand = ["# platform extras", "apiVersion: kustomize.config.k8s.io/v1beta1", "kind: Kustomization", "resources:", "  - billing-api.flux.yaml", "  - monitoring.yaml", "commonLabels:", "  team: platform", ""].join("\n");
    await gitRepo.commitToMain({ [INDEX]: hand, "clusters/stg-a/monitoring.yaml": "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: monitoring\n" });

    const second = await deliver("ledger");
    const index = await gitRepo.show(second.branch, INDEX);
    expect(index).toContain("# platform extras");
    expect(parse(index!)).toMatchObject({ commonLabels: { team: "platform" }, resources: ["billing-api.flux.yaml", "ledger.flux.yaml", "monitoring.yaml"] });
  });

  test("a cluster with no index yet is seeded with the charts Charthouse already delivered there", async () => {
    const db = await testDb();
    const { deliver } = await setup(db, gitRepo);
    const first = await deliver("billing-api");
    await gitRepo.merge(first.branch);
    // As a repo from before the index existed: the .flux.yaml is there, no kustomization.yaml.
    await gitRepo.deleteFromMain([INDEX]);

    const second = await deliver("ledger");
    expect(resources(await gitRepo.show(second.branch, INDEX))).toEqual(["billing-api.flux.yaml", "ledger.flux.yaml"]);
  });

  test("the index honours the repo's path prefix", async () => {
    const db = await testDb();
    const { deliver } = await setup(db, gitRepo, { pathPrefix: "fleet" });
    const first = await deliver("billing-api");
    expect(resources(await gitRepo.show(first.branch, `fleet/${INDEX}`))).toEqual(["billing-api.flux.yaml"]);
    expect(await gitRepo.show(first.branch, INDEX)).toBeNull();
  });
});
