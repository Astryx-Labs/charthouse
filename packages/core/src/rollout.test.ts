import { describe, expect, test } from "bun:test";

import { toCrd } from "./crd";
import { OWNERSHIP_HOLD_REF } from "./ownership";
import { directApprovalFloor, doneOutcome, environmentRank, heldGateMessage, INSTALL_FROM, installCollision, installNote, installProblem, isDirectDriver, planWaves, requiredApprovals, SOLO_APPROVAL_EVENT, SOLO_OPERATOR_EVENT, soloApproval, soloApproved, soloConfirmPhrase, skippableHeld, strandedVersions, throughGate, waveGate } from "./rollout";
import { classifyAdvanceRefusal } from "./automation";
import { diffValues } from "./values";

const t = (name: string, environment: string | null, region: string | null = null) => ({ clusterId: name, name, environment, region });

describe("planWaves", () => {
  test("canary from the least critical environment, then one wave per environment, prod last", () => {
    const waves = planWaves([t("prod-a", "prod"), t("stg-a", "staging"), t("dev-b", "dev"), t("dev-a", "dev"), t("odd", "lab")]);
    expect(waves.map((w) => w.name)).toEqual(["Canary: dev-a", "dev", "staging", "lab", "prod"]);
    expect(waves[1]!.clusterIds).toEqual(["dev-b"]);
    expect(waves.at(-1)!.gate).toContain("done");
  });

  test("a large environment is split by region", () => {
    const prod = [...Array(6)].map((_, i) => t(`p${i}`, "prod", i % 2 ? "us-east" : "eu-west"));
    const waves = planWaves([t("dev", "dev"), ...prod], { maxWave: 2 });
    expect(waves.slice(1).map((w) => w.name)).toEqual(["prod · eu-west", "prod · eu-west", "prod · us-east", "prod · us-east"]);
    expect(waves.slice(1).flatMap((w) => w.clusterIds).sort()).toEqual(prod.map((p) => p.name).sort());
  });

  test("strategies: canary then the rest, all at once, one at a time", () => {
    const ts = [t("prod-a", "prod"), t("dev-a", "dev"), t("stg-a", "staging")];
    expect(planWaves(ts, { strategy: "canary" }).map((w) => w.clusterIds)).toEqual([["dev-a"], ["stg-a", "prod-a"]]);
    expect(planWaves(ts, { strategy: "single" }).map((w) => w.clusterIds)).toEqual([["dev-a", "stg-a", "prod-a"]]);
    expect(planWaves(ts, { strategy: "each" }).map((w) => w.clusterIds)).toEqual([["dev-a"], ["stg-a"], ["prod-a"]]);
    expect(planWaves([t("x", null)], { strategy: "canary" })).toHaveLength(1);
  });

  test("no targets, no waves", () => {
    expect(planWaves([])).toEqual([]);
  });
});

test("approvals and environment ranks", () => {
  expect(requiredApprovals("breaking")).toBe(2);
  expect(requiredApprovals("warning")).toBe(1);
  expect(environmentRank("Production")).toBeGreaterThan(environmentRank("staging"));
  expect(environmentRank(null)).toBeLessThan(environmentRank("prod"));
});

test("strandedVersions: stored versions the new CRD stops serving", () => {
  const crd = toCrd({
    apiVersion: "apiextensions.k8s.io/v1",
    kind: "CustomResourceDefinition",
    metadata: { name: "widgets.example.com" },
    spec: { group: "example.com", names: { kind: "Widget", plural: "widgets" }, scope: "Namespaced", versions: [{ name: "v1", served: true, storage: true }, { name: "v1beta1", served: false, storage: false }] },
  });
  expect(strandedVersions(["v1beta1", "v1"], crd)).toEqual(["v1beta1"]);
  expect(strandedVersions(["v1"], crd)).toEqual([]);
});

test("diffValues: leaf paths, lists compared whole", () => {
  const changes = diffValues({ a: { b: 1, c: 2 }, l: [1], gone: true }, { a: { b: 1, c: 3, d: 4 }, l: [1, 2] });
  expect(changes).toEqual([
    { path: "a.c", kind: "changed", before: 2, after: 3 },
    { path: "a.d", kind: "added", after: 4 },
    { path: "gone", kind: "removed", before: true },
    { path: "l", kind: "changed", before: [1], after: [1, 2] },
  ]);
});

describe("first install", () => {
  test("namespace is a DNS-1123 label, release name follows Helm's rules (at most 53)", () => {
    expect(installProblem({ namespace: "charthouse-test", releaseName: "podinfo" })).toBeNull();
    expect(installProblem({ namespace: "a".repeat(63), releaseName: "r".repeat(53) })).toBeNull();
    expect(installProblem({ namespace: "a".repeat(64), releaseName: "podinfo" })).toMatch(/namespace/);
    expect(installProblem({ namespace: "Charthouse", releaseName: "podinfo" })).toMatch(/namespace/);
    expect(installProblem({ namespace: "-x", releaseName: "podinfo" })).toMatch(/namespace/);
    expect(installProblem({ namespace: "", releaseName: "podinfo" })).toMatch(/namespace/);
    expect(installProblem({ namespace: "apps", releaseName: "r".repeat(54) })).toMatch(/release name/);
    expect(installProblem({ namespace: "apps", releaseName: "pod.info" })).toMatch(/release name/);
    expect(installProblem({ namespace: "apps", releaseName: "pod_info" })).toMatch(/release name/);
  });

  test("a release of another chart at the same namespace/name holds the cluster; the same chart or another name doesn't", () => {
    const install = { namespace: "apps", releaseName: "web" };
    expect(installCollision(install, "podinfo", [{ namespace: "apps", name: "web", chart: "nginx" }])).toMatch(/apps\/web is already a release of nginx/);
    expect(installCollision(install, "podinfo", [{ namespace: "apps", name: "web", chart: "podinfo" }])).toBeNull();
    expect(installCollision(install, "podinfo", [{ namespace: "other", name: "web", chart: "nginx" }])).toBeNull();
    expect(installCollision(install, "podinfo", [])).toBeNull();
  });

  test("the note says the namespace must exist and installs aren't revertable", () => {
    const note = installNote({ namespace: "charthouse-test", releaseName: "podinfo" });
    expect(note).toContain("charthouse-test must already exist");
    expect(note).toContain("doesn't create namespaces");
    expect(note).toContain("aren't revertable");
    expect(INSTALL_FROM).toBe("new install");
  });
});

describe("soloApproval", () => {
  const base = { members: 1, actorRole: "owner", actorIsDrafter: true, drivers: ["flux", "argocd"] };
  test("the only member, an owner, may approve their own GitOps plan", () => {
    expect(soloApproval(base)).toEqual({ allowed: true, reason: null });
  });
  test("not for someone who didn't draft it (normal approval applies)", () => {
    expect(soloApproval({ ...base, actorIsDrafter: false })).toEqual({ allowed: false, reason: null });
  });
  test("not with a second member", () => {
    expect(soloApproval({ ...base, members: 2 }).allowed).toBe(false);
  });
  test("not for a non-owner", () => {
    expect(soloApproval({ ...base, actorRole: "admin" }).allowed).toBe(false);
  });
  test("never for direct drivers", () => {
    const r = soloApproval({ ...base, drivers: ["flux", "helm", "managed"] });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/helm, managed/);
    expect(r.reason).toMatch(/single-operator mode/);
  });
  test("direct drivers in single-operator mode: allowed, but only with confirmation", () => {
    expect(soloApproval({ ...base, drivers: ["helm"], singleOperator: true })).toEqual({ allowed: true, reason: null, confirm: true });
    // GitOps plans need no extra confirmation in single-operator mode.
    expect(soloApproval({ ...base, singleOperator: true })).toEqual({ allowed: true, reason: null });
  });
  test("single-operator mode never helps with a second member or a non-owner", () => {
    expect(soloApproval({ ...base, drivers: ["managed"], singleOperator: true, members: 2 }).allowed).toBe(false);
    expect(soloApproval({ ...base, drivers: ["managed"], singleOperator: true, actorRole: "admin" }).allowed).toBe(false);
  });
  test("the confirmation phrase is the direct clusters' names, sorted", () => {
    expect(soloConfirmPhrase(["prod-b", "dev-a", "prod-b"])).toBe("dev-a, prod-b");
    expect(soloConfirmPhrase(["dev-a"])).toBe("dev-a");
  });
});

describe("direct approval floor", () => {
  test("helm or managed targets need at least one approval", () => {
    for (const d of ["helm", "managed"]) expect(directApprovalFloor(0, ["flux", d])).toEqual({ approvals: 1, floored: true, direct: true });
  });
  test("GitOps-only plans keep what the environment asks for (0 included)", () => {
    expect(directApprovalFloor(0, ["flux", "argocd"])).toEqual({ approvals: 0, floored: false, direct: false });
  });
  test("never lowers a higher requirement", () => {
    expect(directApprovalFloor(2, ["helm"])).toEqual({ approvals: 2, floored: false, direct: true });
  });
  test("isDirectDriver", () => {
    expect(["flux", "argocd", "helm", "managed"].map(isDirectDriver)).toEqual([false, false, true, true]);
  });
});

describe("wave gate", () => {
  test("held direct targets block the gate (they used to pass)", () => {
    expect(throughGate({ status: "held", driver: "helm", deliveryRef: null })).toBe(false);
    expect(throughGate({ status: "held", driver: "managed", deliveryRef: "hold:secrets" })).toBe(false);
    expect(throughGate({ status: "held", driver: "flux", deliveryRef: null })).toBe(false);
  });
  test("healthy, skipped and ownership-held targets are through", () => {
    expect(throughGate({ status: "healthy", driver: "helm" })).toBe(true);
    expect(throughGate({ status: "skipped", driver: "helm" })).toBe(true);
    expect(throughGate({ status: "held", driver: "flux", deliveryRef: OWNERSHIP_HOLD_REF })).toBe(true);
  });
  test("pending, delivered and failed targets aren't", () => {
    for (const status of ["pending", "delivered", "failed"]) expect(throughGate({ status, driver: "helm" })).toBe(false);
  });
  test("skippable: every hold except ownership", () => {
    const ts = [
      { status: "held", driver: "helm", deliveryRef: null },
      { status: "held", driver: "flux", deliveryRef: OWNERSHIP_HOLD_REF },
      { status: "held", driver: "flux", deliveryRef: "hold:secrets" },
      { status: "healthy", driver: "helm", deliveryRef: null },
    ];
    expect(skippableHeld(ts)).toHaveLength(2);
    expect(waveGate(ts)).toEqual({ through: false, held: 2, waiting: 0 });
    expect(waveGate([{ status: "healthy", driver: "helm" }, { status: "skipped", driver: "managed" }])).toEqual({ through: true, held: 0, waiting: 0 });
    expect(waveGate([{ status: "delivered", driver: "flux" }])).toEqual({ through: false, held: 0, waiting: 1 });
  });
  test("the held refusal stops auto-advance instead of waiting", () => {
    expect(heldGateMessage(2, 1)).toMatch(/Skip held clusters in wave 2/);
    expect(classifyAdvanceRefusal(heldGateMessage(2, 3))).toBe("stop");
  });
  test("done with skipped clusters reads differently", () => {
    expect(doneOutcome(0)).toBe("done");
    expect(doneOutcome(2)).toBe("done_with_skipped");
  });
});

describe("soloApproved", () => {
  test("true once an approved event records a solo-owner approval", () => {
    expect(soloApproved([{ kind: "created", message: "Planned" }, { kind: "approved", message: `${SOLO_APPROVAL_EVENT}: the organization has one member` }])).toBe(true);
  });
  test("false for ordinary approvals, or the text in another kind of event", () => {
    expect(soloApproved([{ kind: "approved", message: "Approved (1 of 2)" }])).toBe(false);
    expect(soloApproved([{ kind: "note", message: `${SOLO_APPROVAL_EVENT} mentioned elsewhere` }])).toBe(false);
    expect(soloApproved([])).toBe(false);
    expect(soloApproved([{ kind: "approved", message: `${SOLO_OPERATOR_EVENT}: single-operator mode` }])).toBe(true);
  });
});
