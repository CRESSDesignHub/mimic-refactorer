# syntax=docker/dockerfile:1
# Mimic Refactorer production image (single container: backend serves the frontend build).
#
# Build (default, minimal MIT-licensed image without the optional AI CLIs):
#   docker compose up -d --build
#   docker build -t mimic-refactorer .
# Build the full image bundling all four AI coding CLIs (see LICENSING below):
#   docker build --target app-full -t mimic-refactorer-full .
# Access: http://<host>:8080 (5174 inside the container, mapped by compose's ports)
#
# SECURITY: set AUTH_TOKEN at runtime whenever the container is reachable beyond localhost
# (e.g. `-e AUTH_TOKEN=...` or the compose/k8s wiring in this repo). HOST=0.0.0.0 is required
# for Docker port forwarding, so the image fails fast at startup when AUTH_TOKEN is missing,
# instead of running unauthenticated with shell-level access to the container/host.
#
# LICENSING: the four AI coding CLIs (claude / opencode / kimi / qwen) are optional
# dependencies. claude-code is proprietary (Anthropic Commercial Terms), so the default
# "app" target installs with --omit=optional and does NOT redistribute any of them. Build
# the "app-full" target to bundle them; otherwise install the CLI(s) you are licensed to
# use at runtime (npm i -g) or put them on PATH / set CLAUDE_CMD, OPENCODE_CMD, KIMI_CMD,
# QWEN_CMD.

# ---------- Stage 1: build the frontend (produces web/dist) ----------
FROM node:22-bookworm-slim AS web-build
WORKDIR /app
COPY web/package.json web/package-lock.json ./web/
# --ignore-scripts: web deps ship no required lifecycle scripts (esbuild's platform
# binary is an optionalDependency package); verified by `npm run build` in this stage.
RUN cd web && npm ci --ignore-scripts
COPY web ./web
RUN cd web && npm run build

# ---------- Stage 2a: full backend deps (all four AI CLIs bundled) ----------
FROM node:22-bookworm-slim AS app-deps-full
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./server/
# Lifecycle scripts of every transitive package are disabled; node-pty is the
# only dependency needing native setup, so its reviewed install script is the
# sole one allowed to run via the explicit rebuild.
RUN cd server && npm ci --ignore-scripts
RUN cd server && npm rebuild node-pty

# ---------- Stage 2b: backend deps without the optional AI CLIs (default) ----------
FROM node:22-bookworm-slim AS app-deps
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./server/
# Same as app-deps-full but omits optionalDependencies (the four AI coding CLIs).
RUN cd server && npm ci --omit=optional --ignore-scripts
RUN cd server && npm rebuild node-pty

# ---------- Stage 3: shared runtime skeleton (also serves web/dist and /api, /ws) ----------
FROM node:22-bookworm-slim AS app-base
WORKDIR /app
ENV NODE_ENV=production \
    PORT=5174 \
    HOST=0.0.0.0 \
    WORKSPACE_ROOT=/data/workspace \
    PIPELINE_STATE_ROOT=/data/.pipelines
# Runtime dependencies: git (project import / git-status / refactor diff stats), ca-certificates
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/workspace /data/.pipelines
COPY server/ ./server/
# AI Agent skill definitions and config templates (synced/read at server startup; paths are <repo>/skills, <repo>/agents)
COPY skills/ ./skills/
COPY agents/ ./agents/
# Frontend build output (served directly by the backend's express.static; SPA falls back to index.html)
COPY --from=web-build /app/web/dist ./web/dist

# The app / app-full targets below add node_modules and then drop privileges;
# chown must run after that COPY so the copied tree is also owned by "node".
# ---------- Stage 4a: default runtime image (minimal, MIT-licensed) ----------
FROM app-base AS app
# Native modules and npm dependencies; no build tools needed at runtime
COPY --from=app-deps /app/server/node_modules ./server/node_modules
# Run as the unprivileged "node" user (uid 1000 from the base image): chown runs
# after node_modules are copied so the native addon is owned by "node" too.
RUN chown -R node:node /app /data
USER node
# Imported projects + pipeline state are persisted (mounted from the named volume app-data in compose)
VOLUME /data
EXPOSE 5174
CMD ["node", "server/src/index.js"]

# ---------- Stage 4b: full runtime image (optional AI CLIs bundled) ----------
FROM app-base AS app-full
COPY --from=app-deps-full /app/server/node_modules ./server/node_modules
RUN chown -R node:node /app /data
USER node
VOLUME /data
EXPOSE 5174
CMD ["node", "server/src/index.js"]
