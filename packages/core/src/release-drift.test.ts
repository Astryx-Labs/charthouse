import { describe, expect, test } from "bun:test";

import {
  BUILTIN_IGNORE_RULES,
  canonicalJson,
  checksNeedingAgent,
  classifyReleaseDrift,
  compareObject,
  crdDriftSeverity,
  driftKindsText,
  driftStateDigest,
  fingerprintKeyId,
  formatPath,
  ignoreRuleProblem,
  overallSeverity,
  pathMatches,
  resolveDriftSettings,
  ruleCovers,
  shortFingerprint,
  unignoredPaths,
  valuesDiffer,
  valuesFingerprint,
  type ReleaseDriftInput,
} from "./release-drift";

describe("canonicalJson and the values fingerprint", () => {
  test("key order doesn't matter, array order does", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(canonicalJson({ a: { c: null, d: [2, 1] }, b: 1 }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  test("keyed by the token: equal values, equal fingerprints; another token, another key id", () => {
    const a = valuesFingerprint("chagent_one", { image: { tag: "1.0" }, replicas: 2 });
    expect(a).toMatch(/^[0-9a-f]{16}:[0-9a-f]{64}$/);
    expect(valuesFingerprint("chagent_one", { replicas: 2, image: { tag: "1.0" } })).toBe(a);
    expect(valuesFingerprint("chagent_one", { replicas: 3, image: { tag: "1.0" } })).not.toBe(a);
    const b = valuesFingerprint("chagent_two", { image: { tag: "1.0" }, replicas: 2 });
    expect(fingerprintKeyId(b)).not.toBe(fingerprintKeyId(a));
    expect(valuesFingerprint("t", null)).toBe(valuesFingerprint("t", {}));
    expect(shortFingerprint(a)).toHaveLength(8);
  });

  test("never contains the values", () => {
    const fp = valuesFingerprint("tok", { password: "hunter2" });
    expect(fp).not.toContain("hunter2");
  });

  test("valuesDiffer compares only under the same key", () => {
    const a = valuesFingerprint("t1", { x: 1 });
    expect(valuesDiffer(a, valuesFingerprint("t1", { x: 2 }))).toBe(true);
    expect(valuesDiffer(a, valuesFingerprint("t1", { x: 1 }))).toBe(false);
    expect(valuesDiffer(a, valuesFingerprint("t2", { x: 2 }))).toBeNull();
    expect(valuesDiffer(null, a)).toBeNull();
  });
});

describe("field paths and ignore rules", () => {
  test("format: plain keys dotted, others quoted, named items, indexes", () => {
    expect(formatPath([{ key: "metadata" }, { key: "annotations" }, { key: "kubectl.kubernetes.io/restartedAt" }])).toBe('metadata.annotations["kubectl.kubernetes.io/restartedAt"]');
    expect(formatPath([{ key: "spec" }, { key: "containers" }, { name: "app" }, { key: "args" }, { index: 0 }])).toBe("spec.containers[name=app].args[0]");
  });

  test("a pattern matches the path or its parents; * inside a segment, ** across segments", () => {
    expect(pathMatches("spec.replicas", "spec.replicas")).toBe(true);
    expect(pathMatches("spec.template", "spec.template.spec.containers[name=app].image")).toBe(true);
    expect(pathMatches("spec.replicas", "spec.replicasX")).toBe(false);
    expect(pathMatches("**.caBundle", "webhooks[name=x].clientConfig.caBundle")).toBe(true);
    expect(pathMatches('**.annotations["sidecar.istio.io/*"]', 'spec.template.metadata.annotations["sidecar.istio.io/status"]')).toBe(true);
    expect(pathMatches("spec.template.spec.volumes[name=istio-*]", "spec.template.spec.volumes[name=istio-envoy]")).toBe(true);
    expect(pathMatches("spec.template.spec.volumes[name=istio-*]", "spec.template.spec.volumes[name=data]")).toBe(false);
    expect(pathMatches("spec.*.image", "spec.foo.image")).toBe(true);
  });

  test("built-ins: restartedAt, caBundle, sidecars; spec.replicas only with an HPA", () => {
    const obj = { kind: "Deployment", namespace: "web", name: "web" };
    const paths = ["spec.replicas", 'spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"]', "spec.template.spec.containers[name=istio-proxy]", "spec.template.spec.containers[name=app].image"];
    expect(unignoredPaths(paths, obj, BUILTIN_IGNORE_RULES)).toEqual(["spec.replicas", "spec.template.spec.containers[name=app].image"]);
    expect(unignoredPaths(paths, obj, BUILTIN_IGNORE_RULES, { hpaTargeted: true })).toEqual(["spec.template.spec.containers[name=app].image"]);
  });

  test("custom rules by kind, namespace glob and label", () => {
    const rule = { id: "r1", kind: "Deployment", path: "spec.template.spec.containers[*].resources", namespace: "team-*" };
    expect(ruleCovers(rule, { kind: "Deployment", namespace: "team-a", name: "x" }, "spec.template.spec.containers[name=app].resources.limits.cpu")).toBe(true);
    expect(ruleCovers(rule, { kind: "StatefulSet", namespace: "team-a", name: "x" }, "spec.template.spec.containers[name=app].resources")).toBe(false);
    expect(ruleCovers(rule, { kind: "Deployment", namespace: "infra", name: "x" }, "spec.template.spec.containers[name=app].resources")).toBe(false);
    const byLabel = { id: "r2", path: "spec", label: "drift=ignore" };
    expect(ruleCovers(byLabel, { kind: "Service", namespace: "a", name: "s", labels: { drift: "ignore" } }, "spec.ports")).toBe(true);
    // Without the object's labels (hub side) a label rule can't apply.
    expect(ruleCovers(byLabel, { kind: "Service", namespace: "a", name: "s" }, "spec.ports")).toBe(false);
  });

  test("rule problems", () => {
    expect(ignoreRuleProblem({ path: "spec.replicas" })).toBeNull();
    expect(ignoreRuleProblem({ path: "" })).not.toBeNull();
    expect(ignoreRuleProblem({ path: "spec replicas" })).not.toBeNull();
    expect(ignoreRuleProblem({ path: "spec", label: "nolabel" })).not.toBeNull();
  });
});

describe("compareObject", () => {
  const manifest = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "web", labels: { app: "web" }, annotations: {} },
    spec: { replicas: 2, template: { spec: { containers: [{ name: "app", image: "web:1", resources: { limits: { cpu: "1", memory: "1Gi" } }, ports: [{ containerPort: 80 }] }] } } },
  };
  const live = structuredClone({
    ...manifest,
    metadata: { ...manifest.metadata, uid: "u", labels: { app: "web", extra: "x" }, annotations: { "meta.helm.sh/release-name": "web" } },
    spec: { ...manifest.spec, progressDeadlineSeconds: 600, template: { spec: { containers: [{ name: "istio-proxy" }, { name: "app", image: "web:1", imagePullPolicy: "IfNotPresent", resources: { limits: { cpu: "1000m", memory: "1073741824" } }, ports: [{ containerPort: "80", protocol: "TCP" }] }] } } },
    status: { readyReplicas: 2 },
  });

  test("defaults, server metadata, injected containers and normalized quantities aren't drift", () => {
    expect(compareObject(manifest, live)).toEqual({ paths: [], truncated: false });
  });

  test("an edit in a field the manifest sets is reported by path only", () => {
    const edited = structuredClone(live);
    edited.spec.replicas = 5;
    edited.spec.template.spec.containers[1]!.image = "web:2-hotfix";
    edited.metadata.labels.app = "other";
    const out = compareObject(manifest, edited);
    expect(out.paths.sort()).toEqual(["metadata.labels.app", "spec.replicas", "spec.template.spec.containers[name=app].image"]);
    expect(JSON.stringify(out)).not.toContain("hotfix");
  });

  test("a missing named item, and the path cap", () => {
    const gone = structuredClone(live);
    gone.spec.template.spec.containers = [{ name: "istio-proxy" }];
    expect(compareObject(manifest, gone).paths).toEqual(["spec.template.spec.containers[name=app]"]);
    const many = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "c" }, data: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, "v"])) };
    const out = compareObject(many, { metadata: {}, data: {} }, 5);
    expect(out.paths).toHaveLength(5);
    expect(out.truncated).toBe(true);
  });
});

describe("classifyReleaseDrift", () => {
  const base = (over: Partial<ReleaseDriftInput> = {}, live: Partial<ReleaseDriftInput["live"]> = {}): ReleaseDriftInput => ({
    driver: "helm",
    managedBy: "helm",
    baseline: { version: "1.2.0", valuesFingerprint: null, revision: 4 },
    deliveredBefore: ["1.1.0"],
    rolloutInFlight: false,
    compareObjects: true,
    ...over,
    live: { version: "1.2.0", valuesFingerprint: null, revision: 4, status: "deployed", ...live },
  });
  const kinds = (x: ReleaseDriftInput) => classifyReleaseDrift(x).map((f) => [f.kind, f.severity]);

  test("in sync: nothing", () => {
    expect(kinds(base())).toEqual([]);
  });

  test("version moved: Breaking to a version Charthouse never delivered, Warning back to one it did", () => {
    expect(kinds(base({}, { version: "1.3.0", revision: 5 }))).toEqual([["version", "breaking"]]);
    expect(kinds(base({}, { version: "1.1.0", revision: 5 }))).toEqual([["version", "warning"]]);
  });

  test("a rollout in flight explains version and revision moves", () => {
    expect(kinds(base({ rolloutInFlight: true }, { version: "1.3.0", revision: 5 }))).toEqual([]);
  });

  test("today's agents: a new Helm revision on the same version is 'changed outside Charthouse'", () => {
    expect(kinds(base({}, { revision: 6 }))).toEqual([["outside", "warning"]]);
  });

  test("with fingerprints: values changed is reported; an unchanged fingerprint means the new revision changed nothing", () => {
    const fp = (v: unknown) => valuesFingerprint("tok", v);
    expect(kinds(base({ baseline: { version: "1.2.0", valuesFingerprint: fp({ a: 1 }), revision: 4 } }, { revision: 5, valuesFingerprint: fp({ a: 2 }) }))).toEqual([["values", "warning"]]);
    expect(kinds(base({ baseline: { version: "1.2.0", valuesFingerprint: fp({ a: 1 }), revision: 4 } }, { revision: 5, valuesFingerprint: fp({ a: 1 }) }))).toEqual([]);
  });

  test("edited in Git: flux and argocd only; Breaking when the chart version changed", () => {
    expect(kinds(base({ driver: "flux", managedBy: "flux", git: { paths: ["clusters/a/web.yaml"], versionChanged: false } }))).toEqual([["git", "warning"]]);
    expect(kinds(base({ driver: "argocd", managedBy: "argocd", git: { paths: ["apps/web.yaml"], versionChanged: true } }))).toEqual([["git", "breaking"]]);
    expect(kinds(base({ git: { paths: ["x"], versionChanged: true } }))).toEqual([]);
  });

  test("objects edited: agent comparison; Argo CD's OutOfSync resources; skipped when Flux corrects drift or comparing is off", () => {
    const objectDrift = { objects: [{ kind: "Deployment", namespace: "web", name: "web", fieldPaths: ["spec.replicas"] }] };
    expect(kinds(base({}, { objectDrift }))).toEqual([["objects", "warning"]]);
    expect(kinds(base({ compareObjects: false }, { objectDrift }))).toEqual([]);
    expect(kinds(base({ driver: "flux", managedBy: "flux" }, { objectDrift, flux: { suspended: false, ready: true, reason: null, driftDetection: "enabled" } }))).toEqual([]);
    expect(kinds(base({ driver: "argocd", managedBy: "argocd", baseline: { version: "1.2.0", valuesFingerprint: null, revision: null } }, { revision: null, argo: { syncStatus: "Synced", automated: true }, argoOutOfSync: [{ kind: "Service", namespace: "web", name: "web" }] }))).toEqual([["objects", "warning"]]);
  });

  test("paused: Flux suspended / not Ready, Argo CD OutOfSync, Helm stuck or failed", () => {
    expect(kinds(base({ driver: "flux", managedBy: "flux" }, { flux: { suspended: true, ready: true, reason: null, driftDetection: null } }))).toEqual([["paused", "notice"]]);
    expect(kinds(base({ driver: "flux", managedBy: "flux" }, { flux: { suspended: false, ready: false, reason: "UpgradeFailed", driftDetection: null } }))).toEqual([["paused", "notice"]]);
    const argo = classifyReleaseDrift(base({ driver: "argocd", managedBy: "argocd" }, { argo: { syncStatus: "OutOfSync", automated: false } }));
    expect(argo.map((f) => f.title)).toEqual(["Auto-sync off, changes pending"]);
    expect(kinds(base({}, { status: "pending-upgrade" }))).toEqual([["paused", "notice"]]);
    expect(kinds(base({ driver: "managed" }, { status: "failed" }))).toEqual([["paused", "notice"]]);
  });

  test("overall severity and the state digest", () => {
    const f = classifyReleaseDrift(base({}, { version: "1.3.0", status: "failed" }));
    expect(overallSeverity(f)).toBe("breaking");
    expect(overallSeverity([])).toBeNull();
    const again = classifyReleaseDrift(base({}, { version: "1.3.0", status: "failed" }));
    expect(driftStateDigest(again)).toBe(driftStateDigest(f));
    expect(driftStateDigest(classifyReleaseDrift(base({}, { version: "1.4.0", status: "failed" })))).not.toBe(driftStateDigest(f));
  });

  test("checks that need the newer agent", () => {
    expect(checksNeedingAgent(base())).toEqual(["values", "objects"]);
    expect(checksNeedingAgent(base({ driver: "flux", managedBy: "flux" }))).toEqual(["values", "objects", "flux"]);
    expect(checksNeedingAgent(base({ driver: "argocd", managedBy: "argocd" }))).toEqual(["values"]);
    const fp = valuesFingerprint("t", {});
    expect(checksNeedingAgent(base({ baseline: { version: "1.2.0", valuesFingerprint: fp, revision: 4 } }, { valuesFingerprint: fp, objectDrift: { objects: [] } }))).toEqual([]);
  });

  test("CRD drift severities", () => {
    expect(crdDriftSeverity("behind")).toBe("notice");
    expect(crdDriftSeverity("modified")).toBe("warning");
  });
});

describe("resolveDriftSettings", () => {
  test("defaults: on where there's an agent, compare objects, notify; built-in rules", () => {
    const s = resolveDriftSettings(null, null, true);
    expect([s.enabled, s.compareObjects, s.response]).toEqual([true, true, "notify"]);
    expect(s.from).toEqual({ enabled: "default", compareObjects: "default", response: "default" });
    expect(s.rules.every((r) => r.source === "builtin")).toBe(true);
    expect(resolveDriftSettings(null, null, false).enabled).toBe(false);
  });

  test("the environment overrides defaults; the cluster overrides the environment; rules add up", () => {
    const env = { enabled: null, compareObjects: false, response: "track" as const, ignoreRules: [{ id: "e1", path: "spec.a" }] };
    const cluster = { enabled: null, compareObjects: null, response: "notify_and_plan" as const, ignoreRules: [{ id: "c1", path: "spec.b" }] };
    const s = resolveDriftSettings(env, cluster, true);
    expect([s.enabled, s.compareObjects, s.response]).toEqual([true, false, "notify_and_plan"]);
    expect(s.from).toEqual({ enabled: "default", compareObjects: "environment", response: "cluster" });
    expect(s.rules.filter((r) => r.source !== "builtin").map((r) => [r.id, r.source])).toEqual([
      ["e1", "environment"],
      ["c1", "cluster"],
    ]);
  });
});

test("driftKindsText: running text keeps acronyms", () => {
  expect(driftKindsText(["outside", "git", "crd"])).toBe("changed outside Charthouse, edited in Git, CRD drift");
});
