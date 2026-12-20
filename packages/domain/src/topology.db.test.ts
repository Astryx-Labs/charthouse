/**
 * The topology map over real reports: stages, repos and their cluster
 * directories, what clusters share, the highlight, and organization scoping.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { createRepo, setClusterRepo } from "./gitops";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { cluster, HEALTHY, org } from "./testing/fixtures";
import { topologyMap } from "./topology";

const liveCrd = (db: Db, clusterId: string, name: string, kind: string) => {
  const group = name.slice(name.indexOf(".") + 1);
  return db.insert(schema.observedCrds).values({ clusterId, name, group, kind, scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "sha256:x", observedAt: new Date() });
};

describe.skipIf(!hasTestDb)("topology map (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("clusters with their stage, repo directory, counts and what they share", async () => {
    const db = await testDb();
    const o = await org(db);
    const a = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "flux" }, [{ chart: "podinfo", version: "6.0.0", health: HEALTHY }]);
    const b = await cluster(db, o.id, { name: "prod-b", environment: "prod", driver: "helm" }, [{ chart: "podinfo", version: "6.0.0" }, { chart: "redis", version: "1.0.0" }]);
    await cluster(db, o.id, { name: "dev-a", environment: "dev", driver: "argocd" });
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: "file:///tmp/infra.git" });
    await setClusterRepo(db, o.id, a.id, repo.id);
    await liveCrd(db, a.id, "certificates.cert-manager.io", "Certificate");
    await liveCrd(db, b.id, "issuers.cert-manager.io", "Issuer");

    const map = await topologyMap(db, o.id, { highlight: "certificate" });
    expect(map.stages.map((s) => [s.name, s.clusters])).toEqual([
      ["dev", 1],
      ["prod", 2],
    ]);
    const byName = Object.fromEntries(map.clusters.map((c) => [c.name, c]));
    expect(byName["prod-a"]).toMatchObject({ driver: "flux", releaseCount: 1, crdCount: 1, health: "healthy", agent: "reporting", gitops: { repo: "infra", branch: "main", path: "clusters/prod-a" } });
    expect(byName["prod-b"]).toMatchObject({ driver: "helm", releaseCount: 2, gitops: null });
    expect(byName["dev-a"]).toMatchObject({ releaseCount: 0, health: "unknown" });
    expect(map.shared.charts).toEqual([{ name: "podinfo", clusters: 2 }]);
    expect(map.shared.crdGroups).toEqual([{ name: "cert-manager.io", clusters: 2 }]);
    expect(map.shared.reposInUse).toBe(1);
    expect(map.highlight).toEqual({ query: "certificate", matches: [{ clusterId: a.id, items: [{ kind: "crd", name: "certificates.cert-manager.io" }] }] });
  });

  test("another organization's clusters never appear", async () => {
    const db = await testDb();
    const mine = await org(db);
    const theirs = await org(db);
    await cluster(db, mine.id, { name: "mine", environment: "prod" }, [{ chart: "podinfo", version: "1.0.0" }]);
    await cluster(db, theirs.id, { name: "theirs", environment: "prod" }, [{ chart: "podinfo", version: "1.0.0" }]);
    const map = await topologyMap(db, mine.id, { highlight: "podinfo" });
    expect(map.clusters.map((c) => c.name)).toEqual(["mine"]);
    expect(map.shared.charts).toEqual([]);
    expect(map.highlight?.matches).toHaveLength(1);
  });
});
