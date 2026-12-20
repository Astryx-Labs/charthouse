import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, type ScannerConfig } from "./config";
import { createScanner, Limiter } from "./server";
import { dbUpdateArgs, trivyEnv, vulnArgs } from "./trivy";

const FAKE_TRIVY = join(import.meta.dir, "..", "test", "fake-trivy.ts");
const TOKEN = "s".repeat(40);
let root: string;
let config: ScannerConfig;

const digestOf = (c: string) => `sha256:${c.repeat(64).slice(0, 64)}`;
const image = (name: string, c = "a") => `ghcr.io/acme/${name}@${digestOf(c)}`;
const probeOf = (c: string) => JSON.parse(readFileSync(`/tmp/fake-trivy-${c.repeat(12).slice(0, 12)}.json`, "utf8"));

beforeAll(() => {
  chmodSync(FAKE_TRIVY, 0o755);
  root = realpathSync(mkdtempSync(join(tmpdir(), "scanner-test-")));
  config = { token: TOKEN, trivyBin: FAKE_TRIVY, cosignBin: join(import.meta.dir, "..", "test", "fake-cosign.ts"), dbDir: join(root, "db"), dbRepository: null, tmpDir: join(root, "tmp"), timeoutMs: 10_000, dbTimeoutMs: 10_000, maxOutputBytes: 1024 * 1024, maxSbomBytes: 64 * 1024, concurrency: 2, queue: 4 };
  mkdirSync(config.tmpDir, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function call(s: ReturnType<typeof createScanner>, path: string, payload?: unknown, token: string | null = TOKEN, method = "POST") {
  const res = await s.fetch(new Request(`http://scanner${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: payload === undefined ? undefined : JSON.stringify(payload) }));
  return { status: res.status, json: (await res.json()) as any };
}

describe("scanner", () => {
  test("needs the token on everything but /health", async () => {
    const s = createScanner(config);
    expect((await call(s, "/scan", { image: image("api") }, null)).status).toBe(401);
    expect((await call(s, "/db/update", {}, "wrong".repeat(10))).status).toBe(401);
    expect((await call(s, "/db/status", undefined, null, "GET")).status).toBe(401);
    expect((await call(s, "/health", undefined, null, "GET")).status).toBe(200);
  });

  test("no DB yet: scans are refused until /db/update", async () => {
    const s = createScanner({ ...config, dbDir: join(root, "empty-db") });
    expect((await call(s, "/scan", { image: image("api") })).status).toBe(503);
  });

  test("db update mirrors the DB and switches generations", async () => {
    const s = createScanner(config);
    const first = await call(s, "/db/update", {});
    expect(first.json.ok).toBe(true);
    expect(first.json.db.updatedAt).toBe("2026-12-03T06:00:00Z");
    await call(s, "/db/update", {});
    // current + at most two generations kept.
    expect(readdirSync(config.dbDir).filter((n) => n.startsWith("gen-")).length).toBeLessThanOrEqual(2);
    expect((await call(s, "/db/status", undefined, TOKEN, "GET")).json.db.updatedAt).toBe("2026-12-03T06:00:00Z");
  });

  test("scans an image pinned by digest: findings, SBOM, minimal env, DB linked, temp dir removed", async () => {
    const s = createScanner(config);
    const { status, json } = await call(s, "/scan", { image: image("api", "b"), auth: { username: "robot", password: "hunter2-secret" } });
    expect(status).toBe(200);
    expect(json.status).toBe("ok");
    expect(json.findings.map((f: any) => [f.cve, f.severity, f.fixedIn])).toEqual([
      ["CVE-2026-31337", "critical", "0.41.0"],
      ["CVE-2026-22914", "high", null],
    ]);
    expect(JSON.parse(json.sbom).bomFormat).toBe("CycloneDX");
    expect(json.db.updatedAt).toBe("2026-12-03T06:00:00Z");
    const p = probeOf("b");
    expect(p.user).toBe("robot");
    const allowed = new Set(["PATH", "HOME", "TMPDIR", "TRIVY_NO_PROGRESS", "TRIVY_DISABLE_VEX_NOTICE", "TRIVY_USERNAME", "TRIVY_PASSWORD"]);
    expect(p.env.filter((k: string) => !allowed.has(k) && !k.startsWith("BUN_") && k !== "_")).toEqual([]);
    expect(p.args).toContain("--skip-db-update");
    expect(p.args).toContain("--skip-java-db-update");
    expect(p.dbLink.startsWith(config.dbDir)).toBe(true);
    expect(p.cwd.startsWith(config.tmpDir)).toBe(true);
    expect(existsSync(p.cwd)).toBe(false);
    expect(readdirSync(config.tmpDir)).toEqual([]);
  });

  test("a stored SBOM is re-matched without pulling", async () => {
    const s = createScanner(config);
    const { json } = await call(s, "/scan", { sbom: JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.6", components: [] }) });
    expect(json.status).toBe("ok");
    expect(json.findings.map((f: any) => f.cve)).toEqual(["CVE-2026-55555"]);
    expect(json.sbom).toBeNull();
    expect((await call(s, "/scan", { sbom: "{\"not\":\"cdx\"}" })).status).toBe(400);
  });

  test("registry errors are a 200 failure with the password scrubbed", async () => {
    const { status, json } = await call(createScanner(config), "/scan", { image: image("fail", "c"), auth: { username: "robot", password: "hunter2-secret" } });
    expect(status).toBe(200);
    expect(json.failure).toBe("trivy");
    expect(json.error).toContain("UNAUTHORIZED");
    expect(json.error).not.toContain("hunter2-secret");
  });

  test("timeouts kill the whole process group", async () => {
    const s = createScanner({ ...config, timeoutMs: 1500 });
    const { json } = await call(s, "/scan", { image: image("sleep", "d") });
    expect(json.failure).toBe("timeout");
    const pidFile = `/tmp/fake-trivy-${"d".repeat(12)}.pid`;
    const child = Number(readFileSync(pidFile, "utf8"));
    rmSync(pidFile, { force: true });
    await Bun.sleep(100);
    let alive = true;
    try {
      process.kill(child, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    expect(readdirSync(config.tmpDir)).toEqual([]);
  }, 10_000);

  test("output past the cap is stopped; garbage is invalid_output", async () => {
    expect((await call(createScanner({ ...config, maxOutputBytes: 64 * 1024 }), "/scan", { image: image("flood", "e") })).json.failure).toBe("output_limit");
    expect((await call(createScanner(config), "/scan", { image: image("garbage", "f") })).json.failure).toBe("invalid_output");
  }, 10_000);

  test("rejects unpinned or flag-like images and both inputs at once", async () => {
    const s = createScanner(config);
    for (const bad of ["ghcr.io/acme/api:1.0", "--config=/etc/x", `ghcr.io/acme/api@sha256:${"z".repeat(64)}`, "nginx"]) expect((await call(s, "/scan", { image: bad })).status).toBe(400);
    expect((await call(s, "/scan", { image: image("api"), sbom: "{}" })).status).toBe(400);
    expect((await call(s, "/scan", {})).status).toBe(400);
    expect((await call(s, "/scan", { sbom: "x".repeat(70 * 1024) })).status).toBe(413);
  });

  test("a full queue is refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = createScanner({ ...config, concurrency: 1, queue: 0 }, { run: async () => (await gate, { ok: true, stdout: JSON.stringify({ SchemaVersion: 2, Results: [] }), durationMs: 0 }) });
    const first = call(s, "/scan", { image: image("clean"), withSbom: false });
    await Bun.sleep(20);
    expect((await call(s, "/scan", { image: image("clean") })).status).toBe(503);
    release();
    expect((await first).json.status).toBe("ok");
  });
});

describe("pieces", () => {
  test("Limiter caps and queues", async () => {
    const l = new Limiter(1, 0);
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    const a = l.run(async () => await wait);
    expect(await l.run(async () => 1)).toBeNull();
    open();
    await a;
  });
  test("argv and env", () => {
    expect(vulnArgs("localhost:5001/x@sha256:1", "/c", 60)).toContain("--insecure");
    expect(vulnArgs("ghcr.io/x@sha256:1", "/c", 60)).not.toContain("--insecure");
    expect(dbUpdateArgs("/c", "registry.internal/trivy-db:2")).toEqual(["image", "--download-db-only", "--cache-dir", "/c", "--quiet", "--no-progress", "--db-repository", "registry.internal/trivy-db:2"]);
    expect(Object.keys(trivyEnv("/d"))).not.toContain("TRIVY_PASSWORD");
  });
  test("config needs a long token", () => {
    expect(() => loadConfig({ SCANNER_TOKEN: "short" })).toThrow();
    expect(loadConfig({ SCANNER_TOKEN: "x".repeat(32) }).concurrency).toBe(2);
  });
});

describe("verify (cosign)", () => {
  const FAKE_COSIGN = join(import.meta.dir, "..", "test", "fake-cosign.ts");
  const GHA = { id: "11111111-1111-4111-8111-111111111111", kind: "keyless", issuer: "https://token.actions.githubusercontent.com", identity: "https://github.com/acme/.+/.github/workflows/release.yml@refs/tags/v.*", identityMatch: "regexp" };
  const KEY = { id: "22222222-2222-4222-8222-222222222222", kind: "key", publicKey: "-----BEGIN PUBLIC KEY-----\nAAAAKEY0123456789abcdef==\n-----END PUBLIC KEY-----\n" };
  const cosignRuns = (c: string) => readFileSync(`/tmp/fake-cosign-${c.repeat(12).slice(0, 12)}.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  let vconfig: ScannerConfig;
  beforeAll(async () => {
    chmodSync(FAKE_COSIGN, 0o755);
    vconfig = { ...config, dbDir: join(root, "vdb"), cosignBin: FAKE_COSIGN, verifyTimeoutMs: 10_000 };
    for (const c of "123456789") rmSync(`/tmp/fake-cosign-${c.repeat(12)}.jsonl`, { force: true });
  });

  test("refuses before a trust root is mirrored, then /db/update mirrors it", async () => {
    const s = createScanner(vconfig);
    expect((await call(s, "/verify", { ref: image("signed-gha", "1"), subject: "image", signers: [GHA] })).status).toBe(503);
    const up = await call(s, "/db/update", {});
    expect(up.json.trustRoot.ok).toBe(true);
    expect(JSON.parse(up.json.trustRoot.trustedRoot).mediaType).toMatch(/^application\/vnd\.dev\.sigstore\.trustedroot/);
    expect(existsSync(join(vconfig.dbDir, "sigstore", "current", "root.json"))).toBe(true);
    expect((await call(s, "/health", undefined, null, "GET")).json.trustRoot).toBe(true);
  });

  test("keyless signer through the bundle (referrers) form, with SLSA provenance", async () => {
    const { status, json } = await call(createScanner(vconfig), "/verify", { ref: image("signed-gha", "2"), subject: "image", signers: [KEY, GHA], attestations: ["slsa", "sbom"] });
    expect(status).toBe(200);
    expect(json.status).toBe("ok");
    const gha = json.runs.find((r: any) => r.signerId === GHA.id);
    expect(gha).toMatchObject({ verified: true, method: "referrers", identity: "https://github.com/acme/api/.github/workflows/release.yml@refs/tags/v1", rekor: { logIndex: 4242 } });
    expect(json.attestations).toEqual([
      { type: "slsa", verified: true, signerId: GHA.id, slsaLevel: 3, source: "https://github.com/acme/api", builder: expect.stringContaining("slsa-github-generator") },
      { type: "sbom", verified: false, signerId: null, slsaLevel: null, source: null, builder: null },
    ]);
    const runs = cosignRuns("2");
    expect(runs.every((r) => r.args.includes("--offline") || r.args[0] === "tree")).toBe(true);
    expect(runs[0].env).toEqual(["COSIGN_YES", "DOCKER_CONFIG", "HOME", "PATH", "SIGSTORE_NO_CACHE", "TMPDIR", "TUF_ROOT"]);
    expect(readdirSync(vconfig.tmpDir).filter((n) => n.startsWith("verify-"))).toEqual([]);
  });

  test("key signer through the legacy .sig tag", async () => {
    const { json } = await call(createScanner(vconfig), "/verify", { ref: image("signed-key", "3"), subject: "image", signers: [KEY] });
    expect(json.runs[0]).toMatchObject({ signerId: KEY.id, verified: true, method: "tag" });
    // The key went to a file for that run only, never on the command line.
    expect(cosignRuns("3").some((r) => r.args.some((a: string) => a.includes("BEGIN PUBLIC KEY")))).toBe(false);
  });

  test("untrusted, unsigned", async () => {
    const untrusted = (await call(createScanner(vconfig), "/verify", { ref: image("untrusted", "4"), subject: "image", signers: [GHA] })).json;
    expect(untrusted.discovered).toEqual({ signed: true, identities: [{ identity: "dev@example.com", issuer: "https://accounts.google.com" }], method: "referrers" });
    const unsigned = (await call(createScanner(vconfig), "/verify", { ref: image("unsigned", "5"), subject: "image", signers: [GHA] })).json;
    expect(unsigned.discovered).toEqual({ signed: false, identities: [], method: null });
    // A key signer we don't trust: the signature is there (tree), so it's untrusted, not unsigned.
    const otherKey = (await call(createScanner(vconfig), "/verify", { ref: image("signed-key", "6"), subject: "image", signers: [GHA] })).json;
    expect(otherKey.discovered.signed).toBe(true);
  });

  test("registry refusal is a failure, with credentials scrubbed", async () => {
    const { json } = await call(createScanner(vconfig), "/verify", { ref: image("denied", "7"), subject: "image", signers: [GHA], auth: { username: "robot", password: "hunter2-secret" } });
    expect(json.status).toBe("failed");
    expect(json.error).toMatch(/UNAUTHORIZED/);
    expect(JSON.stringify(json)).not.toContain("hunter2-secret");
    expect(JSON.stringify(json)).not.toContain(Buffer.from("robot:hunter2-secret").toString("base64"));
    expect(cosignRuns("7")[0].docker).toBe(true);
  });

  test("refuses private keys, unpinned refs and missing tokens", async () => {
    const s = createScanner(vconfig);
    expect((await call(s, "/verify", { ref: image("x", "8"), subject: "image", signers: [{ id: KEY.id, kind: "key", publicKey: "-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\n" }] })).status).toBe(400);
    expect((await call(s, "/verify", { ref: "ghcr.io/acme/x:latest", subject: "image", signers: [GHA] })).status).toBe(400);
    expect((await call(s, "/verify", { ref: image("x", "8"), subject: "image", signers: [GHA] }, null)).status).toBe(401);
  });
});
