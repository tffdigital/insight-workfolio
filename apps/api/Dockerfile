# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Insight Workfolio API (NestJS). Build from the repo root:
#   docker build -f apps/api/Dockerfile --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) -t workfolio-api:<sha> .
# No secrets at build time: every secret comes from the environment at run time (root compose.yaml).
# Single instance only (API-13): run exactly one API container per database.

# Pinned by multi-arch index digest (node 24.24.0, bookworm-slim, 2026-12-30). Bump deliberately, never implicitly.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# ---- base: pnpm pinned by package.json "packageManager" ------------------------------------------
FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo

# ---- build: full install for the API and its workspace deps, then compile -------------------------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/desktop/package.json apps/desktop/
COPY apps/browser-extension/package.json apps/browser-extension/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@workfolio/api..."
COPY packages packages
COPY apps/api apps/api
RUN pnpm --filter "./packages/*" build && pnpm --filter @workfolio/api build

# ---- prod-deps: production node_modules only ------------------------------------------------------
FROM base AS prod-deps
COPY --from=build /repo/package.json /repo/pnpm-lock.yaml /repo/pnpm-workspace.yaml ./
COPY --from=build /repo/apps/api/package.json apps/api/
COPY --from=build /repo/apps/dashboard/package.json apps/dashboard/
COPY --from=build /repo/apps/desktop/package.json apps/desktop/
COPY --from=build /repo/apps/browser-extension/package.json apps/browser-extension/
COPY --from=build /repo/packages/database/package.json packages/database/
COPY --from=build /repo/packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@workfolio/api..."

# ---- runtime -------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# FFmpeg with libx264 + WebP demuxer for timelapses (same requirement as deploy/scripts/install-vps.sh).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=prod-deps /repo/node_modules node_modules
COPY --from=prod-deps /repo/packages/database/node_modules packages/database/node_modules
COPY --from=prod-deps /repo/packages/shared/node_modules packages/shared/node_modules
COPY --from=prod-deps /repo/apps/api/node_modules apps/api/node_modules
COPY --from=build /repo/packages/database/package.json packages/database/
COPY --from=build /repo/packages/database/dist packages/database/dist
COPY --from=build /repo/packages/shared/package.json packages/shared/
COPY --from=build /repo/packages/shared/dist packages/shared/dist
COPY --from=build /repo/apps/api/package.json apps/api/
COPY --from=build /repo/apps/api/dist apps/api/dist
# The compose.yaml deploy gate (service migrate): root-owned, read-only, executable.
COPY --chmod=0555 apps/api/docker/preflight.sh apps/api/docker/preflight.sh
# The compose file this image was released with, so the api digest also names it. Nothing in the container reads it.
COPY --chmod=0444 compose.yaml compose.yaml

# Build identity: the full 40-hex commit, required. Written to a root-owned read-only file (never an ENV, so no
# runtime variable can change it). GET /api/v1/health reports this file; docker/preflight.sh (compose.yaml migrate) refuses
# to run when it differs from the WORKFOLIO_BUILD_COMMIT being deployed.
ARG WORKFOLIO_BUILD_COMMIT
RUN printf '%s' "$WORKFOLIO_BUILD_COMMIT" | grep -Eqx '[0-9a-f]{40}' \
 || { echo "WORKFOLIO_BUILD_COMMIT must be the full 40-hex commit (got '$WORKFOLIO_BUILD_COMMIT')" >&2; exit 1; } \
 && printf '%s\n' "$WORKFOLIO_BUILD_COMMIT" > apps/api/BUILD_COMMIT && chmod 0444 apps/api/BUILD_COMMIT
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    FFMPEG_PATH=/usr/bin/ffmpeg
WORKDIR /app/apps/api
# Mount point owned by the app user, so a fresh named volume (root compose.yaml, Hostinger) is writable.
RUN mkdir -p /var/lib/workfolio/db /var/lib/workfolio/secrets /var/lib/workfolio/tmp/timelapses \
 && chown -R node:node /var/lib/workfolio
# Image files are root-owned and read-only to the app.
USER node
EXPOSE 4000
# Liveness only: /ready also probes external storage, which must not mark the container unhealthy.
# The deploy script gates traffic on /api/v1/ready.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
