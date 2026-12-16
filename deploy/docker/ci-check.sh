#!/usr/bin/env bash
# End-to-end check of the root compose.yaml (Hostinger Docker Manager) on a DISPOSABLE CI runner: builds both
# images locally (deploy/docker/compose.build.yaml, under the same GHCR names compose.yaml pulls), then runs the stack on an empty throwaway volume with placeholder credentials. Pushes nothing, deploys
# nothing, talks to no OneDrive. Called by .github/workflows/ci.yml (job docker-stack).
#
# Never run it on the VPS: it removes its containers and its volume at the end. It refuses to start outside CI,
# and uses its own project, volume, ports and network so it cannot name the real ones.
# shellcheck disable=SC2015  # "A && ok || bad": ok only echoes, so bad runs only when A failed
set -euo pipefail
[ "${CI:-}" = true ] || { echo "ci-check.sh runs on CI only" >&2; exit 1; }
cd "$(dirname "$(readlink -f "$0")")/../.."
[ ! -e .env ] || { echo ".env exists; refusing to overwrite it" >&2; exit 1; }

API=http://127.0.0.1:14100 DASH=http://127.0.0.1:13100
commit=$(git rev-parse HEAD)
override=$(mktemp "${TMPDIR:-/tmp}/workfolio-ci-XXXXXX.yaml")
# Throwaway volume: not external, so this script creates it and down -v removes it.
printf 'volumes:\n  workfolio-data:\n    name: insight-workfolio-ci-check\n    external: false\n' > "$override"
dc() { docker compose -p workfolio-ci-check -f compose.yaml -f deploy/docker/compose.build.yaml -f "$override" "$@"; }
cleanup() {
  rc=$?
  [ "$rc" = 0 ] || dc logs --no-color --tail 80 || true
  dc down -v --remove-orphans > /dev/null 2>&1 || true
  rm -f .env "$override"
  exit "$rc"
}
trap cleanup EXIT
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; exit 1; }
eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1: got '$2', want '$3'"; }
code() { curl -s --max-time 10 -o /dev/null -w '%{http_code}' "$1" || true; }
wait_healthy() {
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -aq "$1")" 2>/dev/null)" = healthy ] && { ok "$1 is healthy"; return; }
    sleep 2
  done
  bad "$1 did not become healthy"
}

echo "== 1. compose.yaml as Docker Manager would read it (defaults)"
if docker compose -f compose.yaml config -q 2> /dev/null; then bad "a missing WORKFOLIO_BUILD_COMMIT must be refused"; else ok "missing WORKFOLIO_BUILD_COMMIT is refused"; fi
cfg=$(WORKFOLIO_BUILD_COMMIT="$commit" docker compose -f compose.yaml config --format json)
q() { jq -r "$1" <<< "$cfg"; }
eq "no build: sections (Hostinger refuses them)" "$(q '[.services[] | select(has("build"))] | length')" 0
eq "images: GHCR, pinned to the commit" "$(q '[.services[].image] | unique | sort | join(" ")')" \
  "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit"
eq "data volume is external" "$(q '.volumes["workfolio-data"].external')" true
eq "published ports: loopback only, 4100 and 3100" "$(q '[.services[].ports[]? | "\(.host_ip):\(.published)"] | sort | join(" ")')" "127.0.0.1:3100 127.0.0.1:4100"
eq "named volume, no host bind mounts" "$(q '[.volumes["workfolio-data"].name, ([.services[].volumes[]? | select(.type != "volume")] | length)] | join(" ")')" "insight-workfolio-data 0"
eq "default OneDrive folder is not the production one" "$(q '[.services.api, .services.migrate | .environment.ONEDRIVE_ROOT_FOLDER] | unique | join(" ")')" "InsightWorkfolio-Docker"
eq "migrations are off by default" "$(q '.services.migrate.environment.WORKFOLIO_RUN_MIGRATIONS')" "false"

# Placeholders, generated per run. Nothing here is a credential of anything.
cat > .env <<ENV
NEXT_PUBLIC_API_URL=https://api.example.com
API_HOST_PORT=14100
DASHBOARD_HOST_PORT=13100
DOCKER_NETWORK_SUBNET=172.31.249.0/24
DOCKER_NETWORK_GATEWAY=172.31.249.1
WORKFOLIO_BUILD_COMMIT=$commit
JWT_SECRET=$(openssl rand -hex 32)
CORS_ORIGINS=https://app.example.com
DASHBOARD_URL=https://app.example.com
SCREENSHOT_STORAGE=onedrive
ONEDRIVE_TENANT_ID=placeholder
ONEDRIVE_CLIENT_ID=placeholder
ONEDRIVE_CLIENT_SECRET=placeholder
ONEDRIVE_REDIRECT_URI=https://api.example.com/api/v1/storage/onedrive/oauth/callback
ONEDRIVE_TOKEN_FILE=/var/lib/workfolio/secrets/onedrive.json
ONEDRIVE_TOKEN_KEY=$(openssl rand -base64 32)
ONEDRIVE_ACCOUNT_EMAIL=placeholder@example.com
ENV
migrate() { dc run --rm --no-deps -T "$@" migrate 2>&1; }

echo "== 2. both images build"
dc build
docker image ls --filter "reference=ghcr.io/tffdigital/insight-workfolio-*:sha-$commit"

echo "== 3. migrate gates, on an empty volume"
out=$(migrate) || bad "dry run failed: $out"
grep -q '^PENDING  0037_shift_notifications' <<< "$out" && grep -q 'nothing was written' <<< "$out" && ok "default is a dry run that lists pending migrations" || bad "dry run: $out"
for name in InsightWorkfolio insightworkfolio; do
  if out=$(migrate -e ONEDRIVE_ROOT_FOLDER="$name"); then bad "production folder '$name' accepted"; fi
  grep -q '^REFUSED: ONEDRIVE_ROOT_FOLDER' <<< "$out" && ok "production OneDrive folder '$name' is refused" || bad "$out"
done
migrate -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true > /dev/null && ok "allowed only with the explicit cutover switch" || bad "cutover switch"

echo "== 4. first deploy (WORKFOLIO_RUN_MIGRATIONS=true)"
WORKFOLIO_RUN_MIGRATIONS=true dc up -d --no-build
wait_healthy api
wait_healthy dashboard
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q '^APPLIED  0037_shift_notifications' <<< "$log" && grep -q '^Foreign keys enforced' <<< "$log" && ok "migrations applied through 0037" || bad "$log"
eq "health reports the built commit" "$(curl -s "$API/api/v1/health" | jq -r .commit)" "$commit"
eq "ready is 503: database up, OneDrive not connected" "$(code "$API/api/v1/ready") $(curl -s "$API/api/v1/ready" | grep -o '"database":{"status":"up"' | head -1)" '503 "database":{"status":"up"'
for p in / /login /employees /my; do eq "dashboard $p" "$(code "$DASH$p")" 200; done
asset=$(curl -s "$DASH/login" | grep -o '/_next/static/[^"]*\.js' | head -1)
eq "dashboard static asset" "$(code "$DASH$asset")" 200
for s in api dashboard; do
  eq "$s: not root, read-only, no capabilities" "$(docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}}' "$(dc ps -q "$s")")" "node true [ALL]"
done
eq "running API uses its own OneDrive folder" "$(dc exec -T api printenv ONEDRIVE_ROOT_FOLDER)" "InsightWorkfolio-Docker"

echo "== 5. down and up again: the volume keeps the database, migrate is a dry run"
dc down > /dev/null 2>&1
dc up -d --no-build
wait_healthy api
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q 'pending: 0' <<< "$log" && grep -q 'nothing was written' <<< "$log" && ok "data persisted, nothing pending" || bad "$log"
echo "docker stack check: PASS"
