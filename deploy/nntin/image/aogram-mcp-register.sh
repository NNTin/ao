#!/usr/bin/env bash
# Register the aogram MCP server (message_owner) for Claude Code and Codex, user scope.
#
# The server lets AO orchestrators message the owner in Telegram through aogram
# (projects/aogram, docs/design.md). It is installed at /opt/aogram-mcp by the image
# and offers its tool only to orchestrator sessions (AO_SESSION_ID, run in an
# orchestrator worktree).
#
# Runs as the ao user, from the entrypoint on every container start (idempotent: the
# entries are replaced), or by hand:
#   kubectl exec deploy/ao -- gosu ao /usr/local/bin/aogram-mcp-register
# Needs AOGRAM_INBOUND_SECRET (and optionally AOGRAM_URL) in the environment; without
# the secret it does nothing. Running sessions pick the server up when their agent
# process restarts.
set -euo pipefail

SERVER=/opt/aogram-mcp/server.py
URL="${AOGRAM_URL:-http://aogram:8080}"

if [ -z "${AOGRAM_INBOUND_SECRET:-}" ]; then
  echo "aogram-mcp: AOGRAM_INBOUND_SECRET not set, not registering" >&2
  exit 0
fi
if [ ! -f "$SERVER" ]; then
  echo "aogram-mcp: $SERVER missing, not registering" >&2
  exit 0
fi

# Claude Code passes its own environment (AO_SESSION_ID, AO_PROJECT_ID, ...) to stdio
# servers; the -e values are added on top.
claude mcp remove --scope user aogram >/dev/null 2>&1 || true
# The name goes before -e: -e takes several values and would swallow it.
claude mcp add --scope user aogram \
  -e "AOGRAM_URL=$URL" \
  -e "AOGRAM_INBOUND_SECRET=$AOGRAM_INBOUND_SECRET" \
  -- python3 "$SERVER" >/dev/null
echo "aogram-mcp: registered for Claude Code"

# Codex starts MCP servers with a filtered environment; env_vars forwards AO's
# session variables by name.
codex mcp remove aogram >/dev/null 2>&1 || true
codex mcp add \
  --env "AOGRAM_URL=$URL" \
  --env "AOGRAM_INBOUND_SECRET=$AOGRAM_INBOUND_SECRET" \
  aogram -- python3 "$SERVER" >/dev/null
CODEX_CONFIG="${CODEX_HOME:-$HOME/.codex}/config.toml"
python3 - "$CODEX_CONFIG" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
line = 'env_vars = ["AO_SESSION_ID", "AO_PROJECT_ID"]\n'
header = re.search(r"^\[mcp_servers\.aogram\]\n", text, re.M)
if header is None:
    sys.exit("aogram-mcp: [mcp_servers.aogram] not found in " + path)
if "env_vars" not in text[header.end():].split("\n[", 1)[0]:
    text = text[:header.end()] + line + text[header.end():]
# Codex asks for approval before every MCP tool call; non-interactive sessions would
# refuse. Pre-approve only message_owner.
if "[mcp_servers.aogram.tools.message_owner]" not in text:
    text = text.rstrip("\n") + '\n\n[mcp_servers.aogram.tools.message_owner]\napproval_mode = "approve"\n'
open(path, "w").write(text)
PY
echo "aogram-mcp: registered for Codex"
