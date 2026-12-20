/**
 * GitHub App manifest flow: the manifest, state checks (bound to org and
 * owner, single use, 10 minutes), the code exchange, and that the private key
 * GitHub returns is never written to the database.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { buildManifest, convertManifest, startManifest, STATE_TTL_MS, type ManifestDeps } from "./github-app-manifest";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { org } from "./testing/fixtures";

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretkeymaterial\n-----END RSA PRIVATE KEY-----\n";

test("the manifest asks for contents and pull requests only, with the webhook off", () => {
  const m = buildManifest("https://charthouse.example.com/", "Charthouse");
  expect(m).toEqual({
    name: "Charthouse",
    url: "https://charthouse.example.com",
    hook_attributes: { url: "https://charthouse.example.com", active: false },
    redirect_url: "https://charthouse.example.com/settings/gitops/github-app",
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  });
});

describe.skipIf(!hasTestDb)("GitHub App manifest flow (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  function deps(now: { t: number }) {
    const calls: { method: string; url: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method ?? "GET", url: String(url) });
      if (String(url) === "https://api.github.com/app-manifests/good-code/conversions") {
        return new Response(JSON.stringify({ id: 4242, slug: "charthouse-acme", name: "Charthouse (acme)", html_url: "https://github.com/apps/charthouse-acme", owner: { login: "acme" }, pem: PEM, client_secret: "cs", webhook_secret: null }), { status: 201 });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as unknown as typeof fetch;
    const d: ManifestDeps = { publicUrl: "https://charthouse.example.com", fetch: fetchFn, now: () => now.t };
    return { d, calls };
  }

  test("start → convert: org URL, state single use, key returned once and never stored", async () => {
    const db = await testDb();
    const o = await org(db);
    const now = { t: Date.UTC(2026, 11, 3, 12) };
    const { d, calls } = deps(now);

    const started = await startManifest(db, o.id, d, { userId: o.owner.id, githubOrg: "acme" });
    expect(started.postUrl).toBe(`https://github.com/organizations/acme/settings/apps/new?state=${started.state}`);
    expect(JSON.parse(started.manifest).default_permissions).toEqual({ contents: "write", pull_requests: "write", metadata: "read" });
    // Only the state's hash is stored.
    const stored = JSON.stringify(await db.execute(sql`select * from github_app_manifest_states`));
    expect(stored).not.toContain(started.state);

    const app = await convertManifest(db, o.id, d, { userId: o.owner.id, code: "good-code", state: started.state });
    expect(app).toEqual({ appId: 4242, slug: "charthouse-acme", name: "Charthouse (acme)", htmlUrl: "https://github.com/apps/charthouse-acme", installUrl: "https://github.com/apps/charthouse-acme/installations/new", owner: "acme", pem: PEM });
    expect(calls).toEqual([{ method: "POST", url: "https://api.github.com/app-manifests/good-code/conversions" }]);

    // Single use.
    await expect(convertManifest(db, o.id, d, { userId: o.owner.id, code: "good-code", state: started.state })).rejects.toThrow(/Invalid, used or expired state/);
    expect(calls).toHaveLength(1);

    // The key appears nowhere in the database.
    const tables = (await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`)) as unknown as { tablename: string }[];
    for (const { tablename } of tables) {
      const rows = await db.execute(sql.raw(`select * from "public"."${tablename}"`));
      const dump = JSON.stringify(rows);
      expect(dump).not.toContain("secretkeymaterial");
      expect(dump).not.toContain("PRIVATE KEY");
    }
  });

  test("a personal-account App posts to /settings/apps/new", async () => {
    const db = await testDb();
    const o = await org(db);
    const started = await startManifest(db, o.id, deps({ t: Date.now() }).d, { userId: o.owner.id });
    expect(started.postUrl.startsWith("https://github.com/settings/apps/new?state=")).toBe(true);
    await expect(startManifest(db, o.id, deps({ t: Date.now() }).d, { userId: o.owner.id, githubOrg: "../evil" })).rejects.toThrow(/organization name/);
  });

  test("refused: expired, another organization, another user, unknown state", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "second owner", role: "owner" }] });
    const other = await org(db);
    const now = { t: Date.UTC(2026, 11, 3, 12) };
    const { d, calls } = deps(now);

    const s1 = await startManifest(db, o.id, d, { userId: o.owner.id });
    await expect(convertManifest(db, other.id, d, { userId: other.owner.id, code: "good-code", state: s1.state })).rejects.toThrow(/state/);
    await expect(convertManifest(db, o.id, d, { userId: o.members[0]!.id, code: "good-code", state: s1.state })).rejects.toThrow(/state/);
    await expect(convertManifest(db, o.id, d, { userId: o.owner.id, code: "good-code", state: "x".repeat(43) })).rejects.toThrow(/state/);

    const s2 = await startManifest(db, o.id, d, { userId: o.owner.id });
    now.t += STATE_TTL_MS + 1;
    await expect(convertManifest(db, o.id, d, { userId: o.owner.id, code: "good-code", state: s2.state })).rejects.toThrow(/expired/);
    expect(calls).toHaveLength(0);

    // A rejected code still uses up the state.
    const s3 = await startManifest(db, o.id, d, { userId: o.owner.id });
    await expect(convertManifest(db, o.id, d, { userId: o.owner.id, code: "bad-code", state: s3.state })).rejects.toThrow(/couldn't convert/);
    await expect(convertManifest(db, o.id, d, { userId: o.owner.id, code: "good-code", state: s3.state })).rejects.toThrow(/used/);
  });
});
