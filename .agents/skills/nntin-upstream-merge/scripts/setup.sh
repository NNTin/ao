#!/usr/bin/env bash
# Prepare a checkout for a merge: check the toolchain and install the npm
# dependencies every later step needs. Run it before step 2, and again after
# the merge, because upstream's lockfiles change.
#
#   .agents/skills/nntin-upstream-merge/scripts/setup.sh [--check]
#
# --check only reports what is missing. Nothing here downloads Go; if it is
# missing, the script prints how to install the version backend/go.mod needs.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
cd "$(git rev-parse --show-toplevel)"

check_only=""
[ "${1:-}" = "--check" ] && check_only=1

problems=0
want_go="$(sed -n 's/^go \([0-9.]*\)$/\1/p' backend/go.mod)"
go_bin="$(command -v go || true)"
if [ -z "$go_bin" ]; then
	# Where the 2026-12-01 merge installed it on the NUC.
	for candidate in "$HOME"/.local/share/go*/go/bin/go; do
		[ -x "$candidate" ] && go_bin="$candidate"
	done
fi
if [ -z "$go_bin" ]; then
	problems=1
	cat <<EOF
Go: missing (backend/go.mod wants $want_go). Install the official build, then put it on PATH:
  d=\$(mktemp -d) && cd "\$d"
  curl -fsSLO https://go.dev/dl/go$want_go.linux-amd64.tar.gz
  # compare: sha256sum go$want_go.linux-amd64.tar.gz  with the sha256 listed on https://go.dev/dl/
  mkdir -p ~/.local/share/go$want_go && tar -C ~/.local/share/go$want_go -xzf go$want_go.linux-amd64.tar.gz
  export PATH=~/.local/share/go$want_go/go/bin:\$PATH
EOF
else
	printf 'Go:   %s (%s; backend/go.mod wants %s, newer toolchains download by themselves)\n' \
		"$("$go_bin" version | awk '{print $3}')" "$go_bin" "$want_go"
	case ":$PATH:" in
		*":$(dirname "$go_bin"):"*) ;;
		*) printf '      Not on PATH. Run: export PATH=%s:$PATH\n' "$(dirname "$go_bin")" ;;
	esac
fi
printf 'Node: %s (CI uses 24; one desktop test is known to time out on 22, see the playbook)\n' "$(node --version 2>/dev/null || echo missing)"
command -v ao-heavy >/dev/null 2>&1 || printf 'ao-heavy: not found. Fine off the NUC; on the NUC every heavy command must go through it.\n'

# The root holds openapi-typescript for `npm run api`.
export ELECTRON_SKIP_BINARY_DOWNLOAD=1
for dir in . frontend packages/product-ui packages/mobile; do
	if [ -n "$check_only" ]; then
		[ -d "$dir/node_modules" ] && state=installed || { state=missing; problems=1; }
		printf 'npm:  %-22s %s\n' "$dir" "$state"
		continue
	fi
	printf 'npm ci in %s\n' "$dir"
	if ! (cd "$dir" && timeout 1200 npm ci --no-audit --no-fund --loglevel=error); then
		printf 'npm ci failed in %s\n' "$dir"
		problems=1
	fi
done
exit "$problems"
