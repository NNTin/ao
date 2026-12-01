#!/usr/bin/env bash
# NNTin fork: lint charts/ao and check its contract. Run by
# .github/workflows/nntin-release.yml before a chart is published; needs Helm 4.
#
#   deploy/nntin/check-chart.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
chart=charts/ao
values=$chart/ci/values.json
kube=1.36.4
render() { helm template ao "$chart" --namespace ao --kube-version "$kube" -f "$values" "$@"; }
fail() { echo "FAIL $*" >&2; exit 1; }

helm lint "$chart" --strict --kube-version "$kube" -f "$values"
rendered=$(render)
if command -v kubeconform >/dev/null; then
	kubeconform -strict -summary -kubernetes-version "$kube" <<<"$rendered"
fi

! helm template ao "$chart" --kube-version "$kube" >/dev/null 2>&1 || fail 'a chart without an image digest rendered'
grep -q 'image: "ghcr.io/nntin/ao@sha256:1111' <<<"$rendered" || fail 'image is not pinned by digest'
grep -q 'enableServiceLinks: false' <<<"$rendered" || fail 'service links would override AO_PORT'
grep -q 'type: Recreate' <<<"$rendered" || fail 'two pods would share one AO home'

grep -A1 'name: AO_REMOTE_AUTH' <<<"$rendered" | grep -q 'value: oidc' || fail 'remote listener is not in OIDC mode'
grep -A1 'name: AO_OIDC_ISSUER' <<<"$rendered" | grep -q '"https://auth.nntin.xyz/application/o/ao-remote/,https://auth.nntin.xyz/application/o/ao-aogram/"' || fail 'issuers not rendered in order'
grep -A1 'name: AO_OIDC_AUDIENCES' <<<"$rendered" | grep -q '"ao-remote-client,ao-aogram-client"' || fail 'audiences not rendered'
grep -A1 'name: AO_TRUSTED_PROXIES' <<<"$rendered" | grep -q '"10.42.0.0/16"' || fail 'trusted proxies not rendered'
! helm template ao "$chart" --kube-version "$kube" -f "$values" --set 'remoteAuth.audiences=null' >/dev/null 2>&1 \
	|| fail 'OIDC mode rendered without audiences'
password=$(render --set remoteAuth.mode=password)
! grep -q 'AO_REMOTE_AUTH' <<<"$password" || fail 'password mode still sets AO_REMOTE_AUTH'

grep -q 'secretRef:' <<<"$rendered" && grep -A1 'secretRef:' <<<"$rendered" | grep -q 'name: ao-env' || fail 'secret environment not referenced'
grep -q 'helm.sh/resource-policy: keep' <<<"$rendered" || fail 'the home volume would be deleted on uninstall'
existing=$(render --set persistence.existingClaim=ao-home-retained)
! grep -q 'kind: PersistentVolumeClaim' <<<"$existing" || fail 'chart created a claim beside existingClaim'
grep -q 'claimName: ao-home-retained' <<<"$existing" || fail 'existingClaim not mounted'

grep -q 'mountPath: /opt/ao-config' <<<"$rendered" || fail 'projects.yaml not mounted'
grep -q 'path: 10-hello.sh' <<<"$rendered" || fail 'init scripts not mounted'
bare=$(render --set projects= --set initScripts=null)
! grep -q 'kind: ConfigMap' <<<"$bare" || fail 'empty config rendered a ConfigMap'

grep -q 'containerPort: 3011' <<<"$rendered" || fail 'remote listener port missing'
! grep -qE '(containerPort|port): 3001' <<<"$rendered" || fail 'the unauthenticated daemon port is exposed'
! grep -qE 'kind: (NetworkPolicy|Namespace|HTTPRoute|Ingress|Secret)$' <<<"$rendered" || fail 'chart renders infrastructure or credentials'
echo 'PASS chart contract'
