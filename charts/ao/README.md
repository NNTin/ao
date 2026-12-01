# AO host chart (NNTin fork)

Runs one Agent Orchestrator host: the daemon built from this fork, the agents it
starts (Claude Code, Codex) and their tmux sessions, in one pod with a persistent
home volume. Requires Kubernetes 1.36.

This chart owns only application resources: a Deployment, the remote listener's
Service, the home volume's claim and a ConfigMap. Routing (`ao.nntin.xyz`),
TLS, network policy, namespaces and credentials are managed separately, in
`NNTin/lair.nntin.xyz`.

## Images and versions

Charts published by `.github/workflows/nntin-release.yml` embed the digest of
the image built in the same run, so they install without image values. Every
push to `main` publishes `oci://ghcr.io/nntin/charts/ao` version
`0.1.0-main.<run>`; the highest version is the newest build. Set
`imagePullSecrets` (`ghcr-read` in lair), since the packages are private.

## Values that matter

- `remoteAuth`: `oidc` (default) accepts Authentik access tokens and paired
  device tokens only. Set `audiences` to the client ids of the apps' and
  aogram's Authentik providers, and `trustedProxies` to the ingress pods' CIDR,
  so lockouts count each visitor rather than the ingress.
- `secretEnv.name`: a Secret passed as environment, with `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GH_TOKEN`,
  `AOGRAM_INBOUND_SECRET`, `AOGRAM_URL`.
- `persistence`: `/home/ao` holds `~/.ao` (AO's state and host identity, so
  paired apps stay paired), the worktrees and the agents' logins. The claim the
  chart creates is kept on uninstall; set `existingClaim` for one managed
  outside the chart.
- `projects`: the contents of `projects.yaml`, applied once the daemon is ready
  (clone, add or update projects, start orchestrators).
- `initScripts`, `extraVolumes`, `extraVolumeMounts`: deployment-specific
  setup, e.g. aogram's MCP server mounted at `/opt/aogram-mcp`, which the image
  registers for Claude Code and Codex when `AOGRAM_INBOUND_SECRET` is set.

The pod starts as root to prepare the home volume and `atd`, then runs AO as
uid 1001. Only port 3011, the authenticated remote listener, is exposed; the
daemon's own port 3001 stays on loopback.

`deploy/nntin/check-chart.sh` lints the chart and checks this contract.
