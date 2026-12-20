/**
 * The image version releases run, next to their chart version, on the cluster page / release panel
 * (getCluster) and the chart's Where it runs (blastRadius): images set by values (Flux image automation)
 * against the chart version's defaults, behind state with the newest version's id, organization scoping
 * and deregistered clusters left out.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { eq } from "drizzle-orm";

import { blastRadius } from "./blast-radius";
import { browseCharts } from "./list-browse";
import { deregisterCluster, getCluster } from "./clusters";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const D = (n: number) => `sha256:${String(n).repeat(64)}`;

async function defaultImages(db: Db, chartVersionId: string, refs: { repository: string; tag: string }[]) {
  await db.insert(schema.chartVersionImages).values(
    refs.map((r) => ({
      chartVersionId,
      ref: `ghcr.io/${r.repository}:${r.tag}`,
      registry: "ghcr.io",
      repository: r.repository,
      tag: r.tag,
      usedBy: [{ kind: "Deployment", name: "app", container: "app", init: false, hook: false }],
    })),
  );
}

describe.skipIf(!hasTestDb)("running image versions", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  async function setup() {
    const a = await org(db);
    const chart = await authoredChart(db, a.id, "vp", [{}, {}]);
    const [v1, v2] = chart.versions as [{ id: string; version: string }, { id: string; version: string }];
    await defaultImages(db, v1.id, [
      { repository: "acme/vp", tag: "v0.1.0" },
      { repository: "acme/vp", tag: "v0.1.0-api" },
    ]);
    await defaultImages(db, v2.id, [
      { repository: "acme/vp", tag: "v0.2.0" },
      { repository: "acme/vp", tag: "v0.2.0-api" },
    ]);
    const prod = await cluster(db, a.id, { name: "prod", environment: "prod" }, [
      {
        chart: "vp",
        version: v1.version,
        images: [
          { image: "ghcr.io/acme/vp:v0.2.0", digest: D(1) },
          { image: "ghcr.io/acme/vp:v0.2.0-api", digest: D(2), containers: ["api"] },
          { image: "docker.io/library/redis:7.2", digest: D(3), containers: ["cache"] },
        ],
      },
    ]);
    return { a, chart, v1, v2, prod };
  }

  test("the cluster page: chart version, images set by values, app-current with the newest version's id", async () => {
    const { a, chart, v2, prod } = await setup();
    const c = await getCluster(db, a.id, prod.id);
    const r = c.releases.find((x) => x.name === "vp")!;
    expect(r.version).toBe("0.1.0");
    // The two chart versions differ only in version (and image tags): app-current via image automation, not behind.
    expect(r.catalog).toMatchObject({ chartId: chart.chartId, behind: false, latestVersion: v2.version, latestVersionId: v2.id, currency: { state: "app-current", images: "v0.2.0", basis: "files", changedFiles: [] } });
    expect(r.runningImages).toEqual({
      version: "v0.2.0",
      mixed: false,
      images: ["ghcr.io/acme/vp:v0.2.0", "ghcr.io/acme/vp:v0.2.0-api"],
      digestOnly: false,
      differsFromChartDefaults: true,
      matchesLatestDefaults: true,
    });
  });

  test("images current but the newer chart changes a template: behind, with the files that changed", async () => {
    const a = await org(db);
    const chart = await authoredChart(db, a.id, "vp", [{}, { files: { "templates/extra.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: extra\n" } }]);
    const [v1, v2] = chart.versions as [{ id: string; version: string }, { id: string; version: string }];
    await defaultImages(db, v1.id, [{ repository: "acme/vp", tag: "v0.1.0" }]);
    await defaultImages(db, v2.id, [{ repository: "acme/vp", tag: "v0.2.0" }]);
    const prod = await cluster(db, a.id, { name: "prod" }, [{ chart: "vp", version: v1.version, images: [{ image: "ghcr.io/acme/vp:v0.2.0", digest: D(1) }] }]);
    const r = (await getCluster(db, a.id, prod.id)).releases[0]!;
    expect(r.catalog).toMatchObject({ behind: true, currency: { state: "templates-behind", images: "v0.2.0", basis: "files", changedFiles: ["templates/extra.yaml"] } });
    // The Charts list counts it as behind.
    const row = (await browseCharts(db, a.id, { facets: {}, ranges: {} })).rows.find((x) => x.name === "vp")!;
    expect(row).toMatchObject({ behind: true, behindReleases: 1, appCurrentReleases: 0 });
  });

  test("Charts list: app-current releases aren't behind, so the behind filter leaves the chart out", async () => {
    const { a } = await setup();
    // A second, plainly behind release of another chart (its images are the old defaults).
    const other = await authoredChart(db, a.id, "api", [{}, {}]);
    await cluster(db, a.id, { name: "edge" }, [{ chart: "api", version: other.versions[0]!.version }]);
    const all = await browseCharts(db, a.id, { facets: {}, ranges: {} });
    expect(all.rows.find((x) => x.name === "vp")).toMatchObject({ releases: 1, behind: false, behindReleases: 0, appCurrentReleases: 1, running: [{ version: "0.1.0", releases: 1, behind: false, appCurrent: 1 }] });
    expect(all.rows.find((x) => x.name === "api")).toMatchObject({ behind: true, behindReleases: 1 });
    expect(all.facets.behind!.values).toEqual([{ value: "1", count: 1 }]);
    const behind = await browseCharts(db, a.id, { facets: { behind: { op: "any", values: ["1"] } }, ranges: {} });
    expect(behind.rows.map((x) => x.name)).toEqual(["api"]);
  });

  test("without the chart files, images alone decide and say so", async () => {
    const { a, v1, prod } = await setup();
    await db.delete(schema.chartFiles).where(eq(schema.chartFiles.chartVersionId, v1.id));
    const r = (await getCluster(db, a.id, prod.id)).releases.find((x) => x.name === "vp")!;
    expect(r.catalog).toMatchObject({ behind: false, currency: { state: "app-current", basis: "images" } });
  });

  test("a release without reported images has none; one on its chart's defaults doesn't differ", async () => {
    const { a, v1 } = await setup();
    const quiet = await cluster(db, a.id, { name: "quiet" }, [{ chart: "vp", version: v1.version }]);
    expect((await getCluster(db, a.id, quiet.id)).releases[0]!.runningImages).toBeNull();
    const stock = await cluster(db, a.id, { name: "stock" }, [{ chart: "vp", version: v1.version, images: [{ image: "ghcr.io/acme/vp:v0.1.0", digest: D(4) }] }]);
    expect((await getCluster(db, a.id, stock.id)).releases[0]!.runningImages).toMatchObject({ version: "v0.1.0", differsFromChartDefaults: false, matchesLatestDefaults: false });
  });

  test("Where it runs: per release image versions and the newest version; deregistered clusters left out", async () => {
    const { a, chart, v2, prod } = await setup();
    const other = await cluster(db, a.id, { name: "old" }, [{ chart: "vp", version: "0.1.0", images: [{ image: "ghcr.io/acme/vp:v0.0.9", digest: D(5) }] }]);
    await deregisterCluster(db, a.id, other.id, "old", { kind: "person", id: a.owner.id, label: a.owner.name });
    const b = await blastRadius(db, a.id, { chartId: chart.chartId });
    expect(b.latest).toEqual({ id: v2.id, version: v2.version });
    const rows = b.environments.flatMap((e) => e.clusters);
    expect(rows.map((r) => r.clusterId)).toEqual([prod.id]);
    expect(rows[0]!.runningImages).toMatchObject({ version: "v0.2.0", differsFromChartDefaults: true, matchesLatestDefaults: true });
  });

  test("another organization: NOT_FOUND, and its same-named chart and clusters don't leak in", async () => {
    const { a, chart, prod } = await setup();
    const b = await org(db);
    await authoredChart(db, b.id, "vp", [{}], { appVersion: "9.9.9" });
    const theirs = await cluster(db, b.id, { name: "theirs" }, [{ chart: "vp", version: "0.1.0", images: [{ image: "ghcr.io/acme/vp:v9.9.9", digest: D(6) }] }]);
    await expect(getCluster(db, b.id, prod.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(blastRadius(db, b.id, { chartId: chart.chartId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const mine = await blastRadius(db, a.id, { chartId: chart.chartId });
    expect(mine.environments.flatMap((e) => e.clusters).map((r) => r.clusterId)).toEqual([prod.id]);
    const r = (await getCluster(db, b.id, theirs.id)).releases[0]!;
    // Their release is judged by their own 0.1.0 (no default images recorded, appVersion 9.9.9), never by our chart's images.
    expect(r.runningImages).toMatchObject({ version: "v9.9.9", differsFromChartDefaults: false, matchesLatestDefaults: null });
  });
});
