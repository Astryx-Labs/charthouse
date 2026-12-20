{{- define "agent.name" -}}
{{- default "charthouse-agent" .Values.nameOverride | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" -}}
{{- else if contains (include "agent.name" .) .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "agent.name" .) | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "agent.tag" -}}
{{- .Values.image.tag | default .Chart.AppVersion -}}
{{- end -}}

{{- define "agent.selectorLabels" -}}
app.kubernetes.io/name: {{ include "agent.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "agent.labels" -}}
{{ include "agent.selectorLabels" . }}
app.kubernetes.io/part-of: charthouse
app.kubernetes.io/component: agent
app.kubernetes.io/version: {{ include "agent.tag" . | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{- define "agent.hubUrl" -}}
{{- $u := required "hubUrl is required: --set hubUrl=https://charthouse.example.com (the hub's agentHubUrl or publicUrl)" .Values.hubUrl | trimSuffix "/" -}}
{{- if not (regexMatch "^https?://[^/?#]+$" $u) -}}
{{- fail (printf "hubUrl must be an origin like https://charthouse.example.com, got %q" .Values.hubUrl) -}}
{{- end -}}
{{- $u -}}
{{- end -}}

{{- define "agent.tokenSecret" -}}
{{- if .Values.token.existingSecret -}}
{{- .Values.token.existingSecret -}}
{{- else if or .Values.token.value .Values.token.bootstrap -}}
{{- printf "%s-token" (include "agent.fullname" .) -}}
{{- else -}}
{{- fail "Set token.existingSecret (a Secret with the cluster's agent token), token.value, or token.bootstrap (a one-time token from Charthouse)" -}}
{{- end -}}
{{- end -}}

{{- define "agent.tokenKey" -}}
{{- if .Values.token.existingSecret }}{{ .Values.token.existingSecretKey }}{{ else }}token{{ end -}}
{{- end -}}

{{- define "agent.caEnabled" -}}
{{- if or .Values.caBundle.configMap .Values.caBundle.secret }}true{{ end -}}
{{- end -}}

{{/* (dict "ctx" $ "suffix" "crds") -> a ClusterRoleBinding to the agent's ServiceAccount */}}
{{- define "agent.subjects" -}}
subjects:
  - kind: ServiceAccount
    name: {{ include "agent.fullname" . }}
    namespace: {{ .Release.Namespace }}
{{- end -}}
