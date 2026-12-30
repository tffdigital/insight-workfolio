#!/usr/bin/env bash
# Inspects a built dashboard image, offline (--network none), before it is pushed or started:
#   deploy/docker/check-dashboard-image.sh <image> <api origin> <40-hex commit> <environment>
# - its read-only BUILD_COMMIT file is <commit>;
# - its read-only BUILD_ENVIRONMENT file is <environment>;
# - the browser bundle (.next/static) has <api origin> baked in;
# - nothing in the image names the systemd production API (PRODUCTION_IPS/HOSTS in public_api_url.py), and the browser
#   bundle has no other API fallback (localhost:4000).
# Used by .github/workflows/docker-publish.yml (before push) and deploy/docker/ci-check.sh.
# shellcheck disable=SC2015  # "A && pass || fail": pass only echoes
set -euo pipefail
[ $# = 4 ] || { echo "usage: check-dashboard-image.sh <image> <api origin> <commit> <environment>" >&2; exit 2; }
image=$1 api=$2 commit=$3 environment=$4
# shellcheck disable=SC2016  # expanded by the container's shell
report=$(docker run --rm --network none --user node --entrypoint /bin/sh "$image" -c '
  cd /app/apps/dashboard
  echo "commit=$(cat BUILD_COMMIT)"
  echo "mode=$(stat -c %a:%U BUILD_COMMIT)"
  echo "environment=$(cat BUILD_ENVIRONMENT) $(stat -c %a:%U BUILD_ENVIRONMENT)"
  echo "with_api=$(grep -rlF -- "$1" .next/static | wc -l)"
  echo "production=$(grep -rliE "189[.]72[.]144[.]117|srv2130302[.]hstgr[.]cloud" /app | wc -l)"
  echo "fallback=$(grep -rlE "(localhost|127[.]0[.]0[.]1):4000" .next/static | wc -l)"
' sh "$api")
echo "$report"
fail=0
want() { grep -qx "$1" <<< "$report" && echo "PASS: $2" || { echo "FAIL: $2" >&2; fail=1; }; }
want "commit=$commit" "BUILD_COMMIT is $commit"
want "mode=444:root" "BUILD_COMMIT is root-owned and read-only"
want "environment=$environment 444:root" "BUILD_ENVIRONMENT is $environment, root-owned and read-only"
grep -qE '^with_api=[1-9]' <<< "$report" && echo "PASS: browser bundle calls $api" || { echo "FAIL: $api is not in the browser bundle" >&2; fail=1; }
want "production=0" "no file names the systemd production API"
want "fallback=0" "no localhost:4000 fallback in the browser bundle"
exit "$fail"
