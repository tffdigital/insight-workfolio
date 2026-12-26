#!/usr/bin/env bash
# Exit 0 only when <version> names no commit but <sha>, on every image that carries it.
#   deploy/docker/version-tag.sh https://ghcr.io <40-hex sha> <version>
# Why: each image is pushed by its own job, so one can push and the other fail. Without this check a later run for
# ANOTHER commit with the same version is refused for the image that has the tag and pushes the one that lacks it:
# the version then names one commit's api and another commit's dashboard.
# The tags of one version: api <version>, dashboard <version>-staging and <version>-production (the environments of
# docker-publish.yml). Each one that exists must be the image this commit published. The push that wrote it wrote
# sha-<sha> with the same suffix in the same step, so the two tags must have one digest. The digests differ for
# another commit, and when sha-<sha> is absent. Whether the tag about to be written exists is tag-absent.sh's question.
# Auth as tag-absent.sh: REGISTRY_USER + REGISTRY_TOKEN for a bearer token; none for a local test registry.
# Exit 1: the version names another commit. Exit 2: could not tell (fails closed).
set -euo pipefail
[ $# = 3 ] && [[ "$2" =~ ^[0-9a-f]{40}$ ]] && [ -n "$3" ] || { echo "usage: version-tag.sh <registry url> <40-hex sha> <version>" >&2; exit 2; }
registry=$1 sha=$2 version=$3
accept="application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json"
accept+=",application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json"
headers=$(mktemp)
trap 'rm -f "$headers"' EXIT

# Prints the digest of tag $2 in repository $1. Returns 1 when the tag does not exist, 2 when that cannot be told.
digest() {
  local auth=() bearer status found
  if [ -n "${REGISTRY_TOKEN:-}" ]; then
    bearer=$(curl -fsS --max-time 20 -u "${REGISTRY_USER:?}:$REGISTRY_TOKEN" "$registry/token?scope=repository:$1:pull" | jq -r .token) || return 2
    auth=(-H "Authorization: Bearer $bearer")
  fi
  status=$(curl -sS --max-time 20 -o /dev/null -D "$headers" -w '%{http_code}' -I ${auth[@]+"${auth[@]}"} -H "Accept: $accept" \
    "$registry/v2/$1/manifests/$2") || status=000
  case $status in
    404) return 1 ;;
    200) found=$(grep -i '^docker-content-digest:' "$headers" | tr -d '\r' | cut -d' ' -f2) || return 2
      [[ "$found" =~ ^sha256:[0-9a-f]{64}$ ]] || return 2
      echo "$found" ;;
    *) return 2 ;;
  esac
}

for image in api: dashboard:-staging dashboard:-production; do
  repo=tffdigital/insight-workfolio-${image%%:*} tag=$version${image#*:} own=sha-$sha${image#*:}
  rc=0; named=$(digest "$repo" "$tag") || rc=$?
  case $rc in
    0) ;;
    1) echo "$repo:$tag is not published yet"; continue ;;
    *) echo "cannot tell whether $repo:$tag exists" >&2; exit 2 ;;
  esac
  rc=0; ours=$(digest "$repo" "$own") || rc=$?
  [ "$rc" != 2 ] || { echo "$repo:$tag exists, and $repo:$own cannot be read to compare them" >&2; exit 2; }
  [ "$named" = "$ours" ] || { echo "version $version already names another commit: $repo:$tag is $named, which is not $repo:$own (${ours:-not published}); refusing to give it to $sha" >&2; exit 1; }
  echo "$repo:$tag is this commit's image ($named)"
done
