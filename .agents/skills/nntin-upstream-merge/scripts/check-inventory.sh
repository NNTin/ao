#!/usr/bin/env bash
# Compare references/fork-inventory.md with what the fork really changes.
# The inventory is the map a merge is resolved from, so it must list every
# path that differs from the upstream release the fork is based on, and
# nothing else. Changes nothing; exits 1 when the two disagree.
#
#   .agents/skills/nntin-upstream-merge/scripts/check-inventory.sh
set -euo pipefail
. "$(dirname "$0")/lib.sh"
inventory="$(cd "$(dirname "$0")/../references" && pwd)/fork-inventory.md"
cd "$(git rev-parse --show-toplevel)"
[ -f "$inventory" ] || die "Missing $inventory"

# While a merge is in progress the base is the release being merged in, so the
# inventory can be checked before the merge commit (SKILL.md step 9).
ref=HEAD
git rev-parse --quiet --verify MERGE_HEAD >/dev/null && ref=MERGE_HEAD
base="$(base_tag "$ref")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Everything that differs from the base: committed, uncommitted and new files.
{
	git diff --name-only "$base"
	git ls-files --others --exclude-standard
} | sort -u > "$tmp/changed"

# Inventory rows start with the path in backticks: | `path` | ...
# A path ending in "/" stands for every file below it.
sed -n 's/^| `\([^`]*\)` |.*/\1/p' "$inventory" | sort -u > "$tmp/listed"
[ -s "$tmp/listed" ] || die "No paths found in $inventory. Rows must look like: | \`path\` | ... |"

covered() {
	local file="$1" entry
	while IFS= read -r entry; do
		case "$entry" in
			*/) case "$file" in "$entry"*) return 0 ;; esac ;;
			*) [ "$entry" = "$file" ] && return 0 ;;
		esac
	done < "$tmp/listed"
	return 1
}

in_use() {
	local entry="$1"
	case "$entry" in
		*/) grep -q "^$(printf '%s' "$entry" | sed 's/[][\.*^$]/\\&/g')" "$tmp/changed" ;;
		*) grep -qxF "$entry" "$tmp/changed" ;;
	esac
}

status=0
while IFS= read -r file; do
	covered "$file" && continue
	[ "$status" = 0 ] && printf 'Changed against %s but missing from the inventory:\n' "$base"
	printf '  %s\n' "$file"
	status=1
done < "$tmp/changed"

stale=0
while IFS= read -r entry; do
	in_use "$entry" && continue
	[ "$stale" = 0 ] && printf 'Listed in the inventory but identical to %s (or gone):\n' "$base"
	printf '  %s\n' "$entry"
	stale=1
done < "$tmp/listed"

# The image's runtime comes from this upstream release; it must be the one the fork is based on.
version_file=deploy/nntin/UPSTREAM_VERSION
if [ -f "$version_file" ] && [ "$(tr -d '[:space:]' < "$version_file")" != "$base" ]; then
	printf '%s names %s, but the fork is based on %s. Update it.\n' "$version_file" "$(tr -d '[:space:]' < "$version_file")" "$base"
	stale=1
fi

if [ "$status" = 0 ] && [ "$stale" = 0 ]; then
	printf 'Inventory matches the fork: %s changed path(s) against %s, %s inventory row(s).\n' \
		"$(wc -l < "$tmp/changed" | tr -d ' ')" "$base" "$(wc -l < "$tmp/listed" | tr -d ' ')"
	exit 0
fi
printf '\nUpdate %s so the next merge starts from a true map.\n' "${inventory#"$PWD"/}"
exit 1
