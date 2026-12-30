#!/usr/bin/env bash
# End-to-end check of the root compose.yaml (Hostinger Docker Manager) on a DISPOSABLE CI runner: builds both
# images locally (deploy/docker/compose.build.yaml, under the same GHCR names compose.yaml pulls), then runs the
# stack on an empty throwaway volume with placeholder credentials. Pushes nothing to any real registry, deploys
# nothing, talks to no OneDrive. Called by .github/workflows/ci.yml (job docker-stack).
# Covers: compose gates; the volume's environment marker; one writer per environment; the SSH pre-check
# (deploy/docker/predeploy-check.sh) leaving a live api untouched; the encrypted volume backup, verify and restore
# (deploy/docker/volume-backup.sh); build identity (40-hex commit baked read-only into each image, refused when it differs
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
# Compose prefers exported variables to .env: a real volume's name in the caller's shell must never reach `down -v`.
for v in $(grep -ohE '\$\{[A-Z_]+|^  [A-Z_]+:$' compose.yaml | tr -dc 'A-Z_\n') NEXT_PUBLIC_API_URL COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES COMPOSE_PROFILES; do unset "$v"; done
# Every run starts from an empty throwaway volume (a leftover would hide the first-deploy checks).
! docker volume inspect insight-workfolio-ci-check > /dev/null 2>&1 || { echo "leftover volume insight-workfolio-ci-check from an earlier run: docker volume rm it" >&2; exit 1; }

API=http://127.0.0.1:14100 DASH=http://127.0.0.1:13100
# Browser-facing origins: two https names (Chrome sends *.localhost to loopback) on the TLS proxy's port.
WEB_ORIGIN=https://app.wf-ci.localhost:14443 API_ORIGIN=https://api.wf-ci.localhost:14443
tls() { curl -sk --max-time 10 --resolve api.wf-ci.localhost:14443:127.0.0.1 --resolve app.wf-ci.localhost:14443:127.0.0.1 "$@"; }
commit=$(git rev-parse HEAD)
other=fedcba9876543210fedcba9876543210fedcba98 # a valid commit that is not this build
mis=0123456789abcdef0123456789abcdef01234567 # another one, for the image whose tag lies (5e)
IMG_API="ghcr.io/tffdigital/insight-workfolio-api:sha-$commit"
export CI_OTHER_COMMIT=$other
dcargs=(-p workfolio-ci-check -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.ci.yaml)
dc() { docker compose "${dcargs[@]}" "$@"; }
registry='' hostdirs=''
# The empty folders Docker created on this host for the bind-mount tests (5e); only set once they were seen absent. rmdir: never data.
rmhost() { [ -z "$hostdirs" ] || { local s=(); [ "$(id -u)" = 0 ] || s=(sudo -n)
  "${s[@]}" rmdir /var/lib/workfolio/db /var/lib/workfolio /var/lib/workfolio-other /var/libx-workfolio-ci 2> /dev/null || true; }; }
cleanup() {
  rc=$?
  [ ! -e .env.ci ] || mv -f .env.ci .env
  [ "$rc" = 0 ] || dc logs --no-color --tail 80 || true
  dc down -v --remove-orphans > /dev/null 2>&1 || true
  [ -z "$registry" ] || docker rm -f "$registry" > /dev/null 2>&1 || true
  docker image rm "ghcr.io/tffdigital/insight-workfolio-api:sha-$other" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$other" \
    "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$other-ci" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-staging" "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" "127.0.0.1:15000/tffdigital/insight-workfolio-api:9.9.9" > /dev/null 2>&1 || true
  docker compose -p workfolio-ci-local down > /dev/null 2>&1 || true
  # Never down -v here: the second project names the same volume as the main one.
  docker compose -p workfolio-ci-second "${dcargs[@]:2}" down --remove-orphans > /dev/null 2>&1 || true
  WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-external docker compose -p workfolio-ci-external -f compose.yaml down > /dev/null 2>&1 || true
  docker rm -f insight-workfolio-ci-bs-api-1 insight-workfolio-ci-bs-second insight-workfolio-ci-bs-writer insight-workfolio-ci-stopped insight-workfolio-ci-import-user > /dev/null 2>&1 || true
  docker image rm "${IMG_API%:*}:sha-$mis" > /dev/null 2>&1 || true
  docker volume rm insight-workfolio-ci-local insight-workfolio-ci-external insight-workfolio-ci-bootstrap insight-workfolio-ci-labelled insight-workfolio-ci-bs-nodb \
    insight-workfolio-ci-bs-bind insight-workfolio-ci-bs-hostpath insight-workfolio-ci-bs-tmpfs insight-workfolio-ci-other insight-workfolio-ci-import > /dev/null 2>&1 || true
  rmhost
  rm -f .env .env.ci "${nopin:-}" "${pin:-}"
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
# The images are built here and have no registry digest: compose.build.yaml names them without one. nopin is compose.yaml
# itself, only without the digests, for the checks that need the file on its own. No image has nodigest.
nodigest=sha256:$(printf '0%.0s' {1..64}) nopin=$(mktemp)
sed -E 's/@\$\{WORKFOLIO_(API|DASHBOARD)_DIGEST:[^}]*\}//' compose.yaml > "$nopin"
eq "the digest-free copy differs in the three image lines only" "$(diff compose.yaml "$nopin" | grep -c '^<')$(grep -c '@' "$nopin" || true)" "3$(grep -v 'image:' compose.yaml | grep -c '@' || true)"
cat > .env <<ENV
NEXT_PUBLIC_API_URL=$API_ORIGIN
API_HOST_PORT=14100
DASHBOARD_HOST_PORT=13100
DOCKER_NETWORK_SUBNET=172.31.249.0/24
DOCKER_NETWORK_GATEWAY=172.31.249.1
WORKFOLIO_BUILD_COMMIT=$commit
WORKFOLIO_API_DIGEST=$nodigest
WORKFOLIO_DASHBOARD_DIGEST=$nodigest
WORKFOLIO_ENVIRONMENT=ci
WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-check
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
WORKWEEK_START_DAY=7
SCHEDULED_HOURS_PER_DAY=9.5
OFFLINE_MAX_AGE_DAYS=3
ACTIVITY_SAMPLE_SECONDS=20
IDLE_THRESHOLD_SECONDS=420
MAIL_GRAPH_TENANT_ID=mail-tenant
MAIL_GRAPH_CLIENT_ID=mail-client
MAIL_GRAPH_CLIENT_SECRET=mail-placeholder
TIMELAPSE_TTL_HOURS=12
REPORT_SCHEDULER_SECONDS=600
ENV
migrate() { dc run --rm --no-deps -T "$@" migrate 2>&1; }

echo "== 2. both images build; the build refuses anything but a full 40-hex commit"
dc build
docker image ls --filter "reference=ghcr.io/tffdigital/insight-workfolio-*:sha-$commit*"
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
bash deploy/docker/check-dashboard-image.sh "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-ci" "$API_ORIGIN" "$commit" ci && ok "dashboard image" || bad "dashboard image"
eq "api image BUILD_COMMIT (root-owned, read-only)" "$(docker run --rm --network none --entrypoint /bin/sh "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" -c 'stat -c %a:%U /app/apps/api/BUILD_COMMIT; cat /app/apps/api/BUILD_COMMIT' | tr '\n' ' ')" "444:root $commit "

eq "the api image carries this commit's compose.yaml" "$(docker run --rm --network none --entrypoint sha256sum "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" /app/compose.yaml | cut -d' ' -f1)" "$(openssl dgst -sha256 -r compose.yaml | cut -d' ' -f1)"
docker run --rm --network none --entrypoint ffmpeg "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" -hide_banner -encoders 2> /dev/null | grep -c libx264 > /dev/null && ok "the api image's FFmpeg has libx264 (timelapses)" || bad "FFmpeg without libx264"

echo "== 3. migrate gates, on an empty volume"
# Exit 3 = preflight passed, the schema check refused (pending migrations): the api would not start.
gate() { rc=0; out=$(migrate "$@") || rc=$?; }
gate; [ "$rc" = 3 ] && grep -q '^PENDING  0037_shift_notifications' <<< "$out" && grep -q 'nothing was written' <<< "$out" \
  && grep -q "^REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=$commit" <<< "$out" \
  && ! grep -q '^WARNING' <<< "$out" && ok "default: read-only check; pending migrations refuse the deploy and name the approval to give; no warning" || bad "check: rc=$rc $out"
gate -e WORKFOLIO_MIGRATE_COMMIT="$other"; [ "$rc" = 3 ] && grep -q 'WORKFOLIO_MIGRATE_COMMIT names another commit: ignored' <<< "$out" \
  && ok "an approval for another commit is ignored (a leftover approval never migrates a later deploy)" || bad "stale approval: rc=$rc $out"
gate -e WORKFOLIO_MIGRATE_COMMIT=true; [ "$rc" = 3 ] && ok "WORKFOLIO_MIGRATE_COMMIT=true is not an approval" || bad "true: rc=$rc $out"
gate -e ONEDRIVE_CLIENT_SECRET=; [ "$rc" = 1 ] && grep -q '^Migration failed: Invalid environment configuration: ONEDRIVE_CLIENT_ID: .*all required for OneDrive' <<< "$out" \
  && ok "an incomplete configuration fails the preflight, naming the variables" || bad "config: rc=$rc $out"
gate -e ONEDRIVE_CLIENT_SECRET=CHANGE_ME -e ONEDRIVE_TENANT_ID=CHANGE_ME; [ "$rc" = 1 ] \
  && grep -q '^REFUSED: still the template placeholder CHANGE_ME: ONEDRIVE_\(CLIENT_SECRET\|TENANT_ID\) ONEDRIVE_' <<< "$out" \
  && ok "a leftover CHANGE_ME stops the deploy, naming the variables" || bad "CHANGE_ME: rc=$rc $out"
# The value is never printed, only the name. (A trailing or leading space survives when variables arrive as environment.)
for value in 'CHANGE_ME ' ' CHANGE_ME' $'\tCHANGE_ME' 'change_me' 'https://CHANGE_ME/x' 'secretpart-CHANGE_ME' $'secretpart\nCHANGE_ME'; do
  gate -e ONEDRIVE_CLIENT_SECRET="$value"; [ "$rc" = 1 ] && grep -q '^REFUSED: still the template placeholder CHANGE_ME: ONEDRIVE_CLIENT_SECRET $' <<< "$out" \
    && ! grep -q 'secretpart\|PENDING' <<< "$out" || bad "placeholder $(printf %q "$value"): rc=$rc $out"
done
ok "CHANGE_ME is caught anywhere in a value, with spaces, in lower case and on a second line; only the name is printed"
for name in InsightWorkfolio insightworkfolio; do
  gate -e ONEDRIVE_ROOT_FOLDER="$name"; [ "$rc" = 1 ] && grep -q '^REFUSED: ONEDRIVE_ROOT_FOLDER' <<< "$out" && ok "production OneDrive folder '$name' is refused" || bad "rc=$rc $out"
done
gate -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true -e WORKFOLIO_ENVIRONMENT=production; [ "$rc" = 1 ] && grep -q '^REFUSED: volume insight-workfolio-ci-check has no database. A deploy never creates production' <<< "$out" \
  && ok "the cutover switch in production passes the folder check, and stops at the volume without a database" || bad "cutover switch: rc=$rc $out"
gate -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true; [ "$rc" = 1 ] && grep -q '^REFUSED: WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true is only for WORKFOLIO_ENVIRONMENT=production' <<< "$out" \
  && ok "the cutover switch is refused outside production" || bad "cutover switch outside production: rc=$rc $out"
for e in "" Staging "staging prod" "../x"; do
  gate -e WORKFOLIO_ENVIRONMENT="$e"; [ "$rc" = 1 ] && grep -q "^REFUSED: WORKFOLIO_ENVIRONMENT=" <<< "$out" || bad "environment '$e': rc=$rc $out"
done
ok "an empty, upper-case, spaced or path-like WORKFOLIO_ENVIRONMENT is refused"
graph=(-e SCREENSHOT_STORAGE=graph -e GRAPH_TENANT_ID=placeholder -e GRAPH_CLIENT_ID=placeholder -e GRAPH_CLIENT_SECRET=placeholder -e GRAPH_DRIVE_ID=placeholder)
for folder in "Workfolio Screenshots" "workfolio screenshots" "WorkfolioScreenshots"; do
  gate "${graph[@]}" -e GRAPH_FOLDER="$folder"; [ "$rc" = 1 ] && grep -q '^REFUSED: GRAPH_FOLDER' <<< "$out" && ok "production Graph folder '$folder' is refused" || bad "rc=$rc $out"
done
gate "${graph[@]}"; [ "$rc" = 3 ] && grep -q '^preflight:' <<< "$out" && ok "Graph storage with the stack's own folder name passes the preflight" || bad "graph: rc=$rc $out"
echo "-- settings the api would only trip over at boot, when the old container is already gone (D2)"
gate -e SCREENSHOT_STORAGE=google-drive -e GOOGLE_OAUTH_CLIENT_ID=placeholder -e GOOGLE_OAUTH_CLIENT_SECRET=placeholder -e GOOGLE_OAUTH_REDIRECT_URI="$API_ORIGIN/api/v1/storage/google-drive/oauth/callback" \
  -e GOOGLE_DRIVE_ACCOUNT_EMAIL=placeholder@example.com
[ "$rc" = 1 ] && grep -q '^REFUSED: SCREENSHOT_STORAGE=google-drive is not available yet' <<< "$out" && ok "google-drive storage is refused at the gate (the api would crash-loop: no migration records it yet)" || bad "google-drive: rc=$rc $out"
graphcert=(-e SCREENSHOT_STORAGE=graph -e GRAPH_TENANT_ID=placeholder -e GRAPH_CLIENT_ID=placeholder -e GRAPH_DRIVE_ID=placeholder -e GRAPH_CERT_THUMBPRINT=0123456789ABCDEF0123456789ABCDEF01234567)
for key in /var/lib/workfolio/secrets/graph.key /var/lib/workfolio/secrets /var/lib/workfolio/; do
  gate "${graphcert[@]}" -e GRAPH_CERT_KEY_PATH="$key"; [ "$rc" = 1 ] && grep -q '^REFUSED: GRAPH_CERT_KEY_PATH names a file the api cannot read' <<< "$out" || bad "graph key '$key': rc=$rc $out"
done
for key in secrets/graph.key /app/apps/api/BUILD_COMMIT /var/lib/workfolio-other/graph.key /var/lib/workfolio/../../../app/apps/api/BUILD_COMMIT; do
  gate "${graphcert[@]}" -e GRAPH_CERT_KEY_PATH="$key"; [ "$rc" = 1 ] && grep -q '^REFUSED: GRAPH_CERT_KEY_PATH must be a file in the volume' <<< "$out" || bad "graph key '$key': rc=$rc $out"
done
ok "a Graph certificate key that is missing, a folder, relative or outside the volume (also by ..) is refused at the gate"
gate -e GRAPH_CERT_KEY_PATH=/nowhere/graph.key; [ "$rc" = 3 ] && ok "the key file is only looked at for Graph storage" || bad "graph key without graph storage: rc=$rc $out"
for port in 4000 3000 80 1023 0 04100 65536 99999 4100-4105 abc "" "4100 " 127.0.0.1:4100; do
  gate -e API_HOST_PORT="$port"; [ "$rc" = 1 ] && grep -q '^REFUSED: .*\(must each be one port number\|is not allowed\)' <<< "$out" || bad "API_HOST_PORT='$port': rc=$rc $out"
  gate -e DASHBOARD_HOST_PORT="$port"; [ "$rc" = 1 ] && grep -q '^REFUSED: .*\(must each be one port number\|is not allowed\)' <<< "$out" || bad "DASHBOARD_HOST_PORT='$port': rc=$rc $out"
done
ok "host ports: production's 4000 and 3000, privileged ports, 0, ranges, addresses and non-numbers are refused"
gate -e API_HOST_PORT=13100; [ "$rc" = 1 ] && grep -q '^REFUSED: API_HOST_PORT and DASHBOARD_HOST_PORT are both 13100' <<< "$out" && ok "the same host port for both services is refused" || bad "equal ports: rc=$rc $out"
gate -e API_HOST_PORT=1024 -e DASHBOARD_HOST_PORT=65535; [ "$rc" = 3 ] && ok "the lowest and highest allowed host ports pass" || bad "port bounds: rc=$rc $out"
for v in /var/lib/workfolio ../x "bad name" /var/run/docker.sock .hidden "" a $'insight-workfolio-data\n/var/lib/workfolio'; do
  gate -e WORKFOLIO_DATA_VOLUME="$v"; [ "$rc" = 1 ] && grep -q "^REFUSED: WORKFOLIO_DATA_VOLUME must be the name of a Docker volume" <<< "$out" || bad "volume '$v': rc=$rc $out"
done
ok "a WORKFOLIO_DATA_VOLUME that is a path (production's folder, the docker socket), spaced, hidden, empty, one character or two lines is refused"
for value in '<updater PUBLIC key, base64>' '<>' '<secretpart>' '"<secretpart>"' "'<secretpart>'" '<secretpart> '; do
  gate -e DESKTOP_UPDATER_PUBKEY="$value"; [ "$rc" = 1 ] && grep -q '^REFUSED: still a template placeholder in angle brackets: DESKTOP_UPDATER_PUBKEY $' <<< "$out" \
    && ! grep -q 'secretpart\|PENDING' <<< "$out" || bad "placeholder '$value': rc=$rc $out"
done
for value in 'a<b>c' 'k=<x>'; do
  gate -e DESKTOP_UPDATER_PUBKEY="$value"; [ "$rc" = 3 ] || bad "angle brackets inside a value '$value': rc=$rc $out"
done
ok "a template's <...> placeholder is refused, also quoted or padded, naming only the variable; angle brackets inside a real value are not"
gate -e NODE_ENV=development; [ "$rc" = 1 ] && grep -q "^REFUSED: NODE_ENV='development' with WORKFOLIO_ENVIRONMENT=ci: only the environment 'local'" <<< "$out" \
  && ok "development mode is refused outside the laptop overlay (compose.local.yaml applied on a server would approve its own migrations)" || bad "NODE_ENV: rc=$rc $out"
for zero in 0 00; do
  gate -e API_RATE_LIMIT_PER_MINUTE="$zero"; [ "$rc" = 3 ] && grep -q '^WARNING: API_RATE_LIMIT_PER_MINUTE=0 turns the .* rate limits OFF' <<< "$out" || bad "rate limit $zero: rc=$rc $out"
done
gate -e API_RATE_LIMIT_PER_MINUTE=600; [ "$rc" = 3 ] && ! grep -q '^WARNING' <<< "$out" && ok "API_RATE_LIMIT_PER_MINUTE=0 passes with a loud warning; 600 passes without one" || bad "rate limit 600: rc=$rc $out"
for v in abc 0x0 0e0 +0 -0 0.0 " 0" "0 "; do
  gate -e API_RATE_LIMIT_PER_MINUTE="$v"; [ "$rc" = 1 ] && grep -q 'Invalid environment configuration: API_RATE_LIMIT_PER_MINUTE' <<< "$out" || bad "rate limit '$v': rc=$rc $out"
done
ok "a rate limit that is not written in digits is refused: no other spelling of zero turns the limits off unnoticed"
for origin in "$WEB_ORIGIN/" 'https://*' "$WEB_ORIGIN/login"; do
  gate -e CORS_ORIGINS="$origin"; [ "$rc" = 1 ] && grep -q 'Invalid environment configuration: CORS_ORIGINS' <<< "$out" || bad "CORS_ORIGINS='$origin': rc=$rc $out"
done
ok "a CORS origin with a trailing slash, a path or a wildcard is refused (it would match no browser)"
gate -e JWT_SECRET=local-development-only-not-a-secret-0000000000; [ "$rc" = 1 ] && grep -q 'Invalid environment configuration: JWT_SECRET' <<< "$out" && ! grep -q 'not-a-secret' <<< "$out" \
  && ok "a JWT_SECRET published in this repository is refused, and not printed" || bad "weak JWT_SECRET: rc=$rc $out"
gate -e WORKFOLIO_ENVIRONMENT=production -e WORKFOLIO_MIGRATE_COMMIT="$commit"; [ "$rc" = 1 ] && grep -q "A deploy never creates production's" <<< "$out" && ! grep -q APPLIED <<< "$out" \
  && ok "production never starts on a new database, even with migration approval" || bad "production on an empty volume: rc=$rc $out"
gate -e WORKFOLIO_MIGRATE_COMMIT="$commit" -e ONEDRIVE_CLIENT_SECRET=; [ "$rc" = 1 ] && grep -q '^Migration failed: Invalid environment configuration' <<< "$out" && ! grep -q 'new volume' <<< "$out" \
  && ok "an approved first deploy with a bad setting is refused before the volume is marked" || bad "approved, bad setting: rc=$rc $out"
vci() { docker run --rm --network none -v insight-workfolio-ci-check:/v --entrypoint /bin/sh "$IMG_API" -c "$1"; }
vci 'mkdir -p /v/db && : > /v/db/workfolio.db-wal'
gate -e WORKFOLIO_MIGRATE_COMMIT="$commit"; [ "$rc" = 1 ] && grep -q 'files are left in db/ or backups/' <<< "$out" && ! grep -q APPLIED <<< "$out" \
  && ok "an unmarked volume with only a write-ahead log is not taken for a new one" || bad "leftover -wal: rc=$rc $out"
vci 'rm -f /v/db/workfolio.db-wal'
eq "none of these refusals wrote a file to the volume (no database, no marker)" "$(docker run --rm --network none -v insight-workfolio-ci-check:/v --entrypoint /bin/sh "$IMG_API" -c 'find /v -type f | wc -l')" 0

echo "-- build identity, checked before any database access"
for bad in "" main latest "${commit:0:7}" "${commit:0:39}" "${commit}0" "z${commit:1}"; do
  if out=$(migrate -e WORKFOLIO_DEPLOY_COMMIT="$bad"); then bad "migrate ran with commit '$bad'"; fi
  grep -q '^REFUSED: WORKFOLIO_BUILD_COMMIT=.* is not a full 40-hex commit' <<< "$out" || bad "commit '$bad': $out"
  grep -q 'PENDING\|APPLIED' <<< "$out" && bad "commit '$bad': migrate touched the database"
done
ok "migrate refuses an empty, branch, tag, short, long or non-hex commit before touching the database"
# The image tag is moved: sha-<other> now points at this build. Compose pulls it, the preflight refuses it.
docker tag "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" "ghcr.io/tffdigital/insight-workfolio-api:sha-$other"
docker tag "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-ci" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$other-ci"
if out=$(WORKFOLIO_BUILD_COMMIT=$other dc run --rm --no-deps -T migrate 2>&1); then bad "migrate ran an image built from another commit"; fi
grep -q "^REFUSED: the api image was built from '$commit', not WORKFOLIO_BUILD_COMMIT=$other" <<< "$out" && ok "migrate refuses a tag that holds another commit's image" || bad "$out"
if out=$(WORKFOLIO_BUILD_COMMIT=$other timeout 60 docker compose "${dcargs[@]}" run --rm --no-deps -T dashboard 2>&1); then bad "dashboard served another commit's image"; fi
grep -q "^REFUSED: the dashboard image was built from '$commit'" <<< "$out" && ok "dashboard refuses a tag that holds another commit's image" || bad "$out"

docker tag "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-ci" "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-staging"
if out=$(WORKFOLIO_ENVIRONMENT=staging timeout 60 docker compose "${dcargs[@]}" run --rm --no-deps -T dashboard 2>&1); then bad "dashboard served another environment's image"; fi
grep -q "^REFUSED: this dashboard image is not staging's" <<< "$out" && ok "dashboard refuses another environment's image" || bad "$out"
docker image rm "ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-staging" > /dev/null
gate -e WORKFOLIO_API_DIGEST=; [ "$rc" = 1 ] && grep -q '^REFUSED: WORKFOLIO_API_DIGEST and' <<< "$out" && ok "migrate refuses a compose file that does not pass the digests" || bad "no digest: rc=$rc $out"

echo "== 2b. write-once tags: deploy/docker/tag-absent.sh and version-tag.sh against a throwaway local registry"
registry=$(docker run -d -p 127.0.0.1:15000:5000 registry:3@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2)
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:15000/v2/ > /dev/null && break; sleep 1; done
bash deploy/docker/tag-absent.sh http://127.0.0.1:15000 tffdigital/insight-workfolio-api "sha-$commit" && ok "a new sha tag may be published" || bad "new tag"
docker tag "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit"
docker push -q "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" > /dev/null
rc=0; out=$(bash deploy/docker/tag-absent.sh http://127.0.0.1:15000 tffdigital/insight-workfolio-api "sha-$commit" 2>&1) || rc=$?
[ "$rc" = 1 ] && grep -q 'ALREADY EXISTS (sha256:' <<< "$out" && ok "re-publishing an existing sha tag is refused" || bad "existing tag: rc=$rc $out"
# compose.yaml's own image form, <repository>:<tag>@<digest>, really pulled: the tag alone must not be enough.
pin=$(mktemp); sed 's#ghcr.io/#127.0.0.1:15000/#' compose.yaml > "$pin"
real=$(curl -fsI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
  "http://127.0.0.1:15000/v2/tffdigital/insight-workfolio-api/manifests/sha-$commit" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p')
docker image rm "127.0.0.1:15000/tffdigital/insight-workfolio-api:sha-$commit" > /dev/null # so that it must come from the registry
docker volume create insight-workfolio-ci-external > /dev/null
pinned() { rc=0; out=$(WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-external WORKFOLIO_API_DIGEST=$1 DOCKER_NETWORK_SUBNET=172.31.247.0/24 DOCKER_NETWORK_GATEWAY=172.31.247.1 \
  docker compose -p workfolio-ci-external --project-directory . -f "$pin" run --rm --no-deps -T --entrypoint cat migrate /app/apps/api/BUILD_COMMIT 2>&1) || rc=$?; }
pinned "$nodigest"; [ "$rc" != 0 ] && ! grep -qx "$commit" <<< "$out" && ok "a wrong digest starts nothing, although the tag exists in the registry" || bad "wrong digest: rc=$rc $out"
pinned "$real"; [ "$rc" = 0 ] && grep -qx "$commit" <<< "$out" && ok "the approved digest starts exactly this image" || bad "right digest '$real': rc=$rc $out"
DOCKER_NETWORK_SUBNET=172.31.247.0/24 DOCKER_NETWORK_GATEWAY=172.31.247.1 WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-external docker compose -p workfolio-ci-external --project-directory . -f "$pin" down > /dev/null 2>&1
docker volume rm insight-workfolio-ci-external > /dev/null; rm -f "$pin"
rc=0; bash deploy/docker/tag-absent.sh http://127.0.0.1:15999 tffdigital/insight-workfolio-api "sha-$commit" > /dev/null 2>&1 || rc=$?
eq "an unreachable registry fails closed" "$rc" 2
# A version names one commit (deploy/docker/version-tag.sh): one push writes both tags, so a real registry gives them one digest.
bash deploy/docker/version-tag.sh http://127.0.0.1:15000 "$commit" 9.9.9 > /dev/null && ok "a version no image carries yet may be published" || bad "new version"
docker tag "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" "127.0.0.1:15000/tffdigital/insight-workfolio-api:9.9.9"
docker push -q "127.0.0.1:15000/tffdigital/insight-workfolio-api:9.9.9" > /dev/null
bash deploy/docker/version-tag.sh http://127.0.0.1:15000 "$commit" 9.9.9 > /dev/null && ok "the version this commit's api carries may go on its dashboard" || bad "own version"
rc=0; out=$(bash deploy/docker/version-tag.sh http://127.0.0.1:15000 "$other" 9.9.9 2>&1) || rc=$?
[ "$rc" = 1 ] && grep -q 'already names another commit' <<< "$out" && ok "a version another commit's api carries is refused" || bad "another commit's version: rc=$rc $out"
rc=0; bash deploy/docker/version-tag.sh http://127.0.0.1:15999 "$commit" 9.9.9 > /dev/null 2>&1 || rc=$?
eq "an unreachable registry fails closed for a version" "$rc" 2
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
grep -q '^APPLIED  0037_shift_notifications' <<< "$log" && grep -q '^APPLIED  0039_break_cause' <<< "$log" && grep -q '^Foreign keys enforced' <<< "$log" \
  && ok "migrations applied through 0039 (PR #14's break cause)" || bad "$log"
eq "health reports the image's commit" "$(curl -s "$API/api/v1/health" | jq -r .commit)" "$commit"
grep -q '^new volume: marked as ci' <<< "$log" && ok "the first approved deploy marked the new volume as ci" || bad "marker: $log"

echo "-- the volume's environment marker"
vsh() { docker run --rm --network none -v insight-workfolio-ci-check:/var/lib/workfolio --entrypoint /app/apps/api/docker/preflight.sh "$IMG_API" "$@" 2>&1; }
eq "marker: content, owner, mode" "$(docker run --rm --network none -v insight-workfolio-ci-check:/var/lib/workfolio:ro --entrypoint /bin/sh "$IMG_API" -c 'cat /var/lib/workfolio/ENVIRONMENT; stat -c %a:%U /var/lib/workfolio/ENVIRONMENT' | tr '\n' ' ')" "ci 444:node "
gate -e WORKFOLIO_ENVIRONMENT=production -e WORKFOLIO_DATA_VOLUME=insight-workfolio-prod-data; [ "$rc" = 1 ] \
  && grep -q "^REFUSED: volume insight-workfolio-prod-data belongs to environment 'ci', not WORKFOLIO_ENVIRONMENT=production" <<< "$out" && ! grep -q 'PENDING\|APPLIED' <<< "$out" \
  && ok "another environment's settings on this volume are refused before the database is opened" || bad "marker mismatch: rc=$rc $out"
gate -e WORKFOLIO_ENVIRONMENT=production -e WORKFOLIO_MIGRATE_COMMIT="$commit"; [ "$rc" = 1 ] && grep -q 'belongs to environment' <<< "$out" \
  && ok "... even with migration approval" || bad "marker mismatch with approval: rc=$rc $out"
docker run --rm --network none -v insight-workfolio-ci-check:/var/lib/workfolio --entrypoint rm "$IMG_API" -f /var/lib/workfolio/ENVIRONMENT
gate; [ "$rc" = 1 ] && grep -q '^REFUSED: volume insight-workfolio-ci-check has a database but no environment marker. .* adopt-volume ci$' <<< "$out" \
  && ok "a database without a marker is refused, and the message names the command" || bad "no marker: rc=$rc $out"
out=$(vsh adopt-volume Production) && bad "adopted an invalid name" || ok "adopt-volume refuses an invalid name"
grep -qx 'MARKED this volume as ci' <<< "$(vsh adopt-volume ci)" && ok "adopt-volume writes the marker once" || bad "adopt"
grep -qx 'already marked ci' <<< "$(vsh adopt-volume ci)" && ok "adopt-volume again: no change" || bad "adopt again"
out=$(vsh adopt-volume production) && bad "changed a marker" || { grep -q "already marked 'ci'. A marker is never changed" <<< "$out" && ok "adopt-volume never changes an existing marker" || bad "adopt production: $out"; }
gate; [ "$rc" = 0 ] && ok "after adopting, the gate passes again" || bad "after adopt: rc=$rc $out"
eq "... although the api's environment says otherwise (override attempt)" "$(dc exec -T api printenv WORKFOLIO_BUILD_COMMIT)" "$other"
eq "ready is 503: database up, OneDrive not connected" "$(code "$API/api/v1/ready") $(curl -s "$API/api/v1/ready" | grep -o '"database":{"status":"up"' | head -1)" '503 "database":{"status":"up"'
for p in / /login /employees /my; do eq "dashboard $p" "$(code "$DASH$p")" 200; done
asset=$(curl -s "$DASH/login" | grep -o '/_next/static/[^"]*\.js' | head -1)
eq "dashboard static asset" "$(code "$DASH$asset")" 200
for s in api dashboard; do
  eq "$s: not root, read-only, no capabilities" "$(docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}}' "$(dc ps -q "$s")")" "node true [ALL]"
done
# The limits Docker set on the running containers (HostConfig), not what the file says: memory, memory+swap (equal: no swap), CPU, processes.
lim='{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.RestartPolicy.Name}}'
eq "api: 2 GiB, no swap, 1 CPU, 256 processes, restarted unless stopped" "$(docker inspect -f "$lim" "$(dc ps -q api)")" "2147483648 2147483648 1000000000 256 unless-stopped"
eq "dashboard: 1536 MiB, no swap, half a CPU, 256 processes, restarted unless stopped" "$(docker inspect -f "$lim" "$(dc ps -q dashboard)")" "1610612736 1610612736 500000000 256 unless-stopped"
eq "migrate: 512 MiB, no swap, half a CPU, 256 processes, never restarted" "$(docker inspect -f "$lim" "$(dc ps -aq migrate)")" "536870912 536870912 500000000 256 no"
eq "api and dashboard: /tmp is a sized tmpfs" "$(for s in api dashboard; do docker inspect -f '{{index .HostConfig.Tmpfs "/tmp"}}' "$(dc ps -q "$s")"; done | tr '\n' ' ')" "size=256m,mode=1777 size=64m,mode=1777 "
# Host Caddy reaches the api through the published loopback port, so the api sees the network's gateway as its peer and
# trusts exactly that address (TRUST_PROXY). If either were wrong, every client would share one address and one limit.
# Measured with the pairing limit (20 attempts per client address in 10 minutes), which needs no session.
pair() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST -H 'content-type: application/json' -H "X-Forwarded-For: $1" -d '{"code":"AAAAAAAA","label":"ci"}' "$API/api/v1/websites/extension/pair" || true; }
first=$(pair 203.0.113.1); for _ in $(seq 19); do pair 203.0.113.1 > /dev/null; done
[ "$first" != 429 ] && [ "$first" != 000 ] && ok "a pairing attempt with a wrong code is answered ($first)" || bad "pairing attempt: $first"
eq "the 21st attempt from one client address is limited" "$(pair 203.0.113.1)" 429
eq "an address the client itself put in front is ignored: still that client" "$(pair '198.51.100.9, 203.0.113.1')" 429
eq "another client behind the same proxy has its own limit: the api tells clients apart through the published port" "$(pair 203.0.113.2)" "$first"
eq "TRUST_PROXY in the running api is its network's gateway" "$(dc exec -T api printenv TRUST_PROXY) $(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' workfolio-ci-check_app)" "172.31.249.1 172.31.249.1"
eq "running API uses its own OneDrive folder" "$(dc exec -T api printenv ONEDRIVE_ROOT_FOLDER)" "InsightWorkfolio-Docker"

echo "-- attendance, monitoring and mail settings in the running api (none of these is the API's default)"
policy=$(dc exec -T api node --input-type=module -e "
import 'reflect-metadata';
import { buildTimesheet } from '@workfolio/shared';
import { policyProvider } from './dist/common/policy.js';
import { validateEnv } from './dist/config/env.js';
const env = validateEnv(process.env), policy = policyProvider.useFactory({ get: (k) => env[k] });
const day = [{ id: 'a', clockInAt: '2026-03-01T09:00:00.000Z', clockOutAt: '2026-03-01T20:00:00.000Z', breaks: [{ startedAt: '2026-03-01T13:00:00.000Z', endedAt: '2026-03-01T14:00:00.000Z' }] }];
const t = buildTimesheet(day, { from: '2026-03-01', to: '2026-03-01', timeZone: 'UTC', policy });
console.log(JSON.stringify([policy.weekStartsOn, policy.scheduledDailyMinutes, policy.maxOfflineAgeDays, env.ACTIVITY_SAMPLE_SECONDS, env.IDLE_THRESHOLD_SECONDS,
  env.MAIL_GRAPH_TENANT_ID, env.MAIL_GRAPH_CLIENT_ID, env.MAIL_GRAPH_CLIENT_SECRET, env.TIMELAPSE_TTL_HOURS, env.REPORT_SCHEDULER_SECONDS, t.totals.overtimeMs / 60000, t.weeks[0].weekStart]));")
# 11 h minus a 1 h break = 10 h net: 30 min over 9.5 h (the default 8 h would say 120). Sunday 1 March starts its week.
eq "policy, monitoring, mail, and overtime calculated with them" "$policy" '[7,570,3,20,420,"mail-tenant","mail-client","mail-placeholder",12,600,30,"2026-03-01"]'
gate -e INVITATION_MAIL_PROVIDER=graph -e MAIL_SENDER=mail@example.com; [ "$rc" = 0 ] && grep -q 'pending: 0' <<< "$out" && ok "INVITATION_MAIL_PROVIDER=graph can be configured" || bad "graph mail: rc=$rc $out"

echo "== 4b. dashboard to API, cross-origin over https, as a browser sees it"
for _ in $(seq 1 30); do [ "$(tls -o /dev/null -w '%{http_code}' "$API_ORIGIN/api/v1/health")" = 200 ] && break; sleep 1; done
eq "API through the TLS proxy reports this commit" "$(tls "$API_ORIGIN/api/v1/health" | jq -r .commit)" "$commit"
eq "dashboard through the TLS proxy" "$(tls -o /dev/null -w '%{http_code}' "$WEB_ORIGIN/login")" 200
hdr() { tls -o /dev/null -D - "$@" | tr -d '\r' | tr '[:upper:]' '[:lower:]'; }
pre=$(hdr -X OPTIONS -H "Origin: $WEB_ORIGIN" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type' "$API_ORIGIN/api/v1/auth/login")
grep -q '^http/[0-9.]* 204' <<< "$pre" && grep -qx "access-control-allow-origin: $WEB_ORIGIN" <<< "$pre" && grep -qx 'access-control-allow-credentials: true' <<< "$pre" \
  && grep -q '^access-control-allow-methods:.*post' <<< "$pre" && grep -q '^access-control-allow-headers:.*content-type' <<< "$pre" \
  && ok "CORS preflight from the dashboard origin is allowed with credentials" || bad "preflight: $pre"
for o in tauri://localhost http://tauri.localhost; do
  pre=$(hdr -X OPTIONS -H "Origin: $o" -H 'Access-Control-Request-Method: POST' "$API_ORIGIN/api/v1/auth/login")
  grep -qx "access-control-allow-origin: $o" <<< "$pre" && ok "CORS preflight from the desktop app ($o) is allowed" || bad "desktop preflight: $pre"
done
pre=$(hdr -X OPTIONS -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: POST' "$API_ORIGIN/api/v1/auth/login")
grep -q '^access-control-allow-origin' <<< "$pre" && bad "preflight from another origin allowed: $pre" || ok "CORS preflight from another origin gets no allow-origin"
got=$(hdr -H "Origin: $WEB_ORIGIN" "$API_ORIGIN/api/v1/health")
grep -qx "access-control-allow-origin: $WEB_ORIGIN" <<< "$got" && ok "actual cross-origin GET carries allow-origin for the dashboard" || bad "cross-origin GET: $got"
eq "cross-origin POST from another origin is refused (CSRF origin check)" \
  "$(tls -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -d '{"email":"a@example.com","password":"x"}' "$API_ORIGIN/api/v1/auth/login")" 403
# The browser check's own form helpers first, against built-in fixture pages (no stack needed): a submit button that is
# enabled late must still be submitted; a disabled one, or a click that submits nothing, must fail at once (K-1).
node deploy/docker/browser-check.mjs --self-test && ok "browser check helpers pass their self-test" || bad "browser check self-test"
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
wait_healthy dashboard
eq "restarting api/dashboard (Docker, compose, VPS reboot) does not run migrate" "$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -aq migrate)")" "$started"
# A stop is a SIGTERM the process acts on: 137 would mean it sat out the grace period and was killed.
a=$(dc ps -q api) d=$(dc ps -q dashboard) t0=$(date +%s)
dc stop api dashboard > /dev/null 2>&1
codes="$(docker inspect -f '{{.State.ExitCode}}' "$a") $(docker inspect -f '{{.State.ExitCode}}' "$d")"
eq "api and dashboard are stopped" "$(docker inspect -f '{{.State.Running}}' "$a" "$d" | tr '\n' ' ')" "false false "
case $codes in *137*) bad "api/dashboard were killed instead of stopping (exit codes $codes)" ;; *) ok "api and dashboard ended on the SIGTERM, not on a kill after the grace period (exit codes $codes, $(($(date +%s) - t0)) s)" ;; esac
[ $(($(date +%s) - t0)) -lt 20 ] && ok "... well inside their grace periods" || bad "the stop took $(($(date +%s) - t0)) s"
dc down > /dev/null 2>&1
dc up -d --no-build
wait_healthy api
wait_healthy dashboard
log=$(dc logs --no-color --no-log-prefix migrate)
grep -q 'pending: 0' <<< "$log" && grep -q 'nothing was written' <<< "$log" && ! grep -q APPLIED <<< "$log" && ok "data persisted; redeploy without approval only checked" || bad "$log"
out=$(migrate -e WORKFOLIO_MIGRATE_COMMIT="$commit") && grep -q 'No pending migrations' <<< "$out" && ok "re-running an approved migration is a no-op" || bad "rerun: $out"
gate -e WORKFOLIO_MIGRATE_COMMIT="$commit" -e ONEDRIVE_CLIENT_SECRET=; [ "$rc" = 1 ] && grep -q '^Migration failed: Invalid environment configuration' <<< "$out" && ! grep -q APPLIED <<< "$out" \
  && ok "an APPROVED migration is refused too when the configuration is incomplete" || bad "approved with a bad configuration: rc=$rc $out"
gate "${graphcert[@]}" -e GRAPH_CERT_KEY_PATH=/var/lib/workfolio/ENVIRONMENT; [ "$rc" = 0 ] && ok "Graph storage with a readable key file in the volume passes the gate" || bad "graph key present: rc=$rc $out"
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

echo "-- one writer: a second project for the same environment cannot start (fixed container names)"
before=$(dc ps -q api)
rc=0; out=$(API_HOST_PORT=14101 DASHBOARD_HOST_PORT=13101 DOCKER_NETWORK_SUBNET=172.31.247.0/24 DOCKER_NETWORK_GATEWAY=172.31.247.1 WORKFOLIO_MIGRATE_COMMIT=$commit \
  docker compose -p workfolio-ci-second "${dcargs[@]:2}" up -d --no-build 2>&1) || rc=$?
[ "$rc" != 0 ] && grep -Eq 'insight-workfolio-ci-(migrate|api).*already in use' <<< "$out" && ok "refused: the container name is taken" || bad "second project: rc=$rc $out"
eq "the second project runs nothing (its migrate was never created)" "$(docker ps -q --filter label=com.docker.compose.project=workfolio-ci-second | wc -l | tr -d ' ')" 0
docker compose -p workfolio-ci-second "${dcargs[@]:2}" down --remove-orphans > /dev/null 2>&1
eq "the first project's api is the same container" "$(dc ps -q api)" "$before"

echo "-- the SSH pre-check (deploy/docker/predeploy-check.sh) against the live stack"
# pre <project> <env file> [compose file]
pre() { rc=0; out=$(bash deploy/docker/predeploy-check.sh "$1" "$2" "${3:-$nopin}" 2>&1) || rc=$?; }
penv=$(mktemp); cp .env "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 0 ] && grep -q '^PRE-CHECK PASSED' <<< "$out" && grep -q 'running api untouched' <<< "$out" && ok "a good deploy passes" || bad "pre-check: rc=$rc $out"
sed 's/^ONEDRIVE_TOKEN_KEY=.*/ONEDRIVE_TOKEN_KEY=CHANGE_ME/' .env > "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 1 ] && grep -q '^REFUSED: still the template placeholder CHANGE_ME: ONEDRIVE_TOKEN_KEY' <<< "$out" && grep -q '^DO NOT DEPLOY' <<< "$out" \
  && ! grep -qF -- "$tokenkey" <<< "$out" && ok "a bad deploy is refused, naming only the variable" || bad "pre-check CHANGE_ME: rc=$rc $out"
eq "... and the live api kept running, unchanged" "$(dc ps -q --status running api)" "$before"
wait_healthy api
grep -v '^JWT_SECRET=' .env > "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 1 ] && grep -q 'do not render: required variable JWT_SECRET' <<< "$out" && ok "a missing variable is refused" || bad "pre-check missing: rc=$rc $out"
cp .env "$penv"
pre workfolio-ci-staging "$penv"; [ "$rc" = 1 ] && grep -q 'used by containers outside project workfolio-ci-staging' <<< "$out" && ok "a wrong project name is refused (F-01)" || bad "pre-check project: rc=$rc $out"
sed 's/^WORKFOLIO_ENVIRONMENT=.*/WORKFOLIO_ENVIRONMENT=production/' .env > "$penv"
pre workfolio-ci-check "$penv" compose.yaml; [ "$rc" = 1 ] && grep -q "insight-workfolio-api@$nodigest is not available" <<< "$out" && ok "a digest no image has is refused, although the tag exists here" || bad "pre-check image: rc=$rc $out"
for e in production staging; do
  sed "s/^WORKFOLIO_ENVIRONMENT=.*/WORKFOLIO_ENVIRONMENT=$e/" .env > "$penv"
  pre workfolio-ci-check "$penv"; [ "$rc" = 1 ] && grep -q 'is not pinned to an approved digest' <<< "$out" || bad "pre-check without digests, $e: rc=$rc $out"
done; ok "staging and production are refused without the approved digests"
sed 's/^API_HOST_PORT=.*/API_HOST_PORT=abc/' .env > "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 1 ] && grep -q 'do not render: not a missing variable; check API_HOST_PORT' <<< "$out" && ok "a value Compose cannot render is refused with a reason" || bad "pre-check render: rc=$rc $out"
sed 's/^API_HOST_PORT=.*/API_HOST_PORT=4000/' .env > "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 1 ] && grep -qE '^REFUSED: host port 4000 is not allowed|port 4000 .*in use' <<< "$out" && ok "production's API port is refused by the pre-check" || bad "pre-check port 4000: rc=$rc $out"
# Another environment left on this stack's ports or subnet: a second project on its own (absent) volume, so only these checks can refuse.
docker volume create insight-workfolio-ci-other > /dev/null
sed 's/^WORKFOLIO_DATA_VOLUME=.*/WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-other/' .env > "$penv"
pre workfolio-ci-other "$penv"; [ "$rc" = 1 ] && grep -q 'host port 1[34]100 belongs to a container outside project workfolio-ci-other' <<< "$out" && ok "host ports another project holds are refused" || bad "pre-check ports: rc=$rc $out"
sed 's/^WORKFOLIO_DATA_VOLUME=.*/WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-other/; s/^API_HOST_PORT=.*/API_HOST_PORT=14102/; s/^DASHBOARD_HOST_PORT=.*/DASHBOARD_HOST_PORT=13102/' .env > "$penv"
pre workfolio-ci-other "$penv"; [ "$rc" = 1 ] && grep -q 'subnet 172.31.249.0/24 belongs to another Docker network: workfolio-ci-check_app' <<< "$out" && ok "a subnet another project's network has is refused" || bad "pre-check subnet: rc=$rc $out"
# The same for a STOPPED container of another project (its stack is down, its ports are still its own), and for a process on the host.
docker run -d --name insight-workfolio-ci-stopped --label com.docker.compose.project=workfolio-ci-elsewhere -p 127.0.0.1:14102:80 --entrypoint sleep "$IMG_API" 600 > /dev/null
docker stop -t 1 insight-workfolio-ci-stopped > /dev/null
sed 's/^WORKFOLIO_DATA_VOLUME=.*/WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-other/; s/^API_HOST_PORT=.*/API_HOST_PORT=14102/; s/^DASHBOARD_HOST_PORT=.*/DASHBOARD_HOST_PORT=13102/; s/^DOCKER_NETWORK_SUBNET=.*/DOCKER_NETWORK_SUBNET=172.31.247.0\/24/; s/^DOCKER_NETWORK_GATEWAY=.*/DOCKER_NETWORK_GATEWAY=172.31.247.1/' .env > "$penv"
pre workfolio-ci-other "$penv"; [ "$rc" = 1 ] && grep -q 'host port 14102 belongs to a container outside project workfolio-ci-other: /insight-workfolio-ci-stopped' <<< "$out" && ok "a host port of another project's STOPPED container is refused" || bad "pre-check stopped: rc=$rc $out"
docker rm -f insight-workfolio-ci-stopped > /dev/null
python3 -m http.server 14102 --bind 127.0.0.1 > /dev/null 2>&1 & listener=$!
for _ in $(seq 1 20); do (exec 3<> /dev/tcp/127.0.0.1/14102) 2> /dev/null && break; sleep 0.5; done
pre workfolio-ci-other "$penv"; kill "$listener" 2> /dev/null || true
[ "$rc" = 1 ] && grep -q 'host port 14102 is in use by a process on this host' <<< "$out" && ok "a host port a process on the host listens on is refused" || bad "pre-check host listener: rc=$rc $out"
docker volume rm insight-workfolio-ci-other > /dev/null
sed 's/^API_RATE_LIMIT_PER_MINUTE=.*//' .env > "$penv"; echo API_RATE_LIMIT_PER_MINUTE=0 >> "$penv"
pre workfolio-ci-check "$penv"; [ "$rc" = 0 ] && grep -q '^WARNING: API_RATE_LIMIT_PER_MINUTE=0' <<< "$out" && ok "the pre-check shows the warning that the rate limits are off" || bad "pre-check warning: rc=$rc $out"
rm -f "$penv"
eq "after every pre-check: the same api" "$(dc ps -q --status running api)" "$before"

echo "== 5b. backup and restore: the marked blocks of the guide (section 14), run as they are on this throwaway volume"
guide=docs/deployment-hostinger-docker.md
export V=insight-workfolio-ci-check IMG="ghcr.io/tffdigital/insight-workfolio-api:sha-$commit" B=first.db
block() { sed -n "/^<!-- ci:$1 -->\$/,/^<!-- \/ci -->\$/p" "$guide" | sed '/^<!--/d; /^```/d'; }
work=$(mktemp -d)
# run <block>: in its own shell and an empty folder, as an operator would. Sets rc and out.
run() { local text; text=$(block "$1"); [ -n "$text" ] || bad "the guide has no block ci:$1"; rc=0; out=$(cd "$work" && bash -c "$text" 2>&1) || rc=$?; }
# sql <file in the volume> <statement>: the image's own SQLite driver in a one-off container; first column of the first row.
sql() { docker run --rm --network none -v "$V:/var/lib/workfolio" --entrypoint node "$IMG" --input-type=module -e "import { createDatabase } from '@workfolio/database';
const r = await createDatabase({ url: 'file:/var/lib/workfolio/$1' }).execute(process.argv[1]); console.log(r.rows[0]?.[0] ?? '')" "$2"; }
live=db/workfolio.db
last=$(sql "$live" 'SELECT max(id) FROM schema_migrations') users=$(sql "$live" 'SELECT count(*) FROM users')
[ "$users" -ge 1 ] || bad "no users to back up"

run backup; [ "$rc" = 0 ] && grep -qx 'BACKUP OK backups/first.db' <<< "$out" && ok "backup while the api runs" || bad "backup: rc=$rc $out"
run verify; [ "$rc" = 0 ] && grep -qx "VERIFIED backups/first.db: last migration $last, users $users" <<< "$out" && ok "verify: $(head -1 <<< "$out")" || bad "verify: rc=$rc $out"
sum=$(sed -n 's/^sha256 //p' <<< "$out")
run backup; [ "$rc" != 0 ] && grep -q 'already exists' <<< "$out" && ok "an existing backup is never overwritten" || bad "overwrite: rc=$rc $out"
run copy-out; [ "$rc" = 0 ] && [ "${out%% *}" = "$sum" ] && ok "the copy taken off the volume has the same checksum" || bad "copy-out: rc=$rc $out"
V=insight-workfolio-no-such-volume run backup; [ "$rc" != 0 ] && ! docker volume inspect insight-workfolio-no-such-volume > /dev/null 2>&1 \
  && ok "a wrong volume name fails and creates no volume" || bad "wrong volume: rc=$rc $out"

echo "-- after a refused deploy: no api container, and the backup still works"
rc=0; ONEDRIVE_REDIRECT_URI="$API_ORIGIN/CHANGE_ME" dc up -d --no-build > /dev/null 2>&1 || rc=$?
eq "refused deploy; api containers left" "$([ "$rc" != 0 ] && echo refused) $(dc ps -q api | wc -l | tr -d ' ')" "refused 0"
export B=second.db
run backup; [ "$rc" = 0 ] && ok "backup without an api container" || bad "backup: rc=$rc $out"
run verify; [ "$rc" = 0 ] && ok "$(head -1 <<< "$out")" || bad "verify: rc=$rc $out"
dc down > /dev/null 2>&1

echo "-- restore with every container gone; data written after the backup disappears, the old database is kept"
sql "$live" "INSERT INTO users (id, email, role) VALUES ('00000000-0000-4000-8000-000000000001', 'after-backup@example.com', 'EMPLOYEE')" > /dev/null
eq "one user added after the backup" "$(sql "$live" 'SELECT count(*) FROM users')" "$((users + 1))"
run stop; [ "$rc" = 0 ] && [ -z "$out" ] && ok "stop step with nothing running" || bad "stop: rc=$rc $out"
run restore; [ "$rc" = 0 ] && grep -q '^RESTORED backups/second.db; the previous database is in backups/pre-restore-' <<< "$out" && ok "$out" || bad "restore: rc=$rc $out"
eq "users after the restore; journal mode" "$(sql "$live" 'SELECT count(*) FROM users') $(sql "$live" 'PRAGMA journal_mode')" "$users wal"
aside=${out##* }
eq "the replaced database is kept, with the later user" "$(sql "$aside/workfolio.db" 'SELECT count(*) FROM users')" "$((users + 1))"
dc up -d --no-build > /dev/null 2>&1 || bad "deploy after the restore"
wait_healthy api; wait_healthy dashboard
ok "a deploy brings the whole stack back on the restored database"

echo "-- restore while the stack runs"
run restore; [ "$rc" != 0 ] && grep -q 'RESTORE NOT DONE' <<< "$out" && ok "refused while a container still uses the volume" || bad "restore while running: rc=$rc $out"
run stop; [ "$rc" = 0 ] && [ -z "$(docker ps -q --filter "volume=$V")" ] && ok "stop step stops the api" || bad "stop: rc=$rc $out"
printf 'not a database, but long enough to be read as a broken SQLite header.%.0s' {1..40} > "$work/damaged.db"
head -c 60000 "$work/first.db" > "$work/truncated.db"; : > "$work/empty.db"
for f in damaged truncated empty; do
  export B=$f.db
  run copy-in; [ "$rc" = 0 ] || bad "copy-in $f: $out"
  run verify; [ "$rc" != 0 ] && grep -q '^NOT USABLE' <<< "$out" || bad "verify accepted a $f backup: $out"
  run restore; [ "$rc" != 0 ] && grep -q 'RESTORE FAILED, database not touched' <<< "$out" || bad "restored a $f backup: $out"
done
eq "damaged, truncated and empty backups are refused and the database is untouched" "$(sql "$live" 'SELECT count(*) FROM users')" "$users"

echo "-- a marked volume whose database is gone (a restore cut off half way): even an approved deploy refuses, and creates none"
vmv() { docker run --rm --network none -v "$V:/v" --entrypoint /bin/sh "$IMG" -c "$1"; }
vmv 'mv /v/db /v/db.held'
gate -e WORKFOLIO_MIGRATE_COMMIT="$commit"; [ "$rc" = 1 ] && grep -q "^REFUSED: volume $V is marked 'ci' but has no database" <<< "$out" && ! grep -q APPLIED <<< "$out" \
  && ok "refused, naming the restore" || bad "marked volume without a database: rc=$rc $out"
vmv '[ ! -e /v/backups ] || mv /v/backups /v/backups.held; mkdir -p /v/db; : > /v/db/workfolio.db'
gate -e WORKFOLIO_MIGRATE_COMMIT="$commit"; [ "$rc" = 1 ] && grep -q "is marked 'ci' but has no database (missing or empty file)" <<< "$out" && ! grep -q APPLIED <<< "$out" \
  && ok "an empty file in place of the database, and no copies in the volume: refused as well" || bad "empty database file: rc=$rc $out"
eq "the empty file was not turned into a database" "$(vmv 'wc -c < /v/db/workfolio.db; rm -f /v/db/workfolio.db; [ ! -e /v/backups.held ] || mv /v/backups.held /v/backups' | tr -d ' ')" 0
eq "no database was created" "$(vmv '[ -e /v/db/workfolio.db ] && echo created; rm -rf /v/db; mv /v/db.held /v/db')$(sql "$live" 'SELECT count(*) FROM users')" "$users"

echo "-- an older backup: the deploy refuses until it is approved, and only a start without migrate crash-loops"
# Every migration of this build except the last, recorded as the real runner records them.
docker run --rm --network none -v "$V:/var/lib/workfolio" --entrypoint node "$IMG" --input-type=module -e "
import { createHash } from 'node:crypto';
import { createDatabase, MIGRATIONS } from '@workfolio/database';
const db = createDatabase({ url: 'file:/var/lib/workfolio/backups/older.db' });
await db.execute(\"CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT 'x', checksum TEXT) STRICT\");
for (const m of MIGRATIONS.slice(0, -1)) await db.batch([...m.statements, { sql: 'INSERT INTO schema_migrations (id, checksum) VALUES (?, ?)', args: [m.id, createHash('sha256').update(JSON.stringify(m.statements)).digest('hex')] }], 'write');"
export B=older.db
run restore; [ "$rc" = 0 ] && ok "$out" || bad "restore older: rc=$rc $out"
docker start "$(dc ps -aq api)" > /dev/null
for _ in $(seq 1 30); do n=$(docker inspect -f '{{.RestartCount}}' "$(dc ps -aq api)"); [ "$n" -ge 2 ] && break; sleep 2; done
[ "$n" -ge 2 ] && grep -q 'pending migration(s)' <<< "$(dc logs --no-color --tail 60 api 2>&1)" && ok "docker start skips migrate: the api refuses the database and crash-loops (restarted $n times), as the guide warns" || bad "restarts: $n"
run stop; [ "$rc" = 0 ] || bad "stop: $out"
rc=0; dc up -d --no-build > /dev/null 2>&1 || rc=$?
eq "deploy without approval: refused, exit code of migrate, api containers running" "$([ "$rc" != 0 ] && echo refused) $(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -aq migrate)") $(dc ps -q --status running api | wc -l | tr -d ' ')" "refused 3 0"
WORKFOLIO_MIGRATE_COMMIT=$commit dc up -d --no-build > /dev/null 2>&1 || bad "approved deploy on the older database"
wait_healthy api
grep -q "^APPLIED  $last" <<< "$(dc logs --no-color --no-log-prefix migrate)" && eq "approved deploy applies only the missing migration" "$(dc logs --no-color --no-log-prefix migrate | grep -c '^APPLIED')" 1 || bad "approved deploy"

echo "-- back to the copy that left the volume, into the same stack"
export B=returned.db; cp "$work/first.db" "$work/returned.db"
run copy-in; [ "$rc" = 0 ] || bad "copy-in: $out"
run verify; grep -qx "sha256 $sum" <<< "$out" && ok "the copy brought back has the original checksum" || bad "copy-in checksum: $out"
run stop; run restore; [ "$rc" = 0 ] || bad "restore: $out"
dc up -d --no-build > /dev/null 2>&1 || bad "deploy after the last restore"
wait_healthy api
eq "users" "$(sql "$live" 'SELECT count(*) FROM users')" "$users"

echo "== 5d. scheduled backup script (deploy/docker/volume-backup.sh): encrypted, verified, environment-checked, restorable"
bk="$work/vb"; mkdir -p "$bk"; openssl rand -base64 48 > "$work/pass"
vb() { rc=0; out=$(BACKUP_IMAGE_BUILT_HERE=true WORKFOLIO_ENVIRONMENT=${VB_ENV:-ci} BACKUP_IMAGE=${VB_IMG:-} WORKFOLIO_DATA_VOLUME=$V BACKUP_DIR=$bk BACKUP_GPG_PASSPHRASE_FILE=$work/pass bash deploy/docker/volume-backup.sh "$@" 2>&1) || rc=$?; }
vb backup; [ "$rc" = 0 ] && grep -q "^BACKUP OK $bk/ci-.*migration=$last users=$users" <<< "$out" && ok "backup while the api runs, with the running api's image" || bad "volume backup: rc=$rc $out"
f=$(ls "$bk"/ci-*.db.gz.gpg)
# The database passes through the helper container's stdout: no container of this script may have a Docker log.
mkdir "$work/spy"; printf '#!/bin/sh\necho "$*" | head -1 >> "%s"\nexec "%s" "$@"\n' "$work/spy/args" "$(command -v docker)" > "$work/spy/docker"; chmod +x "$work/spy/docker"
PATH="$work/spy:$PATH" vb verify "$f"; [ "$rc" = 0 ] || bad "verify through the spy: $out"
PATH="$work/spy:$PATH" VB_ENV=ci bk="$work/spyout" vb backup; [ "$rc" = 0 ] || bad "backup through the spy: $out"
eq "containers of backup and verify; those without --log-driver none" "$(grep -c '^run ' "$work/spy/args") $(grep '^run ' "$work/spy/args" | grep -vc -- '--log-driver none')" "2 0"
echo "-- a malformed retention setting: refused before anything is backed up or deleted"
for k in 30d "30 # days" -1 1.5; do
  BACKUP_KEEP_DAILY_DAYS=$k vb backup; [ "$rc" = 1 ] && grep -q "must be whole numbers (got '$k'" <<< "$out" && ! grep -q 'retention: removed\|^BACKUP OK' <<< "$out" || bad "BACKUP_KEEP_DAILY_DAYS='$k': rc=$rc $out"
done; eq "retention settings 30d, '30 # days', -1 and 1.5 are refused; backups kept" "$(ls "$bk"/ci-*.db.gz.gpg)" "$f"
eq "only encrypted output and its manifest, mode 600" "$(find "$bk" -maxdepth 1 -type f ! -name .lock -printf '%m %f\n' | sed 's/ci-[0-9TZ]*/X/' | sort | tr '\n' ' ')" "600 X.db.gz.gpg 600 X.db.gz.gpg.manifest "
pk=$(gpg --batch --list-packets "$f" 2>&1 || true) # no passphrase: it lists the packets, then exits non-zero
grep -q 'symkey enc packet' <<< "$pk" && ! grep -q 'SQLite format' "$f" && ok "the backup is gpg symmetric-encrypted" || bad "not encrypted"
grep -q "environment=ci volume=$V" "$f.manifest" && ok "the manifest records the environment and volume" || bad "manifest: $(cat "$f.manifest")"
vb verify "$f"; [ "$rc" = 0 ] && grep -q "^VERIFIED $f: migration=$last users=$users" <<< "$out" && ok "verify: decrypts, checksum and integrity" || bad "verify: rc=$rc $out"
dmg="$bk/ci-20000101T000000Z.db.gz.gpg" orig=$(sha256sum < "$f")
cp "$f" "$dmg"; cp "$f.manifest" "$dmg.manifest"
vb verify "$dmg"; [ "$rc" = 0 ] && ok "the copy verifies before it is damaged" || bad "copy verify: rc=$rc $out"
# Damage: XOR-flip byte 200 (inside the encrypted data), so the copy always differs (K-2: writing a fixed 'x' did not).
[ "$(stat -c %s "$dmg")" -gt 1000 ] || bad "backup too small to damage at byte 200"
byte=$(od -An -tu1 -j200 -N1 "$dmg" | tr -d ' ')
printf '%b' "\\0$(printf %03o $((byte ^ 255)))" | dd of="$dmg" bs=1 seek=200 conv=notrunc 2>/dev/null
! cmp -s "$f" "$dmg" && [ "$(cmp -l "$f" "$dmg" | wc -l)" = 1 ] && ok "the damaged copy differs from the original in exactly one byte" || bad "damage did not change the copy"
vb verify "$dmg"; [ "$rc" != 0 ] && ok "a damaged backup fails verify" || bad "damaged verify: $out"
eq "the original backup is unchanged" "$(sha256sum < "$f")" "$orig"
vb verify "$f"; [ "$rc" = 0 ] && ok "the original still verifies" || bad "original verify: rc=$rc $out"
VB_ENV=staging VB_IMG=$IMG vb backup; [ "$rc" != 0 ] && grep -q "marked 'ci', not staging" <<< "$out" && ok "backup refuses a volume marked for another environment" || bad "env identity: rc=$rc $out"
vb restore "$f"; [ "$rc" != 0 ] && grep -q 'containers still use' <<< "$out" && ok "restore refuses while the stack runs" || bad "restore running: rc=$rc $out"
sql "$live" "INSERT INTO users (id, email, role) VALUES ('00000000-0000-4000-8000-000000000002', 'after-volume-backup@example.com', 'EMPLOYEE')" > /dev/null
# vstate <volume>: sha256 of every file in the volume, then whether it has a marker (read-only mount).
vstate() { docker run --rm --network none -v "$1:/var/lib/workfolio:ro" --entrypoint /bin/sh "$IMG" -c \
  'cd /var/lib/workfolio && find . -type f | sort | xargs -r sha256sum; [ -e ENVIRONMENT ] && echo marked || echo unmarked'; }
dc stop > /dev/null 2>&1
vstop=$(vstate "$V")
vb restore "$dmg"; [ "$rc" = 1 ] && ! grep -q '^RESTORED' <<< "$out" && ok "restore refuses a damaged backup" || bad "damaged restore: rc=$rc $out"
eq "... and every file of the volume is unchanged" "$(vstate "$V")" "$vstop"
# The copy is cut short on its way into the container (as when the client dies): refused there, and no part of it stays.
mkdir "$work/cut"; printf '#!/bin/sh\ncase "$*" in *SUM=*) head -c 50000 | "%s" "$@" ;; *) exec "%s" "$@" ;; esac\n' "$(command -v docker)" "$(command -v docker)" > "$work/cut/docker"; chmod +x "$work/cut/docker"
PATH="$work/cut:$PATH" vb restore "$f"; [ "$rc" = 1 ] && grep -q 'RESTORE FAILED, database not touched: the copy did not arrive complete' <<< "$out" && ok "restore refuses a copy that arrives incomplete" || bad "cut restore: rc=$rc $out"
eq "... and every file of the volume is unchanged, no partial copy" "$(vstate "$V")" "$vstop"
vb restore "$f"; [ "$rc" = 0 ] && grep -q '^RESTORED into ci' <<< "$out" && ok "restore with the stack stopped" || bad "volume restore: rc=$rc $out"
plain() { docker run --rm --network none -v "$V:/v:ro" --entrypoint /bin/sh "$IMG" -c 'cd /v; find . -name "restore-*" -o -name "*.restoring*"; stat -c %a db/workfolio.db'; }
eq "the restore leaves no extra plaintext copy in the volume, and the database is private" "$(plain)" 600
dc up -d --no-build > /dev/null 2>&1 || bad "deploy after the volume restore"
wait_healthy api
eq "the user added after the backup is gone" "$(sql "$live" 'SELECT count(*) FROM users')" "$users"
echo "-- a backup interrupted while its plaintext copy is on disk: SIGTERM cleans up, the run after a SIGKILL cleans up"
# gzip is the first step after the plaintext copy: this one records that it was reached, then hangs until it is killed.
mkdir "$work/shim"
# shellcheck disable=SC2016  # expanded by the shim, not here
printf '#!/bin/sh\nhead -c 13 "$BACKUP_DIR"/.work-*/plain.db > "$HIT"\nexec sleep 120\n' > "$work/shim/gzip"
chmod +x "$work/shim/gzip"
kept() { find "$bk" -mindepth 1 -maxdepth 1 ! -name .lock ! -name '.work-*' | sort | xargs sha256sum; }
unlocked() { flock -n "$bk/.lock" true && echo free || echo held; }
# interrupt <signal>: to the whole process group, as systemd stops a service. Sets rc to the script's exit status.
interrupt() { local pid; rm -f "$work/hit"
  HIT=$work/hit PATH="$work/shim:$PATH" WORKFOLIO_ENVIRONMENT=ci WORKFOLIO_DATA_VOLUME=$V BACKUP_DIR=$bk BACKUP_GPG_PASSPHRASE_FILE=$work/pass \
    setsid bash deploy/docker/volume-backup.sh backup > "$work/int.log" 2>&1 & pid=$!
  for _ in $(seq 1 120); do [ -s "$work/hit" ] && break; sleep 0.5; done
  eq "SIG$1 arrives with a plaintext database in the work folder and the lock held" "$(cat "$work/hit" 2>/dev/null) $(unlocked)" "SQLite format held"
  kill "-$1" -- "-$pid"; rc=0; wait "$pid" 2> /dev/null || rc=$?
  for _ in $(seq 1 50); do kill -0 -- "-$pid" 2> /dev/null || break; sleep 0.1; done; }
keep=$(kept)
interrupt TERM; [ "$rc" != 0 ] && ! grep -q '^BACKUP OK' "$work/int.log" && ok "SIGTERM: the backup fails (exit $rc)" || bad "SIGTERM: rc=$rc $(cat "$work/int.log")"
eq "SIGTERM: no work folder or plaintext left, lock released" "$(find "$bk" -name '.work-*' -o -name '*.db') $(unlocked)" " free"
eq "SIGTERM: no partial backup, the others unchanged" "$(kept)" "$keep"
interrupt KILL; [ "$rc" = 137 ] || bad "SIGKILL: rc=$rc $(cat "$work/int.log")"
eq "SIGKILL leaves the plaintext behind (nothing can clean up), lock released" "$(head -c 13 "$bk"/.work-*/plain.db) $(unlocked)" "SQLite format free"
eq "SIGKILL: no partial backup, the others unchanged" "$(kept)" "$keep"
vb backup; [ "$rc" = 0 ] && grep -q 'retention: removed ci-20000101T000000Z.db.gz.gpg' <<< "$out" && [ ! -e "$bk/ci-20000101T000000Z.db.gz.gpg.manifest" ] \
  && ok "retention removes an expired backup and its manifest" || bad "retention: rc=$rc $out"
eq "that run removed the killed run's plaintext, and left none" "$(find "$bk" -name '.work-*' -o -name '*.db')" ""

echo "== 5e. bootstrap-backup (OD-7): the one encrypted baseline of an UNMARKED staging volume before its adoption"
S=insight-workfolio-ci-bootstrap FAKE=insight-workfolio-ci-bs-api-1 bs="$work/bs"
docker volume create "$S" > /dev/null
# Staging's volume today: a database with applied migrations and no ENVIRONMENT marker (a copy of this run's database).
docker run --rm --network none -v "$V:/src" -v "$S:/var/lib/workfolio" --entrypoint node "$IMG" --input-type=module -e \
  "import { createDatabase } from '@workfolio/database'; await createDatabase({ url: 'file:/src/db/workfolio.db' }).execute(\"VACUUM INTO '/var/lib/workfolio/db/workfolio.db'\")"
sv() { docker run --rm --network none -v "$S:/var/lib/workfolio" --entrypoint /bin/sh "$IMG" -c "$1" 2>&1; }
eq "the bootstrap volume: database, no marker" "$(sv 'ls /var/lib/workfolio/db/workfolio.db; [ -e /var/lib/workfolio/ENVIRONMENT ] || echo unmarked' | tr '\n' ' ')" "/var/lib/workfolio/db/workfolio.db unmarked "
before=$(sv 'ls -A /var/lib/workfolio')
# fake <docker run options…>: staging's api as Docker shows it (one Compose api container on the volume). It only sleeps.
fake() { docker rm -f "$FAKE" > /dev/null 2>&1 || true
  docker run -d --name "$FAKE" --network none --label com.docker.compose.project="${PROJ:-insight-workfolio-ci-bs}" \
    --label com.docker.compose.service="${SVC:-api}" -v "${FVOL:-$S}:/var/lib/workfolio${FOPT:-}" -e SCREENSHOT_STORAGE=onedrive "$@" --entrypoint sleep "${FIMG:-$IMG}" 3600 > /dev/null; }
staging=(-e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio-Staging)
bsb() { rc=0; out=$(WORKFOLIO_ENVIRONMENT=${BS_ENV:-staging} WORKFOLIO_DATA_VOLUME=${BS_VOL:-$S} WORKFOLIO_BOOTSTRAP_VOLUME=${BS_OPT-${BS_VOL:-$S}} \
  BACKUP_IMAGE_BUILT_HERE=true BACKUP_IMAGE=${BS_IMG-$IMG} BACKUP_DIR=${BS_DIR:-$bs} BACKUP_GPG_PASSPHRASE_FILE=$work/pass bash deploy/docker/volume-backup.sh "$@" 2>&1) || rc=$?; }
refused() { [ "$rc" = 1 ] && grep -q "$2" <<< "$out" && ok "bootstrap refuses $1" || bad "bootstrap $1: rc=$rc $out"; }

echo "-- refusals (nothing is written anywhere)"
bsb bootstrap-backup; refused "a volume no running container uses" 'exactly one running container must use .* found 0'
fake "${staging[@]}"
BS_OPT='' bsb bootstrap-backup; refused "without the explicit opt-in" 'needs the explicit opt-in'
BS_OPT=insight-workfolio-data bsb bootstrap-backup; refused "an opt-in naming another volume" 'needs the explicit opt-in'
BS_ENV=production bsb bootstrap-backup; refused "WORKFOLIO_ENVIRONMENT=production" 'only for the staging volume'
BS_ENV=ci bsb bootstrap-backup; refused "any environment but staging" 'only for the staging volume'
docker volume create --label owner=compose insight-workfolio-ci-labelled > /dev/null
BS_VOL=insight-workfolio-ci-labelled bsb bootstrap-backup; refused "a Compose-owned (labelled) volume" 'is Compose-owned'
docker volume rm insight-workfolio-ci-labelled > /dev/null
BS_VOL=insight-workfolio-no-such-volume bsb bootstrap-backup; refused "a volume that does not exist" 'does not exist'
! docker volume inspect insight-workfolio-no-such-volume > /dev/null 2>&1 || bad "bootstrap created a volume"
BS_IMG=ghcr.io/tffdigital/insight-workfolio-api:sha-$other bsb bootstrap-backup; refused "a BACKUP_IMAGE other than the running api's" 'BACKUP_IMAGE must be the running api'
docker run -d --name insight-workfolio-ci-bs-second --network none -v "$S:/v" --entrypoint sleep "$IMG" 3600 > /dev/null
bsb bootstrap-backup; refused "a volume two running containers use" 'found 2'
docker rm -f insight-workfolio-ci-bs-second > /dev/null
SVC=dashboard fake "${staging[@]}"; bsb bootstrap-backup; refused "a container that is not the api service" 'is not a Compose api service'
PROJ=insight-workfolio-prod fake "${staging[@]}"; bsb bootstrap-backup; refused "a production-named Compose project" 'not named like production'
fake -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio; bsb bootstrap-backup; refused "an api on production's OneDrive folder" "production's OneDrive folder"
fake "${staging[@]}" -e WORKFOLIO_ENVIRONMENT=production; bsb bootstrap-backup; refused "an api whose own environment is production" 'runs with WORKFOLIO_ENVIRONMENT=production'
fake "${staging[@]}" -e WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true; bsb bootstrap-backup; refused "an api allowed production's OneDrive" "allowed production's OneDrive"
fake -e ONEDRIVE_ROOT_FOLDER=InsightWorkfolio-Staging -e SCREENSHOT_STORAGE=graph -e "GRAPH_FOLDER=Workfolio Screenshots"; bsb bootstrap-backup; refused "an api on production's Graph folder" "production's Graph folder"
grep -q 'JWT\|SECRET\|TOKEN' <<< "$out" && bad "bootstrap printed other settings" || true

echo "-- three safeguards, each alone: every other check passes, and nothing changes (volume, database, marker, existing backups)"
neg="$work/bs-neg"; mkdir -m 700 "$neg"   # holds an existing backup that no refusal may touch
cp "$f" "$neg/staging-20000101T000000Z.db.gz.gpg"; cp "$f.manifest" "$neg/staging-20000101T000000Z.db.gz.gpg.manifest"
dstate() { (cd "$neg" && find . -type f ! -name .lock | sort | xargs -r sha256sum); }
negstate=$(dstate) sstate=$(vstate "$S")
grep -q ' ./db/workfolio.db$' <<< "$sstate" && [ "$(tail -1 <<< "$sstate")" = unmarked ] || bad "bootstrap volume state: $sstate"
unchanged() { eq "$1: the bootstrap volume (database, marker) is unchanged" "$(vstate "$S")" "$sstate"
  eq "$1: the existing backup is unchanged" "$(dstate)" "$negstate"; }

# 1. Missing database: a volume with the image's folders but no db/workfolio.db; everything else is staging's shape.
N=insight-workfolio-ci-bs-nodb; docker volume create "$N" > /dev/null
FVOL=$N fake "${staging[@]}"
nstate=$(vstate "$N")
! grep -q 'workfolio.db' <<< "$nstate" && [ "$(tail -1 <<< "$nstate")" = unmarked ] || bad "the no-database volume: $nstate"
BS_VOL=$N BS_DIR=$neg bsb bootstrap-backup
[ "$rc" = 1 ] && grep -q "^backing up volume $N (staging)" <<< "$out" && grep -q 'the volume has no db/workfolio.db' <<< "$out" \
  && ok "bootstrap refuses a volume without a database (after every identity check passed)" || bad "missing database: rc=$rc $out"
eq "missing database: that volume is unchanged (no database created, no marker)" "$(vstate "$N")" "$nstate"
unchanged "missing database"
docker rm -f "$FAKE" > /dev/null; docker volume rm "$N" > /dev/null

# 2. Build identity: an api image whose tag names one commit but whose baked BUILD_COMMIT is another (a local tag only).
WRONG="${IMG_API%:*}:sha-$mis"
docker tag "$IMG" "$WRONG"
eq "the mismatched image bakes another commit" "$(docker run --rm --network none --entrypoint cat "$WRONG" /app/apps/api/BUILD_COMMIT)" "$commit"
FIMG=$WRONG fake "${staging[@]}"
BS_IMG='' BS_DIR=$neg bsb bootstrap-backup
[ "$rc" = 1 ] && grep -qx "FAILED: the image $WRONG was not built from commit $mis (build identity)" <<< "$out" && ! grep -q '^backing up' <<< "$out" \
  && ok "bootstrap refuses an image whose baked commit differs from its tag" || bad "build identity: rc=$rc $out"
unchanged "build identity"
docker rm -f "$FAKE" > /dev/null; docker image rm "$WRONG" > /dev/null

# refusedx <what> <exact message>: refused with exactly this line, before the backup folder was even opened (no .lock).
refusedx() { [ "$rc" = 1 ] && grep -qxF "FAILED: $2" <<< "$out" && ! grep -q '^backing up' <<< "$out" && [ ! -e "$neg/.lock" ] \
  && ok "bootstrap refuses $1" || bad "bootstrap $1: rc=$rc $out"; }
rm -f "$neg/.lock"

# 3. Production's host path: the api also bind-mounts /var/lib/workfolio (read-only), a folder above or in it, or a
#    symlink to it, wherever the container puts it. Never a real one: this runner must not have that path; Docker creates
#    it empty for the test, and nothing is written to it.
for p in /var/lib/workfolio /var/lib/workfolio-other /var/libx-workfolio-ci; do
  [ ! -e "$p" ] || bad "this runner has $p; the bind-mount test refuses to mount an existing one"
done
hostdirs=1
ln -s /var/lib/workfolio "$work/alias"
for m in /var/lib/workfolio:/prod /var/lib/workfolio:/srv/a/b "/var/lib/workfolio:/with space" /var/lib/workfolio:/var/lib/workfolio-prod /var/lib/workfolio/db:/prod \
  /:/host /var:/host/var /var/lib:/srv/lib "$work/alias:/x"; do
  fake "${staging[@]}" -v "$m:ro"
  eq "the api bind-mounts the host path (${m})" "$(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}:{{.Destination}}{{end}}{{end}}' "$FAKE")" "$m"
  BS_DIR=$neg bsb bootstrap-backup
  refusedx "an api that bind-mounts production's host path ($m)" "$FAKE bind-mounts the host's ${m%%:*}, which exposes /var/lib/workfolio (production's database)"
done
# A host path holding the field separator cannot be read safely: refused, never skipped.
mkdir "$work/a|b"
fake "${staging[@]}" -v "$work/a|b:/x:ro"
BS_DIR=$neg bsb bootstrap-backup
refusedx "mount information it cannot read safely" "$FAKE has mount information that cannot be read safely"
unchanged "host bind"

# 4. A named volume is no proof of Docker's own storage: the local driver can put it on a host path. As the backup's
#    target, and as a second volume of the api. nocopy: Docker must not fill (or chown) the folder behind it.
dev="$work/dev"; mkdir -p "$dev/db"
sv 'cat /var/lib/workfolio/db/workfolio.db' > "$dev/db/workfolio.db"   # so nothing but its options is wrong with it
devstate=$(sha256sum "$dev/db/workfolio.db"; find "$dev" | sort)
BV=insight-workfolio-ci-bs-bind PV=insight-workfolio-ci-bs-hostpath TV=insight-workfolio-ci-bs-tmpfs
docker volume create -d local -o type=none -o o=bind -o device="$dev" "$BV" > /dev/null
docker volume create -d local -o type=none -o o=bind -o device=/var/lib/workfolio "$PV" > /dev/null
docker volume create -d local -o type=tmpfs -o device=tmpfs "$TV" > /dev/null
opts() { echo "volume $1 has driver options (it may be backed by a host path), not a plain local volume"; }
FVOL=$BV FOPT=:nocopy fake "${staging[@]}"
BS_VOL=$BV BS_DIR=$neg bsb bootstrap-backup; refusedx "a target volume backed by a host folder" "$(opts "$BV")"
FVOL=$PV FOPT=:ro,nocopy fake "${staging[@]}"
BS_VOL=$PV BS_DIR=$neg bsb bootstrap-backup; refusedx "a target volume backed by production's host path" "$(opts "$PV")"
for v in "$BV" "$PV" "$TV"; do
  fake "${staging[@]}" -v "$v:/second:ro,nocopy"
  BS_DIR=$neg bsb bootstrap-backup; refusedx "an api whose second volume has driver options ($v)" "$(opts "$v")"
done
unchanged "volume options"
eq "volume options: the folder behind the volume is unchanged" "$(sha256sum "$dev/db/workfolio.db"; find "$dev" | sort)" "$devstate"
docker rm -f "$FAKE" > /dev/null; docker volume rm "$BV" "$PV" "$TV" > /dev/null
eq "nothing was written to the host path" "$(find /var/lib/workfolio -type f)" ""
fake "${staging[@]}"
bsb backup; [ "$rc" != 0 ] && grep -q "marked '', not staging" <<< "$out" && ok "the scheduled backup mode still refuses the unmarked volume" || bad "backup on unmarked: rc=$rc $out"
eq "no backup was written by any refusal" "$(find "$bs" -maxdepth 1 -type f ! -name .lock | wc -l)" 0

echo "-- the baseline (BACKUP_IMAGE unset: the image comes from the running api), with unrelated host folders mounted"
# Names that only start like production's path are not production's path.
fake "${staging[@]}" -v /var/lib/workfolio-other:/other:ro -v /var/libx-workfolio-ci:/x:ro
BS_IMG='' bsb bootstrap-backup; [ "$rc" = 0 ] && grep -q "^BACKUP OK $bs/staging-bootstrap-.*migration=$last users=$users" <<< "$out" && grep -q '^PRE-ADOPTION BASELINE' <<< "$out" \
  && ok "bootstrap-backup of the unmarked volume while its api runs" || bad "bootstrap: rc=$rc $out"
g=$(ls "$bs"/staging-bootstrap-*.db.gz.gpg)
eq "only encrypted output and its manifest, mode 600, no plaintext work files" "$(find "$bs" -mindepth 1 ! -name .lock -printf '%m %f\n' | sed 's/staging-bootstrap-[0-9TZ]*/X/' | sort | tr '\n' ' ')" "600 X.db.gz.gpg 600 X.db.gz.gpg.manifest "
pk=$(gpg --batch --list-packets "$g" 2>&1 || true)
grep -q 'symkey enc packet' <<< "$pk" && ! grep -q 'SQLite format' "$g" && ok "the baseline is gpg symmetric-encrypted" || bad "baseline not encrypted"
m=$(cat "$g.manifest")
for want in "environment=staging volume=$S migration=$last users=$users image=$IMG" "mode=bootstrap pre_adoption=true marker=none container=$FAKE project=insight-workfolio-ci-bs image_commit=$commit"; do
  grep -qF "$want" <<< "$m" || bad "manifest lacks '$want': $m"
done; ok "the manifest records the pre-adoption state"
eq "the volume is unchanged: same files, still no marker" "$(sv 'ls -A /var/lib/workfolio')" "$before"
eq "... and the same users" "$(V=$S sql "$live" 'SELECT count(*) FROM users')" "$users"
bsb bootstrap-backup; refused "a second baseline" 'a baseline already exists'
bsb verify "$g"; [ "$rc" = 0 ] && grep -q "^VERIFIED $g: migration=$last users=$users" <<< "$out" && ok "verify the baseline" || bad "baseline verify: rc=$rc $out"

echo "-- recovery from the pre-adoption baseline"
docker rm -f "$FAKE" > /dev/null
bsb restore "$g"; [ "$rc" != 0 ] && grep -q "marked '', not staging" <<< "$out" && ok "restore never writes to the unmarked volume" || bad "restore unmarked: rc=$rc $out"
grep -qx 'MARKED this volume as staging' <<< "$(sv '/app/apps/api/docker/preflight.sh adopt-volume staging')" && ok "adopt-volume staging (runbook S5)" || bad "adopt"
V=$S sql "$live" "INSERT INTO users (id, email, role) VALUES ('00000000-0000-4000-8000-000000000003', 'after-baseline@example.com', 'EMPLOYEE')" > /dev/null
bsb restore "$g"; [ "$rc" = 0 ] && grep -q '^RESTORED into staging' <<< "$out" && ok "restore the baseline into the adopted volume" || bad "baseline restore: rc=$rc $out"
eq "users after the restore: the baseline's" "$(V=$S sql "$live" 'SELECT count(*) FROM users')" "$users"
sstate=$(vstate "$S")
BS_ENV=ci bsb restore "$g"; [ "$rc" != 0 ] && grep -q 'not from ci' <<< "$out" && ok "the baseline restores only into staging" || bad "baseline env: rc=$rc $out"
eq "... and the refused restore changed no file" "$(vstate "$S")" "$sstate"

echo "-- once the volume is marked: bootstrap refuses, the normal backup takes over"
mv "$g" "$g.manifest" "$work/"
fake "${staging[@]}"
bsb bootstrap-backup; refused "a marked volume" "already marked 'staging': use backup"
# A writer commits all through that backup. Every transaction raises ci_seq by 1 and adds three ledger rows summing to 0, so
# a torn copy cannot satisfy rows = 3 * n and sum = 0. It prints "<n> <held>": held counts the commits after which a WAL
# checkpoint was blocked by another connection's open snapshot. The backup is the only other one, so held > 0 proves commits
# landed WHILE it was reading. The 40 MB filler keeps that read long enough.
W=insight-workfolio-ci-bs-writer
docker run -d --name "$W" --network none -v "$S:/var/lib/workfolio" --entrypoint node "$IMG" --input-type=module -e '
import { createDatabase, enableWal } from "@workfolio/database";
const db = createDatabase({ url: "file:/var/lib/workfolio/db/workfolio.db" });
await enableWal(db);
await db.batch(["CREATE TABLE ci_seq (n INTEGER NOT NULL)", "INSERT INTO ci_seq VALUES (0)", "CREATE TABLE ci_ledger (n INTEGER, amount INTEGER)",
  "CREATE TABLE ci_fill (b BLOB)", ...Array(40).fill("INSERT INTO ci_fill VALUES (zeroblob(1000000))")], "write");
for (let n = 1, held = 0; ; n++) {
  await db.batch(["UPDATE ci_seq SET n = n + 1", ...[5, -2, -3].map((a) => `INSERT INTO ci_ledger VALUES (${n}, ${a})`)], "write");
  const [, log, done] = Object.values((await db.execute("PRAGMA wal_checkpoint(PASSIVE)")).rows[0]);
  if (done < log) held++;
  console.log(n, held);
}' > /dev/null
wlast() { docker logs --tail 1 "$W" 2>&1; }
for _ in $(seq 1 60); do [[ $(wlast) =~ ^[0-9]{2,}\ [0-9]+$ ]] && break; sleep 0.5; done
w0=$(wlast); [[ $w0 =~ ^[0-9]+\ 0$ ]] && ok "a writer is committing; no other reader yet ($w0)" || bad "writer: $w0"
BS_IMG=$IMG bsb backup; w1=$(wlast)
[ "$rc" = 0 ] && grep -q "^BACKUP OK $bs/staging-2" <<< "$out" && ok "backup of the adopted volume" || bad "backup after adoption: rc=$rc $out"
[[ $w1 =~ ^[0-9]+\ [1-9][0-9]*$ ]] && ok "transactions were committed while the backup was reading (writer: $w0 -> $w1)" || bad "no write overlapped the backup: $w0 -> $w1"
docker rm -f "$W" "$FAKE" > /dev/null
h=$(ls "$bs"/staging-2*.db.gz.gpg)
bsb restore "$h"; [ "$rc" = 0 ] && ok "that backup restores" || bad "restore of the concurrent backup: rc=$rc $out"
read -r n rows total <<< "$(V=$S sql "$live" "SELECT (SELECT n FROM ci_seq) || ' ' || count(*) || ' ' || sum(amount) FROM ci_ledger")"
[ "$n" -gt "${w0% *}" ] && [ "$n" -lt "${w1% *}" ] && ok "it is a snapshot from the middle of the writes (${w0% *} < $n < ${w1% *})" || bad "snapshot $n, writer $w0 -> $w1"
eq "every transaction is in it completely or not at all; integrity" "$rows $total $(V=$S sql "$live" 'PRAGMA integrity_check')" "$((3 * n)) 0 ok"
docker volume rm "$S" > /dev/null

echo "== 5f. import: production's own encrypted systemd backup (deploy/scripts/backup-db.sh) into a new volume"
N=insight-workfolio-ci-import sy="$work/systemd"; mkdir -p "$sy/db"
docker volume create "$N" > /dev/null
docker run --rm --network none -v "$V:/src" --entrypoint /bin/sh "$IMG" -c "node --input-type=module -e \"import { createDatabase } from '@workfolio/database'; await createDatabase({ url: 'file:/src/db/workfolio.db' }).execute('VACUUM INTO \'/tmp/s.db\'')\" && cat /tmp/s.db" > "$sy/db/workfolio.db"
WORKFOLIO_DB=$sy/db/workfolio.db WORKFOLIO_ENV_DIR=$sy WORKFOLIO_BACKUP_DIR=$sy/out BACKUP_GPG_PASSPHRASE_FILE=$work/pass bash deploy/scripts/backup-db.sh > "$sy/log" 2>&1 || bad "systemd backup: $(cat "$sy/log")"
i=$(ls "$sy"/out/workfolio-*.db.gz.gpg); isum=$(sha256sum "$i" | cut -d' ' -f1)
imp() { rc=0; out=$(WORKFOLIO_ENVIRONMENT=${IM_ENV:-production} WORKFOLIO_DATA_VOLUME=${IM_VOL:-$N} BACKUP_IMAGE=$IMG BACKUP_IMAGE_BUILT_HERE=${IM_BUILT-true} BACKUP_DIR=$work/imp BACKUP_GPG_PASSPHRASE_FILE=$work/pass bash deploy/docker/volume-backup.sh import "$@" 2>&1) || rc=$?; }
nstate=$(vstate "$N")
IM_BUILT='' imp "$i" "$isum"; [ "$rc" = 1 ] && grep -q 'is not pinned' <<< "$out" && ok "an image without its digest may not touch production's data" || bad "import, unpinned: rc=$rc $out"
IM_ENV=staging imp "$i" "$isum"; [ "$rc" = 1 ] && grep -q 'only into WORKFOLIO_ENVIRONMENT=production' <<< "$out" && ok "production's backup is refused for staging" || bad "import into staging: rc=$rc $out"
imp "$i" "$(printf '0%.0s' $(seq 64))"; [ "$rc" = 1 ] && grep -q 'not the approved sha256' <<< "$out" && ok "another checksum is refused" || bad "import checksum: rc=$rc $out"
IM_VOL=$V imp "$i" "$isum"; [ "$rc" = 1 ] && grep -qE 'containers use|is not new' <<< "$out" && ok "a volume with data is refused" || bad "import over data: rc=$rc $out"
docker create --name insight-workfolio-ci-import-user -v "$N:/v" --entrypoint true "$IMG" > /dev/null
imp "$i" "$isum"; [ "$rc" = 1 ] && grep -q 'containers use' <<< "$out" && ok "a volume a stopped container uses is refused" || bad "import, container: rc=$rc $out"
docker rm insight-workfolio-ci-import-user > /dev/null
PATH="$work/cut:$PATH" imp "$i" "$isum"; [ "$rc" = 1 ] && grep -q 'did not arrive complete' <<< "$out" && ok "a copy that arrives incomplete is refused" || bad "cut import: rc=$rc $out"
eq "after every refusal the volume is as it was" "$(vstate "$N")" "$nstate"
imp "$i" "$isum"; [ "$rc" = 0 ] && grep -q "^IMPORTED into $N" <<< "$out" && grep -qx "  users=$users" <<< "$out" && ok "import into the new volume; every table has the same row count" || bad "import: rc=$rc $out"
eq "marker, users, mode" "$(docker run --rm --network none -v "$N:/v:ro" --entrypoint /bin/sh "$IMG" -c 'cat /v/ENVIRONMENT; stat -c %a /v/db/workfolio.db' | tr '\n' ' ')$(V=$N sql "$live" 'SELECT count(*) FROM users')" "production 600 $users"
nstate=$(vstate "$N"); imp "$i" "$isum"; [ "$rc" = 1 ] && grep -q 'is not new' <<< "$out" && ok "a second import is refused" || bad "second import: rc=$rc $out"
eq "... and changed nothing" "$(vstate "$N")" "$nstate"
docker volume rm "$N" > /dev/null
rmhost; hostdirs=
rm -rf "$work"; unset V IMG B

echo "== 5c. the external volume survives down -v, and an image without a build identity is refused"
ext=insight-workfolio-ci-external
docker volume create "$ext" > /dev/null
# compose.yaml itself (external: true), on another volume named the way a project names it.
dcx() { WORKFOLIO_DATA_VOLUME=$ext docker compose -p workfolio-ci-external --project-directory . -f "$nopin" "$@"; }
eq "external volume under test" "$(dcx config --format json | jq -r '.volumes["workfolio-data"] | "\(.external) \(.name)"')" "true $ext"
dc down > /dev/null 2>&1 # frees the ports and the subnet
# Production, marked, with a file that has a database header and no tables (a first migration that was cut off).
docker run --rm --network none -v "$ext:/var/lib/workfolio" --entrypoint /bin/sh "$IMG_API" -c "mkdir -p /var/lib/workfolio/db && echo production > /var/lib/workfolio/ENVIRONMENT &&
  node --input-type=module -e \"import { createDatabase } from '@workfolio/database'; await createDatabase({ url: 'file:/var/lib/workfolio/db/workfolio.db' }).execute('PRAGMA user_version=1')\""
for approval in "" "$commit"; do
  rc=0; out=$(WORKFOLIO_ENVIRONMENT=production WORKFOLIO_MIGRATE_COMMIT=$approval dcx run --rm --no-deps -T migrate 2>&1) || rc=$?
  [ "$rc" = 1 ] && grep -q 'holds a database without any applied migration' <<< "$out" && ! grep -q APPLIED <<< "$out" || bad "production, no tables, approval '$approval': rc=$rc $out"
done
ok "production refuses a database without tables, with and without approval"
docker run --rm --network none -v "$ext:/var/lib/workfolio" --entrypoint /bin/sh "$IMG_API" -c 'rm -rf /var/lib/workfolio/db/* /var/lib/workfolio/ENVIRONMENT'
WORKFOLIO_MIGRATE_COMMIT=$commit dcx up -d migrate > /dev/null 2>&1
docker wait "$(dcx ps -aq migrate)" > /dev/null
dcx down -v --remove-orphans > /dev/null 2>&1
eq "down -v keeps the volume and its migrated database" "$(docker run --rm --network none -v "$ext:/var/lib/workfolio" --entrypoint node "$IMG_API" --input-type=module -e "import { createDatabase } from '@workfolio/database';
console.log((await createDatabase({ url: 'file:/var/lib/workfolio/db/workfolio.db' }).execute('SELECT max(id) FROM schema_migrations')).rows[0][0])")" "$last"
docker volume rm "$ext" > /dev/null
# The images that tag v0.1.0 published (2026-12-03) have no BUILD_COMMIT file.
printf 'FROM %s\nUSER root\nRUN rm BUILD_COMMIT\nUSER node\n' "$IMG_API" | docker build -q -t "ghcr.io/tffdigital/insight-workfolio-api:sha-$other" - > /dev/null
if out=$(WORKFOLIO_BUILD_COMMIT=$other dc run --rm --no-deps -T migrate 2>&1); then bad "migrate ran an image without a build identity"; fi
grep -q "^REFUSED: the api image was built from ''" <<< "$out" && ok "an image without BUILD_COMMIT is refused" || bad "no identity: $out"

echo "== 6. local development overlay (deploy/docker/compose.local.yaml) with the same images"
dc down -v > /dev/null 2>&1
mv .env .env.ci
loc() { WORKFOLIO_BUILD_COMMIT=$commit WORKFOLIO_DATA_VOLUME=insight-workfolio-ci-local docker compose -p workfolio-ci-local --env-file deploy/docker/local.env \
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
