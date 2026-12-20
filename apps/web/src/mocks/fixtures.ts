/**
 * Mock data for UI work without the API or a database.
 *
 * Shapes the contract already has are typed from @charthouse/contracts, so a
 * contract change breaks these fixtures at typecheck. Shapes it does not have
 * yet (CRD revisions, releases, deploy plans, the Better Auth session) are
 * declared here as proposals: when one of those screens becomes real, move the
 * type into the contract first and delete it from this file.
 */
import type { AuditEvent, ChartDetail, ChartSummary, ClusterSummary, CrdDetail, CrdDiff, CrdRevision, CrdSummary, ImportResult, Issue, SourceSync } from "@charthouse/contracts";

/** Deterministic, valid v4-shaped UUIDs so fixtures pass `z.uuid()`. */
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const days = (n: number) => new Date(Date.UTC(2026, 11, 3) - n * 86_400_000).toISOString();

// ---------------------------------------------------------------------------
// Sources

const sources = {
  jetstack: { id: uid(0x101), name: "jetstack", kind: "helm_repo", url: "https://charts.jetstack.io" },
  promCommunity: { id: uid(0x102), name: "prometheus-community", kind: "helm_repo", url: "https://prometheus-community.github.io/helm-charts" },
  externalSecrets: { id: uid(0x103), name: "external-secrets", kind: "helm_repo", url: "https://charts.external-secrets.io" },
  ingressNginx: { id: uid(0x104), name: "ingress-nginx", kind: "helm_repo", url: "https://kubernetes.github.io/ingress-nginx" },
} as const;

// ---------------------------------------------------------------------------
// Charts

export const charts: ChartSummary[] = [
  {
    id: uid(0x201),
    name: "cert-manager",
    description: "A Helm chart for cert-manager",
    type: "application",
    source: { id: sources.jetstack.id, name: sources.jetstack.name, kind: "helm_repo" },
    latestVersion: "v1.19.2",
    latestAppVersion: "v1.19.2",
    versionCount: 3,
    crdCount: 6,
    hasDraft: false,
    archived: false,
    updatedAt: days(2),
  },
  {
    id: uid(0x202),
    name: "external-secrets",
    description: "External secret management for Kubernetes",
    type: "application",
    source: { id: sources.externalSecrets.id, name: sources.externalSecrets.name, kind: "helm_repo" },
    latestVersion: "1.1.0",
    latestAppVersion: "v1.1.0",
    versionCount: 4,
    crdCount: 4,
    hasDraft: false,
    archived: false,
    updatedAt: days(1),
  },
  {
    id: uid(0x203),
    name: "kube-prometheus-stack",
    description: "kube-prometheus-stack collects Kubernetes manifests, Grafana dashboards, and Prometheus rules",
    type: "application",
    source: { id: sources.promCommunity.id, name: sources.promCommunity.name, kind: "helm_repo" },
    latestVersion: "79.4.0",
    latestAppVersion: "v0.86.1",
    versionCount: 2,
    crdCount: 10,
    hasDraft: false,
    archived: false,
    updatedAt: days(6),
  },
  {
    id: uid(0x204),
    name: "ingress-nginx",
    description: "Ingress controller for Kubernetes using NGINX as a reverse proxy and load balancer",
    type: "application",
    source: { id: sources.ingressNginx.id, name: sources.ingressNginx.name, kind: "helm_repo" },
    latestVersion: "4.14.0",
    latestAppVersion: "1.14.0",
    versionCount: 2,
    crdCount: 0,
    hasDraft: false,
    archived: false,
    updatedAt: days(12),
  },
  {
    id: uid(0x205),
    name: "vara-web",
    description: "Example web app: Deployment, Service, HTTPRoute",
    type: "application",
    source: null,
    latestVersion: "0.4.0",
    latestAppVersion: "2026.12.1",
    versionCount: 5,
    crdCount: 0,
    hasDraft: false,
    archived: false,
    updatedAt: days(0),
  },
  {
    id: uid(0x206),
    name: "legacy-api",
    description: "Old API gateway chart, replaced by vara-web; never deployed",
    type: "application",
    source: null,
    latestVersion: "0.1.0",
    latestAppVersion: "1.0.0",
    versionCount: 1,
    crdCount: 0,
    hasDraft: false,
    archived: true,
    updatedAt: days(120),
  },
  {
    id: uid(0x207),
    name: "billing-api",
    description: "Billing app and API; Flux image automation bumps its image tags in the HelmRelease values",
    type: "application",
    source: null,
    latestVersion: "0.99.61",
    latestAppVersion: "v0.99.61",
    versionCount: 3,
    crdCount: 0,
    hasDraft: false,
    archived: false,
    updatedAt: days(0),
  },
];

const certManagerValues = `# Default values for cert-manager.
global:
  # Reference to one or more secrets to be used when pulling images
  imagePullSecrets: []
  priorityClassName: ""

# Install the cert-manager CRDs. Charthouse tracks them either way;
# with this off, apply them from the CRD plan before upgrading.
crds:
  enabled: true
  keep: true

replicaCount: 1

image:
  repository: quay.io/jetstack/cert-manager-controller
  # tag: defaults to the chart's appVersion
  pullPolicy: IfNotPresent

prometheus:
  enabled: true
  servicemonitor:
    enabled: false
`;

const externalSecretsValues = `replicaCount: 1

image:
  repository: ghcr.io/external-secrets/external-secrets
  pullPolicy: IfNotPresent

# -- If true, create CRDs for External Secret Operator.
installCRDs: true

crds:
  createClusterExternalSecret: true
  createClusterSecretStore: true
  createPushSecret: true

serviceMonitor:
  enabled: false
`;

export const chartDetails: Record<string, ChartDetail> = {
  "cert-manager": {
    ...charts[0]!,
    versions: [
      { id: uid(0x301), version: "v1.19.2", appVersion: "v1.19.2", status: "published", createdAt: days(2), crdChanges: null },
      { id: uid(0x302), version: "v1.18.3", appVersion: "v1.18.3", status: "published", createdAt: days(40), crdChanges: null },
      { id: uid(0x303), version: "v1.17.4", appVersion: "v1.17.4", status: "deprecated", createdAt: days(95), crdChanges: null },
    ],
    files: [
      { path: "templates/deployment.yaml", role: "template" },
      { path: "templates/service.yaml", role: "template" },
      { path: "templates/serviceaccount.yaml", role: "template" },
      { path: "templates/rbac.yaml", role: "template" },
      { path: "templates/crds.yaml", role: "template" },
      { path: "templates/webhook-deployment.yaml", role: "template" },
      { path: "templates/_helpers.tpl", role: "helper" },
      { path: "templates/NOTES.txt", role: "notes" },
      { path: "values.schema.json", role: "schema" },
      { path: "README.md", role: "readme" },
    ],
    valuesYaml: certManagerValues,
    subcharts: [],
    draft: null,
    deleteBlocker: "cert-manager has been rolled out (3 rollouts) and its history stays: archive it instead",
  },
  "external-secrets": {
    ...charts[1]!,
    versions: [
      { id: uid(0x311), version: "1.1.0", appVersion: "v1.1.0", status: "published", createdAt: days(1), crdChanges: null },
      { id: uid(0x312), version: "0.20.4", appVersion: "v0.20.4", status: "published", createdAt: days(30), crdChanges: null },
      { id: uid(0x313), version: "0.16.2", appVersion: "v0.16.2", status: "published", createdAt: days(160), crdChanges: null },
      { id: uid(0x314), version: "0.14.4", appVersion: "v0.14.4", status: "deprecated", createdAt: days(260), crdChanges: null },
    ],
    files: [
      { path: "crds/externalsecrets.yaml", role: "crd" },
      { path: "crds/secretstores.yaml", role: "crd" },
      { path: "crds/clustersecretstores.yaml", role: "crd" },
      { path: "crds/pushsecrets.yaml", role: "crd" },
      { path: "templates/deployment.yaml", role: "template" },
      { path: "templates/webhook-deployment.yaml", role: "template" },
      { path: "templates/cert-controller-deployment.yaml", role: "template" },
      { path: "templates/rbac.yaml", role: "template" },
      { path: "templates/_helpers.tpl", role: "helper" },
      { path: "README.md", role: "readme" },
    ],
    valuesYaml: externalSecretsValues,
    subcharts: [],
    draft: null,
    deleteBlocker: "4 releases on the fleet run external-secrets: archive it instead",
  },
  "legacy-api": {
    ...charts[5]!,
    versions: [{ id: uid(0x321), version: "0.1.0", appVersion: "1.0.0", status: "published", createdAt: days(120), crdChanges: null }],
    files: [
      { path: "templates/deployment.yaml", role: "template" },
      { path: "templates/service.yaml", role: "template" },
    ],
    valuesYaml: "replicaCount: 1\n",
    subcharts: [],
    draft: null,
    deleteBlocker: null,
  },
  "billing-api": {
    ...charts[6]!,
    versions: [
      { id: uid(0x331), version: "0.99.61", appVersion: "v0.99.61", status: "published", createdAt: days(0), crdChanges: null },
      { id: uid(0x332), version: "0.99.60", appVersion: "v0.99.60", status: "published", createdAt: days(1), crdChanges: null },
      { id: uid(0x333), version: "0.99.58", appVersion: "v0.99.58", status: "published", createdAt: days(3), crdChanges: null },
    ],
    files: [
      { path: "templates/deployment.yaml", role: "template" },
      { path: "templates/deployment-api.yaml", role: "template" },
      { path: "templates/service.yaml", role: "template" },
    ],
    valuesYaml: "image:\n  repository: ghcr.io/acme/billing-api\n  tag: v0.99.61\n",
    subcharts: [],
    draft: null,
    deleteBlocker: "1 release on the fleet runs billing-api: archive it instead",
  },
};

// ---------------------------------------------------------------------------
// CRDs

export const crds: CrdSummary[] = [
  {
    id: uid(0x401),
    name: "certificates.cert-manager.io",
    group: "cert-manager.io",
    kind: "Certificate",
    scope: "Namespaced",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 2,
    charts: ["cert-manager"],
  },
  {
    id: uid(0x402),
    name: "clusterissuers.cert-manager.io",
    group: "cert-manager.io",
    kind: "ClusterIssuer",
    scope: "Cluster",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 1,
    charts: ["cert-manager"],
  },
  {
    id: uid(0x403),
    name: "externalsecrets.external-secrets.io",
    group: "external-secrets.io",
    kind: "ExternalSecret",
    scope: "Namespaced",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 4,
    charts: ["external-secrets"],
  },
  {
    id: uid(0x404),
    name: "clustersecretstores.external-secrets.io",
    group: "external-secrets.io",
    kind: "ClusterSecretStore",
    scope: "Cluster",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 4,
    charts: ["external-secrets"],
  },
  {
    id: uid(0x405),
    name: "servicemonitors.monitoring.coreos.com",
    group: "monitoring.coreos.com",
    kind: "ServiceMonitor",
    scope: "Namespaced",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 2,
    charts: ["kube-prometheus-stack"],
  },
  {
    id: uid(0x406),
    name: "prometheusrules.monitoring.coreos.com",
    group: "monitoring.coreos.com",
    kind: "PrometheusRule",
    scope: "Namespaced",
    storageVersion: "v1",
    servedVersions: ["v1"],
    revisionCount: 2,
    charts: ["kube-prometheus-stack"],
  },
];

export const crdRevisions: Record<string, CrdRevision[]> = {
  "externalsecrets.external-secrets.io": [
    { id: uid(0x501), chart: "external-secrets", chartVersion: "1.1.0", subchart: null, templated: false, servedVersions: ["v1"], storageVersion: "v1", digest: "sha256:9c1e…4af0", createdAt: days(1) },
    { id: uid(0x502), chart: "external-secrets", chartVersion: "0.20.4", subchart: null, templated: false, servedVersions: ["v1", "v1beta1"], storageVersion: "v1", digest: "sha256:51d8…0b7e", createdAt: days(30) },
    { id: uid(0x503), chart: "external-secrets", chartVersion: "0.16.2", subchart: null, templated: false, servedVersions: ["v1beta1"], storageVersion: "v1beta1", digest: "sha256:e2a0…77c1", createdAt: days(160) },
    { id: uid(0x504), chart: "external-secrets", chartVersion: "0.14.4", subchart: null, templated: false, servedVersions: ["v1alpha1", "v1beta1"], storageVersion: "v1beta1", digest: "sha256:0f3b…a912", createdAt: days(260) },
  ],
  "certificates.cert-manager.io": [
    { id: uid(0x511), chart: "cert-manager", chartVersion: "v1.19.2", subchart: null, templated: false, servedVersions: ["v1"], storageVersion: "v1", digest: "sha256:aa41…19de", createdAt: days(2) },
    { id: uid(0x512), chart: "cert-manager", chartVersion: "v1.17.4", subchart: null, templated: false, servedVersions: ["v1"], storageVersion: "v1", digest: "sha256:7be2…c030", createdAt: days(95) },
  ],
};

/** Diffs between adjacent revisions, keyed `${fromId}..${toId}`. Messages follow packages/core/src/crd.ts. */
export const crdDiffs: Record<string, CrdDiff> = {
  [`${uid(0x502)}..${uid(0x501)}`]: {
    name: "externalsecrets.external-secrets.io",
    severity: "breaking",
    changes: [
      { severity: "breaking", path: "v1beta1", message: "version v1beta1 removed" },
      { severity: "safe", path: "v1:.spec.target.manifest", message: "field added" },
      { severity: "safe", path: "v1:.spec.dataFrom[].sourceRef.generatorRef.kind", message: "field added" },
    ],
  },
  [`${uid(0x503)}..${uid(0x502)}`]: {
    name: "externalsecrets.external-secrets.io",
    severity: "warning",
    changes: [
      {
        severity: "warning",
        path: "storage",
        message:
          "storage version v1beta1 → v1: existing objects stay stored as v1beta1 until rewritten; run a storage version migration before removing v1beta1",
      },
      { severity: "safe", path: "v1", message: "version v1 added" },
      { severity: "warning", path: "v1beta1", message: "version v1beta1 deprecated" },
    ],
  },
  [`${uid(0x504)}..${uid(0x503)}`]: {
    name: "externalsecrets.external-secrets.io",
    severity: "breaking",
    changes: [
      { severity: "breaking", path: "v1alpha1", message: "version v1alpha1 removed" },
      { severity: "breaking", path: "v1beta1:.spec.refreshPolicy", message: 'enum values removed: "Never"' },
      { severity: "safe", path: "v1beta1:.spec.refreshPolicy", message: "field added" },
    ],
  },
  [`${uid(0x512)}..${uid(0x511)}`]: {
    name: "certificates.cert-manager.io",
    severity: "safe",
    changes: [
      { severity: "safe", path: "v1:.spec.privateKey.algorithm", message: "field added" },
      { severity: "safe", path: "v1:.spec.nameConstraints", message: "field added" },
    ],
  },
};

/** crds.get for the fixtures: the summary plus its revisions and a stand-in manifest. */
export function crdDetail(name: string): CrdDetail | null {
  const summary = crds.find((c) => c.name === name);
  if (!summary) return null;
  const revisions = crdRevisions[name] ?? [];
  const latest = revisions[0];
  const manifest = latest
    ? [
        "apiVersion: apiextensions.k8s.io/v1",
        "kind: CustomResourceDefinition",
        "metadata:",
        `  name: ${summary.name}`,
        "spec:",
        `  group: ${summary.group}`,
        `  scope: ${summary.scope}`,
        "  names:",
        `    kind: ${summary.kind}`,
        "  versions:",
        ...latest.servedVersions.flatMap((v) => [`    - name: ${v}`, "      served: true", `      storage: ${v === latest.storageVersion}`]),
        "  # schema elided in the fixtures",
      ].join("\n")
    : null;
  return { ...summary, revisionCount: revisions.length || summary.revisionCount, revisions, manifest };
}

// ---------------------------------------------------------------------------
// Clusters and the fleet (Phase 3: no API yet)

const drift = (in_sync: number, behind = 0, ahead = 0, modified = 0, untracked = 0) => ({ in_sync, behind, ahead, modified, untracked });
export const clusters: ClusterSummary[] = [
  { id: uid(0x601), name: "prod-use1-a", environment: "prod", region: "us-east-1", labels: { team: "platform" }, driver: "flux", kubeVersion: "v1.33.5", agentVersion: "0.1.0", lastSeenAt: days(0), releaseCount: 14, releasesBehind: 3, drift: drift(30, 6) },
  { id: uid(0x602), name: "staging-use1", environment: "staging", region: "us-east-1", labels: {}, driver: "argocd", kubeVersion: "v1.34.1", agentVersion: "0.1.0", lastSeenAt: days(0), releaseCount: 12, releasesBehind: 0, drift: drift(31, 0, 1) },
  { id: uid(0x603), name: "homelab", environment: "dev", region: null, labels: {}, driver: "helm", kubeVersion: "v1.34.2", agentVersion: null, lastSeenAt: null, releaseCount: 0, releasesBehind: 0, drift: drift(0) },
];

/** Proposed: the delivery driver that replaces clusters.connection (see docs/roadmap.md, Phase 3). */
export type Driver = "flux" | "argocd" | "helm" | "managed";
export const DRIVER_LABEL: Record<Driver, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };

export type CrdDrift = "in_sync" | "behind" | "ahead" | "not_seen";

export type FleetCluster = {
  id: string;
  name: string;
  region: string;
  environment: string;
  driver: Driver;
  kubeVersion: string;
  /** Version of the chart in focus (the fleet view is filtered to one chart). */
  chartVersion: string;
  crdDrift: CrdDrift;
  releases: number;
  releasesBehind: number;
  lastSeen: string;
};

/** Proposed: fleet.summary and fleet.query for a slice like `env:prod chart:external-secrets`. */
export const fleet = {
  totals: { clusters: 412, environments: 9, crdsAhead: 37, crdsBehind: 128, notSeen: 6 },
  query: "env:prod chart:external-secrets",
  chart: "external-secrets",
  latest: "1.1.0",
  matching: 214,
  spread: [
    { version: "0.16.2", clusters: 139, severity: "breaking" as const, note: "needs 0.20.4 first", crd: "138 in sync · 1 behind" },
    { version: "0.20.4", clusters: 60, severity: "breaking" as const, note: "storage migration", crd: "60 in sync" },
    { version: "0.14.4", clusters: 15, severity: "breaking" as const, note: "deprecated version", crd: "9 ahead of chart" },
  ],
  groups: [
    {
      region: "us-east-1",
      count: 58,
      clusters: [
        { id: uid(0x611), name: "prod-use1-a", region: "us-east-1", environment: "prod", driver: "flux", kubeVersion: "1.33.5", chartVersion: "0.16.2", crdDrift: "in_sync", releases: 14, releasesBehind: 3, lastSeen: "1 min" },
        { id: uid(0x612), name: "prod-use1-b", region: "us-east-1", environment: "prod", driver: "flux", kubeVersion: "1.33.5", chartVersion: "0.16.2", crdDrift: "behind", releases: 14, releasesBehind: 4, lastSeen: "1 min" },
        { id: uid(0x613), name: "prod-use1-payments", region: "us-east-1", environment: "prod", driver: "argocd", kubeVersion: "1.32.9", chartVersion: "0.14.4", crdDrift: "ahead", releases: 22, releasesBehind: 7, lastSeen: "3 min" },
        { id: uid(0x614), name: "prod-use1-batch-2", region: "us-east-1", environment: "prod", driver: "helm", kubeVersion: "1.33.5", chartVersion: "0.16.2", crdDrift: "in_sync", releases: 8, releasesBehind: 1, lastSeen: "1 min" },
      ] satisfies FleetCluster[],
    },
    {
      region: "eu-west-1",
      count: 41,
      clusters: [
        { id: uid(0x621), name: "prod-euw1-a", region: "eu-west-1", environment: "prod", driver: "flux", kubeVersion: "1.34.1", chartVersion: "0.20.4", crdDrift: "in_sync", releases: 12, releasesBehind: 0, lastSeen: "2 min" },
        { id: uid(0x622), name: "prod-euw1-data", region: "eu-west-1", environment: "prod", driver: "managed", kubeVersion: "1.34.1", chartVersion: "0.20.4", crdDrift: "in_sync", releases: 10, releasesBehind: 0, lastSeen: "1 min" },
        { id: uid(0x623), name: "prod-euw1-edge", region: "eu-west-1", environment: "prod", driver: "flux", kubeVersion: "1.34.1", chartVersion: "0.20.4", crdDrift: "not_seen", releases: 9, releasesBehind: 0, lastSeen: "2 h" },
      ] satisfies FleetCluster[],
    },
  ],
};

// ---------------------------------------------------------------------------
// Imports

/** Proposed: sources.browse → the charts in a Helm repo's index.yaml, before importing one. */
export const repoIndex = {
  repoUrl: "https://charts.external-secrets.io",
  charts: [
    { name: "external-secrets", latest: "1.1.0", versions: ["1.1.0", "1.0.0", "0.20.4", "0.19.2", "0.16.2"], description: "External secret management for Kubernetes", imported: true },
    { name: "bitwarden-sdk-server", latest: "0.5.1", versions: ["0.5.1", "0.4.0"], description: "Bitwarden SDK server for External Secrets", imported: false },
  ],
};

export const lastImport: ImportResult = {
  chartId: charts[1]!.id,
  chartVersionId: uid(0x311),
  name: "external-secrets",
  version: "1.1.0",
  created: true,
  crds: [
    { name: "externalsecrets.external-secrets.io", severity: "breaking", subchart: null, templated: false },
    { name: "clustersecretstores.external-secrets.io", severity: "warning", subchart: null, templated: false },
    { name: "secretstores.external-secrets.io", severity: "warning", subchart: null, templated: false },
    { name: "pushsecrets.external-secrets.io", severity: "safe", subchart: null, templated: false },
  ],
  removedCrds: [],
  comparedTo: "0.20.4",
  problems: [{ field: "Chart.yaml.kubeVersion", message: "not set; Charthouse can't check cluster compatibility" }],
};

/** Source sync (Settings → Automation): a public and a private Helm repo, and two Git sources (one refused). */
export const sourceSync: SourceSync[] = [
  { id: uid(0x1a1), name: sources.jetstack.name, kind: "helm_repo", url: sources.jetstack.url, credentialsRef: null, git: null, charts: ["cert-manager"], enabled: true, intervalMinutes: 360, versionRange: null, lastRunAt: days(0), lastResult: "Up to date", lastError: null },
  { id: uid(0x1a2), name: "charts.acme.example/private", kind: "helm_repo", url: "https://charts.acme.example/private", credentialsRef: "acme-charts", git: null, charts: ["billing-api"], enabled: true, intervalMinutes: 360, versionRange: null, lastRunAt: days(0), lastResult: "Imported billing-api 2.4.0", lastError: null },
  {
    id: uid(0x1a3),
    name: "github.com/acme/platform-charts/charts/podinfo@main",
    kind: "git",
    url: "https://github.com/acme/platform-charts",
    credentialsRef: null,
    git: { ref: "main", path: "charts/podinfo", auth: "app", lastCommit: "4f1c2a9e0b7d3c5a8e6f1b2d4c6a8e0f1b3d5c7a", refusal: null },
    charts: ["podinfo"],
    enabled: true,
    intervalMinutes: 60,
    versionRange: null,
    lastRunAt: days(0),
    lastResult: "Up to date (4f1c2a9e0b7d)",
    lastError: null,
  },
  {
    id: uid(0x1a4),
    name: "gitlab.com/acme/edge/charts/gateway@release/2.x",
    kind: "git",
    url: "https://gitlab.com/acme/edge",
    credentialsRef: "acme-gitlab",
    git: {
      ref: "release/2.x",
      path: "charts/gateway",
      auth: "token",
      lastCommit: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
      refusal: "gateway 2.3.1 is already imported (imported from commit 9a8b7c6d5e4f) with different content, and published versions are immutable. Bump version in charts/gateway/Chart.yaml to import commit 0c1d2e3f4a5b.",
    },
    charts: ["gateway"],
    enabled: true,
    intervalMinutes: 360,
    versionRange: null,
    lastRunAt: days(0),
    lastResult: "Failed",
    lastError: "gateway 2.3.1 is already imported (imported from commit 9a8b7c6d5e4f) with different content, and published versions are immutable. Bump version in charts/gateway/Chart.yaml to import commit 0c1d2e3f4a5b.",
  },
];

// ---------------------------------------------------------------------------
// Auth (Better Auth)

/**
 * Better Auth's core user/session shapes (better-auth `User`, `Session`), plus
 * the organization plugin's member role. Charthouse adds no auth tables of its
 * own: Better Auth owns user, session, account, verification, organization and
 * member, generated into packages/db/src/schema by `@better-auth/cli generate`.
 */
export type MockUser = { id: string; name: string; email: string; emailVerified: boolean; image: string | null; createdAt: string; updatedAt: string };
export type MemberRole = "owner" | "admin" | "member";
export type MockMember = { id: string; user: MockUser; role: MemberRole; lastActiveAt: string };

const user = (n: number, name: string, email: string, joined: number): MockUser => ({
  id: uid(0x901 + n),
  name,
  email,
  emailVerified: true,
  image: null,
  createdAt: days(joined),
  updatedAt: days(joined),
});

export const members: MockMember[] = [
  { id: uid(0x951), user: user(0, "Rowan Ellis", "rowan@example.com", 120), role: "owner", lastActiveAt: days(0) },
  { id: uid(0x952), user: user(1, "Avery Chen", "avery@example.com", 90), role: "admin", lastActiveAt: days(0) },
  { id: uid(0x953), user: user(2, "Sam Okafor", "sam@example.com", 60), role: "member", lastActiveAt: days(3) },
  { id: uid(0x954), user: user(3, "Jules Moreau", "jules@example.com", 14), role: "member", lastActiveAt: days(9) },
];

export const session = {
  user: members[0]!.user,
  session: { id: uid(0x9a1), userId: members[0]!.user.id, expiresAt: days(-7), activeOrganizationId: uid(0x9b1) },
  organization: { id: uid(0x9b1), name: "Platform", slug: "platform" },
  role: members[0]!.role,
};

// ---------------------------------------------------------------------------
// Overview metrics (mock mode only)

export const overviewMetrics: import("@charthouse/contracts").OverviewMetrics = {
  generatedAt: "2026-12-03T12:00:00.000Z",
  clusters: { total: 214, reporting: 206, freshness: { live: 198, recent: 8, stale: 5, silent: 3 } },
  environments: [
    { name: "dev", clusters: 38, drift: { in_sync: 820, behind: 61, ahead: 4, modified: 2, untracked: 40 }, releases: 610, releasesBehind: 88, drivers: { flux: 30, argocd: 8, helm: 0, managed: 0 } },
    { name: "staging", clusters: 46, drift: { in_sync: 990, behind: 85, ahead: 1, modified: 3, untracked: 52 }, releases: 744, releasesBehind: 121, drivers: { flux: 31, argocd: 12, helm: 3, managed: 0 } },
    { name: "prod", clusters: 130, drift: { in_sync: 2710, behind: 402, ahead: 6, modified: 9, untracked: 160 }, releases: 2105, releasesBehind: 517, drivers: { flux: 82, argocd: 31, helm: 9, managed: 8 } },
  ],
  drift: { in_sync: 4520, behind: 548, ahead: 11, modified: 14, untracked: 252 },
  releases: { total: 3459, tracked: 3120, onLatest: 2394 },
  currency: [
    { chart: "cert-manager", latest: "v1.21.3", onLatest: 150, minorBehind: 52, majorBehind: 0, unknown: 2 },
    { chart: "traefik", latest: "43.0.0", onLatest: 96, minorBehind: 20, majorBehind: 71, unknown: 0 },
    { chart: "external-secrets", latest: "0.20.4", onLatest: 140, minorBehind: 37, majorBehind: 0, unknown: 0 },
    { chart: "argo-cd", latest: "10.20.4", onLatest: 41, minorBehind: 6, majorBehind: 3, unknown: 0 },
  ],
  rollouts: { total: 64, byStatus: { planned: 2, approved: 1, running: 3, paused: 1, done: 54, aborted: 3 }, active: 4, awaiting: 3, targetsHealthy: 2210, targetsFailed: 31, successRate: 0.986, medianHoursToDone: 26.5 },
  activity: [...Array(30)].map((_, i) => ({
    day: new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10),
    delivered: [2, 0, 3, 5, 1, 0, 0, 4, 6, 2, 3, 1, 0, 0, 5, 7, 4, 2, 3, 0, 0, 6, 8, 5, 3, 2, 0, 0, 4, 6][i]!,
    healthy: [18, 2, 30, 44, 12, 0, 0, 35, 61, 20, 28, 9, 0, 0, 47, 70, 39, 21, 26, 0, 0, 58, 83, 49, 31, 18, 0, 0, 40, 57][i]!,
    failed: [0, 0, 1, 2, 0, 0, 0, 0, 3, 0, 1, 0, 0, 0, 0, 4, 1, 0, 0, 0, 0, 2, 5, 1, 0, 0, 0, 0, 1, 0][i]!,
  })),
  catalog: { upgrades: 41, bySeverity: { breaking: 6, warning: 9, safe: 14, none: 12 } },
};

// ---------------------------------------------------------------------------
// Issues inbox (MOCK_API=1): a few derived issues for local UI work

const issueCluster = (c: ClusterSummary) => ({ id: c.id, name: c.name, environment: c.environment, driver: c.driver });
export const issues: Issue[] = [
  {
    key: `drift:${uid(0x601)}:certificates.cert-manager.io`,
    kind: "crd_drift",
    severity: "high",
    status: "open",
    title: "CRD certificates.cert-manager.io behind its chart on prod-use1-a",
    summary: "The live spec matches an older revision than cert-manager v1.21.3 ships: Helm never upgrades CRDs, so this one was skipped.",
    resource: { label: "certificates.cert-manager.io", href: "/crds/certificates.cert-manager.io" },
    clusters: [issueCluster(clusters[0]!)],
    environments: ["prod"],
    drivers: ["flux"],
    firstSeenAt: days(2),
    assignee: null,
    snoozedUntil: null,
    note: null,
    updatedBy: null,
    updatedAt: null,
    steps: [
      "Open the CRD and compare the live spec with the revision the running chart version ships.",
      "Plan a rollout (or re-deliver the current version) so the chart's CRDs are applied; Helm skipped this CRD upgrade.",
      "GitOps clusters (Flux, Argo CD): Charthouse proposes the change on a branch and opens a PR; merging it is the deploy.",
    ],
    irreversible: "helm rollback doesn't revert CRDs: once a CRD change is applied it can't be rolled back by Helm.",
    resolves: "Resolves when the cluster's agent reports the CRD in sync with its chart.",
    action: null,
  },
  {
    key: `silent:${uid(0x603)}`,
    kind: "agent_silent",
    severity: "low",
    status: "open",
    title: "Agent on homelab has never reported",
    summary: "Registered, but no agent has reported with its token yet.",
    resource: { label: "homelab", href: `/fleet/${uid(0x603)}` },
    clusters: [issueCluster(clusters[2]!)],
    environments: ["dev"],
    drivers: ["helm"],
    firstSeenAt: days(5),
    assignee: null,
    snoozedUntil: null,
    note: null,
    updatedBy: null,
    updatedAt: null,
    steps: [
      "Install the agent with the cluster's token (Fleet → cluster → agent install).",
      "If the token was lost or leaked, rotate it from the cluster page and redeploy the agent.",
      "Direct deliveries to this cluster wait: signed commands are only leased by a reporting agent, and queued ones expire after 24 hours.",
    ],
    irreversible: null,
    resolves: "Resolves on the agent's next report.",
    action: null,
  },
  {
    key: "vuln:CVE-2026-00042",
    kind: "vulnerability",
    // Ranked high (likely exploited, in production) though the scanner rates it low.
    severity: "high",
    status: "open",
    title: "Likely exploited CVE-2026-00042 in traefik (docker.io/traefik:v3.1.2)",
    summary: "libexpat 2.6.2 · Example finding (made-up CVE ID) · EPSS 73%",
    resource: { label: "traefik", href: "/vulnerabilities?chart=traefik" },
    clusters: [issueCluster(clusters[0]!)],
    environments: ["prod"],
    drivers: ["flux"],
    firstSeenAt: days(1),
    assignee: null,
    snoozedUntil: null,
    note: null,
    updatedBy: null,
    updatedAt: null,
    steps: ["No imported chart version fixes it yet: import a newer version, or watch the image so a patched tag builds one."],
    irreversible: null,
    resolves: "Resolves when no cluster runs an affected image or version, or when it's marked not affected.",
    action: null,
    scanner: { severity: "low", raisedBy: ["EPSS 73%", "production"] },
    vulnerability: {
      cve: "CVE-2026-00042",
      fix: null,
      fixedIn: "2.6.3",
      sources: [{ kind: "running", chart: "traefik", chartId: null, version: "33.2.1", chartVersionId: null, images: ["docker.io/traefik:v3.1.2"] }],
    },
  },
];

const auditEvent = (n: number, at: string, actor: AuditEvent["actor"], action: string, resourceType: string, resourceLabel: string, summary: string): AuditEvent => ({
  id: uid(0xa000 + n),
  occurredAt: at,
  actor,
  action,
  resourceType,
  resourceId: resourceLabel,
  resourceLabel,
  summary,
  before: null,
  after: null,
  context: {},
  environment: null,
  cluster: null,
  source: "audit",
});
const maya = { kind: "person" as const, id: "u-maya", label: "Maya Chen" };
const ci = { kind: "token" as const, id: "t-ci", label: "ci (API token)" };

/** Sample audit events (mock mode): people, a token, an agent, automation, and a failed command. */
export const auditEvents: AuditEvent[] = [
  auditEvent(5, days(0), maya, "rollout.approve", "rollout", "R-0001", "Approved rollout R-0001"),
  auditEvent(4, days(0.5), ci, "chart.import", "chart", "cert-manager", "Imported cert-manager v1.21.3 from jetstack"),
  auditEvent(3, days(1), { kind: "agent", id: uid(0x601), label: "prod-use1-a agent" }, "command.failed", "command", "command 1a2b3c4d", "helm upgrade failed: timed out waiting for the condition"),
  auditEvent(2, days(3), maya, "rollout.create", "rollout", "R-0001", "Created rollout R-0001 for cert-manager v1.21.3"),
  auditEvent(1, days(9), { kind: "automation", id: "security-feeds", label: "security-feeds job" }, "feeds.refresh", "feeds", "kev", "Refreshed KEV (1400 entries)"),
];
