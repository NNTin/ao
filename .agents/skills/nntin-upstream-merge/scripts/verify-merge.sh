#!/usr/bin/env bash
# Steps 6 and 8 of SKILL.md in one run: compile, regenerate the API types, run
# the fork suites and the upstream tests nearest the fork. Every step runs,
# even after a failure, and a summary at the end lists each result. Full logs
# stay in a temporary directory, printed at the end.
#
#   .agents/skills/nntin-upstream-merge/scripts/verify-merge.sh [--fast]
#
# --fast stops after the compile steps and the fork suites (about 5 minutes on
# the NUC instead of about 15). Run scripts/setup.sh first. One step at a time,
# each under a time limit, through ao-heavy where there is one.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
cd "$(git rev-parse --show-toplevel)"
ensure_go
export ELECTRON_SKIP_BINARY_DOWNLOAD=1

fast=""
[ "${1:-}" = "--fast" ] && fast=1

# The desktop's upstream tests nearest the fork. Name files: some tests elsewhere
# in src/main need the Electron binary, and on a machine without it a run of the
# whole folder hangs downloading it. Extend this list when a merge moves the
# remote-host code.
DESKTOP_TESTS=(
	src/main/remotes-store.test.ts src/main/remotes-main.test.ts src/main/remotes-ipc.test.ts
	src/main/remote-registry.test.ts src/main/remote-request.test.ts src/main/remote-proxy.test.ts
	src/renderer/components/settings/RemoteHostsSettings.test.tsx src/renderer/hooks/useRemoteHosts.test.tsx
)

# Failures that are not the fork (references/conflict-playbook.md), by test
# name. A failed step whose failing tests all match one is reported as such.
KNOWN_NOT_FORK=(
	'verifies the host once per upstream session, before the credential' # remote-proxy, Node 22
	'renders custom Windows controls and dispatches window actions'      # WindowTitlebar, NUC
	'shows only View and Help in the top menu'                           # WindowTitlebar, NUC
	'shows shell debugging actions only in development'                  # WindowTitlebar, NUC
)

logs="$(mktemp -d "${TMPDIR:-/tmp}/nntin-verify.XXXXXX")"
results=()
failed=0

step() {
	local name="$1" limit="$2" status note=""
	shift 2
	local log="$logs/$(printf '%02d' "$((${#results[@]} + 1))")-${name// /-}.log"
	printf '\n== %s\n' "$name"
	timeout "$limit" "$@" > "$log" 2>&1
	status=$?
	grep -E '^(ok|FAIL|---)|Test Files |Tests  |error TS|Fork suites' "$log" | grep -v 'no test files' | tail -12
	if [ "$status" -eq 0 ]; then
		results+=("PASS  $name")
		return
	fi
	[ "$status" -eq 124 ] && note=" (timed out after ${limit}s)"
	local failing unknown
	failing="$(grep -E '^ +× ' "$log" || true)"
	unknown="$failing"
	for known in "${KNOWN_NOT_FORK[@]}"; do
		unknown="$(printf '%s\n' "$unknown" | grep -vF "$known" || true)"
	done
	if [ -n "$failing" ] && [ -z "$(printf '%s' "$unknown" | tr -d '[:space:]')" ] && [ "$status" -ne 124 ]; then
		note="$note; only failures known not to be the fork (see playbook)"
	else
		failed=1
	fi
	results+=("FAIL  $name$note  [$log]")
}

# Upstream's Go tests read the daemon's environment; the NUC's shell sets the
# fork's OIDC variables, which make upstream's identity test see `auth`.
no_oidc_env=(env -u AO_REMOTE_AUTH -u AO_OIDC_ISSUER -u AO_OIDC_AUDIENCES -u AO_OIDC_CLIENT_ID -u AO_OIDC_REQUIRED_GROUP -u AO_TRUSTED_PROXIES)

step "go build" 1200 bash -c 'cd backend && . ../.agents/skills/nntin-upstream-merge/scripts/lib.sh && heavy_go build ./...'
step "go vet" 1200 bash -c 'cd backend && . ../.agents/skills/nntin-upstream-merge/scripts/lib.sh && heavy_go vet ./nntin/... ./internal/oidcauth/... ./internal/httpd/... && test -z "$(gofmt -l ./nntin ./internal/oidcauth ./internal/httpd ./internal/daemon)"'
step "desktop typecheck" 900 bash -c 'cd frontend && npm run typecheck'
step "mobile typecheck" 900 bash -c 'cd packages/mobile && npm run typecheck'
step "fork suites" 2400 "$(dirname "$0")/run-fork-tests.sh"

if [ -z "$fast" ]; then
	# The fork's only difference in the generated files is the identity probe's
	# auth field, as added lines. Anything else means a hand edit or a stale copy.
	# The release the generated files are compared with: the one being merged, or the base.
	ref=HEAD
	git rev-parse --quiet --verify MERGE_HEAD >/dev/null && ref=MERGE_HEAD
	base="$(base_tag "$ref")" || die "Could not identify the upstream release for API comparison."
	step "regenerate API types" 1200 bash -c '
		base="$1"
		npm run api >/dev/null || exit 1
		if git diff --quiet -- backend/internal/httpd/apispec/openapi.yaml frontend/src/api/schema.ts; then
			echo "generated files are current"
		else
			echo "generated files changed: review and stage them"; git diff --stat -- backend/internal/httpd/apispec/openapi.yaml frontend/src/api/schema.ts
		fi
		diff=$(git diff "$base" -- backend/internal/httpd/apispec/openapi.yaml frontend/src/api/schema.ts | grep "^[-+][^-+]")
		echo "$diff" | grep -q "ControllersIdentityAuth" || { echo "the identity auth field is missing from the generated files"; exit 1; }
		if echo "$diff" | grep -q "^-"; then echo "the generated files remove lines against $base:"; echo "$diff" | grep "^-"; exit 1; fi
		echo "only the fork'"'"'s additions differ from $base"' _ "$base"
	step "upstream Go tests" 1500 "${no_oidc_env[@]}" bash -c 'cd backend && . ../.agents/skills/nntin-upstream-merge/scripts/lib.sh && heavy_go test -count=1 ./internal/httpd/... ./internal/mobilebridge/... ./internal/oidcauth/...'
	step "desktop upstream tests" 900 bash -c 'cd frontend && npx vitest run "$@"' _ "${DESKTOP_TESTS[@]}"
	# Upstream's tests that read source files instead of importing them, the
	# list its CI always runs. They count or scan fork files too: the
	# bare-error ratchet failed on main after the v0.15.8 merge, because the
	# fork's mobile oidc.ts threw plain Errors.
	mapfile -t always_run < <(grep -vE '^[[:space:]]*(#|$)' frontend/scripts/ci-vitest-always-run.txt)
	step "upstream source-reading tests" 900 bash -c 'cd frontend && npx vitest run "$@"' _ "${always_run[@]}"
	# All of lib: a new upstream test can fail at import once it renders a
	# screen that loads lib/oidc.ts (playbook, "upstream-test").
	step "mobile upstream tests" 900 bash -c 'cd packages/mobile && npx vitest run lib'
fi

printf '\nSummary (logs in %s):\n' "$logs"
printf '  %s\n' "${results[@]}"
exit "$failed"
