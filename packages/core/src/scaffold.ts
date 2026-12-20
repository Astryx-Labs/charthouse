/**
 * New charts from our templates. Pure: returns file contents, writes nothing.
 * The generated charts follow our defaults: non-root, read-only root
 * filesystem, resource requests, probes, and Gateway API HTTPRoute instead of
 * Ingress.
 */
export type ChartTemplate = "web" | "worker" | "cron" | "operator" | "library" | "blank";
export type WebExtra = "httproute" | "hpa" | "pdb" | "servicemonitor" | "externalsecret";

export type ScaffoldInput = {
  template: ChartTemplate;
  name: string;
  description?: string;
  appVersion?: string;
  image?: string;
  port?: number;
  /** Extra objects for the web template. */
  include?: WebExtra[];
};

export type ScaffoldFile = { path: string; content: string };
export type Scaffold = { chartYaml: string; valuesYaml: string; files: ScaffoldFile[] };

export const CHART_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export function scaffoldChart(input: ScaffoldInput): Scaffold {
  if (!CHART_NAME.test(input.name) || input.name.length > 53) throw new Error("Chart name: lowercase letters, digits and dashes, at most 53 characters");
  const name = input.name;
  const appVersion = input.appVersion?.trim() || "0.1.0";
  const image = input.image?.trim() || `ghcr.io/your-org/${name}`;
  const port = input.port ?? 8080;
  const include = new Set(input.include ?? (input.template === "web" ? ["httproute", "hpa", "pdb"] : []));
  const type = input.template === "library" ? "library" : "application";

  const chartYaml = `apiVersion: v2
name: ${name}
description: ${JSON.stringify(input.description?.trim() || `${name} (authored in Charthouse)`)}
type: ${type}
# Set by Charthouse when the draft is published.
version: 0.1.0
${type === "application" ? `appVersion: ${JSON.stringify(appVersion)}\n` : ""}`;

  if (input.template === "library") {
    return { chartYaml, valuesYaml: "", files: [{ path: "templates/_helpers.tpl", content: helpers(name) }] };
  }
  // Blank: just Chart.yaml and an empty values.yaml; the author designs every template.
  if (input.template === "blank") {
    return { chartYaml, valuesYaml: `# Default values for ${name}.\n`, files: [] };
  }

  const files: ScaffoldFile[] = [{ path: "templates/_helpers.tpl", content: helpers(name) }, { path: "templates/NOTES.txt", content: notes(name, input.template) }];
  let values = "";

  if (input.template === "web" || input.template === "worker" || input.template === "operator") {
    files.push({ path: "templates/deployment.yaml", content: deployment(name, input.template === "web" ? port : null) });
    files.push({ path: "templates/serviceaccount.yaml", content: serviceAccount(name) });
    values += baseValues(image, input.template === "web" ? 2 : 1);
  }
  if (input.template === "web") {
    files.push({ path: "templates/service.yaml", content: service(name) });
    values += `\nservice:\n  port: ${port}\n`;
    if (include.has("httproute")) {
      files.push({ path: "templates/httproute.yaml", content: httpRoute(name) });
      values += `\nhttpRoute:\n  enabled: true\n  # The Gateway this route attaches to.\n  parentRef:\n    name: public-gateway\n    namespace: gateway-system\n  hostnames: []\n`;
    }
    if (include.has("hpa")) {
      files.push({ path: "templates/hpa.yaml", content: hpa(name) });
      values += `\nautoscaling:\n  enabled: true\n  minReplicas: 2\n  maxReplicas: 6\n  targetCPUUtilizationPercentage: 80\n`;
    }
    if (include.has("pdb")) {
      files.push({ path: "templates/pdb.yaml", content: pdb(name) });
      values += `\npodDisruptionBudget:\n  enabled: true\n  minAvailable: 1\n`;
    }
    if (include.has("servicemonitor")) {
      files.push({ path: "templates/servicemonitor.yaml", content: serviceMonitor(name) });
      values += `\nserviceMonitor:\n  enabled: false\n  interval: 30s\n`;
    }
    if (include.has("externalsecret")) {
      files.push({ path: "templates/externalsecret.yaml", content: externalSecret(name) });
      values += `\nexternalSecret:\n  enabled: false\n  # A ClusterSecretStore name; the secret itself stays in your store.\n  store: vault\n  refreshInterval: 1h\n  data: []\n`;
    }
  }
  if (input.template === "cron") {
    files.push({ path: "templates/cronjob.yaml", content: cronJob(name) });
    files.push({ path: "templates/serviceaccount.yaml", content: serviceAccount(name) });
    values += `image:\n  repository: ${image}\n  # Defaults to the chart's appVersion.\n  tag: ""\n  pullPolicy: IfNotPresent\n\nschedule: "0 * * * *"\nconcurrencyPolicy: Forbid\nsuccessfulJobsHistoryLimit: 3\nfailedJobsHistoryLimit: 3\nactiveDeadlineSeconds: 3600\n\nresources:\n  requests: { cpu: 50m, memory: 64Mi }\n  limits: { memory: 256Mi }\n`;
  }
  if (input.template === "operator") {
    files.push({ path: "templates/rbac.yaml", content: operatorRbac(name) });
    files.push({ path: "crds/example.yaml", content: exampleCrd(name) });
  }

  files.push({ path: "values.schema.json", content: schemaFor(input.template, include) });
  return { chartYaml, valuesYaml: `# Default values for ${name}.\n${values}`, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

// ---------------------------------------------------------------------------
// Files

const helpers = (name: string) => `{{/* Charthouse defaults for ${name}. */}}
{{- define "${name}.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "${name}.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "${name}.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
`;

const notes = (name: string, template: ChartTemplate) =>
  `${name} {{ .Chart.Version }} is installed as {{ .Release.Name }} in {{ .Release.Namespace }}.\n${template === "web" ? "{{- if .Values.httpRoute.enabled }}\nRoute: {{ .Values.httpRoute.hostnames | join \", \" }}\n{{- end }}\n" : ""}`;

const baseValues = (image: string, replicas: number) => `replicaCount: ${replicas}

image:
  repository: ${image}
  # Defaults to the chart's appVersion.
  tag: ""
  pullPolicy: IfNotPresent

resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits: { memory: 512Mi }

podSecurityContext:
  runAsNonRoot: true
  runAsUser: 1001
  seccompProfile: { type: RuntimeDefault }

securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: ["ALL"] }

env: []
`;

const deployment = (name: string, port: number | null) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  {{- if not (and .Values.autoscaling .Values.autoscaling.enabled) }}
  replicas: {{ .Values.replicaCount }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "${name}.selectorLabels" . | nindent 6 }}
  template:
    metadata:
      labels:
        {{- include "${name}.selectorLabels" . | nindent 8 }}
    spec:
      serviceAccountName: {{ include "${name}.fullname" . }}
      securityContext:
        {{- toYaml .Values.podSecurityContext | nindent 8 }}
      containers:
        - name: {{ .Chart.Name }}
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          securityContext:
            {{- toYaml .Values.securityContext | nindent 12 }}
${
  port
    ? `          ports:
            - name: http
              containerPort: ${port}
          readinessProbe:
            httpGet: { path: /healthz, port: http }
          livenessProbe:
            httpGet: { path: /healthz, port: http }
`
    : ""
}          env:
            {{- toYaml .Values.env | nindent 12 }}
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
`;

const serviceAccount = (name: string) => `apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
automountServiceAccountToken: false
`;

const service = (name: string) => `apiVersion: v1
kind: Service
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  selector:
    {{- include "${name}.selectorLabels" . | nindent 4 }}
  ports:
    - name: http
      port: {{ .Values.service.port }}
      targetPort: http
`;

const httpRoute = (name: string) => `{{- if .Values.httpRoute.enabled }}
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  parentRefs:
    - name: {{ .Values.httpRoute.parentRef.name }}
      namespace: {{ .Values.httpRoute.parentRef.namespace }}
  hostnames:
    {{- toYaml .Values.httpRoute.hostnames | nindent 4 }}
  rules:
    - backendRefs:
        - name: {{ include "${name}.fullname" . }}
          port: {{ .Values.service.port }}
{{- end }}
`;

const hpa = (name: string) => `{{- if .Values.autoscaling.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "${name}.fullname" . }}
  minReplicas: {{ .Values.autoscaling.minReplicas }}
  maxReplicas: {{ .Values.autoscaling.maxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ .Values.autoscaling.targetCPUUtilizationPercentage }}
{{- end }}
`;

const pdb = (name: string) => `{{- if .Values.podDisruptionBudget.enabled }}
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  minAvailable: {{ .Values.podDisruptionBudget.minAvailable }}
  selector:
    matchLabels:
      {{- include "${name}.selectorLabels" . | nindent 6 }}
{{- end }}
`;

const serviceMonitor = (name: string) => `{{- if .Values.serviceMonitor.enabled }}
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  selector:
    matchLabels:
      {{- include "${name}.selectorLabels" . | nindent 6 }}
  endpoints:
    - port: http
      interval: {{ .Values.serviceMonitor.interval }}
{{- end }}
`;

const externalSecret = (name: string) => `{{- if .Values.externalSecret.enabled }}
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  refreshInterval: {{ .Values.externalSecret.refreshInterval }}
  secretStoreRef:
    kind: ClusterSecretStore
    name: {{ .Values.externalSecret.store }}
  target:
    name: {{ include "${name}.fullname" . }}
  data:
    {{- toYaml .Values.externalSecret.data | nindent 4 }}
{{- end }}
`;

const cronJob = (name: string) => `apiVersion: batch/v1
kind: CronJob
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
spec:
  schedule: {{ .Values.schedule | quote }}
  concurrencyPolicy: {{ .Values.concurrencyPolicy }}
  successfulJobsHistoryLimit: {{ .Values.successfulJobsHistoryLimit }}
  failedJobsHistoryLimit: {{ .Values.failedJobsHistoryLimit }}
  jobTemplate:
    spec:
      activeDeadlineSeconds: {{ .Values.activeDeadlineSeconds }}
      template:
        metadata:
          labels:
            {{- include "${name}.selectorLabels" . | nindent 12 }}
        spec:
          serviceAccountName: {{ include "${name}.fullname" . }}
          restartPolicy: OnFailure
          securityContext:
            runAsNonRoot: true
            runAsUser: 1001
          containers:
            - name: {{ .Chart.Name }}
              image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
              resources:
                {{- toYaml .Values.resources | nindent 16 }}
`;

const operatorRbac = (name: string) => `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: {{ include "${name}.fullname" . }}
  labels:
    {{- include "${name}.labels" . | nindent 4 }}
rules:
  - apiGroups: ["example.com"]
    resources: ["widgets", "widgets/status"]
    verbs: ["get", "list", "watch", "update", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: {{ include "${name}.fullname" . }}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: {{ include "${name}.fullname" . }}
subjects:
  - kind: ServiceAccount
    name: {{ include "${name}.fullname" . }}
    namespace: {{ .Release.Namespace }}
`;

const exampleCrd = (name: string) => `# An example CRD shipped by ${name}. Charthouse versions every revision of it;
# rename the group and kind to yours.
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  group: example.com
  scope: Namespaced
  names:
    kind: Widget
    plural: widgets
    singular: widget
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                size:
                  type: integer
                  minimum: 1
            status:
              type: object
              properties:
                ready:
                  type: boolean
`;

function schemaFor(template: ChartTemplate, include: Set<string>): string {
  const props: Record<string, unknown> = {
    image: { type: "object", properties: { repository: { type: "string" }, tag: { type: "string" }, pullPolicy: { enum: ["Always", "IfNotPresent", "Never"] } }, required: ["repository"] },
    resources: { type: "object" },
  };
  if (template !== "cron") Object.assign(props, { replicaCount: { type: "integer", minimum: 0 }, env: { type: "array" }, podSecurityContext: { type: "object" }, securityContext: { type: "object" } });
  if (template === "cron") Object.assign(props, { schedule: { type: "string" }, concurrencyPolicy: { enum: ["Allow", "Forbid", "Replace"] } });
  if (template === "web") {
    props.service = { type: "object", properties: { port: { type: "integer", minimum: 1, maximum: 65535 } } };
    if (include.has("httproute")) props.httpRoute = { type: "object", properties: { enabled: { type: "boolean" }, hostnames: { type: "array", items: { type: "string" } } } };
    if (include.has("hpa"))
      props.autoscaling = { type: "object", properties: { enabled: { type: "boolean" }, minReplicas: { type: "integer", minimum: 1 }, maxReplicas: { type: "integer", minimum: 1 }, targetCPUUtilizationPercentage: { type: "integer", minimum: 1, maximum: 100 } } };
    if (include.has("pdb")) props.podDisruptionBudget = { type: "object", properties: { enabled: { type: "boolean" } } };
  }
  return `${JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: props }, null, 2)}\n`;
}
