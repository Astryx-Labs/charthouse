/**
 * Real helm, through the renderer: runs only with HELM_BIN set (never downloaded by the tests).
 *
 *   HELM_BIN=/path/to/helm bun test src/helm.integration.test.ts
 *
 * Builds a small chart .tgz with the system tar: a Deployment, a Service, a Secret, a Certificate only
 * when Capabilities has cert-manager.io/v1, a policy/v1beta1 PodDisruptionBudget (removed in 1.25), and a
 * `lookup` that must come back empty (helm template has no cluster).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { diffObjects } from "@charthouse/core/object-diff";
import { removedApis } from "@charthouse/core/rendered";
import { parseAllDocuments } from "yaml";

import { createRenderer } from "./server";

const HELM_BIN = process.env.HELM_BIN;
const TOKEN = "i".repeat(40);

const files: Record<string, string> = {
  "Chart.yaml": "apiVersion: v2\nname: demo\nversion: 1.0.0\nappVersion: \"1.0\"\nkubeVersion: \">=1.20.0-0\"\n",
  "values.yaml": "image:\n  tag: \"1\"\npassword: hunter2\nreplicas: 1\nbroken: false\n",
  "templates/deployment.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  labels:
    helm.sh/chart: demo-{{ .Chart.Version }}
spec:
  replicas: {{ .Values.replicas }}
  selector: { matchLabels: { app: {{ .Release.Name }} } }
  template:
    metadata:
      labels: { app: {{ .Release.Name }} }
      annotations:
        checksum/secret: {{ .Values.password | sha256sum }}
    spec:
      containers:
        - name: app
          image: "example/demo:{{ .Values.image.tag }}"
          {{- if .Values.broken }}
          env: {{ required "broken: set .Values.missing" .Values.missing }}
          {{- end }}
`,
  "templates/service.yaml": "apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  ports: [{ name: http, port: 80 }]\n",
  "templates/secret.yaml": "apiVersion: v1\nkind: Secret\nmetadata:\n  name: {{ .Release.Name }}-creds\nstringData:\n  password: {{ .Values.password | quote }}\n",
  "templates/certificate.yaml": `{{- if .Capabilities.APIVersions.Has "cert-manager.io/v1" }}
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: {{ .Release.Name }}-tls
spec:
  secretName: {{ .Release.Name }}-tls
{{- end }}
`,
  "templates/pdb.yaml": "apiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  minAvailable: 1\n",
  "templates/lookup.yaml": `{{- $ns := lookup "v1" "Namespace" "" "kube-system" }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-lookup
data:
  found: {{ if $ns }}"yes"{{ else }}"no"{{ end }}
  kube: {{ .Capabilities.KubeVersion.Version | quote }}
`,
  "templates/nil.yaml": "{{- if .Values.nilptr }}\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: nil\ndata:\n  x: {{ .Values.missing.x }}\n{{- end }}\n",
  "templates/tests/test.yaml": "apiVersion: v1\nkind: Pod\nmetadata:\n  name: {{ .Release.Name }}-test\n  annotations: { helm.sh/hook: test }\nspec:\n  containers: [{ name: t, image: busybox }]\n",
};

let tmp: string;
let work: string;
let archive: string;

beforeAll(() => {
  if (!HELM_BIN) return;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "renderer-int-")));
  work = realpathSync(mkdtempSync(join(tmpdir(), "renderer-chart-")));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(work, "demo", path, ".."), { recursive: true });
    writeFileSync(join(work, "demo", path), content);
  }
  // COPYFILE_DISABLE: no macOS ._ entries, which helm rejects.
  const tar = spawnSync("tar", ["-czf", join(work, "demo-1.0.0.tgz"), "-C", work, "demo"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
  archive = readFileSync(join(work, "demo-1.0.0.tgz")).toString("base64");
});
afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (work) rmSync(work, { recursive: true, force: true });
});

describe.skipIf(!HELM_BIN)(`real helm (${HELM_BIN})`, () => {
  const renderer = () => createRenderer({ token: TOKEN, helmBin: HELM_BIN!, tmpDir: tmp, timeoutMs: 20_000, maxOutputBytes: 4 << 20, maxYamlBytes: 4 << 20, maxArchiveBytes: 20 << 20, maxValuesBytes: 1 << 20, concurrency: 2, queue: 4 });
  async function render(values: string, capabilities: { kubeVersion?: string; apiVersions?: string[] }) {
    const res = await renderer().fetch(new Request("http://r/render", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ archive, release: { name: "shop", namespace: "apps" }, values, capabilities: { apiVersions: [], ...capabilities } }) }));
    expect(res.status).toBe(200);
    return (await res.json()) as { manifests: { apiVersion: string; kind: string; name: string; namespace: string | null }[]; yaml: string; errors: string[]; failure?: string };
  }
  const objects = (yaml: string) => parseAllDocuments(yaml).map((d) => d.toJS()).filter(Boolean);

  test("renders with Capabilities: Certificate only when cert-manager.io/v1 is served; tests and CRDs skipped; lookup empty", async () => {
    const out = await render("", { kubeVersion: "v1.25.3", apiVersions: ["cert-manager.io/v1"] });
    expect(out.errors).toEqual([]);
    expect(out.manifests.map((m) => `${m.kind}/${m.name}`).sort()).toEqual(["Certificate/shop-tls", "ConfigMap/shop-lookup", "Deployment/shop", "PodDisruptionBudget/shop", "Secret/shop-creds", "Service/shop"]);
    expect(out.manifests.every((m) => m.namespace === "apps")).toBe(true);
    const cm = objects(out.yaml).find((o: any) => o.kind === "ConfigMap") as any;
    expect(cm.data).toEqual({ found: "no", kube: "v1.25.3" });
    expect(readdirSync(tmp)).toEqual([]);

    const without = await render("", { kubeVersion: "v1.25.3" });
    expect(without.manifests.some((m) => m.kind === "Certificate")).toBe(false);
  });

  test("removed APIs are found on the cluster's version", async () => {
    const out = await render("", { kubeVersion: "1.25.0" });
    const found = removedApis(out.manifests, "1.25.0");
    expect(found).toEqual([{ object: { apiVersion: "policy/v1beta1", kind: "PodDisruptionBudget", name: "shop", namespace: "apps" }, removedIn: "1.25", replacement: "policy/v1", removed: true }]);
  });

  test("object diff between two real renders", async () => {
    const a = await render("", { kubeVersion: "v1.30.0" });
    const b = await render("image:\n  tag: \"2\"\npassword: correct-horse\nreplicas: 3\n", { kubeVersion: "v1.30.0" });
    const d = diffObjects(objects(a.yaml), objects(b.yaml), "apps");
    expect(d).toMatchObject({ changed: 2, added: 0, removed: 0 });
    const dep = d.objects.find((o) => o.kind === "Deployment")!;
    expect(dep.changes.map((c) => c.path).sort()).toEqual(["spec.replicas", "spec.template.spec.containers[app].image"]);
    expect(dep.metadataOnly).toBe(1); // checksum/secret
    expect(d.objects.find((o) => o.kind === "Secret")!.changes).toEqual([{ path: "stringData.password", kind: "changed", secret: true }]);
    expect(JSON.stringify(d)).not.toContain("correct-horse");
  });

  async function lint(values: string, kubeVersion?: string) {
    const res = await renderer().fetch(new Request("http://r/lint", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ archive, release: { name: "shop", namespace: "apps" }, values, capabilities: { apiVersions: [], ...(kubeVersion ? { kubeVersion } : {}) } }) }));
    expect(res.status).toBe(200);
    return (await res.json()) as { messages: { severity: string; path: string; message: string }[]; errors: string[]; failure?: string };
  }

  test("helm lint: a clean chart has no errors; a template error is an [ERROR] finding", async () => {
    const clean = await lint("", "v1.30.0");
    expect(clean.failure).toBeUndefined();
    expect(clean.messages.filter((m) => m.severity === "error")).toEqual([]);
    expect(clean.messages.some((m) => m.path === "Chart.yaml" && m.message.includes("icon"))).toBe(true);

    const broken = await lint("nilptr: true\n", "v1.30.0");
    expect(broken.failure).toBeUndefined();
    const err = broken.messages.find((m) => m.severity === "error")!;
    expect(err.message).toContain("nil pointer");
    expect(err.message).toContain("demo/templates/nil.yaml:7");
    expect(JSON.stringify(broken)).not.toContain(tmp);

    // helm 4 lint is lenient about `required` (a warning on stderr; helm template, run at publish, fails on it).
    const required = await lint("broken: true\n", "v1.30.0");
    expect(required.messages.filter((m) => m.severity === "error")).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("template errors and kubeVersion constraints fail as chart errors", async () => {
    const broken = await render("broken: true\n", { kubeVersion: "v1.30.0" });
    expect(broken.failure).toBe("helm");
    expect(broken.errors[0]).toContain("broken: set .Values.missing");
    expect(broken.errors[0]).not.toContain(tmp);
    const old = await render("", { kubeVersion: "v1.19.0" });
    expect(old.failure).toBe("helm");
    expect(old.errors[0]).toMatch(/kubeVersion|incompatible/i);
    expect(readdirSync(tmp)).toEqual([]);
  });
});
