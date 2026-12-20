/**
 * Image watches end to end: an authored chart follows an image in a (fake)
 * registry and gets a new chart version when the image moves.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";

import { discardDraft, newDraft } from "./authoring";
import { getChartFile } from "./charts";
import { checkWatch, createWatch, listEvents, type WatchInput } from "./images";
import { createRegistry, listPublications } from "./oci";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, org } from "./testing/fixtures";
import { fakeOciRegistry, REGISTRY_HOST } from "./testing/registry";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const IMAGE = "acme/billing-api";

/** billing-api 0.1.0 (authored), an image registry on the fake host, and a watch on acme/billing-api. */
async function watched(db: Db, input: Partial<WatchInput> = {}) {
  const o = await org(db);
  const chart = await authoredChart(db, o.id, "billing-api", [{}]);
  const reg = fakeOciRegistry();
  const images = await createRegistry(db, o.id, { name: "images", url: `oci://${REGISTRY_HOST}` });
  const watch = await createWatch(db, o.id, { chartId: chart.chartId, registryId: images.id, repository: IMAGE, policy: { kind: "semver", range: ">=1.0.0" }, ...input }, "alice");
  const check = () => checkWatch(db, o.id, blobs, reg.imageDeps, watch.id, { actor: "test" });
  return { o, chart, reg, watch, check };
}

const file = async (db: Db, orgId: string, chartVersionId: string, path: string) => (await getChartFile(db, orgId, chartVersionId, path)).content;

describe.skipIf(!hasTestDb)("image watches (database + fake registry)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("the first build pins tag@digest in values.yaml, keeps its comments, sets appVersion and bumps the version", async () => {
    const db = await testDb();
    const { o, reg, check } = await watched(db);
    reg.tag(IMAGE, "1.0.0", D2);
    reg.tag(IMAGE, "1.4.0", D1);

    const out = await check();
    expect(out.result).toBe("published");
    expect(out.version).toBe("0.1.1");
    expect(out.tag).toBe("1.4.0");

    const values = await file(db, o.id, out.chartVersionId!, "values.yaml");
    expect(values).toContain(`tag: "1.4.0@${D1}"`);
    expect(values).toContain("# Default values for billing-api.");
    expect(values).toContain("# Defaults to the chart's appVersion.");
    const chartYaml = await file(db, o.id, out.chartVersionId!, "Chart.yaml");
    expect(chartYaml).toContain('appVersion: "1.4.0"');
    expect(chartYaml).toContain("version: 0.1.1");
    expect(chartYaml).toContain("# Set by Charthouse when the draft is published.");
  });

  test("the same digest again is unchanged and builds nothing", async () => {
    const db = await testDb();
    const { o, watch, reg, check } = await watched(db);
    reg.tag(IMAGE, "1.4.0", D1);
    expect((await check()).result).toBe("published");

    const again = await check();
    expect(again.result).toBe("unchanged");
    expect(again.chartVersionId).toBeNull();
    expect((await listEvents(db, o.id, watch.id)).filter((e) => e.result === "published")).toHaveLength(1);
  });

  test("an open human draft makes the watch wait; it builds once the draft is discarded", async () => {
    const db = await testDb();
    const { o, chart, reg, check } = await watched(db);
    reg.tag(IMAGE, "1.4.0", D1);
    const { draftId } = await newDraft(db, o.id, chart.chartId);

    const waiting = await check();
    expect(waiting.result).toBe("waiting");
    expect(waiting.message).toMatch(/a draft is open/);
    // The person's draft is left as it was.
    expect(await file(db, o.id, draftId, "values.yaml")).toContain('tag: ""');

    await discardDraft(db, o.id, draftId);
    expect((await check()).result).toBe("published");
  });

  test("a tracked tag whose digest moves builds a new version", async () => {
    const db = await testDb();
    const { o, reg, check } = await watched(db, { policy: { kind: "track", tag: "main" } });
    reg.tag(IMAGE, "main", D1);
    expect((await check()).version).toBe("0.1.1");

    reg.tag(IMAGE, "main", D2);
    const moved = await check();
    expect(moved.result).toBe("published");
    expect(moved.version).toBe("0.1.2");
    expect(await file(db, o.id, moved.chartVersionId!, "values.yaml")).toContain(`tag: "main@${D2}"`);
  });

  test("with a publish target, the built version is pushed to the chart registry and recorded", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    const reg = fakeOciRegistry();
    const images = await createRegistry(db, o.id, { name: "images", url: `oci://${REGISTRY_HOST}` });
    const charts = await createRegistry(db, o.id, { name: "charts", url: `oci://${REGISTRY_HOST}/charts` });
    const watch = await createWatch(db, o.id, { chartId: chart.chartId, registryId: images.id, repository: IMAGE, policy: { kind: "semver", range: "^1" }, publishRegistryId: charts.id }, "alice");
    reg.tag(IMAGE, "1.4.0", D1);

    const out = await checkWatch(db, o.id, blobs, reg.imageDeps, watch.id, { actor: "test" });
    expect(out.message).toContain(`pushed oci://${REGISTRY_HOST}/charts/billing-api:0.1.1`);
    expect(reg.pushed()).toContain("charts/billing-api:0.1.1");
    const pubs = await listPublications(db, o.id, chart.chartId);
    expect(pubs.map((p) => [p.version, p.registry, p.ref])).toEqual([["0.1.1", "charts", `oci://${REGISTRY_HOST}/charts/billing-api:0.1.1`]]);
    expect(pubs[0]!.publishedBy).toBe("image watch (test)");
  });
});
