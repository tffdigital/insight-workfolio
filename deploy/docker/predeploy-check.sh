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
# The approved image digests are variables (WORKFOLIO_API_DIGEST, WORKFOLIO_DASHBOARD_DIGEST, from the publish run's
# summary) and compose.yaml names the images by them. A compose file that does not is refused, except for the
# environment named ci, whose images are built and never pulled.
#
# Checks, in order: the variables render (none missing); the project owns the containers on this volume (a wrong
# project name, guide F-01, would start a second stack on it); no other project holds its host ports or its subnet
# (a production stack left on staging's defaults); both images exist for this commit AND environment
# (they are pulled now, which also shortens the deploy); then the real gate of the new image (build identity,
# placeholders, storage isolation, the volume's ENVIRONMENT marker, schema) in a one-off container with migration
# approval REMOVED, so it can only check. Last, it confirms the running api is the same container as before.
# Exit: 0 deploy may proceed; 3 migrations pending (back up first, then deploy with WORKFOLIO_MIGRATE_COMMIT);
#       1 do NOT deploy (the reason is printed; values are never printed, only variable names).
set -euo pipefail
die() { echo "DO NOT DEPLOY: $*" >&2; exit 1; }
project=${1:-} envfile=${2:-} file=${3:-compose.yaml}
if [ -z "$project" ] || [ -z "$envfile" ] || [ $# -gt 3 ]; then echo "usage: predeploy-check.sh <project> <env file> [compose file]" >&2; exit 2; fi
command -v jq > /dev/null || die "jq is not installed on this host"
[ -r "$envfile" ] || die "cannot read $envfile"
[ -r "$file" ] || die "cannot read $file"
# Only the env file counts: the caller's own exported variables never leak into the rendering.
dc() { env -i PATH="$PATH" HOME="$HOME" DOCKER_HOST="${DOCKER_HOST:-}" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
  docker compose -p "$project" --env-file "$envfile" -f "$file" "$@"; }

errs=$(mktemp); trap 'rm -f "$errs"' EXIT
cfg=$(dc config --format json 2> "$errs") || {
  why=$(grep -o 'required variable.*' "$errs" | head -3 | tr '\n' ' ' || true)
  die "the variables do not render: ${why:-not a missing variable; check API_HOST_PORT, DASHBOARD_HOST_PORT, DOCKER_NETWORK_SUBNET and DOCKER_NETWORK_GATEWAY}"
}
q() { jq -r "$1" <<< "$cfg"; }
env=$(q '.services.migrate.environment.WORKFOLIO_ENVIRONMENT') vol=$(q '.volumes["workfolio-data"].name')
echo "project $project, environment $env, volume $vol"
# pinned <service>: the image the deploy starts, as <repository>@<approved digest>.
pinned() { local i; i=$(q ".services.$1.image")
  if [[ $i =~ ^([^:@]+):sha-[0-9a-z-]+@(sha256:[0-9a-f]{64})$ ]]; then echo "${BASH_REMATCH[1]}@${BASH_REMATCH[2]}"
  elif [ "$env" = ci ] && [[ $i != *@* ]]; then echo "$i"
  else die "$1: '$i' is not pinned to an approved digest (WORKFOLIO_API_DIGEST and WORKFOLIO_DASHBOARD_DIGEST: sha256: and 64 hex characters, from the publish run's summary)"; fi; }
img_migrate=$(pinned migrate) || exit 1
img_api=$(pinned api) || exit 1
img_dashboard=$(pinned dashboard) || exit 1
[ "$img_migrate" = "$img_api" ] || die "migrate and api do not use the same image"

docker volume inspect "$vol" > /dev/null 2>&1 || die "volume $vol does not exist (a first deploy needs it created by hand: guide, section 8)"
others=$(docker ps -a --filter "volume=$vol" --format '{{.Names}} {{.Label "com.docker.compose.project"}}' | awk -v p="$project" '$2 != p')
[ -z "$others" ] || die "volume $vol is used by containers outside project $project (a wrong project name, or a backup running now): $others"

# Ports and subnet another stack already has: the daemon would refuse them only after the running api is removed, and
# when that other stack happens to be stopped it would not refuse at all (Caddy would then serve the wrong environment).
# Read from every container's settings, running or stopped (docker ps --filter publish= sees running ones only).
bound=$(docker ps -aq | xargs -r docker inspect -f '{{.Name}} {{with index .Config.Labels "com.docker.compose.project"}}{{.}}{{else}}-{{end}}{{range .HostConfig.PortBindings}}{{range .}} {{.HostPort}}{{end}}{{end}}') \
  || die "could not read the containers' port settings; run the check again"
for port in $(q '.services[].ports[]?.published'); do
  held=$(awk -v p="$project" -v port="$port" '$2 != p { for (i = 3; i <= NF; i++) if ($i == port) print $1 }' <<< "$bound" | tr '\n' ' ')
  [ -z "$held" ] || die "host port $port belongs to a container outside project $project: $held(set API_HOST_PORT / DASHBOARD_HOST_PORT for this environment)"
  # No container has the port, yet something answers on it: a process on the host itself.
  if ! awk -v port="$port" '{ for (i = 3; i <= NF; i++) if ($i == port) found = 1 } END { exit !found }' <<< "$bound" && (exec 3<> "/dev/tcp/127.0.0.1/$port") 2> /dev/null; then
    die "host port $port is in use by a process on this host (not a container); set API_HOST_PORT / DASHBOARD_HOST_PORT for this environment"
  fi
done
subnet=$(q '.networks.app.ipam.config[0].subnet') net=$(q '.networks.app.name')
# ponytail: exact match only; a different-sized overlapping range is left to the daemon, which refuses it at creation.
taken=$(docker network ls -q | xargs -r docker network inspect -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' | awk -v s="$subnet" -v n="$net" '$1 != n { for (i = 2; i <= NF; i++) if ($i == s) print $1 }') \
  || die "could not list the Docker networks; run the check again"
[ -z "$taken" ] || die "subnet $subnet belongs to another Docker network: $taken (set DOCKER_NETWORK_SUBNET and DOCKER_NETWORK_GATEWAY for this environment)"

# The running api of this project, whatever its container name (older deploys used <project>-api-1).
running_api() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=api; }
before=$(running_api)

for i in "$img_api" "$img_dashboard"; do
  docker image inspect "$i" > /dev/null 2>&1 || docker pull -q "$i" > /dev/null || die "image $i is not available: not published, or the digest belongs to another image (for production: docker-publish.yml with environment production)"
  echo "image present: $i"
done
# Docker ignores the tag once a digest is given: only the image itself says which commit and environment it is for.
want="$(q '.services.migrate.environment.WORKFOLIO_DEPLOY_COMMIT') $env"
have=$(docker run --rm --network none --read-only --entrypoint /bin/sh "$img_dashboard" -c 'cat /app/apps/dashboard/BUILD_COMMIT /app/apps/dashboard/BUILD_ENVIRONMENT' 2> /dev/null | tr '\n' ' ') || have='unreadable '
[ "$have" = "$want " ] || die "WORKFOLIO_DASHBOARD_DIGEST is an image for '${have% }', not for '$want'"

rc=0
out=$(dc run --rm --no-deps -T -e WORKFOLIO_MIGRATE_COMMIT= migrate 2>&1) || rc=$?
echo "$out" | grep -E '^(preflight:|REFUSED:|WARNING:|PENDING|UNKNOWN|EDITED|Applied:|Migration failed|Check failed)' || true

after=$(running_api)
[ "$before" = "$after" ] || die "the running api changed during the check; investigate before deploying"
if [ -n "$before" ]; then echo "running api untouched (${before:0:12})"; else echo "no api is running in project $project"; fi

case $rc in
  0) echo "PRE-CHECK PASSED: deploy may proceed (no migration pending)." ;;
  3) echo "PRE-CHECK: migrations pending. Back up the volume (deploy/docker/volume-backup.sh backup), then deploy once with WORKFOLIO_MIGRATE_COMMIT=<the same commit>." ;;
  *) die "the new image's gate refused (exit $rc); fix the reason above. Nothing was changed." ;;
esac
exit "$rc"
