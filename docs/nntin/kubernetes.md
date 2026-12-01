# AO on Kubernetes (NNTin fork)

This fork publishes what a Kubernetes cluster needs to run an AO host; the
cluster's side (Flux, routing for `ao.nntin.xyz`, secrets, volumes, migration
from the Compose host in nntin-labs) lives in `NNTin/lair.nntin.xyz`.

| Artifact | Where | Built from |
| --- | --- | --- |
| Image | `ghcr.io/nntin/ao:sha-<commit>` (and `:main`) | `deploy/nntin/image/Dockerfile` |
| Chart | `oci://ghcr.io/nntin/charts/ao`, version `0.1.0-main.<run>` | `charts/ao/` |
| Android APK | release `android-v<version>-<run>` of this repository | `packages/mobile` |

`.github/workflows/nntin-release.yml` publishes the image and the chart on
every push to `main` that touches the daemon or these files. The chart it
pushes embeds the digest of the image built in the same run, so a cluster only
has to follow the chart: Flux tracks `0.1.0-main.<run>` by semver, the highest
run being the newest build, as it does for my-home and CanFactory. Both
packages are private; the cluster pulls with the `ghcr-read` secret.

## The image

One AO host, ported from the Compose image in nntin-labs (`services/ao`):

- the daemon, built from this fork (`backend/`), so the remote listener takes
  Authentik and device tokens (`docs/nntin/authentik-remote-auth.md`);
- AO's Node ACP runtime and tmux, from the upstream release AppImage named in
  `deploy/nntin/UPSTREAM_VERSION`, downloaded and checked against GitHub's
  SHA-256 by `deploy/nntin/fetch-release.sh`;
- git, gh, Codex, the libraries Playwright browsers need, `atd`, and the
  resource guard (`ao-heavy`, which queues heavy npm/make commands);
- the entrypoint: prepares the home volume, installs Claude Code into it on the
  first start, registers aogram's MCP server when one is mounted, runs the
  chart's init scripts, starts the daemon, enables the remote listener on 3011
  and applies `projects.yaml`.

Build it locally from the repository root:

```bash
deploy/nntin/fetch-release.sh
docker build -f deploy/nntin/image/Dockerfile -t ao .
```

## The chart

See [`charts/ao/README.md`](../../charts/ao/README.md) for its values. In short:
one pod (Recreate), the home volume kept on uninstall, only the authenticated
remote listener exposed, credentials by Secret reference. Check it with
`deploy/nntin/check-chart.sh`.

## After an upstream merge

Update `deploy/nntin/UPSTREAM_VERSION` with the release the fork now is based
on (`.agents/skills/nntin-upstream-merge`, step 9, checks it); pushing `main`
then publishes the new image, chart and APK.
