/**
 * Pre-publish checks on drafts end to end: values-schema lint, publish gates, and draft renders through
 * the real renderer service (apps/renderer, in-process) running the fake helm (template and lint).
 */
import { beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";

import { createRenderer } from "../../../apps/renderer/src/server";
import { createAuthoredChart, getDraft, lintDraft, publishDraft, saveDraftFile } from "./authoring";
import { ingestReport } from "./clusters";
import { renderDraft } from "./draft-checks";
import { DomainError } from "./errors";
import type { RendererDeps } from "./render";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { blobs, cluster, org } from "./testing/fixtures";
import { saveLayer } from "./values";

setDefaultTimeout(30_000);

const FAKE_HELM = join(import.meta.dir, "..", "..", "..", "apps", "renderer", "test", "fake-helm.ts");
const TOKEN = "d".repeat(40);
let renderer: RendererDeps;
let requests: { path: string; body: any }[] = [];

beforeAll(() => {
  chmodSync(FAKE_HELM, 0o755);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "draft-checks-")));
  const service = createRenderer({ token: TOKEN, helmBin: FAKE_HELM, tmpDir: tmp, timeoutMs: 10_000, maxOutputBytes: 1 << 20, maxYamlBytes: 1 << 20, maxArchiveBytes: 20 << 20, maxValuesBytes: 1 << 20, concurrency: 2, queue: 16 });
  renderer = {
    url: "http://renderer.test",
    token: TOKEN,
    blobs,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      requests.push({ path: new URL(req.url).pathname, body: JSON.parse(await req.clone().text()) });
      return service.fetch(req);
    }) as typeof fetch,
  };
});

const lineOf = (source: string, prefix: string) => source.split("\n").findIndex((l) => l.startsWith(prefix)) + 1;
const notFound = async (p: Promise<unknown>) => {
  const err = await p.catch((e) => e);
  expect(err).toBeInstanceOf(DomainError);
  expect((err as DomainError).code).toBe("NOT_FOUND");
};
const invalid = async (p: Promise<unknown>) => {
  const err = (await p.catch((e) => e)) as DomainError;
  expect(err).toBeInstanceOf(DomainError);
  expect(err.code).toBe("INVALID_CHART");
  return err as DomainError & { data: { problems: { field: string; message: string }[] } };
};

describe.skipIf(!hasTestDb)("draft checks (database, fake helm)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
    requests = [];
  });

  async function draftOf(name = "web") {
    const db = await testDb();
    const o = await org(db);
    const { chartId, draftId } = await createAuthoredChart(db, o.id, { template: "web", name, image: "ghcr.io/acme/web" });
    const valuesYaml = (await getDraft(db, o.id, draftId)).files.find((f) => f.path === "values.yaml")!.content;
    return { db, o, chartId, draftId, valuesYaml };
  }

  test("values.yaml is validated against values.schema.json: errors with paths and lines, and they block publish", async () => {
    const { db, o, draftId, valuesYaml } = await draftOf();
    expect((await lintDraft(db, o.id, draftId)).filter((p) => p.source === "schema")).toEqual([]);

    await saveDraftFile(db, o.id, draftId, "values.yaml", valuesYaml.replace(/^replicaCount: \d+/m, "replicaCount: two"));
    const problems = (await lintDraft(db, o.id, draftId)).filter((p) => p.source === "schema");
    expect(problems).toEqual([{ path: "values.yaml", severity: "error", message: "replicaCount: must be integer", line: lineOf(valuesYaml, "replicaCount:"), source: "schema" }]);

    const err = await invalid(publishDraft(db, o.id, blobs, draftId, "patch"));
    expect(err.data.problems).toContainEqual({ field: "values.yaml", message: "replicaCount: must be integer" });
    const [row] = await db.select({ status: schema.chartVersions.status }).from(schema.chartVersions).where(eq(schema.chartVersions.id, draftId));
    expect(row!.status).toBe("draft");

    await saveDraftFile(db, o.id, draftId, "values.schema.json", "{ not json");
    expect((await lintDraft(db, o.id, draftId)).find((p) => p.path === "values.schema.json")).toMatchObject({ severity: "error", message: expect.stringContaining("Not valid JSON") });
  });

  test("publish without a renderer proceeds with a note; with one, helm lint errors block and a clean chart publishes", async () => {
    const { db, o, draftId, valuesYaml } = await draftOf();
    // helm lint finding [ERROR]: blocked, nothing stored.
    await saveDraftFile(db, o.id, draftId, "values.yaml", `${valuesYaml}fake:\n  lint: error\n  probe: false\n`);
    const err = await invalid(publishDraft(db, o.id, blobs, draftId, "patch", { renderer }));
    expect(err.data.problems.some((p) => p.message.startsWith("helm lint:") && p.message.includes("nil pointer"))).toBe(true);
    expect(requests.map((r) => r.path).sort()).toEqual(["/lint", "/render"]);
    expect(requests.find((r) => r.path === "/lint")!.body.release).toEqual({ name: "web", namespace: "default" });

    // The render failing (Helm would fail to install): blocked.
    await saveDraftFile(db, o.id, draftId, "values.yaml", `${valuesYaml}fake:\n  mode: fail\n`);
    const failed = await invalid(publishDraft(db, o.id, blobs, draftId, "patch", { renderer }));
    expect(failed.data.problems.some((p) => p.message.startsWith("helm template:"))).toBe(true);

    // Clean: published, no notes.
    await saveDraftFile(db, o.id, draftId, "values.yaml", `${valuesYaml}fake:\n  lint: warning\n  probe: false\n`);
    const ok = await publishDraft(db, o.id, blobs, draftId, "patch", { renderer });
    expect(ok).toMatchObject({ version: "0.1.0", notes: [] });

    // No renderer: proceeds, and says what wasn't checked.
    const { db: db2, o: o2, draftId: d2 } = await draftOf("api");
    const out = await publishDraft(db2, o2.id, blobs, d2, "patch");
    expect(out.notes).toEqual([expect.stringContaining("helm lint and the render check were skipped")]);
  });

  test("a renderer that's down doesn't block publish: notes say what was skipped", async () => {
    const { db, o, draftId } = await draftOf();
    const down: RendererDeps = { ...renderer, fetch: (async () => { throw new Error("connection refused"); }) as unknown as typeof fetch };
    const out = await publishDraft(db, o.id, blobs, draftId, "patch", { renderer: down });
    expect(out.notes.length).toBe(2);
    expect(out.notes.join(" ")).toContain("connection refused");
  });

  test("render a draft for a cluster: values layers merged in order, the cluster's Capabilities and release; checks on the result", async () => {
    const { db, o, chartId, draftId, valuesYaml } = await draftOf();
    await saveDraftFile(db, o.id, draftId, "values.yaml", `${valuesYaml}fake:\n  probe: false\n  image: web:1\n  secret:\n    password: from-values-x1\n`);
    const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
    await ingestReport(db, prod.id, { agentVersion: "test", kubeVersion: "v1.33.5", releases: [{ namespace: "shop", name: "storefront", chart: "web", version: "0.0.9", appVersion: null, status: "deployed", revision: 1, managedBy: "flux", updatedAt: null }], crds: [] });
    await saveLayer(db, o.id, { chartId, scope: { kind: "environment", value: "prod" }, valuesYaml: "replicaCount: 3\nfake:\n  legacyIngress: true\n", updatedBy: "alice" });
    await saveLayer(db, o.id, { chartId, scope: { kind: "cluster", value: prod.id }, valuesYaml: "replicaCount: lots\nfake:\n  image: web:2\n", updatedBy: "alice" });

    const out = await renderDraft(db, o.id, renderer, { draftId, clusterId: prod.id });
    expect(out.status).toBe("ok");
    expect(out.valuesSources).toEqual(["values.yaml", "environment prod", "cluster prod-a"]);
    expect(out.release).toEqual({ name: "storefront", namespace: "shop" });
    expect(out.cluster).toMatchObject({ name: "prod-a", kubeVersion: "v1.33.5" });
    expect(out.version).toBe("0.1.0-draft");

    // The request: packaged draft, merged values (cluster layer last), the cluster's kube version.
    const render = requests.find((r) => r.path === "/render")!.body;
    expect(render.release).toEqual({ name: "storefront", namespace: "shop" });
    expect(render.capabilities.kubeVersion).toBe("v1.33.5");
    const values = parse(render.values);
    expect(values.replicaCount).toBe("lots");
    expect(values.fake).toMatchObject({ image: "web:2", legacyIngress: true, probe: false });
    expect(values.image.repository).toBe("ghcr.io/acme/web");
    expect(Buffer.from(render.archive, "base64").subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    expect(requests.find((r) => r.path === "/lint")!.body.capabilities).toEqual({ kubeVersion: "v1.33.5", apiVersions: [] });

    // Schema: the cluster layer's bad replicaCount is its own.
    expect(out.schema).toEqual([{ source: "cluster prod-a", path: "replicaCount", message: "must be integer", line: null }]);
    // Documents with Secrets redacted; checks on the rendered objects.
    expect(out.documents.map((d) => `${d.kind}/${d.name}`)).toEqual(["Deployment/storefront", "Ingress/storefront", "Secret/storefront-secret"]);
    expect(JSON.stringify(out)).not.toContain("from-values-x1");
    expect(out.removedApis).toEqual([{ apiVersion: "extensions/v1beta1", kind: "Ingress", name: "storefront", namespace: "shop", removedIn: "1.22", replacement: "networking.k8s.io/v1", removed: true }]);
    expect(out.misconfigurations.map((m) => m.rule)).toContain("run-as-root");
    expect(out.lint.status).toBe("ok");
  });

  test("render with the chart's defaults and a chosen kube version; without a renderer, schema checks still run", async () => {
    const { db, o, draftId, valuesYaml } = await draftOf();
    await saveDraftFile(db, o.id, draftId, "values.yaml", `${valuesYaml}fake:\n  probe: false\n  legacyIngress: true\n`);
    const out = await renderDraft(db, o.id, renderer, { draftId, kubeVersion: "1.21.0" });
    expect(out.release).toEqual({ name: "web", namespace: "default" });
    expect(out.valuesSources).toEqual(["values.yaml"]);
    expect(requests.find((r) => r.path === "/render")!.body.capabilities).toEqual({ kubeVersion: "1.21.0", apiVersions: [] });
    expect(out.removedApis[0]).toMatchObject({ kind: "Ingress", removed: false });

    await saveDraftFile(db, o.id, draftId, "values.yaml", valuesYaml.replace(/^replicaCount: \d+/m, "replicaCount: -1"));
    const off = await renderDraft(db, o.id, null, { draftId });
    expect(off.status).toBe("not_configured");
    expect(off.schema).toEqual([{ source: "values.yaml", path: "replicaCount", message: "must be >= 0", line: lineOf(valuesYaml, "replicaCount:") }]);
  });

  test("another organization's draft or cluster is NOT_FOUND", async () => {
    const { db, o, draftId } = await draftOf();
    const other = await org(db, { name: "Other" });
    const theirs = await cluster(db, other.id, { name: "theirs" });
    await notFound(renderDraft(db, other.id, renderer, { draftId }));
    await notFound(renderDraft(db, o.id, renderer, { draftId, clusterId: theirs.id }));
    await notFound(publishDraft(db, other.id, blobs, draftId, "patch", { renderer }));
    expect(requests).toEqual([]);
  });
});
