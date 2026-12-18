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

# Upstream's release tags. The fork's remote does not carry them (it had only
# v0.14.10 after the v0.15.8 merge), and without them `git describe` silently
# finds an older release. Fetched once per script run.
fetched_upstream_tags=""
fetch_upstream_tags() {
	[ -n "$fetched_upstream_tags" ] && return 0
	git fetch --quiet --no-tags "$(upstream_source)" '+refs/tags/v*:refs/tags/v*' ||
		die "Could not fetch release tags from $(upstream_source). Set AO_UPSTREAM to a local upstream clone."
	fetched_upstream_tags=1
}

# The upstream release the fork is based on: the newest stable tag that the ref contains.
base_tag() {
	local ref="${1:-HEAD}" exact
	if exact="$(git describe --exact-match --tags --match 'v[0-9]*' --exclude '*-*' "$ref" 2>/dev/null)"; then
		printf '%s\n' "$exact"
		return
	fi
	fetch_upstream_tags
	git describe --tags --match 'v[0-9]*' --exclude '*-*' --abbrev=0 "$ref" 2>/dev/null ||
		die "No upstream release tag (vX.Y.Z) is an ancestor of $ref."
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

# Puts Go on PATH: the one on PATH, else a user install under ~/.local/share
# (where the NUC has it; it has no system Go). scripts/setup.sh says how to
# install one.
ensure_go() {
	command -v go >/dev/null 2>&1 && return 0
	local candidate found=""
	for candidate in "$HOME"/.local/share/go*/go/bin; do
		[ -x "$candidate/go" ] && found="$candidate"
	done
	[ -n "$found" ] || die "Go not found. Run scripts/setup.sh --check for install steps."
	export PATH="$found:$PATH"
}

# Runs Go through the NUC's shared heavy-job slot with two workers, when there is one.
heavy_go() {
	local sub="$1"
	shift
	if command -v ao-heavy >/dev/null 2>&1; then
		ao-heavy go "$sub" -p 2 "$@"
	else
		go "$sub" "$@"
	fi
}
