import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { parseAllDocuments } from "yaml";

import type { RendererConfig } from "./config";
import { helmArgs, helmEnv } from "./helm";
import { createRenderer, fitYaml, Limiter, listManifests } from "./server";

const FAKE_HELM = join(import.meta.dir, "..", "test", "fake-helm.ts");
const TOKEN = "t".repeat(40);
let tmp: string;
let config: RendererConfig;

beforeAll(() => {
  chmodSync(FAKE_HELM, 0o755);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "renderer-test-")));
  config = { token: TOKEN, helmBin: FAKE_HELM, tmpDir: tmp, timeoutMs: 10_000, maxOutputBytes: 1024 * 1024, maxYamlBytes: 512 * 1024, maxArchiveBytes: 64 * 1024, maxValuesBytes: 16 * 1024, concurrency: 2, queue: 4 };
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const archive = gzipSync(Buffer.from("not really a tar, the fake helm only checks it exists")).toString("base64");
const body = (over: Record<string, unknown> = {}) => ({ archive, release: { name: "web", namespace: "shop" }, values: "", capabilities: { kubeVersion: "v1.30.2", apiVersions: ["cert-manager.io/v1"] }, ...over });
async function post(renderer: ReturnType<typeof createRenderer>, payload: unknown, token: string | null = TOKEN) {
  const res = await renderer.fetch(new Request("http://renderer/render", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload) }));
  return { status: res.status, json: (await res.json()) as any };
}
const probe = (yaml: string) => parseAllDocuments(yaml).map((d) => d.toJS()).find((o: any) => o?.kind === "ConfigMap")?.data;

describe("POST /render", () => {
  test("needs the token", async () => {
    const r = createRenderer(config);
    expect((await post(r, body(), null)).status).toBe(401);
    expect((await post(r, body(), "wrong".repeat(10))).status).toBe(401);
  });

  test("renders: manifests with namespaces resolved, fixed flags, minimal env, temp dir removed", async () => {
    const r = createRenderer(config);
    const { status, json } = await post(r, body({ values: "legacyIngress: true\nextra:\n  - { apiVersion: rbac.authorization.k8s.io/v1, kind: ClusterRole, name: reader }\n" }));
    expect(status).toBe(200);
    expect(json.errors).toEqual([]);
    expect(json.manifests).toEqual([
      { apiVersion: "v1", kind: "ConfigMap", name: "web-probe", namespace: "shop" },
      { apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: "shop" },
      { apiVersion: "extensions/v1beta1", kind: "Ingress", name: "web", namespace: "shop" },
      { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", name: "reader", namespace: null },
    ]);
    const p = probe(json.yaml);
    const argv = JSON.parse(p.args) as string[];
    expect(argv.slice(0, 2)).toEqual(["template", "web"]);
    expect(argv).toContain("--include-crds=false");
    expect(argv).toContain("--skip-tests");
    expect(argv).not.toContain("--dependency-update");
    expect(argv.join(" ")).toContain("--kube-version v1.30.2");
    expect(argv.join(" ")).toContain("--api-versions cert-manager.io/v1");
    const env = JSON.parse(p.env) as string[];
    const allowed = new Set(["PATH", "HOME", "HELM_CACHE_HOME", "HELM_CONFIG_HOME", "HELM_DATA_HOME", "HELM_PLUGINS", "HELM_REPOSITORY_CONFIG", "HELM_REPOSITORY_CACHE", "HELM_REGISTRY_CONFIG", "KUBECONFIG"]);
    // Bun itself may add a couple of its own; nothing from our environment leaks (proxies, tokens, DATABASE_URL…).
    expect(env.filter((k) => !allowed.has(k) && !k.startsWith("BUN_") && k !== "_")).toEqual([]);
    expect(p.cwd.startsWith(tmp)).toBe(true);
    expect(existsSync(p.cwd)).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("a template error is a 200 with errors, the temp path hidden", async () => {
    const { status, json } = await post(createRenderer(config), body({ values: "mode: fail\n" }));
    expect(status).toBe(200);
    expect(json.failure).toBe("helm");
    expect(json.errors[0]).toContain("nil pointer");
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("timeouts kill the whole process group", async () => {
    const pidFile = join(tmpdir(), `renderer-pid-${process.pid}`);
    const r = createRenderer({ ...config, timeoutMs: 1500 });
    const { json } = await post(r, body({ values: `mode: sleep\npidFile: ${pidFile}\n` }));
    expect(json.failure).toBe("timeout");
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
    expect(readdirSync(tmp)).toEqual([]);
  }, 10_000);

  test("output past the cap is stopped", async () => {
    const { json } = await post(createRenderer({ ...config, maxOutputBytes: 64 * 1024 }), body({ values: "mode: flood\n" }));
    expect(json.failure).toBe("output_limit");
    expect(json.manifests).toEqual([]);
  }, 10_000);

  test("returned YAML is capped, manifests still listed", async () => {
    const { json } = await post(createRenderer({ ...config, maxYamlBytes: 100 }), body());
    expect(json.yamlTruncated).toBe(true);
    expect(json.yaml.length).toBeLessThanOrEqual(100);
    expect(json.manifests.length).toBe(2);
  });

  test("rejects oversized archives, non-gzip archives, flag-like inputs", async () => {
    const r = createRenderer(config);
    expect((await post(r, body({ archive: Buffer.alloc(70 * 1024, 1).toString("base64") }))).status).toBe(413);
    expect((await post(r, body({ archive: Buffer.from("plain").toString("base64") }))).status).toBe(400);
    expect((await post(r, body({ release: { name: "--post-renderer", namespace: "shop" } }))).status).toBe(400);
    expect((await post(r, body({ capabilities: { apiVersions: ["--set=x"] } }))).status).toBe(400);
    expect((await post(r, body({ values: "x".repeat(17 * 1024) }))).status).toBe(413);
  });

  test("a full queue is refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const r = createRenderer({ ...config, concurrency: 1, queue: 0 }, { run: async () => (await gate, { ok: true, stdout: "", durationMs: 0 }) });
    const first = post(r, body());
    await Bun.sleep(20);
    expect((await post(r, body())).status).toBe(503);
    release();
    expect((await first).status).toBe(200);
  });
});

describe("POST /lint", () => {
  async function lint(renderer: ReturnType<typeof createRenderer>, payload: unknown, token: string | null = TOKEN) {
    const res = await renderer.fetch(new Request("http://renderer/lint", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload) }));
    return { status: res.status, json: (await res.json()) as any };
  }

  test("needs the token; GET is refused", async () => {
    const r = createRenderer(config);
    expect((await lint(r, body(), null)).status).toBe(401);
    expect((await lint(r, body(), "nope".repeat(10))).status).toBe(401);
    expect((await r.fetch(new Request("http://renderer/lint"))).status).toBe(405);
  });

  test("runs helm lint on the archive with the values: fixed flags, minimal env, temp dir removed, path hidden", async () => {
    const { status, json } = await lint(createRenderer(config), body({ values: "lint: warning\n" }));
    expect(status).toBe(200);
    expect(json.errors).toEqual([]);
    const argsMsg = json.messages.find((m: any) => m.message.startsWith("args="));
    const argv = JSON.parse(argsMsg.message.slice(5)) as string[];
    expect(argv[0]).toBe("lint");
    expect(argv[1]!.endsWith("chart.tgz")).toBe(true);
    expect(argv.join(" ")).toContain("--namespace shop");
    expect(argv.join(" ")).toContain("--kube-version v1.30.2");
    expect(argv).not.toContain("--api-versions");
    expect(argv).not.toContain("--with-subcharts");
    const envMsg = json.messages.find((m: any) => m.message.startsWith("env=")).message as string;
    const env = JSON.parse(envMsg.slice(4, envMsg.indexOf(" cwd="))) as string[];
    const allowed = new Set(["PATH", "HOME", "HELM_CACHE_HOME", "HELM_CONFIG_HOME", "HELM_DATA_HOME", "HELM_PLUGINS", "HELM_REPOSITORY_CONFIG", "HELM_REPOSITORY_CACHE", "HELM_REGISTRY_CONFIG", "KUBECONFIG"]);
    expect(env.filter((k) => !allowed.has(k) && !k.startsWith("BUN_") && k !== "_")).toEqual([]);
    expect(envMsg).toContain("cwd=<render>");
    expect(json.messages.find((m: any) => m.severity === "warning")).toEqual({ severity: "warning", path: "templates/deployment.yaml", message: "object name does not conform to Kubernetes naming requirements" });
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("lint errors (helm exits 1) are findings, not a failed run", async () => {
    const { status, json } = await lint(createRenderer(config), body({ values: "lint: error\n" }));
    expect(status).toBe(200);
    expect(json.failure).toBeUndefined();
    const err = json.messages.find((m: any) => m.severity === "error");
    expect(err.path).toBe("templates/");
    expect(err.message).toContain("nil pointer");
  });

  test("a helm that fails outright, a timeout and the output cap are failures", async () => {
    expect((await lint(createRenderer(config), body({ values: "mode: fail\n" }))).json.failure).toBe("helm");
    expect((await lint(createRenderer({ ...config, timeoutMs: 800 }), body({ values: `mode: sleep\npidFile: ${join(tmp, "..", `lint-pid-${process.pid}`)}\n` }))).json.failure).toBe("timeout");
    rmSync(join(tmp, "..", `lint-pid-${process.pid}`), { force: true });
    expect((await lint(createRenderer({ ...config, maxOutputBytes: 32 * 1024 }), body({ values: "mode: flood\n" }))).json.failure).toBe("output_limit");
    expect(readdirSync(tmp)).toEqual([]);
  }, 10_000);

  test("same input limits as /render; shares its queue", async () => {
    const r = createRenderer(config);
    expect((await lint(r, body({ archive: Buffer.alloc(70 * 1024, 1).toString("base64") }))).status).toBe(413);
    expect((await lint(r, body({ archive: Buffer.from("plain").toString("base64") }))).status).toBe(400);
    expect((await lint(r, body({ release: { name: "--set", namespace: "shop" } }))).status).toBe(400);
    expect((await lint(r, body({ values: "x".repeat(17 * 1024) }))).status).toBe(413);

    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const busy = createRenderer({ ...config, concurrency: 1, queue: 0 }, { run: async () => (await gate, { ok: true, stdout: "", durationMs: 0 }) });
    const first = post(busy, body());
    await Bun.sleep(20);
    expect((await lint(busy, body())).status).toBe(503);
    release();
    expect((await first).status).toBe(200);
  });
});

describe("pieces", () => {
  test("Limiter queues in order and caps", async () => {
    const l = new Limiter(1, 1);
    const order: number[] = [];
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    const a = l.run(async () => (await wait, order.push(1)));
    const b = l.run(async () => order.push(2));
    expect(await l.run(async () => 3)).toBeNull();
    open();
    await Promise.all([a, b]);
    expect(order).toEqual([1, 2]);
  });
  test("helmArgs never asks for dependencies or CRDs", () => {
    const args = helmArgs({ archive: new Uint8Array(), release: { name: "a", namespace: "b" }, valuesYaml: "", capabilities: { apiVersions: [] } }, { chart: "/x/c.tgz", values: "/x/v.yaml" });
    expect(args).toEqual(["template", "a", "/x/c.tgz", "--namespace", "b", "--values", "/x/v.yaml", "--include-crds=false", "--skip-tests"]);
  });
  test("helmEnv keeps helm inside the render directory", () => {
    const env = helmEnv("/tmp/render-x");
    expect(Object.entries(env).filter(([k]) => k !== "PATH").every(([, v]) => v.startsWith("/tmp/render-x"))).toBe(true);
  });
  test("listManifests expands Lists", () => {
    const out = listManifests("kind: List\napiVersion: v1\nitems:\n  - { apiVersion: v1, kind: ConfigMap, metadata: { name: a } }\n", "ns");
    expect(out.manifests).toEqual([{ apiVersion: "v1", kind: "ConfigMap", name: "a", namespace: "ns" }]);
  });
});

describe("fitYaml", () => {
  const crd = `---\n# Source: c/crds/big.yaml\napiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: big.example.com\nspec:\n  x: "${"y".repeat(400)}"\n`;
  const deploy = `---\n# Source: c/templates/deploy.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  template:\n    spec:\n      containers:\n        - image: nginx:1.27\n`;
  test("under the cap: unchanged", () => {
    expect(fitYaml(crd + deploy, 10_000)).toEqual({ yaml: crd + deploy, truncated: false, crdsOmitted: false });
  });
  test("over the cap: CRD documents go first, workloads are kept whole", () => {
    const out = fitYaml(crd + deploy, 300);
    expect(out).toMatchObject({ truncated: false, crdsOmitted: true });
    expect(out.yaml).toContain("image: nginx:1.27");
    expect(out.yaml).not.toContain("CustomResourceDefinition");
  });
  test("still over without CRDs: cut, and says so", () => {
    const out = fitYaml(crd + deploy, 50);
    expect(out).toMatchObject({ truncated: true, crdsOmitted: true });
    expect(Buffer.byteLength(out.yaml)).toBeLessThanOrEqual(50);
  });
});
