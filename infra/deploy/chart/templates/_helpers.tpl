{{- define "uber.selector" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/name: {{ .name }}
{{- end }}

{{- define "uber.labels" -}}
{{ include "uber.selector" . }}
app.kubernetes.io/part-of: uber-clone
app.kubernetes.io/version: {{ .root.Values.image.tag | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ .root.Chart.Name }}-{{ .root.Chart.Version }}
{{- end }}

{{- define "uber.image" -}}
{{- $image := .root.Values.image -}}
{{- $repository := required "image.repository is required" $image.repository -}}
{{- $digest := index ($image.digests | default dict) .name -}}
{{- if $digest -}}
{{ $repository }}/{{ .name }}@{{ $digest }}
{{- else -}}
{{ $repository }}/{{ .name }}:{{ required "image.tag is required" $image.tag }}
{{- end -}}
{{- end }}

{{- define "uber.podSecurity" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile: { type: RuntimeDefault }
{{- end }}

{{- define "uber.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end }}

{{- define "uber.postgresEnv" -}}
- { name: DB_SSL_MODE, value: verify-full }
- { name: DB_CA_FILE, value: /etc/postgres-ca/db-ca.pem }
{{- end }}

{{- define "uber.storeEgress" -}}
{{- $store := index .root.Values .store -}}
{{- if not $store.cidrs }}{{ fail (printf "%s.cidrs is required" .store) }}{{ end -}}
- to:
    {{- range $store.cidrs }}
    - ipBlock: { cidr: {{ . }} }
    {{- end }}
  ports:
    - { port: {{ $store.port }}, protocol: TCP }
{{- end }}
