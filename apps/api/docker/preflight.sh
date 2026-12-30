#!/bin/sh
# Deploy gate of the root compose.yaml (service migrate), baked into the API image so compose.yaml stays small.
# Runs on every deploy before the api starts; the api starts only if this exits 0. In order:
#   1. build identity: WORKFOLIO_BUILD_COMMIT is a full 40-hex commit and equals the image's BUILD_COMMIT;
#   2. no template placeholder (CHANGE_ME, <...>) left in any value (only the variable NAMES are printed);
#   3. settings the api would only trip over at boot, after the old container is gone: host ports that are
#      production's or not a plain port, a volume name that is a path, a storage the schema cannot record yet,
#      a Graph key file that is not there;
#   3b. storage isolation: not production's OneDrive/Graph folder, unless this IS production at cutover;
#   4. volume identity: /var/lib/workfolio/ENVIRONMENT must equal WORKFOLIO_ENVIRONMENT (one marker per volume);
#      A deploy creates a database only on a volume that never had one, and never for production;
#   5. schema: applies migrations only when WORKFOLIO_MIGRATE_COMMIT names this commit, otherwise a read-only check
#      (exit 3 while migrations are pending).
# Exit codes: 0 pass, 1 refused or failed, 3 pending migrations without approval.
#
#   preflight.sh                      the gate (compose.yaml)
#   preflight.sh adopt-volume <env>   writes the marker ONCE on a volume that has a database but no marker
#                                     (guide, section 8). Never changes an existing marker.
set -u
fail() { echo "REFUSED: $*" >&2; exit 1; }
root=/var/lib/workfolio marker=/var/lib/workfolio/ENVIRONMENT db=/var/lib/workfolio/db/workfolio.db
envname() { printf %s "$1" | grep -Eqx '[a-z][a-z0-9-]{1,30}'; }

if [ "${1:-}" = adopt-volume ]; then
  want=${2:-}
  envname "$want" || fail "adopt-volume needs an environment name such as staging or production (got '$want')."
  [ -s "$db" ] || fail "this volume has no database, or an empty file in its place. Nothing to adopt. Use a new volume, or put the database back."
  if [ -f "$marker" ]; then
    have=$(cat "$marker")
    [ "$have" = "$want" ] || fail "this volume is already marked '$have'. A marker is never changed."
    echo "already marked $want"; exit 0
  fi
  (set -C; printf '%s\n' "$want" > "$marker") || fail "could not write $marker"
  chmod 0444 "$marker"
  echo "MARKED this volume as $want"; exit 0
fi
[ $# = 0 ] || fail "unknown arguments: $*"

c=${WORKFOLIO_DEPLOY_COMMIT:-}
printf %s "$c" | grep -Eqx '[0-9a-f]{40}' || fail "WORKFOLIO_BUILD_COMMIT='$c' is not a full 40-hex commit."
image=$(cat /app/apps/api/BUILD_COMMIT 2>/dev/null)
[ "$image" = "$c" ] || fail "the api image was built from '$image', not WORKFOLIO_BUILD_COMMIT=$c."
left=$(env -0 | grep -zi CHANGE_ME | cut -zd= -f1 | tr '\0' ' ')
[ -z "$left" ] || fail "still the template placeholder CHANGE_ME: $left"
left=$(env -0 | grep -zE "^[^=]*=[\"' ]*<[^>]*>[\"' ]*\$" | cut -zd= -f1 | tr '\0' ' ')
[ -z "$left" ] || fail "still a template placeholder in angle brackets: $left"

e=${WORKFOLIO_ENVIRONMENT:-}
envname "$e" || fail "WORKFOLIO_ENVIRONMENT='$e' must be a lower-case name such as staging or production."
# compose.yaml names the images by these digests. A compose file from before that rule does not pass them on: refused.
[ "$e" = local ] || printf '%s' "${WORKFOLIO_API_DIGEST:-} ${WORKFOLIO_DASHBOARD_DIGEST:-}" | grep -Eqx 'sha256:[0-9a-f]{64} sha256:[0-9a-f]{64}' \
  || fail "WORKFOLIO_API_DIGEST and WORKFOLIO_DASHBOARD_DIGEST must be the approved digests (sha256: and 64 hex characters, publish run summary), with the compose.yaml of this commit."
# Host ports: Caddy needs one fixed port each; 4000 and 3000 are systemd production's (deploy/systemd).
for p in "${API_HOST_PORT:-}" "${DASHBOARD_HOST_PORT:-}"; do
  case $p in '' | *[!0-9]* | 0* | ??????*) fail "API_HOST_PORT and DASHBOARD_HOST_PORT must each be one port number (got '$p')." ;; esac
  [ "$p" -ge 1024 ] && [ "$p" -le 65535 ] && [ "$p" != 4000 ] && [ "$p" != 3000 ] || fail "host port $p is not allowed: use 1024-65535, never 4000 or 3000 (systemd production)."
done
[ "$API_HOST_PORT" != "$DASHBOARD_HOST_PORT" ] || fail "API_HOST_PORT and DASHBOARD_HOST_PORT are both $API_HOST_PORT."
vol=${WORKFOLIO_DATA_VOLUME:-}
case $vol in [a-zA-Z0-9]?*) ;; *) vol=/ ;; esac
case $vol in *[!a-zA-Z0-9_.-]*) fail "WORKFOLIO_DATA_VOLUME must be the name of a Docker volume (letters, digits, '_', '.', '-'), not a path." ;; esac
# The api refuses to start with these, and by then the old api is gone: refuse here instead.
[ "${SCREENSHOT_STORAGE:-}" != google-drive ] || fail "SCREENSHOT_STORAGE=google-drive is not available yet: the database schema cannot record it. Use onedrive or graph."
if [ "${SCREENSHOT_STORAGE:-}" = graph ] && [ -n "${GRAPH_CERT_KEY_PATH:-}" ]; then
  case $GRAPH_CERT_KEY_PATH in */../*) fail "GRAPH_CERT_KEY_PATH must be a file in the volume, under /var/lib/workfolio/." ;; /var/lib/workfolio/*) ;; *) fail "GRAPH_CERT_KEY_PATH must be a file in the volume, under /var/lib/workfolio/." ;; esac
  [ -f "$GRAPH_CERT_KEY_PATH" ] && [ -r "$GRAPH_CERT_KEY_PATH" ] || fail "GRAPH_CERT_KEY_PATH names a file the api cannot read (it must be in the volume, under /var/lib/workfolio/)."
fi
case ${API_RATE_LIMIT_PER_MINUTE:-} in '' | *[!0]*) ;; *) echo "WARNING: API_RATE_LIMIT_PER_MINUTE=0 turns the per-session and per-address API rate limits OFF." >&2 ;; esac
# Only the laptop overlay (deploy/docker/compose.local.yaml) runs in development mode: it approves every migration itself.
[ "${NODE_ENV:-}" = production ] || [ "$e" = local ] || fail "NODE_ENV='${NODE_ENV:-}' with WORKFOLIO_ENVIRONMENT=$e: only the environment 'local' may run outside production mode (is compose.local.yaml applied on a server?)."
norm() { printf %s "$1" | tr '[:upper:]' '[:lower:]' | tr -d ' '; }
if [ "${WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE:-false}" = true ]; then
  [ "$e" = production ] || fail "WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true is only for WORKFOLIO_ENVIRONMENT=production, not $e."
else
  [ "$(norm "${ONEDRIVE_ROOT_FOLDER:-}")" != insightworkfolio ] || fail "ONEDRIVE_ROOT_FOLDER=$ONEDRIVE_ROOT_FOLDER is the production folder. Use another name."
  [ "${SCREENSHOT_STORAGE:-}" != graph ] || [ "$(norm "${GRAPH_FOLDER:-}")" != workfolioscreenshots ] || fail "GRAPH_FOLDER=$GRAPH_FOLDER is the production folder. Use another name."
fi

# Volume identity. A fresh volume (no database yet) is marked by the first approved migration below.
if [ -f "$marker" ]; then
  have=$(cat "$marker")
  [ "$have" = "$e" ] || fail "volume $vol belongs to environment '$have', not WORKFOLIO_ENVIRONMENT=$e. Check WORKFOLIO_DATA_VOLUME and WORKFOLIO_ENVIRONMENT."
  # A marked volume had a database. If that is gone, or an empty file (what opening a missing database leaves), an
  # approved deploy would start the api on a new, empty one.
  [ -s "$db" ] || fail "volume $vol is marked '$have' but has no database (missing or empty file). Restore a backup (deploy/docker/volume-backup.sh restore), never deploy over it. A volume that never held data: use a new one instead."
elif [ -s "$db" ] && [ "$e" = production ]; then
  fail "volume $vol has a database but no environment marker, so its import did not finish. Import the backup into another new volume (guide, section 15)."
elif [ -s "$db" ]; then
  fail "volume $vol has a database but no environment marker. If it is $e's volume, mark it once (guide, section 8): docker run --rm --network none -v $vol:/var/lib/workfolio --entrypoint /app/apps/api/docker/preflight.sh <api image> adopt-volume $e"
elif [ "$e" = production ]; then
  fail "volume $vol has no database. A deploy never creates production's: bring its data into the volume first (guide, section 15). Check WORKFOLIO_DATA_VOLUME."
elif [ -n "$(find "$root/db" "$root/backups" -mindepth 1 2>/dev/null | head -n 1)" ]; then
  # An empty file, a write-ahead log or copies: a database was here.
  fail "volume $vol has no database, but files are left in db/ or backups/, so it is not new. Find out what they are; use a new volume for a new environment."
fi
echo "preflight: image commit $c, environment $e, storage isolated"

# Settings and schema first, read-only: a refusal here must not leave a marked volume without a database.
rc=0; out=$(node dist/cli/migrate.js --check 2>&1) || rc=$?
case $rc in 0 | 3) ;; *) printf '%s\n' "$out" >&2; exit "$rc" ;; esac
# A file with a database header and no tables passes every check above.
if [ "$e" = production ] && printf '%s\n' "$out" | grep -q '^Applied: 0;'; then
  fail "volume $vol holds a database without any applied migration. A deploy never creates production's: restore a backup, never approve this."
fi
m=${WORKFOLIO_MIGRATE_COMMIT:-}
if [ "$m" = "$c" ]; then
  if [ ! -f "$marker" ]; then
    if ! { mkdir -p "$root/db" && (set -C; printf '%s\n' "$e" > "$marker") && chmod 0444 "$marker"; }; then fail "could not write $marker"; fi
    echo "new volume: marked as $e"
  fi
  echo "WORKFOLIO_MIGRATE_COMMIT matches: applying pending migrations"
  exec node dist/cli/migrate.js
fi
[ -z "$m" ] || echo "WORKFOLIO_MIGRATE_COMMIT names another commit: ignored"
printf '%s\n' "$out"
[ "$rc" = 3 ] && echo "REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=$c (guide, section 11)." >&2
exit "$rc"
