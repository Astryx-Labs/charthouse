/**
 * The rollout and cluster RPC outputs keep what the ownership hold and release currency add (the handlers
 * pass domain results through the contract, which strips unknown keys): a held target's adopt link, a stored
 * target's valuesKnown, and a release's currency. Older payloads still parse with safe defaults.
 */
import { describe, expect, test } from "bun:test";

import { ClusterDetail, RolloutDetail, RolloutPlan } from "@charthouse/contracts";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const adopt = { clusterId: id(1), namespace: "billing-api", name: "billing-api", managedBy: "flux" as const };
const reason = "billing-api on k8s-prod is delivered by flux-system/app-billing-api in your GitOps repo, not by Charthouse. Adopt it first (keeps name, namespace, chart and values), then upgrade.";

describe("ownership and currency in the RPC contract", () => {
  test("a held plan target keeps its adopt link", () => {
    const plan = RolloutPlan.parse({
      chart: { id: id(2), name: "billing-api" },
      toVersion: { id: id(3), version: "0.99.62" },
      slice: { clusterIds: [id(1)] },
      severity: "safe",
      approvalsRequired: 1,
      inSlice: 1,
      notRunning: 0,
      paths: [],
      targets: [],
      excluded: [{ clusterId: id(1), name: "k8s-prod", fromVersion: "0.99.58", reason, blocked: true, adopt }],
      waves: [],
      notes: [],
    });
    expect(plan.excluded[0]!.adopt).toEqual(adopt);
  });

  test("a stored target: adopt and valuesKnown pass through, and default for older payloads", () => {
    const target = { id: id(4), clusterId: id(1), name: "k8s-prod", environment: "prod", region: null, driver: "flux", wave: 1, fromVersion: "0.99.58", release: { name: "billing-api", namespace: "billing-api" }, status: "held", deliveryRef: "hold:ownership", prUrl: null, note: reason, files: [], valuesChanges: [], valuesChangesTotal: 0, overrideWarnings: [] };
    const detail = (t: Record<string, unknown>) =>
      RolloutDetail.parse({
        id: id(5),
        ref: "R-0005",
        chart: { id: id(2), name: "billing-api" },
        toVersion: { id: id(3), version: "0.99.62" },
        slice: "1 picked cluster",
        status: "approved",
        severity: "safe",
        approvalsRequired: 1,
        acknowledged: null,
        currentWave: 0,
        createdBy: { id: "u", name: "Owner" },
        createdAt: "2026-12-04T12:00:00.000Z",
        paths: [],
        excluded: [],
        notRunning: 0,
        waves: [],
        notes: [],
        rollbackPlan: [],
        targets: [t],
        approvals: [],
        events: [],
      }).targets[0]!;
    expect(detail({ ...target, adopt, valuesKnown: false })).toMatchObject({ adopt, valuesKnown: false });
    expect(detail(target)).toMatchObject({ adopt: null, valuesKnown: true });
  });

  test("a release's currency passes through on the cluster page", () => {
    const release = ClusterDetail.shape.releases.element;
    const r = release.parse({
      namespace: "billing-api",
      name: "billing-api",
      chart: "billing-api",
      version: "0.99.58",
      artifact: null,
      appVersion: "v0.99.58",
      status: "deployed",
      managedBy: "flux",
      health: { state: "healthy", reasons: [], workloads: null },
      catalog: { chartId: id(2), chartVersionId: id(6), latestVersion: "0.99.62", latestVersionId: id(3), behind: false, currency: { state: "app-current", images: "v0.99.62", basis: "files", changedFiles: [] } },
      deliveredBy: { kind: "gitops" },
      security: null,
    });
    expect(r.catalog!.currency).toEqual({ state: "app-current", images: "v0.99.62", basis: "files", changedFiles: [] });
    expect(release.parse({ ...r, catalog: { ...r.catalog!, currency: undefined } }).catalog!.currency).toBeNull();
  });
});
