# NNTin fork: the AO host image for Kubernetes (charts/ao). Build from the
# repository root:
#
#   deploy/nntin/fetch-release.sh deploy/nntin/image/.release   # upstream runtime, verified
#   docker build -f deploy/nntin/image/Dockerfile -t ao .
#
# The daemon is built from this fork (Authentik sign-in on the remote listener);
# the Node ACP runtime and tmux come from the upstream release named in
# deploy/nntin/UPSTREAM_VERSION, which the fork is based on. Ported from the
# Compose image in nntin-labs (services/ao/Dockerfile).

ARG GO_VERSION=1.27.4

FROM golang:${GO_VERSION}-bookworm AS ao-daemon
COPY backend/ /src/backend/
COPY deploy/nntin/UPSTREAM_VERSION /src/UPSTREAM_VERSION
WORKDIR /src/backend
RUN --mount=type=cache,target=/root/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    version="$(cat /src/UPSTREAM_VERSION)" \
    && CGO_ENABLED=0 go build -trimpath \
      -ldflags "-X github.com/aoagents/agent-orchestrator/backend/internal/cli.Version=${version#v} -X github.com/aoagents/agent-orchestrator/backend/internal/cli.Date=$(date -u +%FT%TZ)" \
      -o /out/ao ./cmd/ao \
    && /out/ao version

# The upstream runtime, unpacked from the release AppImage that
# deploy/nntin/fetch-release.sh downloaded and checked against its SHA-256.
FROM debian:bookworm-slim AS ao-runtime
COPY deploy/nntin/image/.release/agent-orchestrator-linux-x64.AppImage /tmp/ao.AppImage
RUN cd /tmp && chmod +x ao.AppImage && ./ao.AppImage --appimage-extract >/dev/null \
    && mkdir -p /opt/ao-host/resources \
    && cp -R squashfs-root/resources/daemon squashfs-root/resources/acp-runtime squashfs-root/resources/tmux /opt/ao-host/resources/

FROM node:22-bookworm

# Agent runtime: git/tmux for sessions, gh for pull requests, at/atd for
# scheduled `ao send` jobs, util-linux and python3 for the resource guard.
RUN apt-get update && apt-get install -y --no-install-recommends \
    git tmux curl jq gosu at openssh-client ca-certificates util-linux python3 \
    && rm -rf /var/lib/apt/lists/*

# System libraries for Playwright browsers that agents install per workspace.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 \
    libnspr4 libnss3 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 xvfb \
    fonts-noto-color-emoji fonts-unifont xfonts-scalable fonts-liberation fonts-ipafont-gothic \
    fonts-wqy-zenhei fonts-tlwg-loma-otf fonts-freefont-ttf libdbus-glib-1-2 libgtk-3-0 libx11-xcb1 \
    libxcursor1 libxi6 libxtst6 libsoup-3.0-0 gstreamer1.0-libav gstreamer1.0-plugins-bad \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good libegl1 libenchant-2-2 libepoxy0 libevdev2 \
    libgles2 libglx0 libgstreamer-gl1.0-0 libgstreamer-plugins-base1.0-0 libgstreamer1.0-0 libgtk-4-1 \
    libgudev-1.0-0 libharfbuzz-icu0 libhyphen0 libmanette-0.2-0 libnotify4 libopengl0 libopus0 \
    libproxy1v5 libsecret-1-0 libwayland-client0 libwayland-egl1 libwayland-server0 libwoff1 libavif15 \
    && rm -rf /var/lib/apt/lists/*

# GitHub CLI from its official apt repository.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# uid 1001 (node is 1000); the resource guard and the chart's fsGroup assume it.
RUN useradd -m -u 1001 -s /bin/bash ao
COPY deploy/nntin/image/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY deploy/nntin/image/ao-npm-profile.sh /etc/profile.d/ao-npm.sh
COPY deploy/nntin/image/ao-command-wrapper.sh /usr/local/bin/ao-command-wrapper
COPY deploy/nntin/image/aogram-mcp-register.sh /usr/local/bin/aogram-mcp-register
COPY deploy/nntin/image/ao-sync-projects.mjs /usr/local/bin/ao-sync-projects
COPY deploy/nntin/image/resource-guard/ /opt/ao-resource-guard/
COPY deploy/nntin/image/seed/ /opt/ao-seed/
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/ao-sync-projects /usr/local/bin/ao-command-wrapper \
      /usr/local/bin/aogram-mcp-register /opt/ao-resource-guard/* \
    && chmod 644 /etc/profile.d/ao-npm.sh \
    && chmod -R a+rX /opt/ao-seed \
    && ln -sf /usr/local/bin/ao-command-wrapper /usr/local/bin/ao \
    && ln -sf /usr/local/bin/ao-command-wrapper /usr/local/bin/claude \
    && ln -sf /usr/local/bin/ao-command-wrapper /usr/local/bin/codex \
    && mkdir -p /opt/ao-npm /opt/ao-init.d /opt/ao-config \
      /home/ao/.claude /home/ao/.codex /home/ao/.config /home/ao/.local/bin /home/ao/.local/share \
      /home/ao/.local/state /home/ao/.npm /home/ao/.cache \
    && chown -R ao:ao /opt/ao-npm /home/ao

USER ao
WORKDIR /home/ao
# npm globals (Codex) live outside the persistent /home/ao volume.
ENV HOME=/home/ao \
    NPM_CONFIG_PREFIX=/opt/ao-npm \
    PATH=/usr/local/bin:/opt/ao-npm/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin:/home/ao/.local/bin
# Claude Code is installed by the entrypoint into ~/.local/bin (persistent home),
# where it updates itself. Codex updates with the image. yaml: for ao-sync-projects.
RUN npm install -g @openai/codex yaml@2

USER root
COPY --from=ao-runtime /opt/ao-host /opt/ao-host
COPY --from=ao-daemon /out/ao /opt/ao-host/resources/daemon/ao
COPY deploy/nntin/UPSTREAM_VERSION /opt/ao-host/VERSION
RUN /opt/ao-host/resources/daemon/ao version

ARG REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/NNTin/ao" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.title="ao" \
      org.opencontainers.image.description="Agent Orchestrator host with Authentik sign-in (NNTin fork)"

# The daemon listens on 127.0.0.1:${AO_PORT}, unauthenticated and loopback only.
# The remote listener on 3011 (enabled by the entrypoint) is what the apps, aogram
# and the ingress use; with AO_REMOTE_AUTH=oidc it accepts Authentik and device
# tokens only.
ENV AO_PORT=3001
EXPOSE 3011
ENTRYPOINT ["/opt/ao-resource-guard/resource-entrypoint.sh"]
