# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Insight Workfolio dashboard (Next.js standalone). Build from the repo root:
#   docker build -f apps/dashboard/Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://<api host> \
#     --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) --build-arg WORKFOLIO_ENVIRONMENT=staging -t workfolio-dashboard:<sha> .
# NEXT_PUBLIC_API_URL is public (it ships in the browser bundle) and baked at build time, so the image is
# per environment. It is not a secret. WORKFOLIO_BUILD_COMMIT and WORKFOLIO_ENVIRONMENT (both required)
# are the only other build-time values.

# Pinned by multi-arch index digest (node 24.24.0, bookworm-slim, 2026-12-30). Bump deliberately, never implicitly.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

# ---- build ---------------------------------------------------------------------------------------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/desktop/package.json apps/desktop/
COPY apps/browser-extension/package.json apps/browser-extension/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@workfolio/dashboard..."
COPY packages/shared packages/shared
COPY apps/dashboard apps/dashboard
ARG NEXT_PUBLIC_API_URL
# next.config.ts refuses an empty or non-https value (plain http only for localhost).
RUN test -n "$NEXT_PUBLIC_API_URL" || (echo "NEXT_PUBLIC_API_URL build arg is required" >&2; exit 1)
# Standalone output is opt-in (next.config.ts): the systemd build must stay compatible with `next start`.
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} NODE_ENV=production WORKFOLIO_DASHBOARD_STANDALONE=1
RUN pnpm --filter @workfolio/shared build && pnpm --filter @workfolio/dashboard exec next build

# ---- runtime: standalone server + static assets only ----------------------------------------------
FROM ${NODE_IMAGE} AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /repo/apps/dashboard/.next/standalone ./
COPY --from=build /repo/apps/dashboard/.next/static apps/dashboard/.next/static
COPY --from=build /repo/apps/dashboard/public apps/dashboard/public
# Runtime writes (measured): Next's route cache under .next/server/route-cache and .next/cache.
# Compose mounts tmpfs on both so the root filesystem can stay read-only. Pre-create them for plain `docker run`.
RUN mkdir -p apps/dashboard/.next/cache apps/dashboard/.next/server/route-cache \
 && chown -R node:node apps/dashboard/.next/cache apps/dashboard/.next/server/route-cache
# Build identity, as in apps/api/Dockerfile: required, root-owned, read-only, never an ENV. compose.yaml's dashboard
# service refuses to start when it differs from the WORKFOLIO_BUILD_COMMIT being deployed.
ARG WORKFOLIO_BUILD_COMMIT
RUN printf '%s' "$WORKFOLIO_BUILD_COMMIT" | grep -Eqx '[0-9a-f]{40}' \
 || { echo "WORKFOLIO_BUILD_COMMIT must be the full 40-hex commit (got '$WORKFOLIO_BUILD_COMMIT')" >&2; exit 1; } \
 && printf '%s\n' "$WORKFOLIO_BUILD_COMMIT" > apps/dashboard/BUILD_COMMIT && chmod 0444 apps/dashboard/BUILD_COMMIT
# The environment whose API origin is in the bundle. Compose starts the image by digest, and Docker then ignores the
# tag, so the tag cannot say it: the dashboard service and predeploy-check.sh compare this file.
ARG WORKFOLIO_ENVIRONMENT
RUN printf '%s' "$WORKFOLIO_ENVIRONMENT" | grep -Eqx '[a-z][a-z0-9-]{1,30}' \
 || { echo "WORKFOLIO_ENVIRONMENT build arg is required (got '$WORKFOLIO_ENVIRONMENT')" >&2; exit 1; } \
 && printf '%s\n' "$WORKFOLIO_ENVIRONMENT" > apps/dashboard/BUILD_ENVIRONMENT && chmod 0444 apps/dashboard/BUILD_ENVIRONMENT
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app/apps/dashboard
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/login').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
