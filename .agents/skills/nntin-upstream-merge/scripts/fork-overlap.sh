#!/usr/bin/env bash
# Forecast a merge of an upstream release into the fork: which fork-changed
# files upstream also changed, and which files conflict. The merge is computed
# in memory, so the working tree, the index and every branch stay as they are.
#
#   .agents/skills/nntin-upstream-merge/scripts/fork-overlap.sh v0.15.1
set -euo pipefail
. "$(dirname "$0")/lib.sh"
cd "$(git rev-parse --show-toplevel)"

target="${1:-}"
[ -n "$target" ] || die "Usage: fork-overlap.sh <upstream release tag or ref>"
ensure_ref "$target"

base="$(git merge-base HEAD "$target")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git diff --name-only "$base" HEAD | sort > "$tmp/fork"
git diff --name-only "$base" "$target" | sort > "$tmp/upstream"
comm -12 "$tmp/fork" "$tmp/upstream" > "$tmp/overlap"

printf 'Merge base:       %s (%s)\n' "$(git describe --tags --always "$base")" "$(git log -1 --format=%ad --date=short "$base")"
printf 'Target:           %s (%s), %s commits ahead of the base\n' "$target" "$(git log -1 --format=%ad --date=short "$target")" "$(git rev-list --count "$base".."$target")"
printf 'Fork changed:     %s files\n' "$(wc -l < "$tmp/fork" | tr -d ' ')"
printf 'Upstream changed: %s files\n' "$(wc -l < "$tmp/upstream" | tr -d ' ')"
printf 'Both changed:     %s files\n\n' "$(wc -l < "$tmp/overlap" | tr -d ' ')"

if [ -s "$tmp/overlap" ]; then
	printf 'Files both sides changed (upstream +added -removed, kind):\n'
	while IFS= read -r file; do
		read -r added removed _ < <(git diff --numstat "$base" "$target" -- "$file") || true
		printf '  +%-5s -%-5s %-14s %s\n' "${added:-?}" "${removed:-?}" "$(classify "$file")" "$file"
	done < "$tmp/overlap"
	printf '\n'
fi

# `git merge-tree -h` exits non-zero by design, so read its text, not its status.
case "$(git merge-tree -h 2>&1 || true)" in
	*--write-tree*) ;;
	*) die "This Git cannot compute a merge in memory (needs 2.38+). Run the trial merge in a scratch clone instead." ;;
esac

status=0
git merge-tree --write-tree --name-only --no-messages HEAD "$target" > "$tmp/merge" || status=$?
[ "$status" -le 1 ] || die "git merge-tree failed (exit $status)."
tree="$(head -1 "$tmp/merge")"
tail -n +2 "$tmp/merge" | sed '/^$/d' | sort -u > "$tmp/conflicts"

if [ ! -s "$tmp/conflicts" ]; then
	printf 'Trial merge: no conflicts. Files that merge cleanly can still be wrong; run the audit in SKILL.md.\n'
	exit 0
fi

printf 'Trial merge: %s conflicted file(s) (conflict hunks, kind):\n' "$(wc -l < "$tmp/conflicts" | tr -d ' ')"
total=0
while IFS= read -r file; do
	# A file one side deleted has no merged content to count hunks in.
	hunks="$(git show "$tree:$file" 2>/dev/null | grep -c '^<<<<<<< ' || true)"
	total=$((total + ${hunks:-0}))
	printf '  %3s  %-14s %s\n' "${hunks:--}" "$(classify "$file")" "$file"
done < "$tmp/conflicts"
printf 'Total conflict hunks: %s\n' "$total"
printf '\nHow to resolve each kind: %s/../references/conflict-playbook.md\n' "$(dirname "$0")"
