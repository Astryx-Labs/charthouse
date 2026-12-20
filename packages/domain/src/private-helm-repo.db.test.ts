/**
 * Private Helm repos end to end: import with a source secret (its name is
 * saved on the source, never its content), sync with the same credentials,
 * and the secret's organization binding.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { createTarGzip } from "nanotar";

import { listSourceSync, sourceSyncTick } from "./automation";
import { getChart, importFromHelmRepo } from "./charts";
import type { FetchLike } from "./helm-repo";
import type { SourceDeps } from "./source-credentials";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { blobs, org } from "./testing/fixtures";

const REPO = "https://charts.acme.example/private";
const BASIC = `Basic ${Buffer.from("robot:s3cret").toString("base64")}`;

describe.skipIf(!hasTestDb)("private Helm repos (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  function privateRepo() {
    const published = ["1.0.0"];
    const seen: [string, string | null][] = [];
    const fetch: FetchLike = async (url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      seen.push([url, authorization]);
      if (new URL(url).host === "charts.acme.example" && authorization !== BASIC) return new Response("unauthorized", { status: 401 });
      const path = new URL(url).pathname;
      if (path === "/private/index.yaml") {
        const entries = published.map((v) => `    - name: api\n      version: ${v}\n      urls: [https://downloads.example/api-${v}.tgz]`).join("\n");
        return new Response(`apiVersion: v1\nentries:\n  api:\n${entries}\n`);
      }
      const m = /^\/api-(.+)\.tgz$/.exec(path);
      if (m) return new Response(new Blob([(await createTarGzip([{ name: "api/Chart.yaml", data: `apiVersion: v2\nname: api\nversion: ${m[1]}\n` }])) as BlobPart]));
      return new Response("not found", { status: 404 });
    };
    return { fetch, seen, published };
  }

  const secrets = (orgs?: string): SourceDeps => ({
    readSecret: async (ref, key) => (ref === "acme-charts" ? ({ username: "robot", password: "s3cret", hosts: "charts.acme.example", ...(orgs ? { orgs } : {}) } as Record<string, string>)[key] ?? null : null),
  });

  test("import with a source secret, then sync with it; the credential only reaches the repo host", async () => {
    const db = await testDb();
    const o = await org(db);
    const repo = privateRepo();
    const deps = { ...secrets(), fetch: repo.fetch };

    // Without credentials the repo refuses.
    const anonymous = await importFromHelmRepo(db, o.id, blobs, { repoUrl: REPO, chart: "api" }, undefined, { fetch: repo.fetch }).catch((e: Error) => e);
    expect(anonymous).toBeInstanceOf(Error);

    const out = await importFromHelmRepo(db, o.id, blobs, { repoUrl: REPO, chart: "api", credentialsRef: "acme-charts" }, undefined, deps);
    expect(out).toMatchObject({ name: "api", version: "1.0.0", created: true });
    const [src] = await db.select().from(schema.chartSources).where(eq(schema.chartSources.organizationId, o.id));
    expect(src!.credentialsRef).toBe("acme-charts");
    expect(JSON.stringify(src)).not.toContain("s3cret");
    // The chart URL is on another host: fetched without the credentials.
    expect(repo.seen.filter(([u]) => u.startsWith("https://downloads.example/")).every(([, a]) => a === null)).toBe(true);

    // A re-import without naming the secret keeps using the saved one.
    expect((await importFromHelmRepo(db, o.id, blobs, { repoUrl: REPO, chart: "api" }, undefined, deps)).created).toBe(false);

    repo.published.push("1.1.0");
    expect(await sourceSyncTick(db, blobs, { sources: deps, now: new Date(Date.now() + 7 * 3_600_000) })).toEqual({ sources: 1, imported: 1, failed: 0 });
    expect((await getChart(db, o.id, out.chartId)).versions.map((v) => v.version).sort()).toEqual(["1.0.0", "1.1.0"]);
    expect((await listSourceSync(db, o.id))[0]).toMatchObject({ kind: "helm_repo", credentialsRef: "acme-charts", git: null });
  });

  test("a secret bound to other organizations is NOT_FOUND, and nothing is fetched", async () => {
    const db = await testDb();
    const o = await org(db);
    const repo = privateRepo();
    const err = await importFromHelmRepo(db, o.id, blobs, { repoUrl: REPO, chart: "api", credentialsRef: "acme-charts" }, undefined, { ...secrets("globex"), fetch: repo.fetch }).catch((e: Error & { code?: string }) => e);
    expect((err as { code?: string }).code).toBe("NOT_FOUND");
    expect(repo.seen).toEqual([]);
  });
});
