#!/usr/bin/env bash
# Forecast a merge of an upstream release into the fork: which fork-changed
# files upstream also changed, and which files conflict. The current checkout
# stays untouched. Older Git versions use a temporary detached worktree.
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
trial=""
cleanup() {
	if [ -n "$trial" ]; then
		git worktree remove --force "$trial" || return
	fi
	rm -rf "$tmp"
}
trap cleanup EXIT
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

# What upstream did to the files the fork edits (inventory rows of kind "edit"):
# the commits to read before resolving, and files it moved or deleted, whose
# fork hunks must move with them.
inventory="$(dirname "$0")/../references/fork-inventory.md"
sed -n 's/^| `\([^`]*\)` | edit |.*/\1/p' "$inventory" > "$tmp/edited"
if [ -s "$tmp/edited" ]; then
	mapfile -t edited < "$tmp/edited"
	git log --oneline --no-merges "$base".."$target" -- "${edited[@]}" > "$tmp/commits"
	# main.ts, daemon.go and the locales change in nearly every commit; list the
	# ones about what the fork changes. Read their pull requests before resolving.
	grep -iE 'remote|auth|pair|device|token|identity|password|credential|sign.?in|lockout|connect|tunnel|oidc' "$tmp/commits" > "$tmp/relevant" || true
	printf 'Upstream commits touching fork-edited files: %s, of which about remote access or sign-in: %s\n' \
		"$(wc -l < "$tmp/commits" | tr -d ' ')" "$(wc -l < "$tmp/relevant" | tr -d ' ')"
	sed 's/^/  /' "$tmp/relevant"
	git diff --name-status -M "$base" "$target" -- "${edited[@]}" | grep -E '^(D|R)' > "$tmp/moved" || true
	if [ -s "$tmp/moved" ]; then
		printf 'Fork-edited files upstream deleted or renamed (move the hunks, update the inventory):\n'
		sed 's/^/  /' "$tmp/moved"
	fi
	printf '\n'
fi

# A locale upstream adds merges cleanly but lacks the fork's key.
comm -13 <(git ls-tree --name-only "$base" frontend/src/renderer/i18n/ | sort) \
	<(git ls-tree --name-only "$target" frontend/src/renderer/i18n/ | sort) | grep '\.json$' > "$tmp/locales" || true
if [ -s "$tmp/locales" ]; then
	printf 'New locale files (add remote.authentikHint by hand):\n'
	sed 's/^/  /' "$tmp/locales"
	printf '\n'
fi

# `git merge-tree -h` exits non-zero by design, so read its text, not its status.
case "$(git merge-tree -h 2>&1 || true)" in
	*--write-tree*)
		status=0
		git merge-tree --write-tree --name-only --no-messages HEAD "$target" > "$tmp/merge" || status=$?
		[ "$status" -le 1 ] || die "git merge-tree failed (exit $status)."
		tree="$(head -1 "$tmp/merge")"
		tail -n +2 "$tmp/merge" | sed '/^$/d' | sort -u > "$tmp/conflicts"
		;;
	*)
		printf 'Using a temporary worktree for this Git version.\n'
		git -c submodule.recurse=false worktree add --quiet --detach "$tmp/trial" HEAD
		trial="$tmp/trial"
		if ! git -C "$trial" -c submodule.recurse=false merge --no-ff --no-commit "$target" > "$tmp/merge" 2>&1; then
			git -C "$trial" diff --name-only --diff-filter=U | sort -u > "$tmp/conflicts"
			[ -s "$tmp/conflicts" ] || die "$(cat "$tmp/merge")"
		else
			: > "$tmp/conflicts"
		fi
		;;
esac

if [ ! -s "$tmp/conflicts" ]; then
	printf 'Trial merge: no conflicts. Files that merge cleanly can still be wrong; run the audit in SKILL.md.\n'
	exit 0
fi

printf 'Trial merge: %s conflicted file(s) (conflict hunks, kind):\n' "$(wc -l < "$tmp/conflicts" | tr -d ' ')"
total=0
while IFS= read -r file; do
	# A file one side deleted has no merged content to count hunks in.
	if [ -n "$trial" ]; then
		hunks="$(grep -c '^<<<<<<< ' "$trial/$file" 2>/dev/null || true)"
	else
		hunks="$(git show "$tree:$file" 2>/dev/null | grep -c '^<<<<<<< ' || true)"
	fi
	total=$((total + ${hunks:-0}))
	printf '  %3s  %-14s %s\n' "${hunks:--}" "$(classify "$file")" "$file"
done < "$tmp/conflicts"
printf 'Total conflict hunks: %s\n' "$total"
printf '\nHow to resolve each kind: %s/../references/conflict-playbook.md\n' "$(dirname "$0")"
