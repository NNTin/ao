#!/usr/bin/env bash
# Where the fork stands: the upstream release it is based on, the fork's own
# commits, and the newest stable upstream release. Changes nothing.
#
#   .agents/skills/nntin-upstream-merge/scripts/fork-status.sh
set -euo pipefail
. "$(dirname "$0")/lib.sh"
cd "$(git rev-parse --show-toplevel)"

base="$(base_tag)"
printf 'Based on:        %s (%s)\n' "$base" "$(git log -1 --format=%ad --date=short "$base")"
printf 'Branch:          %s\n' "$(git branch --show-current || true)"
printf 'Fork commits:    %s on top of %s\n' "$(git rev-list --count "$base"..HEAD)" "$base"
git log --format='                   %h %ad %s' --date=short "$base"..HEAD

dirty="$(git status --porcelain | wc -l | tr -d ' ')"
if [ "$dirty" = 0 ]; then
	printf 'Working tree:    clean\n'
else
	printf 'Working tree:    %s uncommitted change(s). Commit or stash before a merge.\n' "$dirty"
fi

source="$(upstream_source)"
printf 'Upstream source: %s\n' "$source"
# Stable releases are plain vX.Y.Z; nightlies and previews carry a suffix.
stable="$(git ls-remote --tags --refs "$source" 'v[0-9]*' | sed 's#.*refs/tags/##' | grep -v -- '-' | sort -V | tail -5)" ||
	die "Could not list upstream's tags from $source."
latest="$(printf '%s\n' "$stable" | tail -1)"
printf 'Stable releases: %s\n' "$(printf '%s' "$stable" | tr '\n' ' ')"

if [ "$latest" = "$base" ]; then
	printf '\nThe fork is on the newest stable release.\n'
else
	printf '\nNewest stable release: %s. Forecast the merge with:\n  %s/fork-overlap.sh %s\n' "$latest" "$(dirname "$0")" "$latest"
fi
