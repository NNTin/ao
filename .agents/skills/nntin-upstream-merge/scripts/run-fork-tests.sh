#!/usr/bin/env bash
# Run the NNTin fork's test suites (docs/nntin/testing.md). These are the
# acceptance tests for a merge: all three must pass before it is done.
#
#   .agents/skills/nntin-upstream-merge/scripts/run-fork-tests.sh [backend|desktop|mobile]... [--short]
#
# --short skips the daemon test that waits 15 seconds for the expiry sweep.
# Dependencies must be installed: Go, and `npm ci` in frontend/,
# packages/product-ui/ and packages/mobile/.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
cd "$(git rev-parse --show-toplevel)"

short=""
suites=()
for arg in "$@"; do
	case "$arg" in
		--short) short="-short" ;;
		backend | desktop | mobile) suites+=("$arg") ;;
		*) die "Usage: run-fork-tests.sh [backend|desktop|mobile]... [--short]" ;;
	esac
done
[ "${#suites[@]}" -gt 0 ] || suites=(backend desktop mobile)

# On the NUC every heavy command shares one slot and two workers (ao-heavy).
# The npm and npx launchers there queue themselves; go does not.
go_test() {
	if command -v ao-heavy >/dev/null 2>&1; then
		ao-heavy go test -p 2 "$@"
	else
		go test "$@"
	fi
}

# A suite that hangs would keep the shared slot, so each one has a time limit.
# The fork's tests never need the Electron binary; do not let a run fetch it.
limited() {
	if command -v timeout >/dev/null 2>&1; then
		timeout 1200 "$@"
	else
		"$@"
	fi
}
export ELECTRON_SKIP_BINARY_DOWNLOAD=1

failed=()
for suite in "${suites[@]}"; do
	printf '\n== %s\n' "$suite"
	case "$suite" in
		backend) (cd backend && go_test -race -count=1 -timeout=10m $short ./nntin/...) || failed+=("$suite") ;;
		desktop) (cd frontend && limited npx vitest run src/nntin) || failed+=("$suite") ;;
		mobile) (cd packages/mobile && limited npx vitest run nntin) || failed+=("$suite") ;;
	esac
done

printf '\n'
if [ "${#failed[@]}" -eq 0 ]; then
	printf 'Fork suites passed: %s\n' "${suites[*]}"
	exit 0
fi
printf 'Fork suites FAILED: %s\n' "${failed[*]}"
exit 1
