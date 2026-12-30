#!/usr/bin/env bash
# Static checks of the root compose.yaml as Hostinger Docker Manager reads it. Read-only: it only renders the file
# with `docker compose config` and placeholder settings; it starts, pulls and writes nothing. Safe anywhere.
#   bash deploy/docker/check-compose.sh [compose file]     (default: compose.yaml; CI runs it from ci-check.sh)
# Needs: docker compose (>= 2.24), jq.
# shellcheck disable=SC2015  # "A && ok || bad": ok only echoes, so bad runs only when A failed
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/../.."
file=${1:-compose.yaml}
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; exit 1; }
eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1: got '$2', want '$3'"; }
commit=0123456789abcdef0123456789abcdef01234567
# Placeholder settings, the minimum compose.yaml requires. Values are dummies, not credentials.
required=(WORKFOLIO_BUILD_COMMIT WORKFOLIO_API_DIGEST WORKFOLIO_DASHBOARD_DIGEST WORKFOLIO_ENVIRONMENT WORKFOLIO_DATA_VOLUME JWT_SECRET CORS_ORIGINS DASHBOARD_URL SCREENSHOT_STORAGE)
da=sha256:$(printf 'a%.0s' {1..64}) dd=sha256:$(printf 'd%.0s' {1..64})
base=("WORKFOLIO_BUILD_COMMIT=$commit" "WORKFOLIO_API_DIGEST=$da" "WORKFOLIO_DASHBOARD_DIGEST=$dd" WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=insight-workfolio-data JWT_SECRET=placeholder-placeholder-placeholder-00 CORS_ORIGINS=https://app.example.com
  DASHBOARD_URL=https://app.example.com SCREENSHOT_STORAGE=onedrive)
# Render in an empty folder so a developer's own .env cannot leak in; -i drops the caller's environment.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/wf-compose-XXXXXX"); trap 'rm -rf "$tmp"' EXIT
cp "$file" "$tmp/compose.yaml"
render() { (cd "$tmp" && env -i PATH="$PATH" HOME="$HOME" DOCKER_HOST="${DOCKER_HOST:-}" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" "$@" docker compose -p wf-check -f compose.yaml config --format json 2>&1); }

echo "== Hostinger constraints"
size=$(wc -c < "$file" | tr -d ' ')
[ "$size" -le 8192 ] && ok "$file is $size bytes, within Hostinger's 8192" || bad "$file is $size bytes, over Hostinger's 8192"
grep -Eq '^[[:space:]]*(build|env_file|extends|include):' "$file" && bad "build/env_file/extends/include in $file" || ok "no build:, env_file:, extends: or include: (Hostinger fetches one file)"

echo "== required settings fail closed, each with a message naming it"
for v in "${required[@]}"; do
  args=(); for kv in "${base[@]}"; do [ "${kv%%=*}" = "$v" ] || args+=("$kv"); done
  out=$(render "${args[@]}") && bad "missing $v accepted"
  grep -q "required variable $v is missing a value: set $v" <<< "$out" && ok "missing $v is refused: ${out##*: }" || bad "$v: $out"
  out=$(render "${args[@]}" "$v=") && bad "empty $v accepted"
  ok "empty $v is refused"
done

cfg=$(render "${base[@]}") || bad "render: $cfg"
q() { jq -r "$1" <<< "$cfg"; }
echo "== images and identity"
eq "services" "$(q '.services | keys | join(" ")')" "api dashboard migrate"
eq "no build: sections" "$(q '[.services[] | select(has("build"))] | length')" 0
eq "images: GHCR, one commit, each pinned to its digest; the dashboard's tag names its environment (its API origin is baked in)" "$(q '[.services[].image] | unique | sort | join(" ")')" \
  "ghcr.io/tffdigital/insight-workfolio-api:sha-$commit@$da ghcr.io/tffdigital/insight-workfolio-dashboard:sha-$commit-staging@$dd"
eq "migrate and dashboard check the deployed commit" "$(q '[.services.migrate, .services.dashboard | .environment.WORKFOLIO_DEPLOY_COMMIT] | unique | join(" ")')" "$commit"

eq "migrate runs the gate baked into the api image" "$(q '.services.migrate.entrypoint | join(" ")') $(q '.services.migrate.command // "none"')" "/app/apps/api/docker/preflight.sh none"
eq "migrate gets the environment and volume it checks the volume's marker against" "$(q '.services.migrate.environment | "\(.WORKFOLIO_ENVIRONMENT) \(.WORKFOLIO_DATA_VOLUME)"')" "staging insight-workfolio-data"
eq "migrate gets the two host ports it judges (the same values the ports are published on)" \
  "$(q '[.services.migrate.environment | .API_HOST_PORT, .DASHBOARD_HOST_PORT] == [.services.api.ports[0].published, .services.dashboard.ports[0].published]')" true

echo "== one writer per environment"
eq "fixed container names per environment: a second project for the same environment cannot create its api or migrate" \
  "$(q '[.services.api.container_name, .services.migrate.container_name] | join(" ")')" "insight-workfolio-staging-api insight-workfolio-staging-migrate"
eq "no replicas or scale on any service" "$(q '[.services[] | select(.deploy.replicas? or .scale?)] | length')" 0

echo "== production uses the same file with its own volume, image, names and ports"
prod=$(render "${base[@]}" WORKFOLIO_ENVIRONMENT=production WORKFOLIO_DATA_VOLUME=insight-workfolio-prod-data API_HOST_PORT=4200 DASHBOARD_HOST_PORT=3200 DOCKER_NETWORK_SUBNET=172.31.253.0/24 DOCKER_NETWORK_GATEWAY=172.31.253.1)
eq "production: volume, dashboard tag, api name, ports, trusted proxy" \
  "$(jq -r '[.volumes["workfolio-data"].name, (.services.dashboard.image | sub("^[^:]*:"; "")), .services.api.container_name, (.services[].ports[]? | "\(.host_ip):\(.published)"), .services.api.environment.TRUST_PROXY] | join(" ")' <<< "$prod")" \
  "insight-workfolio-prod-data sha-$commit-production@$dd insight-workfolio-production-api 127.0.0.1:4200 127.0.0.1:3200 172.31.253.1"

echo "== network exposure"
eq "published ports: loopback 4100 and 3100 only" "$(q '[.services[].ports[]? | "\(.host_ip):\(.published)"] | sort | join(" ")')" "127.0.0.1:3100 127.0.0.1:4100"
eq "no host networking, no Traefik labels" "$(q '[.services[] | select(.network_mode? or (.labels // {} | keys | any(startswith("traefik"))))] | length')" 0
net='[.networks.app.ipam.config[0] | .subnet, .gateway] + [.services.api.environment.TRUST_PROXY] | join(" ")'
eq "network: its own subnet; the API trusts exactly its gateway (where host Caddy's requests come from)" "$(q "$net")" "172.31.252.0/24 172.31.252.1 172.31.252.1"
eq "production's network: likewise" "$(jq -r "$net" <<< "$prod")" "172.31.253.0/24 172.31.253.1 172.31.253.1"
eq "every service is on the app network only" "$(q '[.services[].networks | keys | join(",")] | unique | join(" ")')" app
ported=$(render "${base[@]}" API_HOST_PORT=4101 DASHBOARD_HOST_PORT=3101 | jq -r '[.services[].ports[]? | "\(.host_ip):\(.published)"] | sort | join(" ")')
eq "port overrides stay on loopback" "$ported" "127.0.0.1:3101 127.0.0.1:4101"
eq "... and migrate is told the overridden ports, not the defaults" "$(render "${base[@]}" API_HOST_PORT=4101 DASHBOARD_HOST_PORT=3101 | jq -r '.services.migrate.environment | "\(.API_HOST_PORT) \(.DASHBOARD_HOST_PORT)"')" "4101 3101"

echo "== storage isolation"
eq "data volume: external insight-workfolio-data" "$(q '[.volumes["workfolio-data"] | .external, .name] | join(" ")')" "true insight-workfolio-data"
eq "no bind mounts (no host path, so no production path)" "$(q '[.services[].volumes[]? | select(.type != "volume")] | length')" 0
eq "dashboard has no volume" "$(q '.services.dashboard.volumes // [] | length')" 0
eq "database and token files: fixed paths in the volume" \
  "$(q '[.services.api.environment | .DATABASE_URL, .ONEDRIVE_TOKEN_FILE, .GOOGLE_DRIVE_TOKEN_FILE, .TIMELAPSE_DIR] | join(" ")')" \
  "file:/var/lib/workfolio/db/workfolio.db /var/lib/workfolio/secrets/onedrive.json /var/lib/workfolio/secrets/google-drive.json /var/lib/workfolio/tmp/timelapses"
moved=$(render "${base[@]}" DATABASE_URL=file:/var/lib/workfolio-prod/workfolio.db ONEDRIVE_TOKEN_FILE=/etc/workfolio/onedrive.json GRAPH_FOLDER_ID=01PROD DATABASE_AUTH_TOKEN=x)
eq "settings cannot move the database or token file, nor set GRAPH_FOLDER_ID / DATABASE_AUTH_TOKEN" \
  "$(jq -r '.services.api.environment | [.DATABASE_URL, .ONEDRIVE_TOKEN_FILE, has("GRAPH_FOLDER_ID"), has("DATABASE_AUTH_TOKEN")] | join(" ")' <<< "$moved")" \
  "file:/var/lib/workfolio/db/workfolio.db /var/lib/workfolio/secrets/onedrive.json false false"
eq "default OneDrive / Graph folders are not production's" "$(q '.services.api.environment | [.ONEDRIVE_ROOT_FOLDER, .GRAPH_FOLDER] | join("|")')" "InsightWorkfolio-Docker|Workfolio Screenshots Docker"

echo "== settings reach the containers whichever way Hostinger delivers them"
sel='.services.api.environment | [.JWT_SECRET, .ONEDRIVE_CLIENT_ID, (.ONEDRIVE_TENANT_ID == null | tostring)] | join(" ")'
eq "as process environment" "$(render "${base[@]}" ONEDRIVE_CLIENT_ID=cid | jq -r "$sel")" "placeholder-placeholder-placeholder-00 cid true"
printf '%s\n' "${base[@]}" ONEDRIVE_CLIENT_ID=cid > "$tmp/.env"
eq "as the project .env file" "$(render | jq -r "$sel")" "placeholder-placeholder-placeholder-00 cid true"
rm "$tmp/.env"
eq "an unset optional setting stays unset (null = not passed; the API default applies)" "$(q '.services.api.environment.LOG_LEVEL == null')" true
eq "CORS: the dashboard origin from the settings plus the desktop app's two" "$(q '.services.api.environment.CORS_ORIGINS')" "https://app.example.com,tauri://localhost,http://tauri.localhost"
# What the guide (section 7) says about special characters. Compose prints a literal $ as $$.
special() { printf '%s\n' "${base[@]}" "ONEDRIVE_CLIENT_SECRET=$1" > "$tmp/.env"; render 2>/dev/null | sed -n '/^{/,$p' | jq -r '.services.api.environment.ONEDRIVE_CLIENT_SECRET'; rm "$tmp/.env"; }
# shellcheck disable=SC2016  # literal dollar signs are the point
{
eq ".env: an unquoted dollar sign cuts a value short" "$(special 'ab$cdEF')" "ab"
eq ".env: single quotes keep it" "$(special "'ab\$cdEF'")" 'ab$$cdEF'
eq ".env: a space and # cut a value short" "$(special 'ab #cd')" "ab"
eq "environment: the value arrives as it is, quotes included" "$(render "${base[@]}" ONEDRIVE_CLIENT_SECRET="'ab\$cdEF'" | jq -r '.services.api.environment.ONEDRIVE_CLIENT_SECRET')" "'ab\$\$cdEF'"
}
eq "dashboard gets no API settings or secrets" "$(q '.services.dashboard.environment | keys | join(" ")')" "HOSTNAME PORT WORKFOLIO_DEPLOY_COMMIT WORKFOLIO_ENVIRONMENT"
eq "api and migrate get the same settings" "$(q '(.services.migrate.environment | del(.WORKFOLIO_DEPLOY_COMMIT, .WORKFOLIO_ENVIRONMENT, .WORKFOLIO_DATA_VOLUME, .WORKFOLIO_API_DIGEST, .WORKFOLIO_DASHBOARD_DIGEST, .WORKFOLIO_MIGRATE_COMMIT, .WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE, .API_HOST_PORT, .DASHBOARD_HOST_PORT)) == .services.api.environment')" true

echo "== the environment template is the complete contract"
template=docs/deployment/hostinger-environment-template.txt
paste_block() { sed -n '/^-* 8< -*$/,/^-* 8< -*$/p' "$template" | grep -v ' 8< '; }
read_by_compose=$( { grep -oE '\$\{[A-Z][A-Z0-9_]+' "$file" | cut -c3-; q '.services.api.environment | to_entries[] | select(.value == null) | .key'; } | sort -u)
in_template=$(grep -oE '\b[A-Z][A-Z0-9_]{2,}=' "$template" | tr -d = | grep -vx KEY | sort -u)
eq "every variable compose.yaml reads is in the template, and nothing else" "$(diff <(echo "$read_by_compose") <(echo "$in_template") | grep '^[<>]' | tr '\n' ' ')" ""
paste_block | sed "s/^WORKFOLIO_BUILD_COMMIT=.*/WORKFOLIO_BUILD_COMMIT=$commit/; s/=CHANGE_ME$/=x/" > "$tmp/.env"
eq "the paste block (placeholders filled) renders" "$(render | jq -r '.services.api.environment.SCREENSHOT_STORAGE')" onedrive
eq "paste block: KEY=value lines only" "$(paste_block | grep -cvE '^[A-Z][A-Z0-9_]+=[^ ]+$' || true)" 0
eq "paste block: no character that Compose or Hostinger may cut a value at" "$(paste_block | grep -c "[\$,#'\"]" || true)" 0
# Hostinger's API limits the project's environment (all variables together) to 8192 characters, like the file.
# Worst case: every variable compose.yaml reads, with a 100-character value each.
worst=$(awk '{ n += length($0) + 102 } END { print n }' <<< "$read_by_compose")
[ "$worst" -le 8192 ] && ok "environment: all $(wc -l <<< "$read_by_compose" | tr -d ' ') variables with 100-character values are $worst characters, within Hostinger's 8192" || bad "environment can reach $worst characters"
rm "$tmp/.env"

echo "== every API setting reaches the api and migrate containers"
# The list comes from the API's own schema (apps/api/src/config/env.ts): a new setting there fails this check until
# compose.yaml passes it, fixes it, or it is listed here as left out on purpose (guide, section 7).
left_out="DATABASE_AUTH_TOKEN GRAPH_FOLDER_ID SCREENSHOT_LOCAL_DIR"
supported=$(grep -oE '^    [A-Z][A-Z0-9_]+:' apps/api/src/config/env.ts | tr -d ' :' | sort -u)
[ "$(wc -l <<< "$supported")" -ge 50 ] && ok "$(wc -l <<< "$supported" | tr -d ' ') settings found in env.ts" || bad "could not read the settings from env.ts"
eq "compose.yaml names every one, except: $left_out" "$(comm -3 <(echo "$supported") <(q '.services.api.environment | keys[]' | sort -u) | tr -d '\t' | tr '\n' ' ')" "$left_out "
fixed="NODE_ENV HOST PORT DATABASE_URL ONEDRIVE_TOKEN_FILE GOOGLE_DRIVE_TOKEN_FILE TIMELAPSE_DIR FFMPEG_PATH TRUST_PROXY"
probe=()
for v in $supported; do case " $left_out $fixed CORS_ORIGINS " in *" $v "*) ;; *) probe+=("$v=probe-$v") ;; esac; done
probed=$(render "${base[@]}" "${probe[@]}")
for s in api migrate; do
  eq "$s: a value set for each of the ${#probe[@]} settings arrives unchanged" \
    "$(jq -r --arg s "$s" '.services[$s].environment | to_entries[] | select(.value == "probe-" + .key) | .key' <<< "$probed" | wc -l | tr -d ' ')" "${#probe[@]}"
done

echo "== migrations, ordering, restarts, health"
eq "migrations are not approved by default" "$(q '.services.migrate.environment.WORKFOLIO_MIGRATE_COMMIT')" ""
grep -q 'WORKFOLIO_RUN_MIGRATIONS' "$file" && bad "the old WORKFOLIO_RUN_MIGRATIONS switch is back" || ok "no reusable 'true' migration switch (approval names the commit)"
eq "migrate is one-shot (never restarted by Docker)" "$(q '.services.migrate.restart')" "no"
eq "api and dashboard restart unless stopped" "$(q '[.services.api.restart, .services.dashboard.restart] | join(" ")')" "unless-stopped unless-stopped"
eq "api waits for migrate to succeed" "$(q '.services.api.depends_on.migrate.condition')" service_completed_successfully
eq "dashboard waits for a healthy api" "$(q '.services.dashboard.depends_on.api.condition')" service_healthy
eq "api health check: /api/v1/health" "$(q '.services.api.healthcheck.test | join(" ") | test("127.0.0.1:4000/api/v1/health")')" true
eq "dashboard health check: /login" "$(q '.services.dashboard.healthcheck.test | join(" ") | test("127.0.0.1:3000/login")')" true
eq "graceful stop: time to finish requests, and a dashboard that receives the signal (tini, exec)" \
  "$(q '[.services.api.stop_grace_period, .services.dashboard.stop_grace_period, .services.dashboard.entrypoint[0], (.services.dashboard.command[0] | test("\nexec node server.js\n$") | tostring)] | join(" ")')" "30s 20s /usr/bin/tini true"
eq "health timings (interval timeout start retries)" "$(q '[.services.api, .services.dashboard | .healthcheck | "\(.interval) \(.timeout) \(.start_period) \(.retries)"] | join(", ")')" "15s 5s 1m0s 3, 15s 5s 30s 3"

echo "== hardening"
eq "read-only root, no capabilities, no-new-privileges, log rotation" \
  "$(q '[.services[] | (.read_only and .cap_drop == ["ALL"] and (.security_opt | index("no-new-privileges:true")) and .logging.options == {"max-size": "10m", "max-file": "5"})] | all')" true
eq "every tmpfs mount is an absolute path (a comma in an unquoted flow list splits it)" "$(q '[.services[].tmpfs[]? | select(startswith("/") | not)] | length')" 0
eq "every tmpfs mount has a size (without one it may take half the host's memory)" "$(q '[.services[].tmpfs[]? | select(test(":size=[0-9]+m(,|$)") | not)] | length')" 0
eq "every service has a memory limit and the PID limit 256" "$(q '[.services[] | (.mem_limit // 0 | tonumber) > 0 and .pids_limit == 256] | all')" true
eq "no swap on top of the memory limit (memswap_limit = mem_limit): over the limit means stopped, not swapping the shared host" "$(q '[.services[] | .memswap_limit == .mem_limit] | all')" true
eq "memory limits: api dashboard migrate (as in the guide)" "$(q '[.services.api, .services.dashboard, .services.migrate | .mem_limit | tonumber / 1048576 | tostring] | join(" ")')" "2048 1536 512"
eq "CPU limits: api dashboard migrate (the host is shared with production)" "$(q '[.services.api, .services.dashboard, .services.migrate | .cpus | tostring] | join(" ")')" "1 0.5 0.5"
eq "no privileged containers or host PID/IPC" "$(q '[.services[] | select(.privileged or .pid == "host" or .ipc == "host")] | length')" 0
echo "compose check: PASS ($file)"
