/**
 * The install charts (charts/charthouse, charts/charthouse-agent): helm lint, and helm template with assertions on
 * what matters (one token key shared by both sides, publicUrl as the single source, profiles, NetworkPolicies,
 * hardened pods, read-only agent by default).
 *
 * Needs helm (v3.5+ or v4): HELM_BIN, or `helm` on PATH. Without it the tests are skipped locally and fail in CI.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const HUB = join(import.meta.dir, "..", "charthouse");
const AGENT = join(import.meta.dir, "..", "charthouse-agent");

function findHelm(): string | null {
  const candidates = [process.env.HELM_BIN, Bun.which("helm")].filter((c): c is string => !!c);
  for (const c of candidates) if (existsSync(c) || Bun.which(c)) return c;
  return null;
}
const helm = findHelm();
if (!helm && process.env.CI) throw new Error("helm is required in CI (set HELM_BIN)");
if (!helm) console.warn("[charts] helm not found (set HELM_BIN): chart tests skipped");

type Obj = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string; annotations?: Record<string, string> }; spec?: any; data?: Record<string, string> };

function run(args: string[]): { ok: boolean; out: string; err: string } {
  const p = Bun.spawnSync([helm!, ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: p.stdout.toString(), err: p.stderr.toString() };
}

function setArgs(set: Record<string, string>, files: string[] = []): string[] {
  return [...Object.entries(set).flatMap(([k, v]) => ["--set", `${k}=${v}`]), ...files.flatMap((f) => ["-f", f])];
}

const release = (chart: string) => (chart === AGENT ? "charthouse-agent" : "charthouse");

function render(chart: string, set: Record<string, string>, files: string[] = []): Obj[] {
  const r = run(["template", release(chart), chart, "--namespace", "charthouse", ...setArgs(set, files)]);
  if (!r.ok) throw new Error(r.err);
  const docs = Bun.YAML.parse(r.out) as unknown;
  return (Array.isArray(docs) ? docs : [docs]).filter((d): d is Obj => !!d && typeof d === "object" && "kind" in d);
}

function renderError(chart: string, set: Record<string, string>): string {
  const r = run(["template", release(chart), chart, "--namespace", "charthouse", ...setArgs(set)]);
  expect(r.ok).toBe(false);
  return r.err;
}

const find = (objs: Obj[], kind: string, name: string) => objs.find((o) => o.kind === kind && o.metadata.name === name);
const get = (objs: Obj[], kind: string, name: string): Obj => {
  const o = find(objs, kind, name);
  if (!o) throw new Error(`${kind}/${name} not rendered; have ${objs.map((x) => `${x.kind}/${x.metadata.name}`).join(", ")}`);
  return o;
};
const container = (o: Obj, name: string) => (o.spec.template.spec.containers as any[]).find((c) => c.name === name);
const env = (c: any, name: string) => (c.env as any[] | undefined)?.find((e) => e.name === name);
const workloads = (objs: Obj[]) => objs.filter((o) => ["Deployment", "StatefulSet", "Job"].includes(o.kind));

const PUBLIC = { publicUrl: "https://charthouse.example.com" };

describe.skipIf(!helm)("charts/charthouse", () => {
  test("helm lint passes (default and enterprise values)", () => {
    const a = run(["lint", HUB, ...setArgs(PUBLIC)]);
    expect(a.err + a.out).not.toContain("[ERROR]");
    expect(a.ok).toBe(true);
    const b = run(["lint", HUB, "-f", join(HUB, "ci/enterprise-values.yaml")]);
    expect(b.ok).toBe(true);
  });

  test("publicUrl is required and must be an origin", () => {
    expect(renderError(HUB, {})).toContain("publicUrl is required");
    expect(renderError(HUB, { publicUrl: "https://charthouse.example.com/app" })).toContain("publicUrl must be an origin");
  });

  test("the renderer and scanner tokens come from one Secret key read by both sides", () => {
    const objs = render(HUB, PUBLIC);
    const secret = get(objs, "Secret", "charthouse-secrets");
    expect(Object.keys(secret.data!).sort()).toEqual(["BETTER_AUTH_SECRET", "POSTGRES_PASSWORD", "RENDERER_TOKEN", "SCANNER_TOKEN"]);
    expect(secret.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    const renderer = container(get(objs, "Deployment", "charthouse-renderer"), "renderer");
    const scanner = container(get(objs, "Deployment", "charthouse-scanner"), "scanner");
    for (const [key, other] of [["RENDERER_TOKEN", renderer], ["SCANNER_TOKEN", scanner]] as const) {
      const a = env(api, key).valueFrom.secretKeyRef;
      const b = env(other, key).valueFrom.secretKeyRef;
      expect(a).toEqual({ name: "charthouse-secrets", key });
      expect(b).toEqual(a);
    }
    expect(env(api, "RENDERER_URL").value).toBe("http://charthouse-renderer:8090");
    expect(env(api, "SCANNER_URL").value).toBe("http://charthouse-scanner:8091");
    expect(env(api, "BETTER_AUTH_SECRET").valueFrom.secretKeyRef).toEqual({ name: "charthouse-secrets", key: "BETTER_AUTH_SECRET" });
  });

  test("an existing Secret replaces the generated one everywhere", () => {
    const objs = render(HUB, { ...PUBLIC, "secrets.existingSecret": "my-hub" });
    expect(find(objs, "Secret", "charthouse-secrets")).toBeUndefined();
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    expect(env(api, "RENDERER_TOKEN").valueFrom.secretKeyRef.name).toBe("my-hub");
    expect(env(container(get(objs, "Deployment", "charthouse-renderer"), "renderer"), "RENDERER_TOKEN").valueFrom.secretKeyRef.name).toBe("my-hub");
  });

  test("publicUrl feeds the API, the web app, the agent hub URL and the Ingress", () => {
    const objs = render(HUB, PUBLIC);
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    const web = container(get(objs, "Deployment", "charthouse-web"), "web");
    expect(env(api, "PUBLIC_URL").value).toBe(PUBLIC.publicUrl);
    expect(env(web, "PUBLIC_URL").value).toBe(PUBLIC.publicUrl);
    expect(env(web, "AGENT_HUB_URL").value).toBe(PUBLIC.publicUrl);
    expect(env(web, "API_URL").value).toBe("http://charthouse-api:3001");
    const ing = get(objs, "Ingress", "charthouse");
    expect(ing.spec.rules).toHaveLength(1);
    expect(ing.spec.rules[0].host).toBe("charthouse.example.com");
    const paths = ing.spec.rules[0].http.paths.map((p: any) => [p.path, p.backend.service.name]);
    expect(paths).toEqual([["/api/agent", "charthouse-api"], ["/", "charthouse-web"]]);
    expect(ing.spec.tls).toBeUndefined();
  });

  test("a separate agentHubUrl gets its own host with /api/agent only", () => {
    const objs = render(HUB, { ...PUBLIC, agentHubUrl: "https://agents.example.com/", "ingress.tls.enabled": "true", "ingress.className": "nginx" });
    expect(env(container(get(objs, "Deployment", "charthouse-web"), "web"), "AGENT_HUB_URL").value).toBe("https://agents.example.com");
    const ing = get(objs, "Ingress", "charthouse");
    expect(ing.spec.ingressClassName).toBe("nginx");
    expect(ing.spec.tls).toEqual([{ hosts: ["charthouse.example.com", "agents.example.com"], secretName: "charthouse-tls" }]);
    expect(ing.spec.rules.map((r: any) => [r.host, r.http.paths.map((p: any) => p.path)])).toEqual([
      ["charthouse.example.com", ["/"]],
      ["agents.example.com", ["/api/agent"]],
    ]);
  });

  test("Gateway API HTTPRoute", () => {
    const objs = render(HUB, { ...PUBLIC, "ingress.enabled": "false", "gateway.enabled": "true", "gateway.parentRefs[0].name": "public" });
    expect(find(objs, "Ingress", "charthouse")).toBeUndefined();
    const route = get(objs, "HTTPRoute", "charthouse");
    expect(route.spec.hostnames).toEqual(["charthouse.example.com"]);
    expect(route.spec.parentRefs).toEqual([{ name: "public" }]);
    expect(route.spec.rules.map((r: any) => [r.matches[0].path.value, r.backendRefs[0].name])).toEqual([["/api/agent", "charthouse-api"], ["/", "charthouse-web"]]);
  });

  test("default profile: 2 replicas, PodDisruptionBudgets and topology spread; scanner on an emptyDir", () => {
    const objs = render(HUB, PUBLIC);
    for (const c of ["api", "web", "renderer"]) {
      const d = get(objs, "Deployment", `charthouse-${c}`);
      expect(d.spec.replicas).toBe(2);
      expect(d.spec.template.spec.topologySpreadConstraints).toHaveLength(2);
      expect(get(objs, "PodDisruptionBudget", `charthouse-${c}`).spec.maxUnavailable).toBe(1);
    }
    expect(find(objs, "PodDisruptionBudget", "charthouse-scanner")).toBeUndefined();
    const scanner = get(objs, "Deployment", "charthouse-scanner");
    expect(scanner.spec.template.spec.volumes.find((v: any) => v.name === "db").emptyDir).toBeDefined();
    expect(find(objs, "PersistentVolumeClaim", "charthouse-scanner-db")).toBeUndefined();
  });

  test("small profile: one replica each, lower requests, no PDBs, the Trivy DB on a PVC", () => {
    const objs = render(HUB, { ...PUBLIC, profile: "small" });
    for (const c of ["api", "web", "renderer", "scanner"]) {
      const d = get(objs, "Deployment", `charthouse-${c}`);
      expect(d.spec.replicas).toBe(1);
      expect(d.spec.template.spec.topologySpreadConstraints).toBeUndefined();
    }
    expect(objs.filter((o) => o.kind === "PodDisruptionBudget")).toHaveLength(0);
    expect(container(get(objs, "Deployment", "charthouse-api"), "api").resources.requests).toEqual({ cpu: "50m", memory: "192Mi" });
    const scanner = get(objs, "Deployment", "charthouse-scanner");
    expect(scanner.spec.strategy).toEqual({ type: "Recreate" });
    expect(scanner.spec.template.spec.volumes.find((v: any) => v.name === "db").persistentVolumeClaim).toEqual({ claimName: "charthouse-scanner-db" });
    expect(get(objs, "PersistentVolumeClaim", "charthouse-scanner-db").spec.resources.requests.storage).toBe("5Gi");
    // Explicit values still win over the profile.
    const over = render(HUB, { ...PUBLIC, profile: "small", "api.replicas": "3" });
    expect(get(over, "Deployment", "charthouse-api").spec.replicas).toBe(3);
    expect(renderError(HUB, { ...PUBLIC, profile: "tiny" })).toContain("profile must be default or small");
  });

  test("internalEndpoints set both the fetch allow-list and the API's NetworkPolicy", () => {
    const objs = render(HUB, {
      ...PUBLIC,
      "internalEndpoints[0].allow": "charts.corp.example",
      "internalEndpoints[0].cidr": "10.20.30.0/24",
      "internalEndpoints[1].allow": "10.40.0.0/16",
      "internalEndpoints[1].ports[0]": "443",
      "internalEndpoints[2].allow": "192.168.1.10",
      "internalEndpoints[3].allow": "gitlab.tools.svc",
      "internalEndpoints[3].to[0].namespaceSelector.matchLabels.team": "tools",
    });
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    expect(env(api, "CHARTHOUSE_FETCH_ALLOW_PRIVATE").value).toBe("charts.corp.example,10.40.0.0/16,192.168.1.10,gitlab.tools.svc");
    const egress = get(objs, "NetworkPolicy", "charthouse-api").spec.egress as any[];
    const rule = (peer: (p: any) => boolean) => egress.find((r) => r.to?.some(peer));
    expect(rule((p) => p.ipBlock?.cidr === "10.20.30.0/24").ports.map((p: any) => p.port)).toEqual([443, 80]);
    expect(rule((p) => p.ipBlock?.cidr === "10.40.0.0/16").ports.map((p: any) => p.port)).toEqual([443]);
    expect(rule((p) => p.ipBlock?.cidr === "192.168.1.10/32")).toBeDefined();
    expect(rule((p) => p.namespaceSelector?.matchLabels?.team === "tools")).toBeDefined();
    // Public egress still excludes private ranges.
    expect(rule((p) => p.ipBlock?.cidr === "0.0.0.0/0").to[0].ipBlock.except).toContain("10.0.0.0/8");
    // A host name with no address range can't be allowed by a NetworkPolicy: say so instead of failing at runtime.
    expect(renderError(HUB, { ...PUBLIC, "internalEndpoints[0].allow": "charts.corp.example" })).toContain("add cidr");
    // Without NetworkPolicies, a host name alone is fine.
    const off = render(HUB, { ...PUBLIC, "networkPolicies.enabled": "false", "internalEndpoints[0].allow": "charts.corp.example" });
    expect(off.filter((o) => o.kind === "NetworkPolicy")).toHaveLength(0);
    expect(env(container(get(off, "Deployment", "charthouse-api"), "api"), "CHARTHOUSE_FETCH_ALLOW_PRIVATE").value).toBe("charts.corp.example");
  });

  test("NetworkPolicies: renderer has no egress, scanner and Postgres admit only the API", () => {
    const objs = render(HUB, PUBLIC);
    const renderer = get(objs, "NetworkPolicy", "charthouse-renderer");
    expect(renderer.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(renderer.spec.egress).toEqual([]);
    expect(renderer.spec.ingress[0].from[0].podSelector.matchLabels["app.kubernetes.io/component"]).toBe("api");
    const scanner = get(objs, "NetworkPolicy", "charthouse-scanner");
    expect(scanner.spec.ingress[0].from[0].podSelector.matchLabels["app.kubernetes.io/component"]).toBe("api");
    const pg = get(objs, "NetworkPolicy", "charthouse-postgres");
    expect(pg.spec.ingress[0].ports).toEqual([{ protocol: "TCP", port: 5432 }]);
  });

  test("renderer and scanner can be turned off", () => {
    const objs = render(HUB, { ...PUBLIC, "renderer.enabled": "false", "scanner.enabled": "false" });
    for (const c of ["renderer", "scanner"]) {
      expect(find(objs, "Deployment", `charthouse-${c}`)).toBeUndefined();
      expect(find(objs, "NetworkPolicy", `charthouse-${c}`)).toBeUndefined();
    }
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    for (const k of ["RENDERER_URL", "RENDERER_TOKEN", "SCANNER_URL", "SCANNER_TOKEN"]) expect(env(api, k)).toBeUndefined();
  });

  test("images default to the chart's appVersion with component suffixes; digests win", async () => {
    const chart = Bun.YAML.parse(await Bun.file(join(HUB, "Chart.yaml")).text()) as { appVersion: string };
    const objs = render(HUB, PUBLIC);
    const api = get(objs, "Deployment", "charthouse-api");
    expect(api.spec.template.spec.initContainers[0].image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}-migrate`);
    expect(container(api, "api").image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}-api`);
    expect(container(get(objs, "Deployment", "charthouse-web"), "web").image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}`);
    expect(container(get(objs, "Deployment", "charthouse-renderer"), "renderer").image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}-renderer`);
    expect(container(get(objs, "Deployment", "charthouse-scanner"), "scanner").image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}-scanner`);
    const pinned = render(HUB, { ...PUBLIC, "image.tag": "v9.9.9", "image.digests.api": "sha256:abc" });
    expect(container(get(pinned, "Deployment", "charthouse-api"), "api").image).toBe("ghcr.io/astryx-labs/charthouse@sha256:abc");
    expect(container(get(pinned, "Deployment", "charthouse-web"), "web").image).toBe("ghcr.io/astryx-labs/charthouse:v9.9.9");
  });

  test("every pod is hardened: non-root, read-only root fs, no privilege escalation, no SA token", () => {
    const objs = render(HUB, { ...PUBLIC, "owner.email": "a@example.com", "owner.name": "A", "owner.existingSecret": "owner" });
    const ws = workloads(objs);
    expect(ws.map((w) => w.metadata.name).sort()).toEqual(["charthouse-api", "charthouse-create-owner", "charthouse-postgres", "charthouse-renderer", "charthouse-scanner", "charthouse-web"]);
    for (const w of ws) {
      const pod = w.spec.template.spec;
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.securityContext.runAsNonRoot).toBe(true);
      expect(pod.securityContext.seccompProfile).toEqual({ type: "RuntimeDefault" });
      for (const c of [...(pod.initContainers ?? []), ...pod.containers]) {
        expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
      }
    }
  });

  test("bundled Postgres builds DATABASE_URL from the generated password; external needs a URL or Secret", () => {
    const objs = render(HUB, PUBLIC);
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    expect(env(api, "DATABASE_URL").value).toBe("postgresql://charthouse:$(POSTGRES_PASSWORD)@charthouse-postgres:5432/charthouse");
    const names = (api.env as any[]).map((e) => e.name);
    expect(names.indexOf("POSTGRES_PASSWORD")).toBeLessThan(names.indexOf("DATABASE_URL"));
    expect(get(objs, "StatefulSet", "charthouse-postgres").spec.volumeClaimTemplates[0].spec.resources.requests.storage).toBe("10Gi");
    expect(renderError(HUB, { ...PUBLIC, "postgres.bundled": "false" })).toContain("postgres.external");
    const ext = render(HUB, { ...PUBLIC, "postgres.bundled": "false", "postgres.external.existingSecret": "db" });
    expect(find(ext, "StatefulSet", "charthouse-postgres")).toBeUndefined();
    expect(env(container(get(ext, "Deployment", "charthouse-api"), "api"), "DATABASE_URL").valueFrom.secretKeyRef).toEqual({ name: "db", key: "DATABASE_URL" });
    expect(Object.keys(get(ext, "Secret", "charthouse-secrets").data!)).not.toContain("POSTGRES_PASSWORD");
  });

  test("signing key: off by default; generate creates charthouse-command-signing and mounts it", () => {
    const off = container(get(render(HUB, PUBLIC), "Deployment", "charthouse-api"), "api");
    expect(env(off, "COMMAND_SIGNING_KEY_FILE")).toBeUndefined();
    const objs = render(HUB, { ...PUBLIC, "signingKey.generate": "true" });
    const secret = get(objs, "Secret", "charthouse-command-signing");
    const pem = Buffer.from(secret.data!["private-key.pem"]!, "base64").toString();
    expect(pem).toStartWith("-----BEGIN PRIVATE KEY-----");
    expect(secret.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
    const dep = get(objs, "Deployment", "charthouse-api");
    expect(env(container(dep, "api"), "COMMAND_SIGNING_KEY_FILE").value).toBe("/var/run/secrets/charthouse/command-signing/private-key.pem");
    const sources = dep.spec.template.spec.volumes.find((v: any) => v.name === "charthouse-secrets").projected.sources;
    expect(sources).toContainEqual({ secret: { name: "charthouse-command-signing", optional: true, items: [{ key: "private-key.pem", path: "command-signing/private-key.pem" }] } });
    // An existing Secret: mounted, not generated.
    const ext = render(HUB, { ...PUBLIC, "signingKey.existingSecret": "vault-signing" });
    expect(find(ext, "Secret", "charthouse-command-signing")).toBeUndefined();
    expect(env(container(get(ext, "Deployment", "charthouse-api"), "api"), "COMMAND_SIGNING_KEY_FILE")).toBeDefined();
  });

  test("caBundle: NODE_EXTRA_CA_CERTS for the API, Go's cert directory for the scanner", () => {
    const objs = render(HUB, { ...PUBLIC, "caBundle.configMap": "corp-ca" });
    const api = get(objs, "Deployment", "charthouse-api");
    expect(env(container(api, "api"), "NODE_EXTRA_CA_CERTS").value).toBe("/etc/charthouse/ca/ca.crt");
    expect(env(api.spec.template.spec.initContainers[0], "NODE_EXTRA_CA_CERTS").value).toBe("/etc/charthouse/ca/ca.crt");
    expect(api.spec.template.spec.volumes.find((v: any) => v.name === "ca-bundle").configMap.name).toBe("corp-ca");
    const scanner = container(get(objs, "Deployment", "charthouse-scanner"), "scanner");
    expect(scanner.volumeMounts).toContainEqual({ name: "ca-bundle", mountPath: "/etc/pki/tls/certs", readOnly: true });
    expect(container(get(objs, "Deployment", "charthouse-renderer"), "renderer").volumeMounts.map((m: any) => m.name)).not.toContain("ca-bundle");
  });

  test("owner Job runs the create-owner CLI once, after install, with the password from a Secret", () => {
    expect(renderError(HUB, { ...PUBLIC, "owner.email": "a@example.com", "owner.name": "A" })).toContain("owner.existingSecret");
    const objs = render(HUB, { ...PUBLIC, "owner.email": "lead@example.com", "owner.name": "Platform Lead", "owner.existingSecret": "owner" });
    const job = get(objs, "Job", "charthouse-create-owner");
    expect(job.metadata.annotations?.["helm.sh/hook"]).toBe("post-install");
    const c = container(job, "create-owner");
    expect(c.command).toEqual(["bun", "create-owner.js", "--email", "lead@example.com", "--name", "Platform Lead", "--org", "Platform"]);
    expect(env(c, "OWNER_PASSWORD").valueFrom.secretKeyRef).toEqual({ name: "owner", key: "password" });
    expect(job.spec.template.spec.initContainers[0].name).toBe("migrate");
  });

  test("OIDC and S3 come from Secrets", () => {
    const objs = render(HUB, { ...PUBLIC, "oidc.enabled": "true", "oidc.discoveryUrl": "https://sso.example.com/.well-known/openid-configuration", "oidc.clientId": "ch", "oidc.existingSecret": "oidc", "s3.enabled": "true", "s3.endpoint": "http://seaweedfs-s3.storage.svc:8333", "s3.existingSecret": "s3" });
    const api = container(get(objs, "Deployment", "charthouse-api"), "api");
    expect(env(api, "OIDC_CLIENT_SECRET").valueFrom.secretKeyRef).toEqual({ name: "oidc", key: "OIDC_CLIENT_SECRET" });
    expect(env(api, "BLOB_STORE").value).toBe("s3");
    expect(env(api, "S3_SECRET_ACCESS_KEY").valueFrom.secretKeyRef).toEqual({ name: "s3", key: "S3_SECRET_ACCESS_KEY" });
    const egress = get(objs, "NetworkPolicy", "charthouse-api").spec.egress as any[];
    expect(egress.find((r) => r.to?.some((p: any) => p.podSelector?.matchLabels?.["app.kubernetes.io/name"] === "seaweedfs")).ports).toEqual([{ protocol: "TCP", port: 8333 }]);
    expect(renderError(HUB, { ...PUBLIC, "oidc.enabled": "true", "oidc.discoveryUrl": "https://x", "oidc.clientId": "c" })).toContain("oidc.existingSecret");
  });

  test("the enterprise example renders without generated secrets or bundled Postgres", () => {
    const objs = render(HUB, {}, [join(HUB, "ci/enterprise-values.yaml")]);
    expect(objs.filter((o) => o.kind === "Secret")).toHaveLength(0);
    expect(find(objs, "StatefulSet", "charthouse-postgres")).toBeUndefined();
    expect(find(objs, "Job", "charthouse-create-owner")).toBeDefined();
  });
});

describe.skipIf(!helm)("charts/charthouse-agent", () => {
  const BASE = { hubUrl: "https://charthouse.example.com", "token.existingSecret": "charthouse-agent-token" };
  const writeVerbs = ["create", "update", "patch", "delete", "deletecollection", "*"];

  test("helm lint passes", () => {
    const r = run(["lint", AGENT, ...setArgs(BASE)]);
    expect(r.ok).toBe(true);
  });

  test("read-only by default: no write verb anywhere, no Secret access, no RoleBindings", () => {
    const objs = render(AGENT, BASE);
    expect(objs.map((o) => `${o.kind}/${o.metadata.name}`).sort()).toEqual(["ClusterRole/charthouse-agent", "ClusterRoleBinding/charthouse-agent", "Deployment/charthouse-agent", "ServiceAccount/charthouse-agent"]);
    const role = get(objs, "ClusterRole", "charthouse-agent") as any;
    for (const rule of role.rules) {
      expect(rule.verbs.filter((v: string) => writeVerbs.includes(v))).toEqual([]);
      expect(rule.resources).not.toContain("secrets");
    }
    const c = container(get(objs, "Deployment", "charthouse-agent"), "agent");
    expect(env(c, "CHARTHOUSE_URL").value).toBe("https://charthouse.example.com");
    expect(env(c, "CHARTHOUSE_AGENT_TOKEN").valueFrom.secretKeyRef).toEqual({ name: "charthouse-agent-token", key: "token" });
    expect(env(c, "COLLECT_HELM_SECRETS").value).toBe("false");
    expect(env(c, "COMMAND_PUBLIC_KEY")).toBeUndefined();
    expect(c.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false });
  });

  test("hubUrl and a token are required", () => {
    expect(renderError(AGENT, { "token.existingSecret": "t" })).toContain("hubUrl is required");
    expect(renderError(AGENT, { hubUrl: "https://h.example.com" })).toContain("token.existingSecret");
  });

  test("image defaults to appVersion-agent", async () => {
    const chart = Bun.YAML.parse(await Bun.file(join(AGENT, "Chart.yaml")).text()) as { appVersion: string };
    const c = container(get(render(AGENT, BASE), "Deployment", "charthouse-agent"), "agent");
    expect(c.image).toBe(`ghcr.io/astryx-labs/charthouse:${chart.appVersion}-agent`);
  });

  test("token.value creates the Secret", () => {
    const objs = render(AGENT, { hubUrl: BASE.hubUrl, "token.value": "chat_abc" });
    expect(Buffer.from(get(objs, "Secret", "charthouse-agent-token").data!.token!, "base64").toString()).toBe("chat_abc");
  });

  test("token.bootstrap (a generated install): bootstrap Secret, a token Secret only the agent may patch, optional token env", () => {
    const objs = render(AGENT, { hubUrl: BASE.hubUrl, "token.bootstrap": "chboot_abc" });
    expect((get(objs, "Secret", "charthouse-agent-bootstrap") as any).stringData).toEqual({ token: "chboot_abc" });
    expect(get(objs, "Secret", "charthouse-agent-token").metadata.annotations).toMatchObject({ "helm.sh/resource-policy": "keep" });
    expect((get(objs, "Role", "charthouse-agent-token") as any).rules).toEqual([{ apiGroups: [""], resources: ["secrets"], resourceNames: ["charthouse-agent-token"], verbs: ["patch"] }]);
    const c = container(get(objs, "Deployment", "charthouse-agent"), "agent");
    expect(env(c, "CHARTHOUSE_AGENT_TOKEN").valueFrom.secretKeyRef).toEqual({ name: "charthouse-agent-token", key: "token", optional: true });
    expect(env(c, "CHARTHOUSE_BOOTSTRAP_TOKEN").valueFrom.secretKeyRef).toEqual({ name: "charthouse-agent-bootstrap", key: "token", optional: true });
    expect(env(c, "CHARTHOUSE_TOKEN_SECRET").value).toBe("charthouse-agent-token");
    expect(renderError(AGENT, { hubUrl: BASE.hubUrl, "token.bootstrap": "x", "token.value": "y" })).toContain("token.bootstrap alone");
  });

  test("opt-in admissionPolicies: the two policy kinds only, off by default", () => {
    expect(render(AGENT, BASE).some((o) => o.metadata.name === "charthouse-agent-admission")).toBe(false);
    const objs = render(AGENT, { ...BASE, admissionPolicies: "true" });
    expect((get(objs, "ClusterRole", "charthouse-agent-admission") as any).rules).toEqual([
      { apiGroups: ["policy.sigstore.dev"], resources: ["clusterimagepolicies"], verbs: ["get", "create", "patch", "delete"] },
      { apiGroups: ["kyverno.io"], resources: ["clusterpolicies"], verbs: ["get", "create", "patch", "delete"] },
    ]);
    expect((get(objs, "ClusterRoleBinding", "charthouse-agent-admission") as any).roleRef.name).toBe("charthouse-agent-admission");
  });

  test("opt-ins: direct (per-namespace RoleBindings), applyCrds, helmSecrets, storageMigration", () => {
    const objs = render(AGENT, {
      ...BASE,
      commandPublicKey: "MCowBQYDK2VwAyEA",
      "direct.enabled": "true",
      "direct.namespaces": "{apps,web}",
      applyCrds: "true",
      helmSecrets: "true",
      "storageMigration.enabled": "true",
      "storageMigration.groups": "{cert-manager.io}",
    });
    const rbs = objs.filter((o) => o.kind === "RoleBinding") as any[];
    expect(rbs.map((r) => `${r.metadata.namespace}/${r.roleRef.name}`).sort()).toEqual(["apps/admin", "apps/charthouse-agent-secrets", "web/admin", "web/charthouse-agent-secrets"]);
    expect((get(objs, "ClusterRole", "charthouse-agent-crds") as any).rules[0].verbs).toEqual(["get", "list", "create", "patch"]);
    expect((get(objs, "ClusterRole", "charthouse-agent-helm-secrets") as any).rules[0]).toEqual({ apiGroups: [""], resources: ["secrets"], verbs: ["list"] });
    expect((get(objs, "ClusterRole", "charthouse-agent-storage-migration") as any).rules[2]).toEqual({ apiGroups: ["cert-manager.io"], resources: ["*"], verbs: ["get", "list", "update"] });
    const c = container(get(objs, "Deployment", "charthouse-agent"), "agent");
    expect(env(c, "COLLECT_HELM_SECRETS").value).toBe("true");
    expect(env(c, "COMMAND_PUBLIC_KEY").value).toBe("MCowBQYDK2VwAyEA");
    expect(renderError(AGENT, { ...BASE, "direct.enabled": "true" })).toContain("direct.namespaces");
    expect(renderError(AGENT, { ...BASE, "storageMigration.enabled": "true" })).toContain("storageMigration.groups");
  });
});
