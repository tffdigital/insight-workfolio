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
# Every run starts from an empty throwaway volume (a leftover would hide the first-deploy checks).
! docker volume inspect insight-workfolio-ci-check > /dev/null 2>&1 || { echo "leftover volume insight-workfolio-ci-check from an earlier run: docker volume rm it" >&2; exit 1; }

API=http://127.0.0.1:14100 DASH=http://127.0.0.1:13100
# Browser-facing origins: two https names (Chrome sends *.localhost to loopback) on the TLS proxy's port.
WEB_ORIGIN=https://app.wf-ci.localhost:14443 API_ORIGIN=https://api.wf-ci.localhost:14443
tls() { curl -sk --max-time 10 --resolve api.wf-ci.localhost:14443:127.0.0.1 --resolve app.wf-ci.localhost:14443:127.0.0.1 "$@"; }
commit=$(git rev-parse HEAD)
other=fedcba9876543210fedcba9876543210fedcba98 # a valid commit that is not this build
export CI_OTHER_COMMIT=$other
dcargs=(-p workfolio-ci-check -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.ci.yaml)
dc() { docker compose "${dcargs[@]}" "$@"; }
registry=
cleanup() {
  rc=$?
  [ ! -e .env.ci ] || mv -f .env.ci .env
  [ "$rc" = 0 ] || dc logs --no-color --tail 80 || true
  dc down -v --remove-orphans > /dev/null 2>&1 || true
  [ -z "$registry" ] || docker rm -f "$registry" > /dev/null 2>&1 || true
  docker image rm "ghcr.io/tffdigital/insight-workfolio-api:sha-$other" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$other" \
    "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" > /dev/null 2>&1 || true
  docker compose -p workfolio-ci-local down > /dev/null 2>&1 || true
  docker volume rm insight-workfolio-ci-local > /dev/null 2>&1 || true
  rm -f .env .env.ci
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

echo "== 1. compose.yaml as Docker Manager reads it (static: size, settings, isolation, ordering, health)"
bash deploy/docker/check-compose.sh compose.yaml

# Placeholders, generated per run. Nothing here is a credential of anything. Kept to check that logs never show them.
jwt=$(openssl rand -hex 32) tokenkey=$(openssl rand -base64 32)
cat > .env <<ENV
NEXT_PUBLIC_API_URL=$API_ORIGIN
API_HOST_PORT=14100
DASHBOARD_HOST_PORT=13100
DOCKER_NETWORK_SUBNET=172.31.249.0/24
DOCKER_NETWORK_GATEWAY=172.31.249.1
WORKFOLIO_BUILD_COMMIT=$commit
JWT_SECRET=$jwt
CORS_ORIGINS=$WEB_ORIGIN
DASHBOARD_URL=$WEB_ORIGIN
SCREENSHOT_STORAGE=onedrive
ONEDRIVE_TENANT_ID=placeholder
ONEDRIVE_CLIENT_ID=placeholder
ONEDRIVE_CLIENT_SECRET=placeholder
ONEDRIVE_REDIRECT_URI=$API_ORIGIN/api/v1/storage/onedrive/oauth/callback
ONEDRIVE_TOKEN_KEY=$tokenkey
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
# Exit 3 = preflight passed, the schema check refused (pending migrations): the api would not start.
gate() { rc=0; out=$(migrate "$@") || rc=$?; }
gate; [ "$rc" = 3 ] && grep -q '^PENDING  0037_shift_notifications' <<< "$out" && grep -q 'nothing was written' <<< "$out" \
  && grep -q "^REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=$commit" <<< "$out" \
  && ok "default: read-only check; pending migrations refuse the deploy and name the approval to give" || bad "check: rc=$rc $out"
gate -e WORKFOLIO_MIGRATE_COMMIT="$other"; [ "$rc" = 3 ] && grep -q 'WORKFOLIO_MIGRATE_COMMIT names another commit: ignored' <<< "$out" \
  && ok "an approval for another commit is ignored (a leftover approval never migrates a later deploy)" || bad "stale approval: rc=$rc $out"
gate -e WORKFOLIO_MIGRATE_COMMIT=true; [ "$rc" = 3 ] && ok "WORKFOLIO_MIGRATE_COMMIT=true is not an approval" || bad "true: rc=$rc $out"
gate -e ONEDRIVE_CLIENT_SECRET=; [ "$rc" = 1 ] && grep -q '^Migration failed: Invalid environment configuration: ONEDRIVE_CLIENT_ID: .*all required for OneDrive' <<< "$out" \
  && ok "an incomplete configuration fails the preflight, naming the variables" || bad "config: rc=$rc $out"
gate -e ONEDRIVE_CLIENT_SECRET=CHANGE_ME -e ONEDRIVE_TENANT_ID=CHANGE_ME; [ "$rc" = 1 ] \
  && grep -q '^REFUSED: still the template placeholder CHANGE_ME: ONEDRIVE_\(CLIENT_SECRET\|TENANT_ID\) ONEDRIVE_' <<< "$out" \
  && ok "a leftover CHANGE_ME stops the deploy, naming the variables" || bad "CHANGE_ME: rc=$rc $out"
for name in InsightWorkfolio insightworkfolio; do
  gate -e ONEDRIVE_ROOT_FOLDER="$name"; [ "$rc" = 1 ] && grep -q '^REFUSED: ONEDRIVE_ROOT_FOLDER' <<< "$out" && ok "production OneDrive folder '$name' is refused" || bad "rc=$rc $out"
done
gate -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true; [ "$rc" = 3 ] && grep -q '^preflight:' <<< "$out" \
  && ok "allowed only with the explicit cutover switch" || bad "cutover switch: rc=$rc $out"
graph=(-e SCREENSHOT_STORAGE=graph -e GRAPH_TENANT_ID=placeholder -e GRAPH_CLIENT_ID=placeholder -e GRAPH_CLIENT_SECRET=placeholder -e GRAPH_DRIVE_ID=placeholder)
for folder in "Workfolio Screenshots" "workfolio screenshots" "WorkfolioScreenshots"; do
  gate "${graph[@]}" -e GRAPH_FOLDER="$folder"; [ "$rc" = 1 ] && grep -q '^REFUSED: GRAPH_FOLDER' <<< "$out" && ok "production Graph folder '$folder' is refused" || bad "rc=$rc $out"
done
gate "${graph[@]}"; [ "$rc" = 3 ] && grep -q '^preflight:' <<< "$out" && ok "Graph storage with the stack's own folder name passes the preflight" || bad "graph: rc=$rc $out"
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
if out=$(WORKFOLIO_BUILD_COMMIT=$other timeout 60 docker compose "${dcargs[@]}" run --rm --no-deps -T dashboard 2>&1); then bad "dashboard served another commit's image"; fi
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

echo "== 4. deploy without approval on the empty volume: nothing but the failed preflight"
rc=0; out=$(dc up -d --no-build 2>&1) || rc=$?
[ "$rc" != 0 ] && grep -q 'migrate.*didn.t complete successfully' <<< "$out" && ok "up fails, naming the migrate service" || bad "up without approval: rc=$rc $out"
eq "api and dashboard were never started" "$(dc ps -q api dashboard | wc -l | tr -d ' ')" 0
grep -q "REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=$commit" <<< "$(dc logs --no-color migrate)" && ok "migrate's log says what to do" || bad "migrate log"
dc down > /dev/null 2>&1

echo "== 4a. first deploy (WORKFOLIO_MIGRATE_COMMIT=<this commit>)"
WORKFOLIO_MIGRATE_COMMIT=$commit dc up -d --no-build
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

echo "== 5. restarts never migrate; a redeploy keeps the data and only checks"
started=$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -aq migrate)")
docker restart "$(dc ps -q api)" > /dev/null
wait_healthy api
dc restart api dashboard > /dev/null 2>&1
wait_healthy api
eq "restarting api/dashboard (Docker, compose, VPS reboot) does not run migrate" "$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -aq migrate)")" "$started"
dc down > /dev/null 2>&1
dc up -d --no-build
wait_healthy api
wait_healthy dashboard
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q 'pending: 0' <<< "$log" && grep -q 'nothing was written' <<< "$log" && ! grep -q APPLIED <<< "$log" && ok "data persisted; redeploy without approval only checked" || bad "$log"
out=$(migrate -e WORKFOLIO_MIGRATE_COMMIT="$commit") && grep -q 'No pending migrations' <<< "$out" && ok "re-running an approved migration is a no-op" || bad "rerun: $out"
echo "-- a redeploy whose preflight fails, while the stack runs"
before=$(dc ps -q api)
rc=0; ONEDRIVE_TOKEN_KEY=CHANGE_ME dc up -d --no-build > /dev/null 2>&1 || rc=$?
[ "$rc" != 0 ] && ok "the redeploy fails at migrate" || bad "redeploy with CHANGE_ME succeeded"
# Measured: Compose replaces the old api before the new migrate fails, so staging is down until a good deploy
# (guide, sections 12 and 13). Fails here if Compose ever changes that, so the guide gets updated.
eq "a failed redeploy leaves no api running" "$(dc ps -q api | wc -l | tr -d ' ') $(docker inspect "$before" > /dev/null 2>&1 && echo kept || echo removed)" "0 removed"
dc up -d --no-build > /dev/null 2>&1
wait_healthy api
all=$(dc logs --no-color 2>&1)
for secret in "$jwt" "$tokenkey"; do grep -qF -- "$secret" <<< "$all" && bad "a secret value appears in the logs"; done
ok "no secret value appears in any container log"

echo "== 5b. backup and restore, exactly as in the guide (section 14)"
# sql <container> <file> <statement>: the API image's own SQLite driver; prints the first column of the first row.
sql() { docker exec "$1" node --input-type=module -e "import { createDatabase } from '@workfolio/database';
const r = await createDatabase({ url: 'file:$2' }).execute(process.argv[1]); console.log(r.rows[0]?.[0] ?? '')" "$3"; }
db=/var/lib/workfolio/db/workfolio.db
api=$(dc ps -q api)
docker exec "$api" mkdir -p /var/lib/workfolio/backups
sql "$api" "$db" "VACUUM INTO '/var/lib/workfolio/backups/ci.db'" > /dev/null
eq "online backup (VACUUM INTO) is a complete database" "$(sql "$api" /var/lib/workfolio/backups/ci.db 'PRAGMA integrity_check')" ok
users=$(sql "$api" "$db" 'SELECT count(*) FROM users')
dc stop api dashboard > /dev/null 2>&1
docker run --rm --network none -v insight-workfolio-ci-check:/var/lib/workfolio --entrypoint /bin/sh "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" \
  -c 'cd /var/lib/workfolio/db && rm -f workfolio.db-wal workfolio.db-shm && cp ../backups/ci.db workfolio.db'
dc up -d --no-build
wait_healthy api
eq "restored database serves the same users ($users)" "$(sql "$(dc ps -q api)" "$db" 'SELECT count(*) FROM users')" "$users"

echo "== 6. local development overlay (deploy/docker/compose.local.yaml) with the same images"
dc down -v > /dev/null 2>&1
mv .env .env.ci
loc() { WORKFOLIO_BUILD_COMMIT=$commit WORKFOLIO_LOCAL_VOLUME=insight-workfolio-ci-local docker compose -p workfolio-ci-local --env-file deploy/docker/local.env \
  -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.local.yaml "$@"; }
lcfg=$(loc config --format json)
eq "local: own volume (not external), ports 4200/3200, development mode" \
  "$(jq -r '[.volumes["workfolio-data"] | .name, (.external == true | tostring)] + [.services.api.environment.NODE_ENV] + [.services[].ports[]? | "\(.host_ip):\(.published)"] | join(" ")' <<< "$lcfg")" \
  "insight-workfolio-ci-local false development 127.0.0.1:4200 127.0.0.1:3200"
loc up -d --no-build api
for _ in $(seq 1 60); do [ "$(code http://127.0.0.1:4200/api/v1/health)" = 200 ] && break; sleep 2; done
eq "local: the API boots in development mode from the production image" "$(code http://127.0.0.1:4200/api/v1/health)" 200
grep -q '^APPLIED  0037_shift_notifications' <<< "$(loc logs --no-color --no-log-prefix migrate)" && ok "local: migrations apply on start" || bad "local migrate"
loc down -v > /dev/null 2>&1
mv .env.ci .env
echo "docker stack check: PASS"
