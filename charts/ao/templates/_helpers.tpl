{{- define "ao.labels" -}}
app.kubernetes.io/name: ao
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
{{- define "ao.selector" -}}
app.kubernetes.io/name: ao
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}
{{- define "ao.image" -}}
{{- if not .Values.image.digest }}{{ fail "image.digest is required: charts deploy only stamped image digests" }}{{ end -}}
{{ printf "%s@%s" .Values.image.repository .Values.image.digest | quote }}
{{- end }}
{{- define "ao.claim" -}}
{{ .Values.persistence.existingClaim | default (printf "%s-home" .Release.Name) }}
{{- end }}
