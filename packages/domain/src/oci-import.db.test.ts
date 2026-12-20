import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { createTarGzip } from "nanotar";

import { MAX_ARCHIVE_BYTES } from "./archive";
import { listSourceSync, recentLog, sourceSyncTick } from "./automation";
import { exportChartVersion, getChart, listCharts } from "./charts";
import { createRegistry, MEDIA, type OciDeps } from "./oci";
import { importFromOci, ociChartVersions } from "./oci-import";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { blobs, crd, org } from "./testing/fixtures";
import { BLOB_HOST, fakeOciRegistry, REGISTRY_HOST } from "./testing/registry";

const REF = `oci://${REGISTRY_HOST}/charts/podinfo`;

const tgz = async (version: string, opts: { name?: string; crds?: string } = {}) => {
  const name = opts.name ?? "podinfo";
  return (await createTarGzip([
    { name: `${name}/Chart.yaml`, data: `apiVersion: v2\nname: ${name}\nversion: ${version}\nappVersion: "6.7"\n` },
    { name: `${name}/values.yaml`, data: "replicaCount: 1\n" },
    ...(opts.crds ? [{ name: `${name}/crds/crd.yaml`, data: opts.crds }] : []),
  ])) as Uint8Array;
};

/** Credentials as registry-auth.ts would read them from the secret named by credentialsRef. */
const withSecret = (base: OciDeps, ref: string, creds: { username: string; password: string }): OciDeps => ({
  ...base,
  credentials: async (conn) => (conn.credentialsRef === ref ? { ...creds, hosts: [REGISTRY_HOST] } : null),
});
/** createRegistry's credentialsRef check, for a secret that allows the fake registry and every organization. */
const allowAnySecret = { checkCredentials: async () => {} };

describe.skipIf(!hasTestDb)("OCI chart import (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("versions are SemVer tags only, newest first, with _ mapped back to +, across tag list pages", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry({ tagPageSize: 2 });
    for (const tag of ["1.0.0", "1.10.0", "1.2.0", "2.0.0-rc.1", "1.10.0_build.3", "latest", "sha256-abc.sig"]) reg.chart("charts/podinfo", tag, await tgz(tag.replaceAll("_", "+")));

    const out = await ociChartVersions(db, o.id, reg.oci, { ref: REF });
    expect(out).toMatchObject({ ref: REF, chart: "podinfo", registry: null, total: 5, truncated: false });
    expect(out.versions.map((v) => [v.version, v.tag])).toEqual([
      ["2.0.0-rc.1", "2.0.0-rc.1"],
      ["1.10.0", "1.10.0"],
      ["1.10.0+build.3", "1.10.0_build.3"],
      ["1.2.0", "1.2.0"],
      ["1.0.0", "1.0.0"],
    ]);
    // Seven tags two per page: four pages via Link: rel="next".
    expect(reg.calls.filter((c) => c.endsWith("/tags/list")).length).toBe(4);

    await expect(ociChartVersions(db, o.id, reg.oci, { ref: "https://example.com/x" })).rejects.toMatchObject({ code: "INVALID_CHART" });
  });

  test("imports end to end: newest stable by default, an oci source, the original bytes kept, idempotent", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry();
    const v1 = await tgz("1.0.0", { crds: crd("widgets.example.com") });
    reg.chart("charts/podinfo", "1.0.0", v1);
    reg.chart("charts/podinfo", "1.1.0-rc.1", await tgz("1.1.0-rc.1"));

    const out = await importFromOci(db, o.id, blobs, reg.oci, { ref: REF });
    expect(out).toMatchObject({ name: "podinfo", version: "1.0.0", created: true, ref: `${REF}:1.0.0`, comparedTo: null });
    expect(out.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(out.crds.map((c) => c.name)).toEqual(["widgets.example.com"]);

    const [chart] = await listCharts(db, o.id);
    expect(chart!.source).toMatchObject({ kind: "oci", name: `${REGISTRY_HOST}/charts` });
    const [source] = await db.select().from(schema.chartSources).where(eq(schema.chartSources.id, chart!.source!.id));
    expect(source).toMatchObject({ kind: "oci", url: `oci://${REGISTRY_HOST}/charts`, credentialsRef: null });
    expect((await exportChartVersion(db, o.id, blobs, out.chartVersionId)).bytes).toEqual(v1);

    // A prerelease by name; then the same version again is "already imported".
    expect(await importFromOci(db, o.id, blobs, reg.oci, { ref: REF, version: "1.1.0-rc.1" })).toMatchObject({ version: "1.1.0-rc.1", created: true, comparedTo: "1.0.0" });
    expect(await importFromOci(db, o.id, blobs, reg.oci, { ref: `${REF}:1.0.0` })).toMatchObject({ version: "1.0.0", created: false });
    expect((await getChart(db, o.id, out.chartId)).versions.map((v) => v.version)).toEqual(["1.1.0-rc.1", "1.0.0"]);
    // Build metadata: version 1.2.0+meta lives under tag 1.2.0_meta.
    reg.chart("charts/podinfo", "1.2.0_meta", await tgz("1.2.0+meta"));
    expect(await importFromOci(db, o.id, blobs, reg.oci, { ref: REF, version: "1.2.0+meta" })).toMatchObject({ version: "1.2.0+meta", ref: `${REF}:1.2.0_meta` });

    await expect(importFromOci(db, o.id, blobs, reg.oci, { ref: REF, version: "9.9.9" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a digest mismatch, the wrong media types, an index and an oversized layer are refused before import", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry();
    const bytes = await tgz("1.0.0");
    const refuse = async (tag: string, message: RegExp, code = "INVALID_CHART") => {
      const err = (await importFromOci(db, o.id, blobs, reg.oci, { ref: REF, version: tag }).catch((e: unknown) => e)) as { code: string; message: string };
      expect(err.code).toBe(code);
      expect(err.message).toMatch(message);
    };

    reg.chart("charts/podinfo", "1.0.0", bytes, { layerDigest: `sha256:${"0".repeat(64)}` });
    await refuse("1.0.0", /doesn't match its digest/);

    reg.chart("charts/podinfo", "1.0.0", bytes, { configMediaType: "application/vnd.oci.image.config.v1+json" });
    await refuse("1.0.0", /isn't a Helm chart: its config is application\/vnd\.oci\.image\.config\.v1\+json/);

    reg.chart("charts/podinfo", "1.0.0", bytes, { layerMediaType: "application/tar+gzip" });
    await refuse("1.0.0", /has no application\/vnd\.cncf\.helm\.chart\.content\.v1\.tar\+gzip layer/);

    reg.manifest("charts/podinfo", "1.0.0", { schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [] }, "application/vnd.oci.image.index.v1+json");
    await refuse("1.0.0", /is an image index/);

    reg.chart("charts/podinfo", "1.0.0", bytes, { layerSize: MAX_ARCHIVE_BYTES + 1 });
    await refuse("1.0.0", /too large/);

    // The manifest understates the size: the download itself stops at the cap.
    const huge = new Uint8Array(MAX_ARCHIVE_BYTES + 1024);
    reg.chart("charts/podinfo", "1.0.0", huge, { layerSize: 100 });
    await refuse("1.0.0", /too large/);

    // A tag holding another chart, or another version.
    reg.chart("charts/podinfo", "1.0.0", await tgz("1.0.0", { name: "nginx" }));
    await refuse("1.0.0", /holds a chart named nginx/);
    reg.chart("charts/podinfo", "1.0.0", await tgz("1.0.1"));
    await refuse("1.0.0", /holds podinfo 1\.0\.1, not 1\.0\.0/);

    expect(await listCharts(db, o.id)).toEqual([]);
  });

  test("anonymous pulls use an anonymous token; a private repository needs the organization's registry credentials", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry({ auth: { username: "robot", password: "s3cret", privateRepos: ["private/app"] }, blobRedirect: true });
    reg.chart("charts/podinfo", "1.0.0", await tgz("1.0.0"));
    reg.chart("private/app", "2.0.0", await tgz("2.0.0", { name: "app" }));

    // Public: a token from the realm without credentials, and the redirected blob fetched without it.
    expect(await importFromOci(db, o.id, blobs, reg.oci, { ref: REF })).toMatchObject({ version: "1.0.0", created: true });
    expect(reg.requests.some((r) => r.path === "/token" && r.auth === "none")).toBe(true);
    expect(reg.requests.filter((r) => r.host === BLOB_HOST).map((r) => r.auth)).toEqual(["none"]);
    expect(reg.requests.some((r) => r.auth === "basic")).toBe(false);

    // Private without a registry: refused.
    const privateRef = `oci://${REGISTRY_HOST}/private/app`;
    await expect(importFromOci(db, o.id, blobs, reg.oci, { ref: privateRef })).rejects.toMatchObject({ code: "SOURCE_UNREACHABLE" });

    // With a registry on the host whose credentialsRef names a secret: allowed; Basic only ever goes to the token realm.
    await createRegistry(db, o.id, { name: "private", url: `oci://${REGISTRY_HOST}/private`, credentialsRef: "registry-robot" }, allowAnySecret);
    const deps = withSecret(reg.oci, "registry-robot", { username: "robot", password: "s3cret" });
    expect(await ociChartVersions(db, o.id, deps, { ref: privateRef })).toMatchObject({ registry: "private", versions: [{ version: "2.0.0" }] });
    expect(await importFromOci(db, o.id, blobs, deps, { ref: privateRef })).toMatchObject({ name: "app", version: "2.0.0", created: true });
    expect(new Set(reg.requests.filter((r) => r.auth === "basic").map((r) => r.path))).toEqual(new Set(["/token"]));
    expect(reg.requests.filter((r) => r.host === BLOB_HOST).every((r) => r.auth === "none")).toBe(true);

    // Nothing secret is stored: sources keep no credentials.
    const sources = await db.select().from(schema.chartSources).where(eq(schema.chartSources.organizationId, o.id));
    expect(sources.map((s) => s.credentialsRef)).toEqual([null, null]);
  });

  test("source sync imports a newer tag from an OCI source", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry();
    reg.chart("charts/podinfo", "1.0.0", await tgz("1.0.0"));
    const first = await importFromOci(db, o.id, blobs, reg.oci, { ref: REF });

    const [src] = await listSourceSync(db, o.id);
    expect(src).toMatchObject({ kind: "oci", url: `oci://${REGISTRY_HOST}/charts`, charts: ["podinfo"] });

    // Upstream publishes 1.1.0 (and a prerelease, which sync skips without a range).
    reg.chart("charts/podinfo", "1.1.0", await tgz("1.1.0"));
    reg.chart("charts/podinfo", "1.2.0-rc.1", await tgz("1.2.0-rc.1"));
    expect(await sourceSyncTick(db, blobs, { oci: reg.oci })).toEqual({ sources: 1, imported: 1, failed: 0 });
    expect((await getChart(db, o.id, first.chartId)).versions.map((v) => v.version)).toEqual(["1.1.0", "1.0.0"]);
    expect((await listSourceSync(db, o.id))[0]!.lastResult).toBe("Imported podinfo 1.1.0");
    expect((await recentLog(db, o.id)).map((l) => [l.rule, l.subject])).toEqual([["source-sync", "podinfo 1.1.0"]]);

    // Not due again until its interval has passed.
    expect(await sourceSyncTick(db, blobs, { oci: reg.oci })).toEqual({ sources: 0, imported: 0, failed: 0 });
  });

  test("organizations are isolated: separate charts and sources, and one organization's registry credentials never serve another", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const reg = fakeOciRegistry({ auth: { username: "robot", password: "s3cret", privateRepos: ["private/app"] } });
    reg.chart("charts/podinfo", "1.0.0", await tgz("1.0.0"));
    reg.chart("private/app", "2.0.0", await tgz("2.0.0", { name: "app" }));
    await createRegistry(db, a.id, { name: "private", url: `oci://${REGISTRY_HOST}/private`, credentialsRef: "registry-robot" }, allowAnySecret);
    const deps = withSecret(reg.oci, "registry-robot", { username: "robot", password: "s3cret" });

    const privateRef = `oci://${REGISTRY_HOST}/private/app`;
    expect(await importFromOci(db, a.id, blobs, deps, { ref: privateRef })).toMatchObject({ created: true });
    await expect(importFromOci(db, b.id, blobs, deps, { ref: privateRef })).rejects.toMatchObject({ code: "SOURCE_UNREACHABLE" });
    await expect(ociChartVersions(db, b.id, deps, { ref: privateRef })).rejects.toMatchObject({ code: "SOURCE_UNREACHABLE" });

    const inA = await importFromOci(db, a.id, blobs, deps, { ref: REF });
    const inB = await importFromOci(db, b.id, blobs, deps, { ref: REF });
    expect(inB.created).toBe(true);
    expect(inB.chartId).not.toBe(inA.chartId);
    expect((await listCharts(db, b.id)).map((c) => c.name)).toEqual(["podinfo"]);
    expect((await listSourceSync(db, b.id)).map((s) => s.charts)).toEqual([["podinfo"]]);
    await expect(getChart(db, b.id, inA.chartId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

test("media types match what Helm pushes", () => {
  expect(MEDIA).toEqual({
    manifest: "application/vnd.oci.image.manifest.v1+json",
    config: "application/vnd.cncf.helm.config.v1+json",
    chart: "application/vnd.cncf.helm.chart.content.v1.tar+gzip",
  });
});
