#!/usr/bin/env bash
# NNTin fork: download the upstream release AppImage the AO image unpacks its
# runtime from (Node ACP runtime, tmux), and check it against the SHA-256 that
# GitHub records for the asset. The version is deploy/nntin/UPSTREAM_VERSION.
#
#   deploy/nntin/fetch-release.sh [DIR]     # default: deploy/nntin/image/.release
#
# GITHUB_TOKEN, when set, raises the API rate limit. GitHub's download hosts
# fail now and then, so the download is retried.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
version="$(tr -d '[:space:]' < "$here/UPSTREAM_VERSION")"
dir="${1:-$here/image/.release}"
asset="agent-orchestrator-linux-x64.AppImage"
api="https://api.github.com/repos/OrchestratorInc/agent-orchestrator/releases/tags/$version"
auth=()
[ -n "${GITHUB_TOKEN:-}" ] && auth=(-H "Authorization: Bearer $GITHUB_TOKEN")

mkdir -p "$dir"
dest="$dir/$asset"
read -r url digest < <(curl -fsSL --retry 3 "${auth[@]}" "$api" | python3 -c '
import json, sys
release = json.load(sys.stdin)
asset = next(a for a in release["assets"] if a["name"] == sys.argv[1])
print(asset["url"], asset["digest"].removeprefix("sha256:"))' "$asset")

if [ -s "$dest" ] && echo "$digest  $dest" | sha256sum -c --quiet - 2>/dev/null; then
	echo "$asset $version: present and verified"
	exit 0
fi
echo "Downloading $asset ($version)"
for attempt in $(seq 1 10); do
	if curl --http1.1 -fsSL "${auth[@]}" -H "Accept: application/octet-stream" -o "$dest.part" "$url"; then
		break
	fi
	echo "  attempt $attempt failed, retrying in 15 s" >&2
	sleep 15
done
[ -s "$dest.part" ] || { echo "download failed" >&2; exit 1; }
echo "$digest  $dest.part" | sha256sum -c --quiet - || { rm -f "$dest.part"; echo "SHA-256 mismatch for $asset" >&2; exit 1; }
mv "$dest.part" "$dest"
echo "$asset $version: downloaded and verified ($digest)"
