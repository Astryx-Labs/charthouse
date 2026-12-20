/**
 * Serve a fake Kubernetes API for local demos and end-to-end tests: CRDs from
 * YAML files plus the releases you list, nothing else.
 *
 *   bun dev/fake-cluster.ts --port 18001 --kube v1.33.5 \
 *     --crds ./crds-dir \
 *     --release helm:edge/traefik=traefik@43.0.0 \
 *     --release flux:cert-manager/cert-manager=cert-manager@v1.21.3 \
 *     --release argocd:argocd/argo-cd=argo-cd@10.20.4 \
 *     --unhealthy traefik \
 *     --objects ingressroutes.traefik.io=12
 *
 * Every release gets a Deployment with two ready pods; `--unhealthy <release>`
 * makes one of them crash-loop. Custom resources come from `--objects
 * <crd>=<n>` (generated, empty spec) and from non-CRD documents in the --crds
 * files whose group matches a CRD.
 *
 * Then: KUBE_API_URL=http://127.0.0.1:18001 go run ./cmd/agent --once
 *
 * Direct delivery: server-side apply of CRDs (PATCH application/apply-patch+yaml
 * on .../customresourcedefinitions/<name>, fieldManager required, force must not
 * be true) is accepted, recorded and reflected in the CRD list; GET
 * /_fake/applied lists what was applied. SelfSubjectAccessReviews are allowed
 * unless `--deny <resource>/<verb>` (e.g. --deny customresourcedefinitions/patch).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { parseAllDocuments } from "yaml";

import { helmReleaseSecret, podObject, workloadObject } from "./testing";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "18001" },
    kube: { type: "string", default: "v1.33.5" },
    crds: { type: "string", multiple: true, default: [] },
    release: { type: "string", multiple: true, default: [] },
    unhealthy: { type: "string", multiple: true, default: [] },
    objects: { type: "string", multiple: true, default: [] },
    deny: { type: "string", multiple: true, default: [] },
  },
});

function yamlFiles(path: string): string[] {
  if (statSync(path).isDirectory()) return readdirSync(path).flatMap((f) => yamlFiles(join(path, f)));
  return /\.ya?ml$/.test(path) ? [path] : [];
}

type Doc = {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  spec?: { group?: string; names?: { kind?: string; plural?: string }; versions?: { name: string; served?: boolean; storage: boolean }[] };
};
const docs = values.crds!.flatMap(yamlFiles).flatMap((file) =>
  parseAllDocuments(readFileSync(file, "utf8"))
    .map((d) => d.toJS() as Doc | null)
    .filter((o): o is Doc => !!o),
);
const crds = docs.filter((o) => o.kind === "CustomResourceDefinition").map((o) => ({ ...o, status: { storedVersions: (o.spec?.versions ?? []).filter((v) => v.storage).map((v) => v.name) } }));

// Custom resources: listed under every served version of their CRD.
const generated = new Map(
  values.objects!.map((spec) => {
    const m = /^([^=]+)=(\d+)$/.exec(spec);
    if (!m) throw new Error(`--objects ${spec}: expected <crd name>=<count>`);
    return [m[1]!, Number(m[2])];
  }),
);
const customResources: Record<string, unknown[]> = {};
for (const crd of crds) {
  const { group, names, versions = [] } = crd.spec ?? {};
  if (!group || !names?.plural || !names.kind) continue;
  const storage = versions.find((v) => v.storage)?.name ?? versions[0]?.name;
  const fromFiles = docs.filter((d) => d.kind === names.kind && d.apiVersion?.startsWith(`${group}/`));
  const made = Array.from({ length: generated.get(crd.metadata?.name ?? "") ?? 0 }, (_, i) => ({
    apiVersion: `${group}/${storage}`,
    kind: names.kind,
    metadata: { name: `${names.kind!.toLowerCase()}-${i + 1}`, namespace: "default" },
    spec: {},
  }));
  for (const v of versions.filter((x) => x.served !== false)) customResources[`/apis/${group}/${v.name}/${names.plural}`] = [...fromFiles, ...made];
}

type Rel = { managedBy: string; namespace: string; name: string; chart: string; version: string };
const releases: Rel[] = values.release!.map((spec) => {
  const m = /^(helm|flux|argocd):([^/]+)\/([^=]+)=([^@]+)@(.+)$/.exec(spec);
  if (!m) throw new Error(`--release ${spec}: expected kind:namespace/name=chart@version`);
  return { managedBy: m[1]!, namespace: m[2]!, name: m[3]!, chart: m[4]!, version: m[5]! };
});

// One Deployment per release, two pods each; --unhealthy releases have one pod crash-looping.
const sick = new Set(values.unhealthy);
const workloads = releases.map((r) => workloadObject({ namespace: r.namespace, name: r.name, release: { name: r.name, namespace: r.namespace }, replicas: 2, ready: sick.has(r.name) ? 1 : 2 }));
const pods = releases.flatMap((r) => [
  podObject({ namespace: r.namespace, name: `${r.name}-0`, workload: r.name, release: r.name }),
  podObject({ namespace: r.namespace, name: `${r.name}-1`, workload: r.name, release: r.name, ...(sick.has(r.name) ? { restarts: 7, waiting: "CrashLoopBackOff" } : {}) }),
]);

const routes: Record<string, unknown> = {
  ...Object.fromEntries(Object.entries(customResources).map(([path, items]) => [path, { items }])),
  "/apis/apps/v1/deployments": { items: workloads },
  "/apis/apps/v1/statefulsets": { items: [] },
  "/apis/apps/v1/daemonsets": { items: [] },
  "/api/v1/pods": { items: pods },
  "/version": { gitVersion: values.kube, major: values.kube!.replace(/^v/, "").split(".")[0], minor: values.kube!.split(".")[1] },
  // Discovery, enough for `helm upgrade --dry-run=client` against this fake.
  "/api": { kind: "APIVersions", versions: ["v1"], serverAddressByClientCIDRs: [] },
  "/apis": { kind: "APIGroupList", apiVersion: "v1", groups: [] },
  "/api/v1": { kind: "APIResourceList", groupVersion: "v1", resources: [] },
  "/apis/apiextensions.k8s.io/v1/customresourcedefinitions": { items: crds },
  "/api/v1/secrets": {
    items: releases.filter((r) => r.managedBy === "helm").map((r) => helmReleaseSecret({ namespace: r.namespace, name: r.name, revision: 1, chart: r.chart, version: r.version })),
  },
  "/apis/helm.toolkit.fluxcd.io/v2/helmreleases": {
    items: releases
      .filter((r) => r.managedBy === "flux")
      .map((r) => ({
        metadata: { name: r.name, namespace: r.namespace },
        spec: { chart: { spec: { chart: r.chart } } },
        status: { history: [{ chartName: r.chart, chartVersion: r.version, status: "deployed", version: 1 }] },
      })),
  },
  "/apis/argoproj.io/v1alpha1/applications": {
    items: releases
      .filter((r) => r.managedBy === "argocd")
      .map((r) => ({ metadata: { name: r.name, namespace: r.namespace }, spec: { source: { chart: r.chart, targetRevision: r.version } }, status: { sync: { status: "Synced" }, health: { status: "Healthy" } } })),
  },
};

const CRD_PATH = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions";
const applied: { name: string; fieldManager: string; body: unknown }[] = [];
const denied = new Set(values.deny);

async function write(req: Request, url: URL): Promise<Response | null> {
  if (req.method === "POST" && url.pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
    const body = (await req.json()) as { spec?: { resourceAttributes?: { resource?: string; verb?: string } } };
    const a = body.spec?.resourceAttributes ?? {};
    return Response.json({ ...body, status: { allowed: !denied.has(`${a.resource}/${a.verb}`) } }, { status: 201 });
  }
  if (req.method === "PATCH" && url.pathname.startsWith(`${CRD_PATH}/`)) {
    const name = decodeURIComponent(url.pathname.slice(CRD_PATH.length + 1));
    const fieldManager = url.searchParams.get("fieldManager");
    if (req.headers.get("content-type") !== "application/apply-patch+yaml") return Response.json({ kind: "Status", code: 415, message: "expected application/apply-patch+yaml" }, { status: 415 });
    if (!fieldManager) return Response.json({ kind: "Status", code: 400, message: "fieldManager is required for apply requests" }, { status: 400 });
    if (url.searchParams.get("force") === "true") return Response.json({ kind: "Status", code: 400, message: "the fake cluster refuses force" }, { status: 400 });
    if (denied.has("customresourcedefinitions/patch")) return Response.json({ kind: "Status", code: 403, message: "forbidden" }, { status: 403 });
    const body = (await req.json()) as Doc;
    if (body.kind !== "CustomResourceDefinition" || body.metadata?.name !== name) return Response.json({ kind: "Status", code: 400, message: "name or kind mismatch" }, { status: 400 });
    applied.push({ name, fieldManager, body });
    const list = (routes[CRD_PATH] as { items: Doc[] }).items;
    const stored = { ...body, status: { storedVersions: (body.spec?.versions ?? []).filter((v) => v.storage).map((v) => v.name) } };
    const i = list.findIndex((c) => c.metadata?.name === name);
    if (i >= 0) list[i] = stored;
    else list.push(stored);
    return Response.json(stored);
  }
  if (req.method === "GET" && url.pathname === "/_fake/applied") return Response.json(applied);
  return null;
}

const server = Bun.serve({
  port: Number(values.port),
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const written = await write(req, url);
    if (written) return written;
    const path = url.pathname;
    return path in routes ? Response.json(routes[path]) : Response.json({ kind: "Status", code: 404 }, { status: 404 });
  },
});
console.log(`[fake-cluster] ${crds.length} CRDs, ${releases.length} releases, ${Object.keys(customResources).length} custom resource lists on http://${server.hostname}:${server.port}`);
