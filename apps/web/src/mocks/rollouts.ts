/**
 * Rollouts for MOCK_API=1: R-0001 running (PR states on its GitOps targets), R-0003 a done podinfo upgrade
 * on prod-use1-a that can be rolled back, R-0004 the planned rollback of it, R-0005 a keep-current upgrade of
 * podinfo that source sync triggered and keep-current auto-approved, and the rollback plan. Direct-driver safety:
 * R-0006 running with homelab (helm) held in wave 1 (Skip held clusters), R-0007 a planned helm plan in
 * single-operator mode (banner, password + cluster name to self-approve), R-0008 done with a skipped cluster.
 */
import type { RolloutDetail, RolloutPlan } from "@charthouse/contracts";

import * as f from "./fixtures";
import { planSignaturesMock } from "./signatures";

const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
type Target = RolloutDetail["targets"][number];
type Cluster = (typeof f.clusters)[number];

const target = (n: number, c: Cluster, over: Partial<Target> & Pick<Target, "wave" | "status" | "fromVersion" | "release">): Target => ({
  id: uid(0xb00 + n),
  clusterId: c.id,
  name: c.name,
  environment: c.environment,
  region: c.region,
  driver: c.driver,
  deliveryRef: null,
  prUrl: null,
  pr: null,
  note: null,
  files: [],
  adopt: null,
  valuesKnown: true,
  valuesChanges: [],
  valuesChangesTotal: 0,
  overrideWarnings: [],
  ...over,
});

const VARA = { id: uid(0x207), name: "billing-api" };
const VARA_TO = { id: uid(0x331), version: "0.99.61" };
/** billing-api on prod-use1-a: applied by the repo's own Kustomization (cluster-detail mock), not by Charthouse. */
export const varaHold = () => {
  const prod = f.clusters[0]!;
  return {
    reason: `billing-api on ${prod.name} is delivered by flux-system/infra-apps in your GitOps repo, not by Charthouse. Adopt it first (keeps name, namespace, chart and values), then upgrade.`,
    adopt: { clusterId: prod.id, namespace: "billing-api", name: "billing-api", managedBy: "flux" as const },
  };
};

/** The planner's preview for billing-api → 0.99.61 on prod-use1-a: held, nothing to save. */
export function varaPlanMock(clusterIds: string[] | undefined): RolloutPlan {
  const prod = f.clusters[0]!;
  const held = !clusterIds?.length || clusterIds.includes(prod.id);
  return {
    kind: "upgrade",
    chart: VARA,
    toVersion: VARA_TO,
    removal: null,
    slice: { clusterIds: clusterIds ?? [] },
    install: null,
    severity: "safe",
    approvalsRequired: 1,
    inSlice: 1,
    notRunning: 0,
    paths: [],
    targets: [],
    excluded: held ? [{ clusterId: prod.id, name: prod.name, fromVersion: "0.99.58", blocked: true, ...varaHold() }] : [],
    waves: [],
    notes: [],
    blockedBy: [],
    rollback: null,
    signatures: null,
  };
}

const base = {
  removal: null,
  severity: "safe" as const,
  approvalsRequired: 1,
  acknowledged: null,
  paths: [],
  excluded: [],
  notRunning: 0,
  install: null,
  notes: [],
  rollbackPlan: [],
  renderedChecks: null,
  soloApproval: { allowed: false, reason: null, confirm: null },
  soloApproved: false,
  singleOperator: false,
  directApprovalFloor: false,
  skipped: [],
  outcome: null,
  rollback: null,
  rollbackOffer: null,
  keepCurrent: null,
  viewerAccess: null,
  signatures: null,
};

const PODINFO = { id: uid(0x101), name: "podinfo" };
const podinfoRelease = { name: "podinfo", namespace: "charthouse-test" };
const IRREVERSIBLE = [
  "canaries.flagger.app: added by 6.17.0; it stays installed with its custom resources (Helm never removes CRDs)",
  "Values 6.16.0 doesn't have stop applying: probes.startup.enabled",
];

export function rolloutDetailMock(ref: string): RolloutDetail | null {
  const [prod, staging, homelab] = f.clusters as [Cluster, Cluster, Cluster];
  if (ref === "R-0001") {
    return {
      ...base,
      id: uid(0xa01),
      ref,
      kind: "upgrade",
      chart: { id: uid(0x201), name: "cert-manager" },
      toVersion: { id: uid(0x301), version: "v1.21.3" },
      slice: "prod",
      status: "running",
      currentWave: 1,
      createdBy: { id: "someone-else", name: "Dana Ops" },
      createdAt: "2026-12-01T10:00:00.000Z",
      signatures: planSignaturesMock,
      waves: [
        { n: 1, name: "canary", clusterIds: [homelab.id, staging.id], gate: "healthy for 30 min" },
        { n: 2, name: "prod", clusterIds: [prod.id], gate: "approval" },
      ],
      targets: [
        target(1, homelab, { wave: 1, status: "healthy", fromVersion: "v1.19.2", release: { name: "cert-manager", namespace: "cert-manager" } }),
        target(2, staging, {
          wave: 1,
          status: "held",
          fromVersion: "v1.19.2",
          release: { name: "cert-manager", namespace: "cert-manager" },
          prUrl: "https://github.com/acme/infrastructure/pull/51",
          pr: { state: "closed", mergeCommit: null, checks: null, checkedAt: "2026-12-01T12:30:00.000Z" },
          note: "Pull request closed without merging (https://github.com/acme/infrastructure/pull/51): nothing was deployed. Re-open it, or re-deliver the wave to propose it again (resume the rollout first if it's paused), or abort the rollout.",
        }),
        target(3, prod, { wave: 2, status: "pending", fromVersion: "v1.19.2", release: { name: "cert-manager", namespace: "cert-manager" } }),
      ],
      approvals: [{ userId: "mock-user", name: "Mock User", at: "2026-12-01T11:00:00.000Z" }],
      events: [
        { actor: "charthouse", message: "Pull request closed without merging (https://github.com/acme/infrastructure/pull/51): staging-use1 held, nothing deployed. Next: re-open it, re-deliver the wave, or abort R-0001.", tone: "breaking", at: "2026-12-01T12:30:00.000Z" },
        { actor: "Mock User", message: "Wave 1 delivered", tone: "info", at: "2026-12-01T12:00:00.000Z" },
        { actor: "Mock User", message: "Approved", tone: "safe", at: "2026-12-01T11:00:00.000Z" },
      ],
    };
  }
  if (ref === "R-0005") {
    return {
      ...base,
      id: uid(0xa05),
      ref,
      kind: "upgrade",
      chart: PODINFO,
      toVersion: { id: uid(0x7202), version: "6.17.1" },
      slice: "env=prod · 1 picked clusters",
      status: "running",
      approvalsRequired: 2,
      currentWave: 1,
      createdBy: { id: "system:keep-current", name: "keep-current" },
      createdAt: "2026-12-05T09:00:00.000Z",
      waves: [{ n: 1, name: "prod", clusterIds: [prod.id], gate: "healthy for 60 min" }],
      targets: [
        target(5, prod, {
          wave: 1,
          status: "delivered",
          fromVersion: "6.17.0",
          release: podinfoRelease,
          deliveryRef: "infrastructure:charthouse/r-0005/wave-1",
          prUrl: "https://github.com/acme/infrastructure/pull/63",
          pr: { state: "open", mergeCommit: null, checks: "pending", checkedAt: "2026-12-05T09:02:00.000Z" },
          note: "Proposed in a pull request; merging it deploys",
        }),
      ],
      approvals: [],
      keepCurrent: {
        trigger: "source-sync",
        triggerText: "source sync imported podinfo 6.17.1 from oci://ghcr.io/stefanprodan/charts",
        environment: "prod",
        mode: "auto",
        follow: "minor",
        decision: "auto",
        reasons: ["non-breaking, no CRD changes, scan policy passing"],
        skipped: [],
        images: [{ clusterId: prod.id, cluster: prod.name, updates: [], pinned: [], automation: null }],
        autoMerge: false,
      },
      events: [
        { actor: "Ada Owner", message: "Wave 1 delivered: PR https://github.com/acme/infrastructure/pull/63 (1)", tone: "info", at: "2026-12-05T09:01:00.000Z" },
        { actor: "keep-current (system)", message: "Auto-advance on: starts once approved, delivers each wave after its gate and bake time, and stops at the first refusal (freeze, policy) or failure", tone: "info", at: "2026-12-05T09:00:03.000Z" },
        { actor: "keep-current (system)", message: "Auto-approved by keep-current, a system actor (not a person): non-breaking, no CRD changes, scan policy passing; prod's policy is Auto-start", tone: "safe", at: "2026-12-05T09:00:02.000Z" },
        { actor: "keep-current (system)", message: "Keep-current planned R-0005 for 1 cluster in prod (follow: patch and minor, mode: Auto-start)", tone: "info", at: "2026-12-05T09:00:01.000Z" },
        { actor: "keep-current (system)", message: "Started by keep-current: source sync imported podinfo 6.17.1 from oci://ghcr.io/stefanprodan/charts", tone: "info", at: "2026-12-05T09:00:00.000Z" },
      ],
    };
  }
  if (ref === "R-0003") {
    return {
      ...base,
      id: uid(0xa03),
      ref,
      kind: "upgrade",
      chart: PODINFO,
      toVersion: { id: uid(0x311), version: "6.17.0" },
      slice: "1 picked cluster",
      status: "done",
      currentWave: 1,
      createdBy: { id: "mock-user", name: "Mock User" },
      createdAt: "2026-12-02T09:00:00.000Z",
      waves: [{ n: 1, name: "prod", clusterIds: [prod.id], gate: "healthy" }],
      rollbackPlan: [{ wave: 1, name: "prod", clusters: [prod.name], class: "crds-stay", reasons: ["canaries.flagger.app is new and stays installed"], action: "Reversible, CRDs stay.", lastKnownGood: [{ cluster: prod.name, version: "6.16.0" }] }],
      rollbackOffer: { available: true, toVersion: "6.16.0", reason: "Plan a rollback of 1 cluster to 6.16.0, the version before R-0003" },
      targets: [
        target(4, prod, {
          wave: 1,
          status: "healthy",
          fromVersion: "6.16.0",
          release: podinfoRelease,
          deliveryRef: "infrastructure:charthouse/r-0003/wave-1",
          prUrl: "https://github.com/acme/infrastructure/pull/48",
          pr: { state: "merged", mergeCommit: "9f2c1e7a4b", checks: null, checkedAt: "2026-12-02T09:20:00.000Z" },
          note: "Proposed in a pull request; merging it deploys",
        }),
      ],
      approvals: [{ userId: "someone-else", name: "Dana Ops", at: "2026-12-02T09:05:00.000Z" }],
      events: [
        { actor: "charthouse", message: "Rollout done: every cluster healthy", tone: "safe", at: "2026-12-02T09:30:00.000Z" },
        { actor: "charthouse", message: "Pull request merged: https://github.com/acme/infrastructure/pull/48 (merge commit 9f2c1e7). prod-use1-a: deploying; health comes from the agents.", tone: "safe", at: "2026-12-02T09:20:00.000Z" },
        { actor: "Mock User", message: "Wave 1 delivered: PR https://github.com/acme/infrastructure/pull/48 (1)", tone: "info", at: "2026-12-02T09:10:00.000Z" },
      ],
    };
  }
  if (ref === "R-0005") {
    // Planned before the planner held repo-delivered releases: shown held on read, never delivered.
    const hold = varaHold();
    return {
      ...base,
      id: uid(0xa05),
      ref,
      kind: "upgrade",
      chart: VARA,
      toVersion: VARA_TO,
      slice: "1 picked cluster",
      status: "approved",
      currentWave: 0,
      createdBy: { id: "mock-user", name: "Mock User" },
      createdAt: "2026-12-04T12:00:00.000Z",
      waves: [{ n: 1, name: "prod", clusterIds: [prod.id], gate: "healthy" }],
      paths: [{ from: "0.99.58", clusters: 1, inCatalog: true, severity: "safe", crds: [], removedCrds: [], irreversible: null }],
      targets: [target(6, prod, { wave: 1, status: "held", deliveryRef: "hold:ownership", note: hold.reason, adopt: hold.adopt, valuesKnown: false, fromVersion: "0.99.58", release: { name: "billing-api", namespace: "billing-api" } })],
      approvals: [{ userId: "mock-user", name: "Mock User", at: "2026-12-04T12:05:00.000Z" }],
      events: [{ actor: "Mock User", message: "Planned billing-api → 0.99.61 for 1 cluster in 1 wave (1 picked cluster)", tone: "info", at: "2026-12-04T12:00:00.000Z" }],
    };
  }
  const certManager = { id: uid(0x201), name: "cert-manager" };
  const certTo = { id: uid(0x301), version: "v1.21.3" };
  const certRelease = { name: "cert-manager", namespace: "cert-manager" };
  const directNote = "Direct delivery needs at least one approval: helm and managed clusters have no Git review behind them, so Charthouse's approval is their only gate, whatever the environment asks for.";
  const offNote = "Direct apply is off for homelab. An owner or admin can turn it on from the cluster page (Direct delivery), then re-deliver this wave.";
  if (ref === "R-0006") {
    return {
      ...base,
      id: uid(0xa06),
      ref,
      kind: "upgrade",
      chart: certManager,
      toVersion: certTo,
      slice: "dev, staging",
      status: "running",
      currentWave: 1,
      createdBy: { id: "someone-else", name: "Dana Ops" },
      createdAt: "2026-12-05T08:00:00.000Z",
      directApprovalFloor: true,
      notes: [directNote],
      waves: [
        { n: 1, name: "dev", clusterIds: [homelab.id], gate: "every cluster healthy, then promote" },
        { n: 2, name: "staging", clusterIds: [staging.id], gate: "every cluster healthy: rollout done" },
      ],
      targets: [
        target(7, homelab, { wave: 1, status: "held", fromVersion: "v1.19.2", release: certRelease, note: offNote }),
        target(8, staging, { wave: 2, status: "pending", fromVersion: "v1.19.2", release: certRelease }),
      ],
      approvals: [{ userId: "mock-user", name: "Mock User", at: "2026-12-05T08:05:00.000Z" }],
      events: [
        { actor: "Mock User", message: "Wave 1 delivered: 1 held: direct apply not ready", tone: "info", at: "2026-12-05T08:10:00.000Z" },
        { actor: "Mock User", message: "Approved (1 of 1)", tone: "safe", at: "2026-12-05T08:05:00.000Z" },
      ],
    };
  }
  if (ref === "R-0007") {
    return {
      ...base,
      id: uid(0xa07),
      ref,
      kind: "upgrade",
      chart: certManager,
      toVersion: certTo,
      slice: "dev",
      status: "planned",
      currentWave: 0,
      createdBy: { id: f.members[0]!.user.id, name: f.members[0]!.user.name }, // the mock viewer: their own plan
      createdAt: "2026-12-05T09:00:00.000Z",
      singleOperator: true,
      directApprovalFloor: true,
      soloApproval: { allowed: true, reason: null, confirm: { phrase: homelab.name, password: true } },
      notes: [directNote],
      waves: [{ n: 1, name: `Canary: ${homelab.name}`, clusterIds: [homelab.id], gate: "every cluster healthy: rollout done" }],
      paths: [{ from: "v1.19.2", clusters: 1, inCatalog: true, severity: "safe", crds: [], removedCrds: [], irreversible: null }],
      targets: [target(9, homelab, { wave: 1, status: "pending", fromVersion: "v1.19.2", release: certRelease })],
      approvals: [],
      events: [{ actor: "Mock User", message: "Planned cert-manager → v1.21.3 for 1 cluster in 1 wave (dev)", tone: "info", at: "2026-12-05T09:00:00.000Z" }],
    };
  }
  if (ref === "R-0008") {
    return {
      ...base,
      id: uid(0xa08),
      ref,
      kind: "upgrade",
      chart: certManager,
      toVersion: certTo,
      slice: "dev, staging",
      status: "done",
      currentWave: 2,
      createdBy: { id: "someone-else", name: "Dana Ops" },
      createdAt: "2026-12-04T08:00:00.000Z",
      directApprovalFloor: true,
      notes: [directNote],
      outcome: "done_with_skipped",
      skipped: [{ wave: 1, clusters: [homelab.name], by: "Mock User", at: "2026-12-04T08:20:00.000Z" }],
      waves: [
        { n: 1, name: "dev", clusterIds: [homelab.id], gate: "every cluster healthy, then promote" },
        { n: 2, name: "staging", clusterIds: [staging.id], gate: "every cluster healthy: rollout done" },
      ],
      targets: [
        target(10, homelab, { wave: 1, status: "skipped", fromVersion: "v1.19.2", release: certRelease, note: `Skipped by Mock User: never delivered. It was held: ${offNote}` }),
        target(11, staging, { wave: 2, status: "healthy", fromVersion: "v1.19.2", release: certRelease }),
      ],
      approvals: [{ userId: "mock-user", name: "Mock User", at: "2026-12-04T08:05:00.000Z" }],
      events: [
        { actor: "charthouse", message: "Rollout done with skipped clusters: 1 cluster skipped (never delivered)", tone: "breaking", at: "2026-12-04T09:00:00.000Z" },
        { actor: "Mock User", message: 'Skipped 1 held cluster in wave 1: homelab. They stay on what they run now; the rollout ends "done with skipped clusters"', tone: "breaking", at: "2026-12-04T08:20:00.000Z" },
      ],
    };
  }
  if (ref === "R-0004") {
    return {
      ...base,
      id: uid(0xa04),
      ref,
      kind: "rollback",
      chart: PODINFO,
      toVersion: { id: uid(0x310), version: "6.16.0" },
      slice: "1 picked cluster",
      status: "planned",
      severity: "warning",
      currentWave: 0,
      createdBy: { id: "mock-user", name: "Mock User" },
      createdAt: "2026-12-04T09:00:00.000Z",
      waves: [{ n: 1, name: "prod", clusterIds: [prod.id], gate: "healthy" }],
      notes: [
        "Rolls podinfo back from 6.17.0 to 6.16.0. CRDs stay as 6.17.0 left them on every driver: Helm never reverts or deletes CRDs, and Charthouse never downgrades them.",
        "Data the application itself migrated (database schemas, stored formats) isn't reverted by any driver: check the release notes of the versions in between.",
      ],
      rollbackPlan: [{ wave: 1, name: "prod", clusters: [prod.name], class: "irreversible", reasons: ["prod-use1-a: rolled back from 6.17.0"], action: "Not revertable: this rollout is itself a rollback. To go forward again, plan an upgrade (it goes through approval like any rollout).", lastKnownGood: [{ cluster: prod.name, version: null }] }],
      rollback: {
        rollsBack: "R-0003",
        fromVersion: "6.17.0",
        toVersion: "6.16.0",
        irreversible: IRREVERSIBLE,
        actions: [{ name: prod.name, driver: "flux", action: "Pull request restores the files Charthouse delivered when prod-use1-a last ran 6.16.0 healthy; its CRDs keep pointing at 6.17.0's. Merging it deploys the rollback." }],
      },
      targets: [target(5, prod, { wave: 1, status: "pending", fromVersion: "6.17.0", release: podinfoRelease })],
      approvals: [],
      events: [{ actor: "Mock User", message: "Planned rollback of podinfo 6.17.0 → 6.16.0 for 1 cluster in 1 wave (rolls back R-0003). Can't undo: 2 items (CRDs stay, see the plan).", tone: "breaking", at: "2026-12-04T09:00:00.000Z" }],
    };
  }
  return null;
}

/** The rollback plan of R-0003 (the only rollback-able mock rollout). */
export function rollbackPlanMock(ref: string): RolloutPlan | null {
  if (ref !== "R-0003") return null;
  const prod = f.clusters[0]!;
  return {
    kind: "rollback",
    chart: PODINFO,
    toVersion: { id: uid(0x310), version: "6.16.0" },
    removal: null,
    slice: { clusterIds: [prod.id], waves: "environments" },
    install: null,
    severity: "warning",
    approvalsRequired: 1,
    inSlice: 1,
    notRunning: 0,
    paths: [],
    targets: [
      {
        clusterId: prod.id,
        name: prod.name,
        environment: prod.environment,
        region: prod.region,
        driver: prod.driver,
        fromVersion: "6.17.0",
        release: podinfoRelease,
        wave: 1,
        valuesChanges: [{ path: "probes.startup.enabled", kind: "removed", before: true, after: undefined }],
        valuesChangesTotal: 1,
        overrideWarnings: [],
      },
    ],
    excluded: [],
    waves: [{ n: 1, name: "prod", clusterIds: [prod.id], gate: "healthy" }],
    notes: [
      "Rolls podinfo back from 6.17.0 to 6.16.0. CRDs stay as 6.17.0 left them on every driver: Helm never reverts or deletes CRDs, and Charthouse never downgrades them.",
      "Data the application itself migrated (database schemas, stored formats) isn't reverted by any driver: check the release notes of the versions in between.",
    ],
    rollback: {
      rollsBack: "R-0003",
      fromVersion: "6.17.0",
      toVersion: "6.16.0",
      irreversible: IRREVERSIBLE,
      actions: [{ name: prod.name, driver: "flux", action: "Pull request restores the files Charthouse delivered when prod-use1-a last ran 6.16.0 healthy; its CRDs keep pointing at 6.17.0's. Merging it deploys the rollback." }],
    },
    blockedBy: [],
    signatures: null,
  };
}
