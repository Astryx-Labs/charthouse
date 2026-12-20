/** MOCK_API=1: the topology map from the fixture clusters, and a promotions board and promote check around them. */
import type { PromotionBoard, PromotionCheck, Topology } from "@charthouse/contracts";
import { agentState, highlightClusters, labelKeys } from "@charthouse/core/topology";

import * as f from "./fixtures";

export function mockTopology(input: { highlight?: string } = {}): Topology {
  const now = Date.now();
  const query = input.highlight?.trim() ?? "";
  const matches = highlightClusters(
    query,
    f.clusters.map((c) => ({ id: c.id, charts: c.releaseCount ? f.charts.slice(0, 2).map((x) => x.name) : [], crds: [] })),
  );
  return {
    generatedAt: new Date(now).toISOString(),
    stages: [],
    unstaged: [...new Set(f.clusters.map((c) => c.environment).filter((e): e is string => !!e))].map((name) => ({ name, clusters: f.clusters.filter((c) => c.environment === name).length })),
    clusters: f.clusters.map((c) => ({
      id: c.id,
      name: c.name,
      environment: c.environment,
      region: c.region,
      labels: c.labels,
      driver: c.driver,
      kubeVersion: c.kubeVersion,
      agentVersion: c.agentVersion,
      lastSeenAt: c.lastSeenAt,
      agent: agentState(c.lastSeenAt, now),
      health: c.releaseCount ? "healthy" : "unknown",
      releaseCount: c.releaseCount,
      crdCount: c.drift.in_sync + c.drift.behind + c.drift.ahead + c.drift.modified + c.drift.untracked,
      gitops: null,
    })),
    labelKeys: labelKeys(f.clusters),
    shared: { repos: [], reposInUse: 0, charts: [], crdGroups: [] },
    highlight: query ? { query, matches: [...matches].map(([clusterId, items]) => ({ clusterId, items })) } : null,
  };
}

/** dev → staging → prod, one fixture cluster each; cert-manager ready for prod, external-secrets held. */
export function mockPromotionBoard(): PromotionBoard {
  const now = Date.now();
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const cm = f.chartDetails["cert-manager"]!;
  const es = f.chartDetails["external-secrets"]!;
  const v = (version: string, id: string | null, healthy: number, clusters: number, hours: number | null, failing = 0) => ({ version, chartVersionId: id, clusters, healthy, failing, runningSince: hours === null ? null : ago(hours) });
  const stage = (name: string, rank: number, approvals: number, bakeMinutes: number, evidenceFrom: string | null, required: boolean, minHours: number) => ({
    name,
    clusters: f.clusters.filter((c) => c.environment === name).length,
    approvalsRequired: approvals,
    bakeMinutes,
    promotion: required ? { from: null, minClusters: 1, minHours, noFailures: true } : null,
    evidenceFrom,
    evidenceRequired: required,
    frozen: null,
    rank,
  });
  const stages = [stage("dev", 10, 0, 10, null, false, 0), stage("staging", 20, 1, 30, "dev", true, 1), stage("prod", 30, 2, 60, "staging", true, 24)].map(({ rank: _rank, ...s }) => s);
  const rows: PromotionBoard["rows"] = [
    {
      chartId: cm.id,
      chart: cm.name,
      newest: { chartVersionId: cm.versions[0]!.id, version: cm.versions[0]!.version },
      cells: [
        { environment: "dev", versions: [v(cm.versions[0]!.version, cm.versions[0]!.id, 1, 1, 70)] },
        { environment: "staging", versions: [v(cm.versions[0]!.version, cm.versions[0]!.id, 1, 1, 30)] },
        { environment: "prod", versions: [v(cm.versions[1]!.version, cm.versions[1]!.id, 1, 1, 900)] },
      ],
      outsidePipeline: 0,
      steps: [
        { from: "dev", to: "staging", required: true, candidate: null, verdict: null, reasons: [], evidence: null },
        { from: "staging", to: "prod", required: true, candidate: { version: cm.versions[0]!.version, chartVersionId: cm.versions[0]!.id }, verdict: "ready", reasons: [], evidence: { qualified: 1, needed: 1, readyAt: null } },
      ],
      status: "ready",
      behind: true,
    },
    {
      chartId: es.id,
      chart: es.name,
      newest: { chartVersionId: es.versions[0]!.id, version: es.versions[0]!.version },
      cells: [
        { environment: "dev", versions: [v(es.versions[0]!.version, es.versions[0]!.id, 1, 1, 3)] },
        { environment: "staging", versions: [v(es.versions[1]!.version, es.versions[1]!.id, 1, 1, 400)] },
        { environment: "prod", versions: [] },
      ],
      outsidePipeline: 0,
      steps: [
        { from: "dev", to: "staging", required: true, candidate: { version: es.versions[0]!.version, chartVersionId: es.versions[0]!.id }, verdict: "ready", reasons: [], evidence: { qualified: 1, needed: 1, readyAt: null } },
        { from: "staging", to: "prod", required: true, candidate: null, verdict: null, reasons: [], evidence: null },
      ],
      status: "ready",
      behind: true,
    },
  ];
  return { generatedAt: new Date(now).toISOString(), stages, stagesWithClusters: stages.filter((s) => s.clusters > 0).length, autoPromotion: false, rows, counts: { all: 2, ready: 2, held: 0, behind: 2 } };
}

/** The promote check for a fixture chart version: evidence met, nothing frozen, no scan policy. */
export function mockPromotionCheck(input: { chartId: string; chartVersionId: string; environment: string }): PromotionCheck | null {
  const detail = Object.values(f.chartDetails).find((d) => d.id === input.chartId);
  const version = detail?.versions.find((v) => v.id === input.chartVersionId);
  if (!detail || !version) return null;
  const targets = f.clusters.filter((c) => c.environment === input.environment);
  const from = detail.versions.find((v) => v.id !== version.id && v.status === "published");
  return {
    chart: { id: detail.id, name: detail.name },
    version: { id: version.id, version: version.version },
    environment: input.environment,
    stage: { approvalsRequired: input.environment === "prod" ? 2 : 1, bakeMinutes: 60, allowedDrivers: null, promotion: { from: null, minClusters: 1, minHours: 24, noFailures: true } },
    source: { from: "staging", required: true, clusters: 1, onVersion: 1, healthy: 1, failing: 0, runningSince: new Date(Date.now() - 30 * 3_600_000).toISOString() },
    evidence: { environment: input.environment, from: "staging", allowed: true, reasons: [], policy: { minClusters: 1, minHours: 24, noFailures: true }, needed: 1, qualified: 1, readyAt: null, clusters: [] },
    freezes: { active: [], upcoming: [] },
    scan: { decision: "pass", summary: "no scan policy", blocking: [], moreBlocking: 0, warnings: [] },
    fleetPolicy: { blocked: [], warnings: [] },
    heldTargets: [],
    approvals: input.environment === "prod" ? 2 : 1,
    crds: { worst: "warning", moving: targets.length, changed: [{ name: "certificates.cert-manager.io", kind: "Certificate", status: "changed", severity: "warning", summary: "new optional field" }], cantRollBack: [] },
    compareAgainst: from ? { chartVersionId: from.id, version: from.version } : null,
    targets: targets.map((c) => ({ clusterId: c.id, name: c.name, driver: c.driver, repo: c.driver === "flux" || c.driver === "argocd" ? "infrastructure" : null, runs: from?.version ?? null, moves: true })),
  };
}
