#!/usr/bin/env bash
# NNTin fork: start an AO host in a container (Kubernetes: charts/ao). Runs as
# root first to prepare the persistent home, then again as the ao user, and ends
# by running the daemon in the foreground. Ported from nntin-labs services/ao.
set -e

export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-/opt/ao-npm}"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$HOME/.local/bin:$PATH" ;;
esac
case ":$PATH:" in
  *":$NPM_CONFIG_PREFIX/bin:"*) ;;
  *) export PATH="$NPM_CONFIG_PREFIX/bin:$PATH" ;;
esac

if [ "$(id -u)" = "0" ]; then
  mkdir -p \
    "$HOME/.claude" \
    "$HOME/.codex" \
    "$HOME/.config" \
    "$HOME/.local/bin" \
    "$HOME/.local/share" \
    "$HOME/.local/state" \
    "$HOME/.npm" \
    "$HOME/.cache" \
    "$NPM_CONFIG_PREFIX"

  chown ao:ao "$HOME" "$NPM_CONFIG_PREFIX"
  # A fresh volume mounts root-owned; the agents run as ao.
  chown -R ao:ao \
    "$HOME/.claude" \
    "$HOME/.codex" \
    "$HOME/.config" \
    "$HOME/.local" \
    "$HOME/.npm" \
    "$HOME/.cache" \
    "$NPM_CONFIG_PREFIX"

  if [ -e "$HOME/.claude.json" ]; then
    chown ao:ao "$HOME/.claude.json"
  fi

  chmod 700 "$HOME/.claude"

  # Scheduler daemon for one-time `at` jobs (`ao send` at a set time). No
  # systemd: atd double-forks into the background. Start it while still root and
  # let the unprivileged ao user submit jobs. On Debian, an explicit at.allow is the allowlist (it takes precedence
  # over at.deny); without it the dropped-privilege ao user cannot use `at`.
  if command -v atd >/dev/null 2>&1; then
    printf 'ao\n' > /etc/at.allow
    chmod 640 /etc/at.allow
    chown root:daemon /etc/at.allow 2>/dev/null || true
    atd
  fi

  exec gosu ao "$0" "$@"
fi

# Git identity for agent commits (only set if missing, so manual
# configuration in the persistent volume wins)
if [ -n "$GIT_USER_NAME" ] && ! git config --global user.name >/dev/null; then
  git config --global user.name "$GIT_USER_NAME"
fi
if [ -n "$GIT_USER_EMAIL" ] && ! git config --global user.email >/dev/null; then
  git config --global user.email "$GIT_USER_EMAIL"
fi

# Defaults for fresh config volumes; existing files are never overwritten.
if [ ! -e "$HOME/.claude/settings.json" ]; then
  cp /opt/ao-seed/claude-settings.json "$HOME/.claude/settings.json"
fi
if [ ! -e "$HOME/.codex/config.toml" ]; then
  cp /opt/ao-seed/codex-config.toml "$HOME/.codex/config.toml"
fi

# Claude Code: native installer into ~/.local/bin (home volume). It updates
# itself atomically from then on. Best effort: AO still starts without it.
if [ ! -x "$HOME/.local/bin/claude" ]; then
  echo "claude: installing Claude Code (native installer)"
  curl -fsSL https://claude.ai/install.sh | bash -s stable \
    || echo "claude: native install failed; AO starts without it" >&2
fi
"$HOME/.local/bin/claude" --version 2>/dev/null | sed 's/^/claude: /' || true

# git over https with GH_TOKEN (gh's credential helper), needed for private clones.
if [ -n "$GH_TOKEN" ] && ! git config --global --get-regexp '^credential\.https://github\.com\.helper' >/dev/null; then
  gh auth setup-git || echo "gh: setup-git failed" >&2
fi

# AO runs Claude Code unattended: skip the first-run theme picker, or every
# new session waits on it. (AO marks its worktrees as trusted itself.)
if [ -x "$HOME/.local/bin/claude" ]; then
  [ -s "$HOME/.claude.json" ] || echo '{}' > "$HOME/.claude.json"
  version="$("$HOME/.local/bin/claude" --version 2>/dev/null | cut -d' ' -f1)"
  if jq --arg v "$version" '
      .hasCompletedOnboarding = true
      | .lastOnboardingVersion = (.lastOnboardingVersion // $v)' \
      "$HOME/.claude.json" > "$HOME/.claude.json.tmp"; then
    cat "$HOME/.claude.json.tmp" > "$HOME/.claude.json"
  fi
  rm -f "$HOME/.claude.json.tmp"
fi

# aogram MCP server (message_owner) for Claude Code and Codex, when the
# deployment mounts its server at /opt/aogram-mcp. Best effort.
/usr/local/bin/aogram-mcp-register || echo "aogram-mcp: registration failed" >&2

# Deployment-specific setup (the chart's initScripts), run as ao in name order.
# Best effort: a failing hook is reported and AO still starts.
for hook in /opt/ao-init.d/*; do
  [ -f "$hook" ] || continue
  echo "init: $(basename "$hook")"
  bash "$hook" || echo "init: $(basename "$hook") failed" >&2
done

# Clear a stale run file: on a container restart its PID belongs to the dead
# previous daemon. Nothing is running yet (this script becomes the daemon).
rm -f "$HOME/.ao/running.json"

# Once the daemon is ready: turn on the remote listener (port 3011; the ingress,
# aogram and the apps reach it; Authentik and device tokens only) and apply the
# versioned project config (clone repos, add/update projects, start orchestrators).
(
  for _ in $(seq 1 120); do
    curl -fsS "http://127.0.0.1:${AO_PORT:-3001}/readyz" >/dev/null 2>&1 && break
    sleep 2
  done
  /opt/ao-host/resources/daemon/ao remote-host enable >/dev/null \
    && echo "remote listener: enabled" || echo "remote listener: enable failed" >&2
  if [ -f /opt/ao-config/projects.yaml ]; then
    /usr/local/bin/ao-sync-projects || echo "ao-sync-projects: failed" >&2
  fi
) &

# The daemon runs in the foreground as the container's main process. tmux and
# the agents it starts outlive a daemon restart; the next daemon adopts them.
export PATH="$HOME/.local/bin:$HOME/.ao/bin:$PATH:/opt/ao-host/resources/acp-runtime/node/bin"
exec /opt/ao-host/resources/daemon/ao daemon
