/**
 * Keep current for MOCK_API=1: the sample fleet's prod cluster (prod-use1-a) as the cluster page mock reports
 * it: billing-api runs chart 0.99.58 with images Flux image automation moved to v0.99.61 (the newest chart's
 * defaults); storefront 7.21.1 is delivered by the infrastructure repo (not adopted); podinfo 6.17.0 is
 * Charthouse's own. Numbers here are fixtures, consistent with the cluster page mock.
 */
import type { KeepCurrentOverview, KeepCurrentRow, KeepReleaseState } from "@charthouse/contracts";

const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PROD = { id: uid(0x601), name: "prod-use1-a" };

const rows: KeepCurrentRow[] = [
  {
    chartId: uid(0x207),
    chart: "billing-api",
    environment: "prod",
    mode: "off",
    follow: "minor",
    saved: false,
    updatedBy: null,
    running: ["0.99.58"],
    runningImages: ["v0.99.61"],
    clusters: 1,
    delivered: 0,
    notDelivered: 1,
    target: null,
    behind: 0,
    imageAutomation: [{ cluster: PROD.name, kind: "flux", owner: null }],
    pending: null,
    note: "Not adopted yet: keep-current starts after adoption. Flux image automation also changes its tags: hand that over after adopting",
  },
  {
    chartId: uid(0x102),
    chart: "storefront",
    environment: "prod",
    mode: "off",
    follow: "patch",
    saved: false,
    updatedBy: null,
    running: ["7.21.1"],
    runningImages: [],
    clusters: 1,
    delivered: 0,
    notDelivered: 1,
    target: null,
    behind: 0,
    imageAutomation: [],
    pending: null,
    note: "Not adopted yet: keep-current starts after adoption",
  },
  {
    chartId: uid(0x101),
    chart: "podinfo",
    environment: "prod",
    mode: "propose",
    follow: "minor",
    saved: true,
    updatedBy: "Ada Owner",
    running: ["6.17.0"],
    runningImages: [],
    clusters: 1,
    delivered: 1,
    notDelivered: 0,
    target: null,
    behind: 0,
    imageAutomation: [],
    pending: null,
    note: null,
  },
];

export function mockKeepCurrent(): KeepCurrentOverview {
  return {
    rows,
    environments: [
      { name: "dev", approvalsRequired: 0, bakeMinutes: 10, autoMergeKeepCurrent: true, freeze: null, clusters: 1 },
      { name: "staging", approvalsRequired: 1, bakeMinutes: 30, autoMergeKeepCurrent: false, freeze: null, clusters: 1 },
      { name: "prod", approvalsRequired: 2, bakeMinutes: 60, autoMergeKeepCurrent: false, freeze: null, clusters: 1 },
    ],
    notDeployed: [{ chartId: uid(0x205), chart: "vara-web", latest: "1.4.0" }],
  };
}

export const mockKeepCurrentChart = (chartId: string): KeepCurrentRow[] => rows.filter((r) => r.chartId === chartId);

/** The release state view for prod-use1-a's releases; null for anything else. */
export function mockKeepState(input: { clusterId: string; namespace: string; name: string; managedBy: string }): KeepReleaseState | null {
  if (input.clusterId !== PROD.id) return null;
  const release = { clusterId: PROD.id, cluster: PROD.name, driver: "flux" as const, environment: "prod", namespace: input.namespace, name: input.name, managedBy: "flux" as const };
  if (input.name === "billing-api") {
    return {
      release: { ...release, chart: "billing-api", version: "0.99.58" },
      chart: { id: uid(0x207), name: "billing-api" },
      latest: { id: uid(0x7003), version: "0.99.61" },
      images: { version: "v0.99.61", images: ["ghcr.io/acme/billing-api:v0.99.61", "ghcr.io/acme/billing-api:v0.99.61-api"], differsFromChartDefaults: true, matchesLatestDefaults: true },
      deliveredBy: { kind: "gitops", rolloutRef: null, owner: "flux-system/infra-apps" },
      status: { kind: "templates-behind", text: "App current (v0.99.61 are 0.99.61's defaults), chart templates from 0.99.58" },
      automation: { kind: "flux", policies: ["flux-system/billing-api", "flux-system/billing-api-api"], images: null },
      imageOwner: "automation",
      handedOverPolicies: [],
      policy: { mode: "off", follow: "minor", saved: false },
      pending: [],
      steps: { adopt: "next", catchUp: "waiting", handOver: "next", keepCurrent: "next" },
      adoptRefusals: [],
      notes: ['Keeping image automation is fine too: Charthouse shows "images by Flux image automation" and keep-current moves only the chart.'],
    };
  }
  if (input.name === "storefront") {
    return {
      release: { ...release, chart: "storefront", version: "7.21.1" },
      chart: { id: uid(0x102), name: "storefront" },
      latest: { id: uid(0x7102), version: "7.22.0" },
      images: { version: "7.21.1", images: ["ghcr.io/acme/storefront:7.21.1"], differsFromChartDefaults: false, matchesLatestDefaults: false },
      deliveredBy: { kind: "gitops", rolloutRef: null, owner: "flux-system/infra-apps" },
      status: { kind: "behind", text: "Chart 7.21.1; 7.22.0 is the newest in the catalog" },
      automation: null,
      imageOwner: null,
      handedOverPolicies: [],
      policy: { mode: "off", follow: "patch", saved: false },
      pending: [],
      steps: { adopt: "next", catchUp: "waiting", handOver: "not-needed", keepCurrent: "next" },
      adoptRefusals: [],
      notes: [],
    };
  }
  if (input.name === "podinfo") {
    return {
      release: { ...release, namespace: "charthouse-test", chart: "podinfo", version: "6.17.0" },
      chart: { id: uid(0x101), name: "podinfo" },
      latest: { id: uid(0x7201), version: "6.17.0" },
      images: null,
      deliveredBy: { kind: "charthouse", rolloutRef: "R-0003", owner: "flux-system/podinfo" },
      status: { kind: "current", text: "Chart 6.17.0 is the newest in the catalog" },
      automation: null,
      imageOwner: null,
      handedOverPolicies: [],
      policy: { mode: "propose", follow: "minor", saved: true },
      pending: [],
      steps: { adopt: "done", catchUp: "done", handOver: "not-needed", keepCurrent: "done" },
      adoptRefusals: [],
      notes: [],
    };
  }
  return null;
}
