#!/usr/bin/env bash
# --install-only updates a running container without restarting agent sessions.
set -euo pipefail
source_dir=/opt/ao-resource-guard
if [[ "$(id -u)" != 0 ]]; then
  printf 'AO resource launcher setup requires the container root user.\n' >&2
  exit 1
fi
for executable in flock ionice nice taskset; do
  command -v "$executable" >/dev/null
done
test -x /usr/bin/python3
test -f /usr/local/lib/node_modules/corepack/dist/pnpm.js
install -m 755 "$source_dir/ao-heavy" /usr/local/bin/ao-heavy
install -m 755 "$source_dir/ao-resource-command" /usr/local/bin/ao-resource-command
# A fresh home volume may lack ~/.local (it is only seeded from the image when
# the volume starts out empty).
install -d -o ao -g ao /home/ao/.local /home/ao/.local/bin /home/ao/.local/state
install -d -m 775 -o ao -g ao /home/ao/.local/state/ao-resource-guard
touch /home/ao/.local/state/ao-resource-guard/heavy.lock
chown ao:ao /home/ao/.local/state/ao-resource-guard/heavy.lock
chmod 660 /home/ao/.local/state/ao-resource-guard/heavy.lock
for name in npm npx pnpm make; do
  ln -sfn /usr/local/bin/ao-resource-command "/usr/local/bin/$name"
done
if [[ -f /home/ao/.local/bin/pnpm && ! -L /home/ao/.local/bin/pnpm ]]; then
  if [[ ! -e /home/ao/.local/state/ao-resource-guard/pnpm.before-resource-guard ]]; then
    cp -p /home/ao/.local/bin/pnpm /home/ao/.local/state/ao-resource-guard/pnpm.before-resource-guard
  fi
fi
ln -sfn /usr/local/bin/ao-resource-command /home/ao/.local/bin/pnpm
# Teach agents to use the same slot for direct scripts that have no package launcher.
/usr/bin/python3 - <<'PY'
from pathlib import Path
import os
block = """<!-- ao-resource-budget:start -->
## NUC resource budget
Run at most one heavy build, full test suite, dependency install, benchmark or simulation at a time across all AO projects.
Use ao-heavy COMMAND for direct Node/Python/native simulation or build commands; common npm/pnpm/npx/make launchers already enter this shared queue.
Use at most two workers/jobs per heavy command. Do not bypass the queue, launch detached heavy jobs, or override its worker and thread budgets.
Keep long-lived dev/dashboard servers outside the heavy-job queue.
<!-- ao-resource-budget:end -->
"""
for name in ['/home/ao/AGENTS.md', '/home/ao/.claude/CLAUDE.md']:
    path = Path(name)
    old = path.read_text() if path.exists() else ''
    if '<!-- ao-resource-budget:start -->' not in old:
        path.write_text(old.rstrip() + ('\n\n' if old.strip() else '') + block)
    os.chown(path, 1001, 1001)
PY
if [[ "${1:-}" == "--install-only" ]]; then
  exit 0
fi
exec /usr/local/bin/entrypoint.sh "$@"
