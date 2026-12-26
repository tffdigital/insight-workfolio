#!/usr/bin/env bash
# Offline test of ci-rerun-unacquired.sh: a stub `gh` serves canned runs and records any re-run request.
# Usage: bash deploy/scripts/ci-rerun-unacquired.test.sh   (needs jq; no network, no token)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
# gh api [-X POST] <path> [--jq <filter>]
method=GET; path=; filter=.
while [ $# -gt 0 ]; do case $1 in api) ;; -X) method=$2; shift ;; --jq) filter=$2; shift ;; *) path=$1 ;; esac; shift; done
[ ! -f "$CASE_DIR/annotations-error" ] || case $path in */annotations) echo 'HTTP 502' >&2; exit 1 ;; esac
if [ "$method" = POST ]; then echo "$path" >>"$CASE_DIR/posted"; exit 0; fi
case $path in
  */check-runs/*/annotations) f="$CASE_DIR/annotations-$(basename "$(dirname "$path")").json"; [ -f "$f" ] || f=/dev/null
                              [ -s "$f" ] && jq -r "$filter" "$f" || true ;;
  */attempts/*/jobs*) jq -r "$filter" "$CASE_DIR/jobs.json" ;;
  */actions/runs/*) jq -r "$filter" "$CASE_DIR/run.json" ;;
  *) echo "stub gh: unexpected $path" >&2; exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/gh"

GATE='{"id":9,"name":"Installers (Windows + macOS present and verified)","conclusion":"failure","runner_name":"r","steps":[{}]}'
OK='{"id":1,"name":"Lint","conclusion":"success","runner_name":"r","steps":[{}]}'
SKIP='{"id":2,"name":"Browser suites (manual)","conclusion":"skipped","runner_name":null,"steps":[]}'
MAC='{"id":3,"name":"macOS desktop (cargo test + clippy, unsigned universal DMG)","conclusion":"cancelled","runner_name":"","steps":[]}'
BROWSER='{"id":3,"name":"Browser suites (manual)","conclusion":"cancelled","runner_name":"","steps":[]}'
REAL='{"id":4,"name":"Windows desktop","conclusion":"failure","runner_name":"r","steps":[{}]}'
NOT_ACQUIRED='[{"message":"The job was not acquired by Runner of type hosted even after multiple attempts"}]'
SUPERSEDED='[{"message":"Canceling since a higher priority waiting request exists"}]'

fail=0
# check <label> <want: rerun|none> <attempt judged> <latest attempt> <annotation of job 3> <jobs...>
check() {
  local label=$1 want=$2 attempt=$3 latest=$4 ann=$5; shift 5
  CASE_DIR="$tmp/$label"; mkdir "$CASE_DIR"
  echo "{\"run_attempt\":$latest}" >"$CASE_DIR/run.json"
  (IFS=,; echo "{\"total_count\":${TOTAL-$#},\"jobs\":[$*]}") >"$CASE_DIR/jobs.json"
  [ -z "$ann" ] || echo "$ann" >"$CASE_DIR/annotations-3.json"
  [ -z "${ANN_ERROR:-}" ] || touch "$CASE_DIR/annotations-error"
  local got=none rc=0
  CASE_DIR=$CASE_DIR PATH="$tmp/bin:$PATH" GITHUB_REPOSITORY=o/r GITHUB_STEP_SUMMARY='' DRY_RUN='' \
    bash "$here/ci-rerun-unacquired.sh" 77 "$attempt" >"$CASE_DIR/out" 2>&1 || rc=$?
  [ -f "$CASE_DIR/posted" ] && got=rerun
  [ "$rc" -ne 0 ] && got="error"
  if [ "$got" = "$want" ]; then echo "ok   $label"; else echo "FAIL $label: wanted $want, got $got"; sed 's/^/     /' "$CASE_DIR/out"; fail=1; fi
}

check no-runner-first-attempt      rerun 1 1 "$NOT_ACQUIRED" "$OK" "$SKIP" "$MAC" "$GATE"
check no-runner-second-attempt     rerun 2 2 "$NOT_ACQUIRED" "$OK" "$MAC" "$GATE"
check no-runner-third-attempt      none  3 3 "$NOT_ACQUIRED" "$OK" "$MAC" "$GATE"
check real-failure                 none  1 1 ""              "$OK" "$REAL"
check real-failure-and-no-runner   none  1 1 "$NOT_ACQUIRED" "$MAC" "$REAL" "$GATE"
check cancelled-by-newer-commit    none  1 1 "$SUPERSEDED"   "$OK" "$MAC"
check cancelled-without-annotation none  1 1 ""              "$OK" "$MAC"
check gate-failed-alone            none  1 1 ""              "$OK" "$GATE"
check gate-failed-other-job-no-runner none 1 1 "$NOT_ACQUIRED" "$OK" "$BROWSER" "$GATE"
check other-job-no-runner-gate-ok  rerun 1 1 "$NOT_ACQUIRED" "$OK" "$BROWSER"
check all-passed                   none  1 1 ""              "$OK" "$SKIP"
check not-the-latest-attempt       none  1 2 "$NOT_ACQUIRED" "$OK" "$MAC" "$GATE"
TOTAL=101 check too-many-jobs      error 1 1 "$NOT_ACQUIRED" "$OK" "$MAC"
TOTAL=null check no-total-count    error 1 1 "$NOT_ACQUIRED" "$OK" "$MAC"
ANN_ERROR=1 check annotations-unreadable error 1 1 "$NOT_ACQUIRED" "$OK" "$MAC"
# Jobs that ran, with an empty or missing field and a forged "not acquired" annotation: still real results.
check ran-without-conclusion       none  1 1 "$NOT_ACQUIRED" "$OK" '{"id":3,"name":"X","conclusion":null,"runner_name":"r","steps":[{}]}'
check ran-without-name             none  1 1 "$NOT_ACQUIRED" "$OK" '{"id":3,"name":"","conclusion":"failure","runner_name":"r","steps":[{}]}'
# shellcheck disable=SC2016  # the $(...) is the hostile text; it must stay unexpanded
check ran-hostile-name             none  1 1 "$NOT_ACQUIRED" "$OK" '{"id":3,"name":"a\tfalse\n3\tfalse\tx $(touch pwned)","conclusion":"failure","runner_name":"r","steps":[{}]}'
MAX_ATTEMPTS=99 check cap-not-overridable none 3 3 "$NOT_ACQUIRED" "$OK" "$MAC" "$GATE"
check after-the-cap                none  7 7 "$NOT_ACQUIRED" "$OK" "$MAC" "$GATE"
grep -qx 'repos/o/r/actions/runs/77/rerun-failed-jobs' "$tmp/no-runner-first-attempt/posted" || { echo "FAIL wrong re-run request"; fail=1; }
[ "$fail" -eq 0 ] && echo "ci-rerun-unacquired: all cases passed"
exit "$fail"
