#!/usr/bin/env bash
# Pre-check of a Docker Manager deploy, over SSH on the VPS, BEFORE pressing Deploy. It never stops, recreates or
# migrates anything: a deploy whose migrate refuses has already removed the running api (Compose recreates it
# first; measured in deploy/docker/ci-check.sh), so every refusal is found here instead, while the api keeps serving.
#
#   predeploy-check.sh <project> <env file> [compose file]
#     <project>     the Docker Manager project name (staging: insight-workfolio; production: insight-workfolio-prod)
#     <env file>    the project's variables exactly as they will be deployed (the new WORKFOLIO_BUILD_COMMIT
#                   included). It holds secrets: create it with umask 077 outside any repository and delete it after.
#     compose file  default compose.yaml: the file of the commit to deploy (its commit-pinned URL from the run summary)
#
# Checks, in order: the variables render (none missing); the project owns the containers on this volume (a wrong
# project name, guide F-01, would start a second stack on it); both images exist for this commit AND environment
# (they are pulled now, which also shortens the deploy); then the real gate of the new image (build identity,
# placeholders, storage isolation, the volume's ENVIRONMENT marker, schema) in a one-off container with migration
# approval REMOVED, so it can only check. Last, it confirms the running api is the same container as before.
# Exit: 0 deploy may proceed; 3 migrations pending (back up first, then deploy with WORKFOLIO_MIGRATE_COMMIT);
#       1 do NOT deploy (the reason is printed; values are never printed, only variable names).
set -euo pipefail
die() { echo "DO NOT DEPLOY: $*" >&2; exit 1; }
project=${1:-} envfile=${2:-} file=${3:-compose.yaml}
[ -n "$project" ] && [ -n "$envfile" ] || { echo "usage: predeploy-check.sh <project> <env file> [compose file]" >&2; exit 2; }
[ -r "$envfile" ] || die "cannot read $envfile"
[ -r "$file" ] || die "cannot read $file"
# Only the env file counts: the caller's own exported variables never leak into the rendering.
dc() { env -i PATH="$PATH" HOME="$HOME" DOCKER_HOST="${DOCKER_HOST:-}" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
  docker compose -p "$project" --env-file "$envfile" -f "$file" "$@"; }

errs=$(mktemp); trap 'rm -f "$errs"' EXIT
cfg=$(dc config --format json 2> "$errs") || die "the variables do not render: $(grep -o 'required variable.*' "$errs" | head -3 | tr '\n' ' ')"
q() { jq -r "$1" <<< "$cfg"; }
env=$(q '.services.migrate.environment.WORKFOLIO_ENVIRONMENT') vol=$(q '.volumes["workfolio-data"].name')
echo "project $project, environment $env, volume $vol"

docker volume inspect "$vol" > /dev/null 2>&1 || die "volume $vol does not exist (a first deploy needs it created by hand: guide, section 8)"
others=$(docker ps -a --filter "volume=$vol" --format '{{.Names}} {{.Label "com.docker.compose.project"}}' | awk -v p="$project" '$2 != p')
[ -z "$others" ] || die "volume $vol is used by containers outside project $project (a wrong project name, or a backup running now): $others"

# The running api of this project, whatever its container name (older deploys used <project>-api-1).
running_api() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=api; }
before=$(running_api)

for i in $(q '[.services.api.image, .services.dashboard.image] | .[]'); do
  docker image inspect "$i" > /dev/null 2>&1 || docker pull -q "$i" > /dev/null || die "image $i is not published (for production: docker-publish.yml with environment production)"
  echo "image present: $i"
done

rc=0
out=$(dc run --rm --no-deps -T -e WORKFOLIO_MIGRATE_COMMIT= migrate 2>&1) || rc=$?
echo "$out" | grep -E '^(preflight:|REFUSED:|PENDING|Applied:|Migration failed|Check failed)' || true

after=$(running_api)
[ "$before" = "$after" ] || die "the running api changed during the check; investigate before deploying"
if [ -n "$before" ]; then echo "running api untouched (${before:0:12})"; else echo "no api is running in project $project"; fi

case $rc in
  0) echo "PRE-CHECK PASSED: deploy may proceed (no migration pending)." ;;
  3) echo "PRE-CHECK: migrations pending. Back up the volume (deploy/docker/volume-backup.sh backup), then deploy once with WORKFOLIO_MIGRATE_COMMIT=<the same commit>." ;;
  *) die "the new image's gate refused (exit $rc); fix the reason above. Nothing was changed." ;;
esac
exit "$rc"
