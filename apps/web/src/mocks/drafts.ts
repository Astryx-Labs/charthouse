import "server-only";

import type { ChartDetail, Draft, DraftChanges, DraftRender, LintProblem } from "@charthouse/contracts";

import { charts, clusters } from "./fixtures";

/**
 * An authored chart with a draft (vara-web), so the chart editor, its problems list and the draft
 * Preview work with MOCK_API=1. Saves are accepted and forgotten; renders are canned but follow the
 * chosen cluster (its kube version, environment layer) so the controls can be exercised.
 */
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const days = (n: number) => new Date(Date.UTC(2026, 11, 5) - n * 86_400_000).toISOString();

export const VARA_WEB_DRAFT_ID = uid(0x2f0);
const summary = charts.find((c) => c.name === "vara-web")!;

const chartYaml = `apiVersion: v2
name: vara-web
description: "Example web app: Deployment, Service, HTTPRoute"
type: application
version: 0.4.0
appVersion: "2026.12.1"
`;

const valuesYaml = `replicaCount: 2

image:
  repository: ghcr.io/vara/web
  # Defaults to the chart's appVersion.
  tag: ""
  pullPolicy: IfNotPresent

service:
  port: "8080"

resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits: { memory: 512Mi }

metrics:
  sidecar: true

podDisruptionBudget:
  enabled: true
`;

const schemaJson = `${JSON.stringify(
  {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      replicaCount: { type: "integer", minimum: 0 },
      image: { type: "object", properties: { repository: { type: "string" }, tag: { type: "string" }, pullPolicy: { enum: ["Always", "IfNotPresent", "Never"] } }, required: ["repository"] },
      service: { type: "object", properties: { port: { type: "integer", minimum: 1, maximum: 65535 } } },
    },
  },
  null,
  2,
)}\n`;

const deployment = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "vara-web.fullname" . }}
  labels:
    {{- include "vara-web.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      {{- include "vara-web.selectorLabels" . | nindent 6 }}
  template:
    metadata:
      labels:
        {{- include "vara-web.selectorLabels" . | nindent 8 }}
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 1001
      containers:
        - name: web
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          ports:
            - containerPort: {{ .Values.service.port }}
          securityContext:
            allowPrivilegeEscalation: false
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
        {{- if .Values.metrics.sidecar }}
        - name: metrics
          image: ghcr.io/vara/metrics-agent:1.4
        {{- end }}
`;

const pdb = `{{- if .Values.podDisruptionBudget.enabled }}
apiVersion: policy/v1beta1
kind: PodDisruptionBudget
metadata:
  name: {{ include "vara-web.fullname" . }}
spec:
  minAvailable: 1
  selector:
    matchLabels:
      {{- include "vara-web.selectorLabels" . | nindent 6 }}
{{- end }}
`;

export const varaWebDetail: ChartDetail = {
  ...summary,
  hasDraft: true,
  versions: [
    { id: uid(0x331), version: "0.4.0", appVersion: "2026.12.1", status: "published", createdAt: days(0), crdChanges: null },
    { id: uid(0x332), version: "0.3.2", appVersion: "2026.11.4", status: "published", createdAt: days(9), crdChanges: null },
    { id: uid(0x333), version: "0.3.1", appVersion: "2026.11.2", status: "published", createdAt: days(16), crdChanges: null },
    { id: uid(0x334), version: "0.3.0", appVersion: "2026.10.6", status: "published", createdAt: days(30), crdChanges: null },
    { id: uid(0x335), version: "0.2.0", appVersion: "2026.9.1", status: "deprecated", createdAt: days(70), crdChanges: null },
  ],
  files: [
    { path: "Chart.yaml", role: "chart" },
    { path: "values.schema.json", role: "schema" },
    { path: "templates/deployment.yaml", role: "template" },
    { path: "templates/service.yaml", role: "template" },
    { path: "templates/pdb.yaml", role: "template" },
    { path: "templates/_helpers.tpl", role: "helper" },
  ],
  valuesYaml,
  subcharts: [],
  draft: { id: VARA_WEB_DRAFT_ID, createdAt: days(0) },
  deleteBlocker: "3 releases on the fleet run vara-web: archive it instead",
};

export const varaWebDraft: Draft = {
  draftId: VARA_WEB_DRAFT_ID,
  chartId: summary.id,
  chartName: "vara-web",
  files: [
    { path: "Chart.yaml", role: "chart", content: chartYaml },
    { path: "templates/_helpers.tpl", role: "helper", content: `{{- define "vara-web.fullname" -}}{{ .Release.Name }}{{- end -}}\n{{- define "vara-web.selectorLabels" -}}app.kubernetes.io/name: vara-web\napp.kubernetes.io/instance: {{ .Release.Name }}{{- end -}}\n{{- define "vara-web.labels" -}}{{ include "vara-web.selectorLabels" . }}\nhelm.sh/chart: vara-web-{{ .Chart.Version }}{{- end -}}\n` },
    { path: "templates/deployment.yaml", role: "template", content: deployment },
    { path: "templates/pdb.yaml", role: "template", content: pdb },
    { path: "templates/service.yaml", role: "template", content: `apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ include "vara-web.fullname" . }}\nspec:\n  ports:\n    - port: {{ .Values.service.port }}\n` },
    { path: "values.schema.json", role: "schema", content: schemaJson },
    { path: "values.yaml", role: "values", content: valuesYaml },
  ],
  history: varaWebDetail.versions.map((v) => ({ id: v.id, version: v.version, createdAt: v.createdAt })),
};

export const varaWebLint: LintProblem[] = [{ path: "values.yaml", severity: "error", message: "service.port: must be integer", line: 10, source: "schema" }];

export const varaWebChanges: DraftChanges = {
  comparedTo: "0.4.0",
  nextVersion: "0.4.1",
  suggestedBump: "patch",
  reasons: ["2 files changed"],
  files: { added: [], removed: [], changed: ["values.yaml", "templates/pdb.yaml"] },
  crdSeverity: null,
};

const objectYaml = (release: string, ns: string, version: string) => ({
  service: `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${release}\n  namespace: ${ns}\nspec:\n  ports:\n    - port: 8080\n`,
  deployment: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${release}
  namespace: ${ns}
  labels:
    app.kubernetes.io/name: vara-web
    app.kubernetes.io/instance: ${release}
    helm.sh/chart: vara-web-${version}
spec:
  replicas: 2
  selector:
    matchLabels:
      app.kubernetes.io/name: vara-web
      app.kubernetes.io/instance: ${release}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: vara-web
        app.kubernetes.io/instance: ${release}
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 1001
      containers:
        - name: web
          image: ghcr.io/vara/web:2026.12.1
          ports:
            - containerPort: 8080
          securityContext:
            allowPrivilegeEscalation: false
          resources:
            limits:
              memory: 512Mi
            requests:
              cpu: 100m
              memory: 128Mi
        - name: metrics
          image: ghcr.io/vara/metrics-agent:1.4
`,
  pdb: `apiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: ${release}\n  namespace: ${ns}\nspec:\n  minAvailable: 1\n  selector:\n    matchLabels:\n      app.kubernetes.io/name: vara-web\n      app.kubernetes.io/instance: ${release}\n`,
  secret: `apiVersion: v1\nkind: Secret\nmetadata:\n  name: ${release}-session\n  namespace: ${ns}\nstringData:\n  key: sha256:4f9a1c0e7d2b5a38\n`,
});

const atLeast = (kube: string | null, minor: number) => {
  const m = kube?.match(/^v?(\d+)\.(\d+)/);
  return !!m && (Number(m[1]) > 1 || Number(m[2]) >= minor);
};

export function mockRenderDraft(input: { clusterId?: string; kubeVersion?: string }): DraftRender {
  const cluster = input.clusterId ? clusters.find((c) => c.id === input.clusterId) : undefined;
  const kubeVersion = cluster ? cluster.kubeVersion : (input.kubeVersion ?? null);
  const release = cluster ? { name: "vara-web", namespace: "vara" } : { name: "vara-web", namespace: "default" };
  const y = objectYaml(release.name, release.namespace, "0.4.1-draft");
  const id = (apiVersion: string, kind: string, name: string) => ({ apiVersion, kind, name, namespace: release.namespace });
  const sources = ["values.yaml", ...(cluster?.environment ? [`environment ${cluster.environment}`] : []), ...(cluster ? [`cluster ${cluster.name}`] : [])];
  return {
    status: "ok",
    message: null,
    errors: [],
    cluster: cluster ? { id: cluster.id, name: cluster.name, kubeVersion: cluster.kubeVersion } : null,
    release,
    capabilities: { kubeVersion, apiVersions: cluster ? 61 : 0 },
    valuesSources: sources,
    version: "0.4.1-draft",
    documents: [
      { ...id("v1", "Secret", `${release.name}-session`), source: "vara-web/templates/secret.yaml", yaml: y.secret, redacted: true },
      { ...id("v1", "Service", release.name), source: "vara-web/templates/service.yaml", yaml: y.service, redacted: false },
      { ...id("apps/v1", "Deployment", release.name), source: "vara-web/templates/deployment.yaml", yaml: y.deployment, redacted: false },
      { ...id("policy/v1beta1", "PodDisruptionBudget", release.name), source: "vara-web/templates/pdb.yaml", yaml: y.pdb, redacted: false },
    ],
    yamlTruncated: false,
    crdsOmitted: false,
    schema: [
      { source: "values.yaml", path: "service.port", message: "must be integer", line: 10 },
      ...(cluster?.environment === "prod" ? [{ source: `environment ${cluster.environment}`, path: "replicaCount", message: "must be >= 0", line: null }] : []),
    ],
    lint: {
      status: "ok",
      messages: [
        { severity: "info", path: "Chart.yaml", message: "icon is recommended", line: null },
        { severity: "warning", path: "templates/pdb.yaml", message: "policy/v1beta1 PodDisruptionBudget is deprecated in v1.21+, unavailable in v1.25+; use policy/v1 PodDisruptionBudget", line: 2 },
      ],
      errors: [],
    },
    misconfigurations: [
      { rule: "run-as-root", severity: "high", message: "Container metrics can run as root", object: id("apps/v1", "Deployment", release.name), container: "metrics", fix: "securityContext.runAsNonRoot: true" },
      { rule: "privilege-escalation", severity: "medium", message: "Container metrics allows privilege escalation", object: id("apps/v1", "Deployment", release.name), container: "metrics", fix: "securityContext.allowPrivilegeEscalation: false" },
      { rule: "no-memory-limit", severity: "medium", message: "Container metrics has no memory limit", object: id("apps/v1", "Deployment", release.name), container: "metrics", fix: "resources.limits.memory" },
    ],
    removedApis: [{ ...id("policy/v1beta1", "PodDisruptionBudget", release.name), removedIn: "1.25", replacement: "policy/v1", removed: atLeast(kubeVersion, 25) }],
    unservedApis: [],
  };
}
