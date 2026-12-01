#!/usr/bin/env sh
set -e

export HOME="${HOME:-/home/ao}"
export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-/opt/ao-npm}"

if [ "$(id -u)" = "0" ]; then
  exec gosu ao "$0" "$@"
fi

command_name="$(basename "$0")"

case "$command_name" in
  ao)
    exec /opt/ao-host/resources/daemon/ao "$@"
    ;;
  claude)
    if [ -x "$HOME/.local/bin/claude" ]; then
      exec "$HOME/.local/bin/claude" "$@"
    fi
    if [ -x "$NPM_CONFIG_PREFIX/bin/claude" ]; then
      exec "$NPM_CONFIG_PREFIX/bin/claude" "$@"
    fi
    echo "claude is not installed: run 'curl -fsSL https://claude.ai/install.sh | bash -s stable' as the ao user" >&2
    exit 127
    ;;
  codex)
    exec "$NPM_CONFIG_PREFIX/bin/codex" "$@"
    ;;
  *)
    echo "Unsupported AO command wrapper: $command_name" >&2
    exit 127
    ;;
esac
