/** MOCK_API=1: a plausible Overview (fleet posture) built around the fixtures. */
import type { PostureOverview } from "@charthouse/contracts";

import * as f from "./fixtures";

export function mockOverview(input: { environment?: string; days?: number } = {}): PostureOverview {
  const today = new Date();
  const days = input.days ?? 30;
  // Older days fall off as the window grows; two days without a snapshot show as a gap.
  const points = Array.from({ length: days }, (_, i) => {
    const n = 30 - days + i;
    const gap = i === days - 9 || i === days - 8;
    return {
      day: new Date(today.getTime() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
      critical: gap ? null : Math.max(1, Math.min(8, 4 - Math.floor(n / 10))),
      high: gap ? null : Math.max(4, 14 - Math.floor(n / 5)),
      medium: gap ? null : Math.max(8, 22 - Math.floor(n / 4)),
    };
  });
  const ok = (label: string) => ({ status: "ok" as const, label, flags: [] });
  return {
    generatedAt: today.toISOString(),
    environment: input.environment ?? null,
    environments: ["prod", "staging", "dev"],
    days,
    clusters: f.clusters.length,
    charts: 4,
    posture: { overall: 72, label: "Fair", security: 61, drift: 78, currency: 69, configuration: 74, delivery: 93, drag: "security" },
    categories: {
      vulnerabilities: { total: 47, bySeverity: { critical: 3, high: 14, medium: 21, low: 9 }, exploited: 1, criticalWithFix: 2, unsignedImages: 3 },
      drift: { clusters: 4, modifiedClusters: 2, crdsBehind: 41, crdsModified: 1, releases: 4, releasesBreaking: 1 },
      currency: { releases: 24, onLatest: 17, behind: 7, endOfLife: 1, violations: 2 },
      misconfig: { total: 12, bySeverity: { critical: 0, high: 2, medium: 7, low: 3 }, privileged: 1 },
      delivery: { inFlight: 1, awaiting: 1, autoPaused: 0, failing: 0, successRate: 0.94, medianHoursToDone: 2.4 },
      coverage: { share: 6 / 7, agentsReporting: 10, agentsSilent: 1, versionsScanned: 6, runningVersions: 7, releasesNotInCatalog: 2 },
    },
    chartsByRisk: [
      { chartId: "c-traefik", name: "traefik", latest: "43.0.1", running: ["42.0.0", "43.0.0"], risk: { score: 82, severity: "critical" }, cves: { kev: 1, critical: 0, high: 7, scanned: true }, misconfig: { high: 1, privileged: 0 }, drift: { behind: 3, modified: 0 }, currency: { releases: 8, onLatest: 0, endOfLife: 0 }, environments: [{ name: "prod", clusters: 4 }, { name: "staging", clusters: 2 }, { name: "dev", clusters: 2 }], action: { label: "Plan 43.0.1", href: "/rollouts/new" } },
      { chartId: "c-cm", name: "cert-manager", latest: "v1.21.3", running: ["v1.16.0", "v1.21.3"], risk: { score: 48, severity: "high" }, cves: { kev: 0, critical: 2, high: 19, scanned: true }, misconfig: { high: 0, privileged: 0 }, drift: { behind: 2, modified: 0 }, currency: { releases: 10, onLatest: 6, endOfLife: 0 }, environments: [{ name: "prod", clusters: 6 }, { name: "staging", clusters: 2 }, { name: "dev", clusters: 2 }], action: { label: "Plan v1.21.3", href: "/rollouts/new" } },
      { chartId: "c-argo", name: "argo-cd", latest: "10.20.4", running: ["10.20.4"], risk: { score: 18, severity: "low" }, cves: { kev: 0, critical: 0, high: 4, scanned: true }, misconfig: { high: 2, privileged: 1 }, drift: { behind: 0, modified: 0 }, currency: { releases: 3, onLatest: 3, endOfLife: 0 }, environments: [{ name: "prod", clusters: 2 }, { name: "dev", clusters: 1 }], action: null },
    ],
    combinations: [
      {
        clusterId: f.clusters[0]!.id,
        cluster: f.clusters[0]!.name,
        environment: "prod",
        driver: f.clusters[0]!.driver,
        severity: "critical",
        kinds: ["vulnerability", "crd_drift"],
        conditions: ["production"],
        issueKeys: f.issues.slice(0, 2).map((i) => i.key),
        issues: f.issues.slice(0, 2).map((i) => ({ key: i.key, kind: i.kind, title: i.title, severity: i.severity })),
      },
    ],
    matrix: {
      environments: ["prod", "staging", "dev"],
      rows: [
        { chartId: "c-traefik", name: "traefik", cells: { prod: { status: "bad", label: "42.0.0", flags: ["KEV", "behind"] }, staging: ok("43.0.0"), dev: ok("43.0.0") } },
        { chartId: "c-cm", name: "cert-manager", cells: { prod: { status: "warn", label: "v1.16.0", flags: ["drift", "behind"] }, staging: { status: "warn", label: "2 versions", flags: ["behind"] }, dev: ok("v1.21.3") } },
        { chartId: "c-argo", name: "argo-cd", cells: { prod: ok("10.20.4"), staging: { status: "none", label: "—", flags: [] }, dev: ok("10.20.4") } },
      ],
    },
    trend: { points, change: -0.22 },
    needsYou: f.issues.map((i) => ({ key: i.key, severity: i.severity, title: i.title, firstSeenAt: i.firstSeenAt, href: `/issues?panel=${encodeURIComponent(`issue:${i.key}`)}`, action: i.action })),
    activeIssues: f.issues.length,
    delivery: { inFlight: 1, awaiting: 1, successRate: 0.94, byDriver: { flux: 6, argocd: 3, helm: 1, managed: 1 }, upgradesWaiting: 4, breakingUpgrades: 1 },
  };
}
