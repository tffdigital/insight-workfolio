#!/usr/bin/env bash
# End-to-end check of the root compose.yaml (Hostinger Docker Manager) on a DISPOSABLE CI runner: builds both
# images locally (deploy/docker/compose.build.yaml, under the same GHCR names compose.yaml pulls), then runs the
# stack on an empty throwaway volume with placeholder credentials. Pushes nothing to any real registry, deploys
# nothing, talks to no OneDrive. Called by .github/workflows/ci.yml (job docker-stack).
# Covers: compose gates; build identity (40-hex commit baked read-only into each image, refused when it differs
# from WORKFOLIO_BUILD_COMMIT, not overridable by env); storage isolation; the write-once tag guard (against a
# local registry); and a real browser (deploy/docker/browser-check.mjs) talking to the API cross-origin through a
# TLS proxy, exactly as on the VPS (two https origins), with CORS preflights checked from the proxy log.
# Needs: docker compose, curl, jq, node 24 and Google Chrome (CHROME=<path> to override).
#
# Never run it on the VPS: it removes its containers and its volume at the end. It refuses to start outside CI,
# and uses its own project, volume, ports and network so it cannot name the real ones.
# shellcheck disable=SC2015  # "A && ok || bad": ok only echoes, so bad runs only when A failed
set -euo pipefail
[ "${CI:-}" = true ] || { echo "ci-check.sh runs on CI only" >&2; exit 1; }
cd "$(dirname "$(readlink -f "$0")")/../.."
[ ! -e .env ] || { echo ".env exists; refusing to overwrite it" >&2; exit 1; }

API=http://127.0.0.1:14100 DASH=http://127.0.0.1:13100
# Browser-facing origins: two https names (Chrome sends *.localhost to loopback) on the TLS proxy's port.
WEB_ORIGIN=https://app.wf-ci.localhost:14443 API_ORIGIN=https://api.wf-ci.localhost:14443
tls() { curl -sk --max-time 10 --resolve api.wf-ci.localhost:14443:127.0.0.1 --resolve app.wf-ci.localhost:14443:127.0.0.1 "$@"; }
commit=$(git rev-parse HEAD)
other=fedcba9876543210fedcba9876543210fedcba98 # a valid commit that is not this build
override=$(mktemp "${TMPDIR:-/tmp}/workfolio-ci-XXXXXX.yaml")
# Throwaway volume: not external, so this script creates it and down -v removes it. The api gets a conflicting
# WORKFOLIO_BUILD_COMMIT (an override attempt: /health must still report the image's own commit). The proxy
# stands in for host Caddy: TLS with a throwaway CA, one name per service.
cat > "$override" <<YAML
volumes:
  workfolio-data:
    name: insight-workfolio-ci-check
    external: false
services:
  api:
    environment:
      WORKFOLIO_BUILD_COMMIT: "$other"
  proxy:
    image: caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
    configs: [{ source: caddyfile, target: /etc/caddy/Caddyfile }]
    ports: ["127.0.0.1:14443:443"]
    networks: [app]
    depends_on: [api, dashboard]
configs:
  caddyfile:
    content: |
      {
        local_certs
        skip_install_trust
      }
      https://api.wf-ci.localhost {
        log
        reverse_proxy api:4000
      }
      https://app.wf-ci.localhost {
        reverse_proxy dashboard:3000
      }
YAML
dc() { docker compose -p workfolio-ci-check -f compose.yaml -f deploy/docker/compose.build.yaml -f "$override" "$@"; }
registry=
cleanup() {
  rc=$?
  [ "$rc" = 0 ] || dc logs --no-color --tail 80 || true
  dc down -v --remove-orphans > /dev/null 2>&1 || true
  [ -z "$registry" ] || docker rm -f "$registry" > /dev/null 2>&1 || true
  docker image rm "ghcr.io/tffdigital/insight-workfolio-api:sha-$other" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$other" \
    "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" > /dev/null 2>&1 || true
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
# Hostinger's API takes the compose file in one "content" field (URL or YAML), maxLength 8192 characters.
size=$(wc -c < compose.yaml | tr -d ' ')
[ "$size" -le 8192 ] && ok "compose.yaml is $size bytes, within 8192 (pastable)" || bad "compose.yaml is $size bytes, over Hostinger's 8192"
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
eq "migrate and dashboard are told the deployed commit" "$(q '[.services.migrate, .services.dashboard | .environment.WORKFOLIO_DEPLOY_COMMIT] | unique | join(" ")')" "$commit"
eq "default Graph folder is not the production one" "$(q '.services.migrate.environment.GRAPH_FOLDER')" "Workfolio Screenshots Docker"

# Placeholders, generated per run. Nothing here is a credential of anything.
cat > .env <<ENV
NEXT_PUBLIC_API_URL=$API_ORIGIN
API_HOST_PORT=14100
DASHBOARD_HOST_PORT=13100
DOCKER_NETWORK_SUBNET=172.31.249.0/24
DOCKER_NETWORK_GATEWAY=172.31.249.1
WORKFOLIO_BUILD_COMMIT=$commit
JWT_SECRET=$(openssl rand -hex 32)
CORS_ORIGINS=$WEB_ORIGIN
DASHBOARD_URL=$WEB_ORIGIN
SCREENSHOT_STORAGE=onedrive
ONEDRIVE_TENANT_ID=placeholder
ONEDRIVE_CLIENT_ID=placeholder
ONEDRIVE_CLIENT_SECRET=placeholder
ONEDRIVE_REDIRECT_URI=$API_ORIGIN/api/v1/storage/onedrive/oauth/callback
ONEDRIVE_TOKEN_FILE=/var/lib/workfolio/secrets/onedrive.json
ONEDRIVE_TOKEN_KEY=$(openssl rand -base64 32)
ONEDRIVE_ACCOUNT_EMAIL=placeholder@example.com
ENV
migrate() { dc run --rm --no-deps -T "$@" migrate 2>&1; }

echo "== 2. both images build; the build refuses anything but a full 40-hex commit"
dc build
docker image ls --filter "reference=ghcr.io/tffdigital/insight-workfolio-*:sha-$commit"
# Everything up to the check is cached from the build above, so each refusal costs seconds.
for bad in "" main latest HEAD "${commit:0:7}" "${commit:0:39}" "${commit}0" "g${commit:1}" "$(tr a-f A-F <<< "$commit")" "$commit "; do
  if docker build -q -f apps/api/Dockerfile --build-arg WORKFOLIO_BUILD_COMMIT="$bad" . > /dev/null 2>&1; then
    bad "api image built with WORKFOLIO_BUILD_COMMIT='$bad'"
  fi
done
ok "api build refuses an empty, branch, tag, short, long, non-hex, upper-case or padded commit"
docker build -q -f apps/dashboard/Dockerfile --build-arg NEXT_PUBLIC_API_URL="$API_ORIGIN" --build-arg WORKFOLIO_BUILD_COMMIT=main . > /dev/null 2>&1 \
  && bad "dashboard image built with WORKFOLIO_BUILD_COMMIT=main" || ok "dashboard build refuses WORKFOLIO_BUILD_COMMIT=main"
echo "-- the dashboard image, offline: build identity and the API origin baked into the browser bundle"
bash deploy/docker/check-dashboard-image.sh "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit" "$API_ORIGIN" "$commit" && ok "dashboard image" || bad "dashboard image"
eq "api image BUILD_COMMIT (root-owned, read-only)" "$(docker run --rm --network none --entrypoint /bin/sh "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" -c 'stat -c %a:%U /app/apps/api/BUILD_COMMIT; cat /app/apps/api/BUILD_COMMIT' | tr '\n' ' ')" "444:root $commit "

echo "== 3. migrate gates, on an empty volume"
out=$(migrate) || bad "dry run failed: $out"
grep -q '^PENDING  0037_shift_notifications' <<< "$out" && grep -q 'nothing was written' <<< "$out" && ok "default is a dry run that lists pending migrations" || bad "dry run: $out"
for name in InsightWorkfolio insightworkfolio; do
  if out=$(migrate -e ONEDRIVE_ROOT_FOLDER="$name"); then bad "production folder '$name' accepted"; fi
  grep -q '^REFUSED: ONEDRIVE_ROOT_FOLDER' <<< "$out" && ok "production OneDrive folder '$name' is refused" || bad "$out"
done
migrate -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true > /dev/null && ok "allowed only with the explicit cutover switch" || bad "cutover switch"
graph=(-e SCREENSHOT_STORAGE=graph -e GRAPH_TENANT_ID=placeholder -e GRAPH_CLIENT_ID=placeholder -e GRAPH_CLIENT_SECRET=placeholder -e GRAPH_DRIVE_ID=placeholder)
for folder in "Workfolio Screenshots" "workfolio screenshots" "WorkfolioScreenshots"; do
  if out=$(migrate "${graph[@]}" -e GRAPH_FOLDER="$folder"); then bad "production Graph folder '$folder' accepted"; fi
  grep -q '^REFUSED: GRAPH_FOLDER' <<< "$out" && ok "production Graph folder '$folder' is refused" || bad "$out"
done
if out=$(migrate "${graph[@]}" -e GRAPH_FOLDER_ID=01ABCDEF); then bad "GRAPH_FOLDER_ID accepted"; fi
grep -q '^REFUSED: GRAPH_FOLDER_ID' <<< "$out" && ok "a Graph folder ID (indistinguishable from production's) is refused" || bad "$out"
out=$(migrate "${graph[@]}") && grep -q 'nothing was written' <<< "$out" && ok "Graph storage with the stack's own folder name passes" || bad "graph: $out"
echo "-- build identity, checked before any database access"
for bad in "" main latest "${commit:0:7}" "${commit:0:39}" "${commit}0" "z${commit:1}"; do
  if out=$(migrate -e WORKFOLIO_DEPLOY_COMMIT="$bad"); then bad "migrate ran with commit '$bad'"; fi
  grep -q '^REFUSED: WORKFOLIO_BUILD_COMMIT=.* is not a full 40-hex commit' <<< "$out" || bad "commit '$bad': $out"
  grep -q 'PENDING\|APPLIED' <<< "$out" && bad "commit '$bad': migrate touched the database"
done
ok "migrate refuses an empty, branch, tag, short, long or non-hex commit before touching the database"
# The image tag is moved: sha-<other> now points at this build. Compose pulls it, the preflight refuses it.
for i in api dashboard; do docker tag "ghcr.io/tffdigital/insight-workfolio-$i:sha-$commit" "ghcr.io/tffdigital/insight-workfolio-$i:sha-$other"; done
if out=$(WORKFOLIO_BUILD_COMMIT=$other dc run --rm --no-deps -T migrate 2>&1); then bad "migrate ran an image built from another commit"; fi
grep -q "^REFUSED: the api image was built from '$commit', not WORKFOLIO_BUILD_COMMIT=$other" <<< "$out" && ok "migrate refuses a tag that holds another commit's image" || bad "$out"
if out=$(WORKFOLIO_BUILD_COMMIT=$other timeout 60 docker compose -p workfolio-ci-check -f compose.yaml -f deploy/docker/compose.build.yaml -f "$override" run --rm --no-deps -T dashboard 2>&1); then bad "dashboard served another commit's image"; fi
grep -q "^REFUSED: the dashboard image was built from '$commit'" <<< "$out" && ok "dashboard refuses a tag that holds another commit's image" || bad "$out"

echo "== 2b. write-once tags: deploy/docker/tag-absent.sh against a throwaway local registry"
registry=$(docker run -d -p 127.0.0.1:15000:5000 registry:3@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2)
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:15000/v2/ > /dev/null && break; sleep 1; done
bash deploy/docker/tag-absent.sh http://127.0.0.1:15000 tffdigital/insight-workfolio-api "sha-$commit" && ok "a new sha tag may be published" || bad "new tag"
docker tag "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit"
docker push -q "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" > /dev/null
rc=0; out=$(bash deploy/docker/tag-absent.sh http://127.0.0.1:15000 tffdigital/insight-workfolio-api "sha-$commit" 2>&1) || rc=$?
[ "$rc" = 1 ] && grep -q 'ALREADY EXISTS (sha256:' <<< "$out" && ok "re-publishing an existing sha tag is refused" || bad "existing tag: rc=$rc $out"
rc=0; bash deploy/docker/tag-absent.sh http://127.0.0.1:15999 tffdigital/insight-workfolio-api "sha-$commit" > /dev/null 2>&1 || rc=$?
eq "an unreachable registry fails closed" "$rc" 2
docker rm -f "$registry" > /dev/null; registry=

echo "== 4. first deploy (WORKFOLIO_RUN_MIGRATIONS=true)"
WORKFOLIO_RUN_MIGRATIONS=true dc up -d --no-build
wait_healthy api
wait_healthy dashboard
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q '^APPLIED  0037_shift_notifications' <<< "$log" && grep -q '^Foreign keys enforced' <<< "$log" && ok "migrations applied through 0037" || bad "$log"
eq "health reports the image's commit" "$(curl -s "$API/api/v1/health" | jq -r .commit)" "$commit"
eq "... although the api's environment says otherwise (override attempt)" "$(dc exec -T api printenv WORKFOLIO_BUILD_COMMIT)" "$other"
eq "ready is 503: database up, OneDrive not connected" "$(code "$API/api/v1/ready") $(curl -s "$API/api/v1/ready" | grep -o '"database":{"status":"up"' | head -1)" '503 "database":{"status":"up"'
for p in / /login /employees /my; do eq "dashboard $p" "$(code "$DASH$p")" 200; done
asset=$(curl -s "$DASH/login" | grep -o '/_next/static/[^"]*\.js' | head -1)
eq "dashboard static asset" "$(code "$DASH$asset")" 200
for s in api dashboard; do
  eq "$s: not root, read-only, no capabilities" "$(docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}}' "$(dc ps -q "$s")")" "node true [ALL]"
done
eq "running API uses its own OneDrive folder" "$(dc exec -T api printenv ONEDRIVE_ROOT_FOLDER)" "InsightWorkfolio-Docker"

echo "== 4b. dashboard to API, cross-origin over https, as a browser sees it"
for _ in $(seq 1 30); do [ "$(tls -o /dev/null -w '%{http_code}' "$API_ORIGIN/api/v1/health")" = 200 ] && break; sleep 1; done
eq "API through the TLS proxy reports this commit" "$(tls "$API_ORIGIN/api/v1/health" | jq -r .commit)" "$commit"
eq "dashboard through the TLS proxy" "$(tls -o /dev/null -w '%{http_code}' "$WEB_ORIGIN/login")" 200
hdr() { tls -o /dev/null -D - "$@" | tr -d '\r' | tr '[:upper:]' '[:lower:]'; }
pre=$(hdr -X OPTIONS -H "Origin: $WEB_ORIGIN" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type' "$API_ORIGIN/api/v1/auth/login")
grep -q '^http/[0-9.]* 204' <<< "$pre" && grep -qx "access-control-allow-origin: $WEB_ORIGIN" <<< "$pre" && grep -qx 'access-control-allow-credentials: true' <<< "$pre" \
  && grep -q '^access-control-allow-methods:.*post' <<< "$pre" && grep -q '^access-control-allow-headers:.*content-type' <<< "$pre" \
  && ok "CORS preflight from the dashboard origin is allowed with credentials" || bad "preflight: $pre"
pre=$(hdr -X OPTIONS -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: POST' "$API_ORIGIN/api/v1/auth/login")
grep -q '^access-control-allow-origin' <<< "$pre" && bad "preflight from another origin allowed: $pre" || ok "CORS preflight from another origin gets no allow-origin"
got=$(hdr -H "Origin: $WEB_ORIGIN" "$API_ORIGIN/api/v1/health")
grep -qx "access-control-allow-origin: $WEB_ORIGIN" <<< "$got" && ok "actual cross-origin GET carries allow-origin for the dashboard" || bad "cross-origin GET: $got"
eq "cross-origin POST from another origin is refused (CSRF origin check)" \
  "$(tls -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -d '{"email":"a@example.com","password":"x"}' "$API_ORIGIN/api/v1/auth/login")" 403
link=$(dc exec -T api node dist/cli/create-admin.js --email admin@example.com | grep -o "$WEB_ORIGIN/setup-password#token=[A-Za-z0-9_-]*")
[ -n "$link" ] && ok "admin:create issued a setup link on the dashboard origin" || bad "no setup link"
node deploy/docker/browser-check.mjs "$WEB_ORIGIN" "$API_ORIGIN" "$link" && ok "browser: sign-in and data through the configured API" || bad "browser check"
proxy_log=$(dc logs --no-color --no-log-prefix proxy)
n=$(jq -Rr 'fromjson? | select(.msg == "handled request" and .request.method == "OPTIONS" and .status == 204 and (.request.headers.Origin // [] | index("'"$WEB_ORIGIN"'"))) | .request.uri' <<< "$proxy_log" | wc -l | tr -d ' ')
[ "$n" -ge 1 ] && ok "the browser's own CORS preflights reached the API and got 204 ($n)" || bad "no browser preflight in the proxy log"
n=$(jq -Rr 'fromjson? | select(.msg == "handled request" and .request.method != "OPTIONS" and (.request.headers.Origin // [] | index("'"$WEB_ORIGIN"'"))) | .status' <<< "$proxy_log" | grep -c '^2' || true)
[ "$n" -ge 2 ] && ok "the browser's credentialed cross-origin requests succeeded ($n)" || bad "only $n successful cross-origin requests in the proxy log"

echo "== 5. down and up again: the volume keeps the database, migrate is a dry run"
dc down > /dev/null 2>&1
dc up -d --no-build
wait_healthy api
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q 'pending: 0' <<< "$log" && grep -q 'nothing was written' <<< "$log" && ok "data persisted, nothing pending" || bad "$log"
echo "docker stack check: PASS"
