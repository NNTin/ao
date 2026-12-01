# Shared helpers for the nntin-upstream-merge scripts. Source this file; do not run it.
# shellcheck shell=bash

UPSTREAM_URL="https://github.com/OrchestratorInc/agent-orchestrator"

die() {
	printf '%s\n' "$*" >&2
	exit 1
}

# Where upstream is fetched from. AO_UPSTREAM may name a local clone to save
# the download; the scripts only ever read from it.
upstream_source() {
	if [ -n "${AO_UPSTREAM:-}" ]; then
		printf '%s\n' "$AO_UPSTREAM"
	elif git remote get-url upstream >/dev/null 2>&1; then
		printf 'upstream\n'
	else
		printf '%s\n' "$UPSTREAM_URL"
	fi
}

# The upstream release the fork is based on: the newest stable tag that HEAD contains.
base_tag() {
	git describe --tags --match 'v[0-9]*' --exclude '*-*' --abbrev=0 "${1:-HEAD}" 2>/dev/null ||
		die "No upstream release tag (vX.Y.Z) is an ancestor of ${1:-HEAD}. Fetch upstream's tags first."
}

# Makes a ref available locally, fetching a release tag from upstream when needed.
ensure_ref() {
	local ref="$1"
	git rev-parse --verify --quiet "$ref^{commit}" >/dev/null && return 0
	case "$ref" in
		v[0-9]*) git fetch --quiet --no-tags "$(upstream_source)" "refs/tags/$ref:refs/tags/$ref" ||
			die "Could not fetch $ref from $(upstream_source)." ;;
		*) die "Unknown ref $ref. Fetch it first, or name a release tag such as v0.15.1." ;;
	esac
}

# What to do with a conflicted or overlapping path. Details: references/conflict-playbook.md.
classify() {
	case "$1" in
		backend/internal/httpd/apispec/openapi.yaml | frontend/src/api/schema.ts) printf 'generated' ;;
		*package-lock.json | *go.sum | *go.work.sum) printf 'lockfile' ;;
		frontend/src/renderer/i18n/*.json) printf 'translations' ;;
		*_test.go | *.test.ts | *.test.tsx | *.test.mjs) printf 'upstream-test' ;;
		*) printf 'source' ;;
	esac
}
