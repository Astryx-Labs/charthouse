import { describe, expect, test } from "bun:test";

import { findLockConflicts, hasDelivered, type ActiveRollout } from "./locks";
import { classifyPath, failureBudget, releaseRollback, rollbackPlan, rollbackReleasePlan, rollbackRolloutRows, type ReleaseRolloutTarget, type RollbackPath } from "./rollback";

const path = (over: Partial<RollbackPath>): RollbackPath => ({ from: "1.0.0", inCatalog: true, crds: [], removedCrds: [], irreversible: null, ...over });
const changed = (name: string, ...changes: [severity: "safe" | "warning" | "breaking", path: string, message: string][]) => ({
  name,
  status: "changed" as const,
  changes: changes.map(([severity, p, message]) => ({ severity, path: p, message })),
});

describe("classifyPath", () => {
  test("release only, and additive fields, are reversible", () => {
    expect(classifyPath(path({})).class).toBe("reversible");
    const r = classifyPath(path({ crds: [changed("widgets.example.com", ["safe", "v1.spec.size", "field added"])] }));
    expect(r.class).toBe("reversible");
    expect(r.reasons[0]).toContain("additive");
  });

  test("new CRDs, new versions and non-pruning warnings stay behind", () => {
    expect(classifyPath(path({ crds: [{ name: "gizmos.example.com", status: "added", changes: [] }] })).class).toBe("crds-stay");
    expect(classifyPath(path({ crds: [changed("widgets.example.com", ["safe", "v2", "version v2 added"])] })).class).toBe("crds-stay");
    const r = classifyPath(path({ crds: [changed("widgets.example.com", ["breaking", "v1.spec.tls", "field became required"])] }));
    expect(r.class).toBe("crds-stay");
    expect(r.reasons[0]).toContain("field became required");
  });

  test("storage moves, pruning and removed versions are one-way", () => {
    expect(classifyPath(path({ irreversible: "widgets changes storage version" })).class).toBe("irreversible");
    expect(classifyPath(path({ crds: [changed("w", ["breaking", "v1.spec.old", "field removed (the API server will prune it from stored objects)"])] })).class).toBe("irreversible");
    expect(classifyPath(path({ crds: [changed("w", ["breaking", "v1alpha1", "version v1alpha1 removed"])] })).class).toBe("irreversible");
    expect(classifyPath(path({ crds: [changed("w", ["breaking", "v1alpha1", "version v1alpha1 no longer served"])] })).class).toBe("irreversible");
    // preserved unknown fields aren't pruned
    expect(classifyPath(path({ crds: [changed("w", ["warning", "v1.spec.old", "field removed from schema (unknown fields are preserved)"])] })).class).toBe("crds-stay");
  });

  test("a version outside the catalog can't be graded, so it's roll-forward only", () => {
    expect(classifyPath(path({ inCatalog: false })).class).toBe("irreversible");
  });
});

describe("rollbackPlan", () => {
  const waves = [
    { n: 1, name: "Canary: dev-a", clusterIds: ["a"] },
    { n: 2, name: "prod", clusterIds: ["b", "c"] },
  ];
  const targets = [
    { clusterId: "a", name: "dev-a", wave: 1, fromVersion: "2.0.0", driver: "flux" as const },
    { clusterId: "b", name: "prod-b", wave: 2, fromVersion: "2.0.0", driver: "argocd" as const },
    { clusterId: "c", name: "prod-c", wave: 2, fromVersion: "1.0.0", driver: "helm" as const },
  ];
  const paths = [path({ from: "2.0.0" }), path({ from: "1.0.0", irreversible: "w changes storage version v1alpha1 → v1" })];

  test("each wave takes its worst target, with the reasons for that class", () => {
    const rows = rollbackPlan(waves, targets, paths);
    expect(rows.map((r) => r.class)).toEqual(["reversible", "irreversible"]);
    expect(rows[0]!.action).toContain("revert PR");
    expect(rows[1]!.clusters).toEqual(["prod-b", "prod-c"]);
    expect(rows[1]!.reasons).toEqual(["w changes storage version v1alpha1 → v1"]);
    expect(rows[1]!.action).toContain("Roll forward only");
  });

  test("direct drivers roll back with helm rollback", () => {
    const rows = rollbackPlan([{ n: 1, name: "x", clusterIds: ["c"] }], [{ ...targets[2]!, wave: 1, fromVersion: "2.0.0" }], paths);
    expect(rows[0]!.action).toContain("helm rollback");
  });

  test("a wave of new installs isn't revertable; installs next to upgrades are listed apart", () => {
    const install = { clusterId: "n", name: "new-n", wave: 1, fromVersion: null, driver: "flux" as const };
    const only = rollbackPlan([{ n: 1, name: "x", clusterIds: ["n"] }], [install], paths);
    expect(only[0]!.class).toBe("irreversible");
    expect(only[0]!.action).toMatch(/^Not revertable: every cluster in this wave is a new install/);
    expect(only[0]!.reasons).toEqual(["new-n: new install; a revert never removes a release (plan a remove rollout to take it off)"]);
    expect(only[0]!.action).toMatch(/plan a remove rollout/);

    const mixed = rollbackPlan([{ n: 1, name: "x", clusterIds: ["a", "n"] }], [targets[0]!, install], paths);
    // The class comes from the upgrade (2.0.0: release only), not from the install.
    expect(mixed[0]!.class).toBe("reversible");
    expect(mixed[0]!.action).toContain("revert PR");
    expect(mixed[0]!.action).toContain("New installs (new-n) aren't reverted");
    expect(mixed[0]!.reasons.some((r) => r.startsWith("new-n: new install"))).toBe(true);
  });
});

describe("failureBudget", () => {
  const t = (name: string, environment: string | null, status: string) => ({ name, environment, status });
  test("any failure in production pauses", () => {
    expect(failureBudget([t("p1", "prod", "failed"), ...Array.from({ length: 30 }, (_, i) => t(`p${i + 2}`, "prod", "healthy"))])).toContain("any failure in production (p1 failed)");
    expect(failureBudget([t("p1", "Production", "failed")])).toContain("production");
  });
  test("elsewhere it takes 10% of the wave", () => {
    const wave = Array.from({ length: 20 }, (_, i) => t(`s${i}`, "staging", "healthy"));
    expect(failureBudget(wave)).toBeNull();
    wave[0]!.status = "failed";
    expect(failureBudget(wave)).toBeNull(); // 5%
    wave[1]!.status = "failed";
    expect(failureBudget(wave)).toContain("2 of 20 clusters in the wave failed (10%, limit 10%)");
  });
  test("an empty or healthy wave never pauses", () => {
    expect(failureBudget([])).toBeNull();
    expect(failureBudget([t("a", "prod", "delivered")])).toBeNull();
  });
});

describe("locks", () => {
  const active = (over: Partial<ActiveRollout>): ActiveRollout => ({
    ref: "R-0001",
    status: "planned",
    chart: "traefik",
    chartId: "traefik-id",
    crds: ["gatewayclasses.gateway.networking.k8s.io", "ingressroutes.traefik.io"],
    targets: [{ clusterId: "c1", clusterName: "edge-1", namespace: "traefik", name: "traefik", status: "pending" }],
    ...over,
  });
  const plan = (chartId: string, crds: string[], namespace = "traefik", name = "traefik") => ({ chartId, crds, targets: [{ clusterId: "c1", clusterName: "edge-1", namespace, name }] });

  test("the same release on the same cluster conflicts, naming the rollout and clusters", () => {
    const [c] = findLockConflicts(plan("traefik-id", []), [active({})]);
    expect(c).toMatchObject({ ref: "R-0001", kind: "release", clusters: ["edge-1"], items: ["traefik/traefik"], supersedable: true });
    expect(c!.message).toContain("R-0001");
  });

  test("a different release of the same chart doesn't", () => {
    expect(findLockConflicts(plan("traefik-id", ["ingressroutes.traefik.io"], "traefik", "traefik-internal"), [active({})])).toEqual([]);
  });

  test("another chart shipping the same CRD to the same cluster conflicts", () => {
    const [c] = findLockConflicts(plan("envoy-id", ["gatewayclasses.gateway.networking.k8s.io"], "envoy", "envoy-gateway"), [active({})]);
    expect(c).toMatchObject({ kind: "crd", items: ["gatewayclasses.gateway.networking.k8s.io"], clusters: ["edge-1"] });
    // different clusters: no conflict
    expect(findLockConflicts(plan("envoy-id", ["gatewayclasses.gateway.networking.k8s.io"], "envoy", "envoy-gateway"), [active({ targets: [{ clusterId: "c2", clusterName: "edge-2", namespace: "traefik", name: "traefik", status: "pending" }] })])).toEqual([]);
  });

  test("a rollout that delivered anything can't be superseded", () => {
    expect(hasDelivered([{ status: "pending" }, { status: "held" }])).toBe(false);
    const [c] = findLockConflicts(plan("traefik-id", []), [active({ status: "running", targets: [{ clusterId: "c1", clusterName: "edge-1", namespace: "traefik", name: "traefik", status: "delivered" }] })]);
    expect(c!.supersedable).toBe(false);
  });
});

describe("releaseRollback", () => {
  const release = { namespace: "web", name: "web", chart: "web", version: "1.2.0", managedBy: "flux" as const };
  const target = (over: Partial<ReleaseRolloutTarget>): ReleaseRolloutTarget => ({
    ref: "R-0002",
    kind: "upgrade",
    status: "done",
    chart: "web",
    toVersion: "1.2.0",
    fromVersion: "1.1.0",
    releaseNamespace: "web",
    releaseName: "web",
    targetStatus: "healthy",
    createdAt: "2026-12-02T00:00:00Z",
    ...over,
  });

  test("a done Charthouse upgrade it still runs rolls back to the version before it", () => {
    const r = releaseRollback(release, [target({ ref: "R-0001", toVersion: "1.1.0", fromVersion: "1.0.0", createdAt: "2026-12-01T00:00:00Z" }), target({})]);
    expect(r).toEqual({ available: true, rolloutRef: "R-0002", toVersion: "1.1.0", reason: "Roll back to 1.1.0, the version it ran before R-0002" });
  });

  test("releases Charthouse didn't deliver can't be rolled back here, and say why", () => {
    expect(releaseRollback(release, []).reason).toMatch(/^Delivered from your GitOps repo, not by Charthouse/);
    expect(releaseRollback({ ...release, managedBy: "helm" }, []).reason).toMatch(/^Installed outside Git, not by Charthouse/);
    // A proposal that never reached the cluster doesn't count.
    expect(releaseRollback(release, [target({ targetStatus: "delivered" })]).available).toBe(false);
    expect(releaseRollback(release, [target({ kind: "adopt", fromVersion: "1.2.0" })]).reason).toMatch(/^Adopted as it ran/);
  });

  test("in-flight rollouts, new installs, rollbacks and outside changes aren't rolled back from the release", () => {
    expect(releaseRollback(release, [target({ status: "running" })]).reason).toMatch(/revert its wave from the rollout page/);
    expect(releaseRollback(release, [target({ fromVersion: null })]).reason).toMatch(/installed it: there's no earlier version/);
    expect(releaseRollback(release, [target({ kind: "rollback" })]).reason).toMatch(/^Already rolled back by R-0002/);
    expect(releaseRollback({ ...release, version: "1.3.0" }, [target({})]).reason).toMatch(/changed outside Charthouse/);
  });
});

describe("rollbackReleasePlan", () => {
  const targets = [
    { name: "dev-flux", driver: "flux" as const, exactFiles: true, helmRevision: null },
    { name: "dev-argo", driver: "argocd" as const, exactFiles: false, helmRevision: null },
    { name: "dev-helm", driver: "helm" as const, exactFiles: false, helmRevision: 4 },
    { name: "dev-managed", driver: "managed" as const, exactFiles: false, helmRevision: null },
  ];
  const base = { chart: "widgets", fromVersion: "0.3.0", toVersion: "0.2.0", removedValues: [] as string[], targets };

  test("a values-only change rolls back cleanly; each driver says what it does", () => {
    const p = rollbackReleasePlan({ ...base, path: path({ from: "0.2.0" }) });
    expect(p.severity).toBe("safe");
    expect(p.irreversible).toEqual([]);
    expect(p.actions.map((a) => [a.name, a.action])).toEqual([
      ["dev-flux", "Pull request restores the files Charthouse delivered when dev-flux last ran 0.2.0 healthy. Merging it deploys the rollback."],
      ["dev-argo", "Pull request re-renders 0.2.0 with today's values layers (no healthy delivery of 0.2.0 on record). Merging it deploys the rollback."],
      ["dev-helm", "The agent runs a signed helm rollback to revision 4 (the revision that ran 0.2.0; restores its values as they were). helm rollback doesn't revert CRDs."],
      ["dev-managed", "The agent runs a signed helm upgrade to 0.2.0 with today's values layers, --skip-crds (no Helm revision on record for 0.2.0). helm rollback doesn't revert CRDs."],
    ]);
    expect(p.notes[0]).toMatch(/Helm never reverts or deletes CRDs/);
  });

  test("CRDs the newer version added or changed stay, and are listed", () => {
    const p = rollbackReleasePlan({
      ...base,
      path: path({ from: "0.2.0", crds: [{ name: "gizmos.example.com", status: "added", changes: [] }, changed("widgets.example.com", ["safe", "v1.spec.size", "field added"], ["breaking", "v1.spec.tls", "field became required"])] }),
    });
    expect(p.severity).toBe("warning");
    expect(p.irreversible).toEqual([
      "gizmos.example.com: added by 0.3.0; it stays installed with its custom resources (Helm never removes CRDs)",
      "widgets.example.com v1.spec.tls: field became required; stays at 0.3.0's schema (CRDs are never downgraded), so 0.2.0 runs against it",
      "widgets.example.com: 1 additive change from 0.3.0 stays (CRDs are never downgraded; 0.2.0 ignores what it doesn't know)",
    ]);
    expect(p.actions[0]!.action).toContain("its CRDs keep pointing at 0.3.0's");
  });

  test("a storage-version migration is one-way: breaking, so it needs an acknowledgement and two approvals", () => {
    const p = rollbackReleasePlan({ ...base, path: path({ from: "0.2.0", irreversible: "widgets.example.com changes storage version: objects rewritten after this can't be read by 0.2.0" }) });
    expect(p.severity).toBe("breaking");
    expect(p.irreversible[0]).toMatch(/A storage-version migration can't be undone safely/);
    expect(p.notes.some((n) => /storage-version change can't be undone/.test(n))).toBe(true);
  });

  test("values only the newer version has are listed as going away", () => {
    const p = rollbackReleasePlan({ ...base, path: path({ from: "0.2.0" }), removedValues: ["metrics.enabled", "probes.startup"] });
    expect(p.severity).toBe("warning");
    expect(p.irreversible).toEqual(["Values 0.2.0 doesn't have stop applying: metrics.enabled, probes.startup"]);
  });

  test("a rollback rollout's own waves aren't revertable", () => {
    const rows = rollbackRolloutRows([{ n: 1, name: "dev", clusterIds: ["a"] }], [{ clusterId: "a", name: "dev-a", wave: 1, fromVersion: "0.3.0", driver: "flux" }]);
    expect(rows[0]!.class).toBe("irreversible");
    expect(rows[0]!.action).toMatch(/^Not revertable: this rollout is itself a rollback/);
  });
});
