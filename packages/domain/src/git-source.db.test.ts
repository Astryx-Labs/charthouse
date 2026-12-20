/**
 * Git chart sources against a real database and a fake GitHub: import with
 * the commit as provenance, credentials only to the forge's API host, sync
 * (new version on a bump, nothing on an unchanged chart, a refusal when the
 * same version's files change), and organization scoping.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { createTarGzip } from "nanotar";

import { listSourceSync, saveSourceSync, sourceSyncTick } from "./automation";
import { getChart } from "./charts";
import { createRepo } from "./gitops";
import { importFromGit, syncGitSource } from "./git-source";
import type { SourceDeps } from "./source-credentials";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { blobs, org } from "./testing/fixtures";
import { chartFiles, fakeGithub, type FakeForge } from "./testing/git-forge";

const HOUR = 3_600_000;
const REPO = "https://github.com/acme/charts";

async function rejection(p: Promise<unknown>) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  return err as Error & { code?: string };
}

describe.skipIf(!hasTestDb)("Git chart sources (database)", () => {
  let db: Db;
  let forge: FakeForge;
  let deps: SourceDeps;

  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
    forge = fakeGithub();
    deps = {
      fetch: forge.fetch,
      readSecret: async (ref, key) => (ref === "acme-git" ? ({ token: "ghp_test", hosts: "github.com" } as Record<string, string>)[key] ?? null : null),
    };
  });

  test("imports the chart directory at a ref as a normal version, with the commit as provenance", async () => {
    const o = await org(db);
    const sha = forge.push("main", chartFiles("charts/demo", "1.0.0", { "crds/widgets.yaml": crd("widgets") }));
    const out = await importFromGit(db, o.id, blobs, deps, { repoUrl: `${REPO}.git`, ref: "main", path: "charts/demo" });
    expect(out).toMatchObject({ name: "demo", version: "1.0.0", created: true, commit: sha, source: "github.com/acme/charts/charts/demo@main" });
    expect(out.crds.map((c) => c.name)).toEqual(["widgets.example.com"]);

    const [v] = await db.select().from(schema.chartVersions).where(eq(schema.chartVersions.id, out.chartVersionId));
    expect(v!.provenance).toMatchObject({ kind: "git", repo: REPO, ref: "main", path: "charts/demo", commit: sha });
    expect(await blobs.get(v!.digest!)).not.toBeNull();
    const chart = await getChart(db, o.id, out.chartId);
    expect(chart.source).toMatchObject({ kind: "git", name: "github.com/acme/charts/charts/demo@main" });
    expect(chart.files.map((f) => f.path)).toContain("templates/deployment.yaml");
    expect(chart.files.map((f) => f.path)).not.toContain("README.md");

    const [src] = await listSourceSync(db, o.id);
    expect(src).toMatchObject({ kind: "git", url: REPO, credentialsRef: null, git: { ref: "main", path: "charts/demo", auth: "none", lastCommit: sha, refusal: null } });

    // Re-importing the same commit is a no-op.
    expect((await importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "charts/demo" })).created).toBe(false);
  });

  test("a token goes to the GitHub API only, never to the host the archive redirects to; only the ref is stored", async () => {
    const o = await org(db);
    forge.push("main", chartFiles("", "0.1.0"));
    await importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "", credentialsRef: "acme-git" });
    for (const r of forge.requests) {
      expect(r.authorization).toBe(new URL(r.url).host === "api.github.com" ? "Bearer ghp_test" : null);
    }
    expect(forge.requests.some((r) => r.url.startsWith("https://codeload.github.com/"))).toBe(true);
    const [row] = await db.select().from(schema.chartSources).where(eq(schema.chartSources.organizationId, o.id));
    expect(row!.credentialsRef).toBe("acme-git");
    expect(JSON.stringify(row)).not.toContain("ghp_test");
  });

  test("a secret bound to another host or organization isn't used", async () => {
    const o = await org(db);
    forge.push("main", chartFiles("", "0.1.0"));
    deps.readSecret = async (_ref, key) => ({ token: "ghp_test", hosts: "gitlab.com" } as Record<string, string>)[key] ?? null;
    expect((await rejection(importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "", credentialsRef: "acme-git" }))).message).toContain("may not be sent to github.com");
    deps.readSecret = async (_ref, key) => ({ token: "ghp_test", hosts: "github.com", orgs: "someone-else" } as Record<string, string>)[key] ?? null;
    expect((await rejection(importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "", credentialsRef: "acme-git" }))).code).toBe("NOT_FOUND");
    expect(forge.requests).toEqual([]);
  });

  test("a path traversal entry in the forge archive fails the import; nothing is stored", async () => {
    const o = await org(db);
    forge.push("main", chartFiles("", "0.1.0"));
    forge.serveRaw(await createTarGzip([{ name: "acme-charts-1/Chart.yaml", data: "apiVersion: v2\nname: demo\nversion: 0.1.0\n" }, { name: "acme-charts-1/../../../../tmp/pwned", data: "x" }]));
    const err = await rejection(importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "" }));
    expect(err.code).toBe("INVALID_CHART");
    expect(await db.select().from(schema.chartVersions)).toEqual([]);
  });

  test("an archive larger than the download cap is refused", async () => {
    const o = await org(db);
    const sha = forge.push("main", chartFiles("", "0.1.0"));
    const huge: SourceDeps["fetch"] = async (url, init) =>
      url.includes("codeload") ? new Response(new Uint8Array(10), { headers: { "content-length": String(200 * 1024 * 1024) } }) : forge.fetch(url, init);
    const err = await rejection(importFromGit(db, o.id, blobs, { ...deps, fetch: huge }, { repoUrl: REPO, ref: sha, path: "" }));
    expect(err.message).toContain("larger than 100 MiB");
  });

  test("no Chart.yaml at the path, an unknown ref, and unvendored dependencies are reported clearly", async () => {
    const o = await org(db);
    forge.push("main", chartFiles("charts/demo", "1.0.0", { "Chart.yaml": "apiVersion: v2\nname: demo\nversion: 1.0.0\ndependencies:\n  - name: redis\n    version: 18.x\n    repository: https://charts.bitnami.com/bitnami\n" }));
    expect((await rejection(importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "charts/nope" }))).message).toContain("Nothing at charts/nope");
    expect((await rejection(importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "no-such-branch", path: "charts/demo" }))).code).toBe("NOT_FOUND");
    const out = await importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "charts/demo" });
    expect(out.problems).toContainEqual(expect.objectContaining({ field: "dependencies.redis" }));
  });

  test("sync: nothing when the ref hasn't moved or the chart didn't change; a new version on a bump; a refusal when the same version changes", async () => {
    const o = await org(db);
    const first = forge.push("main", chartFiles("charts/demo", "1.0.0"));
    const out = await importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "charts/demo" });
    const tick = (hours: number) => sourceSyncTick(db, blobs, { sources: deps, now: new Date(Date.now() + hours * HOUR) });
    const versions = async () => (await getChart(db, o.id, out.chartId)).versions.map((v) => v.version).sort();

    // The ref hasn't moved: resolved, nothing downloaded.
    const downloads = forge.archiveDownloads();
    expect(await tick(7)).toEqual({ sources: 1, imported: 0, failed: 0 });
    expect(forge.archiveDownloads()).toBe(downloads);
    expect((await listSourceSync(db, o.id))[0]!.lastResult).toBe(`Up to date (${first.slice(0, 12)})`);

    // A commit that doesn't touch the chart: version and files unchanged, the commit is recorded.
    const docs = forge.push("main", { ...chartFiles("charts/demo", "1.0.0"), "README.md": "# changed\n" });
    expect(await tick(14)).toEqual({ sources: 1, imported: 0, failed: 0 });
    expect((await listSourceSync(db, o.id))[0]!.git!.lastCommit).toBe(docs);

    // Chart.yaml bumped: a new version, with that commit as provenance.
    const bump = forge.push("main", chartFiles("charts/demo", "1.1.0", { "templates/svc.yaml": "kind: Service\n" }));
    expect(await tick(21)).toEqual({ sources: 1, imported: 1, failed: 0 });
    expect(await versions()).toEqual(["1.0.0", "1.1.0"]);
    const [src] = await listSourceSync(db, o.id);
    expect(src!.lastResult).toBe("Imported demo 1.1.0");
    expect(src!.git!.lastCommit).toBe(bump);

    // Templates changed without a version bump: refused, published 1.1.0 untouched.
    forge.push("main", chartFiles("charts/demo", "1.1.0", { "templates/svc.yaml": "kind: Service\nspec: {}\n" }));
    expect(await tick(28)).toEqual({ sources: 1, imported: 0, failed: 1 });
    const refused = (await listSourceSync(db, o.id))[0]!;
    expect(refused.lastError).toContain("demo 1.1.0 is already imported");
    expect(refused.lastError).toContain("published versions are immutable");
    expect(refused.git!.refusal).toContain("Bump version in charts/demo/Chart.yaml");
    expect(await versions()).toEqual(["1.0.0", "1.1.0"]);
    const [v11] = await db.select().from(schema.chartVersions).where(eq(schema.chartVersions.version, "1.1.0"));
    expect(v11!.provenance!.commit).toBe(bump);

    // The same commit again: refused without downloading it again.
    const before = forge.archiveDownloads();
    expect(await tick(35)).toEqual({ sources: 1, imported: 0, failed: 1 });
    expect(forge.archiveDownloads()).toBe(before);

    // Fixed upstream with a bump: imported, the refusal cleared.
    forge.push("main", chartFiles("charts/demo", "1.2.0", { "templates/svc.yaml": "kind: Service\nspec: {}\n" }));
    expect(await tick(42)).toEqual({ sources: 1, imported: 1, failed: 0 });
    const fixed = (await listSourceSync(db, o.id))[0]!;
    expect(fixed.lastError).toBeNull();
    expect(fixed.git!.refusal).toBeNull();
  });

  test("sync honours the source's version range", async () => {
    const o = await org(db);
    forge.push("main", chartFiles("", "1.0.0"));
    await importFromGit(db, o.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "" });
    const [src] = await listSourceSync(db, o.id);
    await saveSourceSync(db, o.id, src!.id, { enabled: true, intervalMinutes: 60, versionRange: "<2.0.0" }, o.owner);
    forge.push("main", chartFiles("", "2.0.0"));
    expect(await sourceSyncTick(db, blobs, { sources: deps, now: new Date(Date.now() + 2 * HOUR) })).toEqual({ sources: 1, imported: 0, failed: 0 });
    expect((await listSourceSync(db, o.id))[0]!.lastResult).toContain("version 2.0.0 is outside <2.0.0");
  });

  test("organizations: another org's source is NOT_FOUND; a GitHub App repo stays with the org that connected it first", async () => {
    const a = await org(db);
    const b = await org(db);
    forge.push("main", chartFiles("", "1.0.0"));
    await importFromGit(db, a.id, blobs, deps, { repoUrl: REPO, ref: "main", path: "" });
    const [src] = await listSourceSync(db, a.id);
    expect(await listSourceSync(db, b.id)).toEqual([]);
    expect((await rejection(syncGitSource(db, b.id, blobs, deps, src!.id))).code).toBe("NOT_FOUND");
    expect((await rejection(saveSourceSync(db, b.id, src!.id, { enabled: false, intervalMinutes: 60, versionRange: null }, b.owner))).code).toBe("NOT_FOUND");

    // Org A reads the repo through the App (here as a GitOps repo); org B can't use the App for it.
    await createRepo(db, a.id, { name: "fleet", provider: "github", url: REPO, auth: "app" });
    expect((await rejection(importFromGit(db, b.id, blobs, { ...deps, githubApp: { appId: "1", privateKey: "x" } }, { repoUrl: REPO, ref: "main", path: "", auth: "app" }))).code).toBe("CONFLICT");
  });
});

function crd(plural: string) {
  return `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: ${plural}.example.com
spec:
  group: example.com
  names: { kind: Widget, plural: ${plural} }
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      schema: { openAPIV3Schema: { type: object } }
`;
}
