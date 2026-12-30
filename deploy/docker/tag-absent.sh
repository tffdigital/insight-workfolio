#!/usr/bin/env bash
# Exit 0 only when <tag> does NOT exist yet in <registry>/<repository>, so a published tag is never overwritten.
#   deploy/docker/tag-absent.sh https://ghcr.io tffdigital/insight-workfolio-api sha-<40 hex>
# Auth: REGISTRY_USER + REGISTRY_TOKEN (GHCR: the workflow's GITHUB_TOKEN, which only reads) for a bearer token; none for a local
# test registry. Exit 1: the tag exists (its digest is printed). Exit 2: could not tell (fails closed).
# Used by .github/workflows/docker-publish.yml; tested by deploy/docker/ci-check.sh against a local registry.
set -euo pipefail
[ $# = 3 ] || { echo "usage: tag-absent.sh <registry url> <repository> <tag>" >&2; exit 2; }
registry=$1 repo=$2 tag=$3
auth=()
if [ -n "${REGISTRY_TOKEN:-}" ]; then
  bearer=$(curl -fsS --max-time 20 -u "${REGISTRY_USER:?}:$REGISTRY_TOKEN" "$registry/token?scope=repository:$repo:pull" | jq -r .token) \
    || { echo "could not get a registry token for $repo" >&2; exit 2; }
  auth=(-H "Authorization: Bearer $bearer")
fi
accept="application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json"
accept+=",application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json"
headers=$(mktemp)
trap 'rm -f "$headers"' EXIT
status=$(curl -sS --max-time 20 -o /dev/null -D "$headers" -w '%{http_code}' -I ${auth[@]+"${auth[@]}"} -H "Accept: $accept" \
  "$registry/v2/$repo/manifests/$tag") || status=000
case $status in
  404) echo "$repo:$tag is not published yet"; exit 0 ;;
  200) echo "$repo:$tag ALREADY EXISTS ($(grep -i '^docker-content-digest:' "$headers" | tr -d '\r' | cut -d' ' -f2)); refusing to overwrite it" >&2; exit 1 ;;
  *) echo "registry answered HTTP $status for $repo:$tag; cannot tell whether it exists" >&2; exit 2 ;;
esac
