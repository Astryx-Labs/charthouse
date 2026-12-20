{{/* Names */}}
{{- define "charthouse.name" -}}
{{- default "charthouse" .Values.nameOverride | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{- define "charthouse.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" -}}
{{- else if contains (include "charthouse.name" .) .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "charthouse.name" .) | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "charthouse.secretName" -}}
{{- .Values.secrets.existingSecret | default (printf "%s-secrets" (include "charthouse.fullname" .)) -}}
{{- end -}}

{{- define "charthouse.signingSecretName" -}}
{{- .Values.signingKey.existingSecret | default "charthouse-command-signing" -}}
{{- end -}}

{{- define "charthouse.signingEnabled" -}}
{{- if or .Values.signingKey.generate .Values.signingKey.existingSecret }}true{{ end -}}
{{- end -}}

{{- define "charthouse.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- .Values.serviceAccount.name | default (include "charthouse.fullname" .) -}}
{{- else -}}
{{- .Values.serviceAccount.name | default "default" -}}
{{- end -}}
{{- end -}}

{{/* Labels. Call with (dict "ctx" $ "component" "api") */}}
{{- define "charthouse.selectorLabels" -}}
app.kubernetes.io/name: {{ include "charthouse.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "charthouse.labels" -}}
{{ include "charthouse.selectorLabels" . }}
app.kubernetes.io/part-of: charthouse
app.kubernetes.io/version: {{ include "charthouse.tag" .ctx | quote }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .ctx.Chart.Name .ctx.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{/* URLs: publicUrl is required and the single source for every derived URL. */}}
{{- define "charthouse.publicUrl" -}}
{{- $u := required "publicUrl is required: --set publicUrl=https://charthouse.example.com" .Values.publicUrl | trimSuffix "/" -}}
{{- if not (regexMatch "^https?://[^/?#]+$" $u) -}}
{{- fail (printf "publicUrl must be an origin like https://charthouse.example.com (scheme and host, no path), got %q" .Values.publicUrl) -}}
{{- end -}}
{{- $u -}}
{{- end -}}

{{- define "charthouse.agentHubUrl" -}}
{{- if .Values.agentHubUrl -}}
{{- $u := .Values.agentHubUrl | trimSuffix "/" -}}
{{- if not (regexMatch "^https?://[^/?#]+$" $u) -}}
{{- fail (printf "agentHubUrl must be an origin like https://charthouse-agents.example.com, got %q" .Values.agentHubUrl) -}}
{{- end -}}
{{- $u -}}
{{- else -}}
{{- include "charthouse.publicUrl" . -}}
{{- end -}}
{{- end -}}

{{- define "charthouse.publicHost" -}}
{{- (urlParse (include "charthouse.publicUrl" .)).host | regexFind "^[^:]+" -}}
{{- end -}}

{{- define "charthouse.agentHost" -}}
{{- (urlParse (include "charthouse.agentHubUrl" .)).host | regexFind "^[^:]+" -}}
{{- end -}}

{{/* Images */}}
{{- define "charthouse.tag" -}}
{{- .Values.image.tag | default .Chart.AppVersion -}}
{{- end -}}

{{/* (dict "ctx" $ "component" "api" "suffix" "-api") */}}
{{- define "charthouse.image" -}}
{{- $digest := index .ctx.Values.image.digests .component | default "" -}}
{{- if $digest -}}
{{- printf "%s@%s" .ctx.Values.image.repository $digest -}}
{{- else -}}
{{- printf "%s:%s%s" .ctx.Values.image.repository (include "charthouse.tag" .ctx) .suffix -}}
{{- end -}}
{{- end -}}

{{/* Profiles: replicas and resources per component. */}}
{{- define "charthouse.profiles" -}}
default:
  api:
    replicas: 2
    resources: { requests: { cpu: 100m, memory: 256Mi }, limits: { memory: 1Gi } }
  migrate:
    resources: { requests: { cpu: 50m, memory: 64Mi }, limits: { memory: 256Mi } }
  web:
    replicas: 2
    resources: { requests: { cpu: 50m, memory: 192Mi }, limits: { memory: 768Mi } }
  renderer:
    replicas: 2
    resources: { requests: { cpu: 100m, memory: 128Mi }, limits: { cpu: "1", memory: 768Mi, ephemeral-storage: 64Mi } }
  scanner:
    persistence: false
    resources: { requests: { cpu: 200m, memory: 512Mi }, limits: { cpu: "2", memory: 3Gi, ephemeral-storage: 256Mi } }
  postgres:
    resources: { requests: { cpu: 100m, memory: 256Mi }, limits: { memory: 1Gi } }
small:
  api:
    replicas: 1
    resources: { requests: { cpu: 50m, memory: 192Mi }, limits: { memory: 768Mi } }
  migrate:
    resources: { requests: { cpu: 20m, memory: 64Mi }, limits: { memory: 256Mi } }
  web:
    replicas: 1
    resources: { requests: { cpu: 20m, memory: 128Mi }, limits: { memory: 512Mi } }
  renderer:
    replicas: 1
    resources: { requests: { cpu: 50m, memory: 96Mi }, limits: { cpu: "1", memory: 512Mi, ephemeral-storage: 64Mi } }
  scanner:
    persistence: true
    resources: { requests: { cpu: 100m, memory: 384Mi }, limits: { cpu: "1", memory: 2Gi, ephemeral-storage: 256Mi } }
  postgres:
    resources: { requests: { cpu: 50m, memory: 128Mi }, limits: { memory: 512Mi } }
{{- end -}}

{{- define "charthouse.profile" -}}
{{- $all := include "charthouse.profiles" . | fromYaml -}}
{{- if not (hasKey $all .Values.profile) -}}
{{- fail (printf "profile must be default or small, got %q" .Values.profile) -}}
{{- end -}}
{{- index $all .Values.profile | toYaml -}}
{{- end -}}

{{/* (dict "ctx" $ "component" "api") -> replicas */}}
{{- define "charthouse.replicas" -}}
{{- $p := include "charthouse.profile" .ctx | fromYaml -}}
{{- $v := index .ctx.Values .component -}}
{{- if kindIs "invalid" $v.replicas -}}{{ (index $p .component).replicas | default 1 }}{{- else -}}{{ $v.replicas }}{{- end -}}
{{- end -}}

{{/* (dict "ctx" $ "component" "api" "values" .Values.api) -> resources yaml */}}
{{- define "charthouse.resources" -}}
{{- $p := include "charthouse.profile" .ctx | fromYaml -}}
{{- if .values.resources -}}{{ toYaml .values.resources }}{{- else -}}{{ toYaml (index $p .component).resources }}{{- end -}}
{{- end -}}

{{- define "charthouse.scannerPersistence" -}}
{{- $p := include "charthouse.profile" . | fromYaml -}}
{{- if kindIs "invalid" .Values.scanner.persistence.enabled -}}
{{- if $p.scanner.persistence }}true{{ end -}}
{{- else if .Values.scanner.persistence.enabled -}}true{{- end -}}
{{- end -}}

{{/* Pod scaffolding shared by every component. (dict "ctx" $ "component" "api" "replicas" 2 "spread" list) */}}
{{- define "charthouse.podCommon" -}}
{{- $ctx := .ctx -}}
serviceAccountName: {{ include "charthouse.serviceAccountName" $ctx }}
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  {{- toYaml $ctx.Values.podSecurityContext | nindent 2 }}
{{- with $ctx.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $ctx.Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $ctx.Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $ctx.Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- if .spread }}
topologySpreadConstraints:
  {{- toYaml .spread | nindent 2 }}
{{- else if gt (int .replicas) 1 }}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "charthouse.selectorLabels" (dict "ctx" $ctx "component" .component) | nindent 8 }}
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "charthouse.selectorLabels" (dict "ctx" $ctx "component" .component) | nindent 8 }}
{{- end }}
{{- end -}}

{{- define "charthouse.podMeta" -}}
labels:
  {{- include "charthouse.labels" . | nindent 2 }}
  {{- with .ctx.Values.podLabels }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- with .ctx.Values.podAnnotations }}
annotations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* A map of extra env as EnvVar items. */}}
{{- define "charthouse.envMap" -}}
{{- range $k, $v := . }}
- name: {{ $k }}
  value: {{ $v | toString | quote }}
{{- end }}
{{- end -}}

{{/* The CA bundle volume, when set. */}}
{{- define "charthouse.caVolume" -}}
{{- if .Values.caBundle.configMap }}
- name: ca-bundle
  configMap:
    name: {{ .Values.caBundle.configMap }}
    items: [{ key: {{ .Values.caBundle.key }}, path: {{ .Values.caBundle.key }} }]
{{- else if .Values.caBundle.secret }}
- name: ca-bundle
  secret:
    secretName: {{ .Values.caBundle.secret }}
    items: [{ key: {{ .Values.caBundle.key }}, path: {{ .Values.caBundle.key }} }]
{{- end }}
{{- end -}}

{{- define "charthouse.caEnabled" -}}
{{- if or .Values.caBundle.configMap .Values.caBundle.secret }}true{{ end -}}
{{- end -}}

{{/* Postgres connection env for the API, migrate and the owner Job. */}}
{{- define "charthouse.databaseEnv" -}}
{{- if .Values.postgres.bundled }}
- name: POSTGRES_PASSWORD
  valueFrom: { secretKeyRef: { name: {{ include "charthouse.secretName" . }}, key: POSTGRES_PASSWORD } }
- name: DATABASE_URL
  value: {{ printf "postgresql://%s:$(POSTGRES_PASSWORD)@%s-postgres:5432/%s" .Values.postgres.username (include "charthouse.fullname" .) .Values.postgres.database | quote }}
{{- else if .Values.postgres.external.existingSecret }}
- name: DATABASE_URL
  valueFrom: { secretKeyRef: { name: {{ .Values.postgres.external.existingSecret }}, key: {{ .Values.postgres.external.existingSecretKey }} } }
{{- else if .Values.postgres.external.url }}
- name: DATABASE_URL
  valueFrom: { secretKeyRef: { name: {{ include "charthouse.secretName" . }}, key: DATABASE_URL } }
{{- else }}
{{- fail "postgres.bundled is false: set postgres.external.existingSecret (recommended) or postgres.external.url" }}
{{- end }}
{{- end -}}

{{/* internalEndpoints: the CHARTHOUSE_FETCH_ALLOW_PRIVATE value. */}}
{{- define "charthouse.fetchAllowPrivate" -}}
{{- $items := list -}}
{{- range $i, $e := .Values.internalEndpoints -}}
{{- $items = append $items (required (printf "internalEndpoints[%d].allow is required" $i) $e.allow) -}}
{{- end -}}
{{- join "," $items -}}
{{- end -}}
