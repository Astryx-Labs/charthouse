/**
 * Global search (command palette): substring matches over chart names, rollout
 * refs, CRD names, cluster names and reported releases, prefix matches over CVE
 * ids and running images, issue titles; capped per kind, LIKE wildcards
 * literal, and never anything from another organization.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";

import { createCluster, deregisterCluster } from "./clusters";
import { recordClusterVulnerabilities } from "./scanning";
import { createRollout } from "./rollouts";
import { escapeLike, search } from "./search";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

describe("escapeLike", () => {
  test("escapes LIKE wildcards and the escape character", () => {
    expect(escapeLike("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
    expect(escapeLike("traefik")).toBe("traefik");
  });
});

describe.skipIf(!hasTestDb)("search (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("finds charts, rollouts, CRDs and clusters by name; cross-org rows never appear", async () => {
    const db = await testDb();
    const a = await org(db, { name: "acme" });
    const b = await org(db, { name: "globex" });

    const traefik = await authoredChart(db, a.id, "traefik", [{ files: { "crds/ingressroutes.yaml": crd("ingressroutes.traefik.io") } }, {}]);
    await authoredChart(db, a.id, "billing-api");
    await cluster(db, a.id, { name: "prod-traefik-edge", environment: "dev" }, [{ chart: "traefik", version: "0.1.0" }]);
    await cluster(db, a.id, { name: "dev-a" });
    const { ref } = await createRollout(db, a.id, { chartId: traefik.chartId, toVersionId: traefik.versions[1]!.id, slice: {} }, a.owner);

    // Same names in the other organization.
    const traefikB = await authoredChart(db, b.id, "traefik", [{ files: { "crds/ingressroutes.yaml": crd("ingressroutes.traefik.io") } }, {}]);
    await cluster(db, b.id, { name: "prod-traefik-edge", environment: "dev" }, [{ chart: "traefik", version: "0.1.0" }]);
    const rolloutB = await createRollout(db, b.id, { chartId: traefikB.chartId, toVersionId: traefikB.versions[1]!.id, slice: {} }, b.owner);

    const hits = await search(db, a.id, "TRAEF");
    expect(hits.charts.map((c) => c.name)).toEqual(["traefik"]);
    expect(hits.charts[0]!.id).toBe(traefik.chartId);
    expect(hits.charts[0]!.latestVersion).toBe("0.2.0");
    expect(hits.crds.map((c) => c.name)).toEqual(["ingressroutes.traefik.io"]);
    expect(hits.clusters.map((c) => c.name)).toEqual(["prod-traefik-edge"]);
    expect(hits.clusters[0]!.driver).toBe("flux");
    // Rollouts match by the chart they roll out, too.
    expect(hits.rollouts).toEqual([{ ref, chart: "traefik", toVersion: "0.2.0", status: expect.any(String) }]);

    // Rollout refs.
    expect((await search(db, a.id, ref.toLowerCase())).rollouts.map((r) => r.ref)).toEqual([ref]);

    // Cross-org isolation: B's same-named rows have other ids and never leak into A's results (or vice versa).
    const hitsB = await search(db, b.id, "traefik");
    expect(hitsB.charts.map((c) => c.id)).toEqual([traefikB.chartId]);
    expect(hitsB.rollouts.map((r) => r.ref)).toEqual([rolloutB.ref]);
    expect(hitsB.clusters).toHaveLength(1);
    expect(hitsB.clusters[0]!.id).not.toBe(hits.clusters[0]!.id);
    expect((await search(db, b.id, "billing")).charts).toEqual([]);
    expect((await search(db, b.id, "dev-a")).clusters).toEqual([]);
  });

  test("caps results per kind, ranks prefix matches first, and treats % and _ literally", async () => {
    const db = await testDb();
    const a = await org(db);
    for (const name of ["web-one", "web-two", "web-three", "my-web"]) await authoredChart(db, a.id, name);
    await cluster(db, a.id, { name: "edge-1" });

    const capped = await search(db, a.id, "web", 2);
    expect(capped.charts).toHaveLength(2);
    expect(capped.charts.every((c) => c.name.startsWith("web-"))).toBe(true);
    expect((await search(db, a.id, "web", 500)).charts).toHaveLength(4);

    expect((await search(db, a.id, "%")).charts).toEqual([]);
    expect((await search(db, a.id, "_")).clusters).toEqual([]);
    expect((await search(db, a.id, "web_one")).charts).toEqual([]);
    expect((await search(db, a.id, "   ")).charts).toEqual([]);
  });

  test("finds CVEs, running images, releases (catalog or not) and issues; nothing from another organization", async () => {
    const db = await testDb();
    const a = await org(db, { name: "acme" });
    const b = await org(db, { name: "globex" });
    const D_CIL = `sha256:${"c".repeat(64)}`;
    const D_WEB = `sha256:${"a".repeat(64)}`;
    const D_B = `sha256:${"b".repeat(64)}`;
    await authoredChart(db, a.id, "web");
    const prod = await cluster(db, a.id, { name: "prod" }, [
      { chart: "cilium", version: "1.18.1", namespace: "kube-system", images: [{ image: "quay.io/cilium/cilium:v1.18.1", digest: D_CIL }] },
      { chart: "web", version: "0.1.0", images: [{ image: "ghcr.io/acme/web:1.0", digest: D_WEB }] },
    ]);
    await cluster(db, a.id, { name: "stage" }, [{ chart: "web", version: "0.1.0", images: [{ image: "ghcr.io/acme/web:1.0", digest: D_WEB }] }]);
    // Org B: its own cilium (another digest) and a CVE only it runs.
    await cluster(db, b.id, { name: "b-prod" }, [{ chart: "cilium", version: "1.17.0", namespace: "kube-system", images: [{ image: "quay.io/cilium/cilium:v1.17.0", digest: D_B }] }]);
    await createCluster(db, a.id, { name: "quiet-edge", driver: "flux" });
    await createCluster(db, b.id, { name: "quiet-b", driver: "flux" });

    const [webScan] = await db.insert(schema.imageScans).values({ digest: D_WEB, status: "ok", findingsTotal: 2 }).returning();
    await db.insert(schema.imageScanFindings).values([
      { scanId: webScan!.id, cve: "CVE-2026-1111", pkg: "openssl", installed: "3.0.1", severity: "high", title: "openssl: overflow" },
      { scanId: webScan!.id, cve: "CVE-2026-1112", pkg: "zlib", installed: "1.2", severity: "low" },
    ]);
    const [bScan] = await db.insert(schema.imageScans).values({ digest: D_B, status: "ok", findingsTotal: 1 }).returning();
    await db.insert(schema.imageScanFindings).values({ scanId: bScan!.id, cve: "CVE-2026-9999", pkg: "x", installed: "1", severity: "critical" });
    // Trivy Operator on prod reports CVE-2026-1111 as critical, and one more.
    await recordClusterVulnerabilities(db, prod.id, {
      reports: 1,
      truncated: false,
      items: [
        {
          namespace: "web",
          workloadKind: "ReplicaSet",
          workloadName: "web",
          container: "app",
          image: "ghcr.io/acme/web:1.0",
          digest: D_WEB,
          vulnerabilities: [
            { cve: "CVE-2026-1111", severity: "critical", pkg: "openssl", installed: "3.0.1", fixedIn: null },
            { cve: "CVE-2026-2222", severity: "medium", pkg: "curl", installed: "8", fixedIn: null },
          ],
        },
      ],
    });

    // CVEs: by id prefix, one hit each with its worst severity, case-insensitive; B's CVE is invisible to A.
    const cves = await search(db, a.id, "cve-2026-1");
    expect(cves.cves).toEqual([
      { id: "CVE-2026-1111", severity: "critical", title: "openssl: overflow" },
      { id: "CVE-2026-1112", severity: "low", title: null },
    ]);
    expect((await search(db, a.id, "CVE-2026-2222")).cves.map((c) => c.id)).toEqual(["CVE-2026-2222"]);
    expect((await search(db, a.id, "CVE-2026-9999")).cves).toEqual([]);
    expect((await search(db, b.id, "CVE-2026-9999")).cves.map((c) => c.id)).toEqual(["CVE-2026-9999"]);
    // A prefix, not a substring.
    expect((await search(db, a.id, "2026-1111")).cves).toEqual([]);

    // Images: repository (or path segment) prefix, tag, digest with or without sha256:; one hit per digest with its release count.
    expect((await search(db, a.id, "acme/web")).images).toEqual([{ key: D_WEB, display: "ghcr.io/acme/web:1.0", digest: D_WEB, releases: 2 }]);
    expect((await search(db, a.id, "cilium")).images.map((i) => i.key)).toEqual([D_CIL]);
    expect((await search(db, a.id, "v1.18")).images.map((i) => i.key)).toEqual([D_CIL]);
    expect((await search(db, a.id, "cccccc")).images.map((i) => i.key)).toEqual([D_CIL]);
    expect((await search(db, a.id, "sha256:aaaa")).images.map((i) => i.key)).toEqual([D_WEB]);
    expect((await search(db, a.id, "bbbbbb")).images).toEqual([]);
    expect((await search(db, b.id, "cilium")).images.map((i) => i.key)).toEqual([D_B]);
    expect((await search(db, a.id, "%")).images).toEqual([]);

    // Releases: out of the catalog too (cilium), with the cluster; B's cilium release isn't A's.
    expect((await search(db, a.id, "cilium")).releases).toEqual([{ clusterId: prod.id, cluster: "prod", managedBy: "flux", namespace: "kube-system", name: "cilium", chart: "cilium", version: "1.18.1", inCatalog: false }]);
    expect((await search(db, a.id, "web")).releases.map((r) => [r.cluster, r.inCatalog])).toEqual([
      ["prod", true],
      ["stage", true],
    ]);
    expect((await search(db, b.id, "cilium")).releases.map((r) => r.cluster)).toEqual(["b-prod"]);

    // Issues: by title, from three characters; another organization's silent agent never shows.
    const quiet = await search(db, a.id, "quiet");
    expect(quiet.issues.map((i) => i.title)).toEqual(["Agent on quiet-edge has never reported"]);
    expect(quiet.issues[0]!.kind).toBe("agent_silent");
    expect((await search(db, a.id, "qu")).issues).toEqual([]);
    expect((await search(db, b.id, "quiet")).issues.map((i) => i.title)).toEqual(["Agent on quiet-b has never reported"]);

    // A deregistered cluster drops out: its releases, images and CVEs (agent and Trivy Operator) no longer match.
    await deregisterCluster(db, a.id, prod.id, "prod", { kind: "person", id: a.owner.id, label: a.owner.name });
    const after = await search(db, a.id, "cilium");
    expect(after.releases).toEqual([]);
    expect(after.images).toEqual([]);
    expect((await search(db, a.id, "CVE-2026-2222")).cves).toEqual([]);
    expect((await search(db, a.id, "acme/web")).images.map((i) => i.releases)).toEqual([1]);
  });
});
