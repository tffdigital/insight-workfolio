#!/usr/bin/env bash
# Local health check, always against the loopback listeners (never the public hostnames):
#   API      GET http://127.0.0.1:4000/api/v1/health  (liveness: must be 200)
#            GET http://127.0.0.1:4000/api/v1/ready   (readiness: database + storage; 503 when OneDrive is not
#                                                      connected yet; skipped with --no-ready)
#   Dashboard GET http://127.0.0.1:3000/              (200 or a redirect)
#   Services  systemctl is-active (when systemd is present)
#   Disk      warns at DISK_WARN_PERCENT (default 80 %), fails at DISK_FAIL_PERCENT (default 95 %) for the data filesystem.
# STORAGE_EXPECTED_DOWN=1 (monitor.env, while OneDrive is intentionally not connected yet): a 503 from /ready
#   whose database check is up is reported as expected instead of a warning; a database failure still warns.
# Exit 0 = healthy, 1 = something is down, 2 = healthy with warnings. Used by deploy.sh and restore-db.sh;
# wire it to an external uptime monitor or cron for alerts.
# --deploy [--expect-commit <sha>] (P2-11.07, R4.2 §6; used by the deploy controller deploy.sh, P2-11.08):
#   /health 200 is required, and with --expect-commit its "commit" must equal <sha> (mismatch/null/unparseable = 1).
#   /ready is read ONCE and its body parsed with node (IR-1, IR-2): 200 needs a consistent "ready" body (CL-2),
#   503 with the database down = 1, 503 with only the storage down = 2 (never more), anything else = 1.
#   STORAGE_EXPECTED_DOWN is not honoured. Soft results (exit 2) are only storage-only and disk warn.
#   An internal command error exits 1, never 2 (IR-5, OD-27). Request time limits are the existing values below;
#   they are provisional, not an approved contract (CL-3: set from Q4).
# The default mode (no --deploy) is unchanged.
. "$(dirname "$(readlink -f "$0")")/lib.sh"

check_ready=1
check_dashboard=1
deploy=0
expect_commit=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-ready) check_ready=0 ;;
    --no-dashboard) check_dashboard=0 ;;
    --deploy) deploy=1 ;;
    --expect-commit)
      [ $# -ge 2 ] || die "--expect-commit needs a commit sha"
      [[ "$2" =~ ^[0-9a-f]{7,40}$ ]] || die "--expect-commit: not a lowercase hex commit sha"
      expect_commit=$2; shift ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
if [ "$deploy" = 1 ]; then
  [ "$check_ready" = 1 ] || die "--deploy gates readiness; it cannot be combined with --no-ready"
elif [ -n "$expect_commit" ]; then
  die "--expect-commit needs --deploy"
fi
need curl
if [ "$deploy" = 1 ]; then
  need "$NODE"
  # IR-5: under set -e an internal command error exits with its own status, which can be 2 and then reads as
  # "healthy with warnings" (EC-G1). In deploy mode every exit other than the final one becomes 1, with the
  # failing command named. Default mode keeps its current behaviour: IR-5's mode scope is open (CL-1).
  finished=0
  trap 'err_cmd=$BASH_COMMAND; err_line=$LINENO' ERR
  trap 'log "ERROR: interrupted by a signal; reported as a failure" >&2; finished=1; exit 1' HUP INT TERM
  trap 'st=$?; if [ "$finished" != 1 ] && { [ -n "${err_cmd:-}" ] || [ "$st" != 1 ]; }; then
    log "ERROR: internal error (exit $st, line ${err_line:-?}: ${err_cmd:-unknown}); reported as a failure" >&2; exit 1; fi' EXIT
fi
: "${DISK_WARN_PERCENT:=80}"
: "${DISK_FAIL_PERCENT:=95}"
rc=0
fail() { log "FAIL: $*" >&2; rc=1; }
soft() { warn "$*"; if [ "$rc" = 0 ]; then rc=2; fi; }

code() { curl -sS --max-time "${2:-5}" -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true; }

if [ "$deploy" = 1 ]; then
  http_get "$WORKFOLIO_API_URL/api/v1/health" 5
  if [ "$http_code" != 200 ]; then fail "api health: HTTP $http_code ($WORKFOLIO_API_URL)"
  else
    log "api health: 200"
    if [ -n "$expect_commit" ]; then
      got=$(printf '%s' "$http_body" | "$NODE" -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{let c;try{c=JSON.parse(s).commit}catch{}process.stdout.write(typeof c==="string"&&/^[0-9a-f]{7,40}$/.test(c)?c:"missing")})') || got=missing
      [ "$got" = "$expect_commit" ] && log "api commit: $got" || fail "api commit: $got, expected $expect_commit"
    fi
  fi
  http_get "$WORKFOLIO_API_URL/api/v1/ready" 10
  case "$http_code" in
    200|503) cls=$(printf '%s' "$http_body" | ready_class "$http_code") || cls=bad:node_error ;;
    *) cls=http ;;
  esac
  case "$cls" in
    ready) log "api ready: 200" ;;
    storage_down) soft "api ready: 503 (storage check failing: OneDrive not connected, revoked or unreachable)" ;;
    db_down) fail "api ready: 503 (database check failing)" ;;
    bad:*) fail "api ready: $http_code with a missing, unparseable or inconsistent body (${cls#bad:})" ;;
    *) fail "api ready: HTTP $http_code" ;;
  esac
else  # default mode: unchanged (two /ready requests on a 503, body matched as before)
c=$(code "$WORKFOLIO_API_URL/api/v1/health")
[ "$c" = 200 ] && log "api health: 200" || fail "api health: HTTP $c ($WORKFOLIO_API_URL)"

if [ "$check_ready" = 1 ]; then
  c=$(code "$WORKFOLIO_API_URL/api/v1/ready" 10)
  case "$c" in
    200) log "api ready: 200" ;;
    503)
      body=$(curl -sS --max-time 10 "$WORKFOLIO_API_URL/api/v1/ready" 2>/dev/null || true)
      if [ "${STORAGE_EXPECTED_DOWN:-0}" = 1 ] && [[ "$body" == *'"database":{"status":"up"'* ]]; then
        log "api ready: 503, database up, storage not connected (expected: STORAGE_EXPECTED_DOWN=1)"
      elif [[ "$body" == *'"database":{"status":"up"'* ]]; then
        soft "api ready: 503 (storage check failing: OneDrive not connected, revoked or unreachable)"
      else
        soft "api ready: 503 (database check failing)"
      fi ;;
    *) fail "api ready: HTTP $c" ;;
  esac
fi
fi

if [ "$check_dashboard" = 1 ]; then
  c=$(code "$WORKFOLIO_DASHBOARD_URL/" 10)
  case "$c" in
    2??|3??) log "dashboard: $c" ;;
    *) fail "dashboard: HTTP $c ($WORKFOLIO_DASHBOARD_URL)" ;;
  esac
fi

if [ "$SYSTEMCTL" != ":" ] && command -v "$SYSTEMCTL" >/dev/null 2>&1; then
  units="$API_SERVICE"
  # --no-dashboard also skips the dashboard unit: deploy.sh checks the API first, before the dashboard is (re)started.
  if [ "$check_dashboard" = 1 ]; then units="$units $DASHBOARD_SERVICE"; fi
  for unit in $units; do
    state=$("$SYSTEMCTL" is-active "$unit" 2>/dev/null || true)
    [ "$state" = active ] && log "$unit: active" || fail "$unit: $state"
  done
fi

if [ -d "$WORKFOLIO_DATA" ]; then
  used=$(disk_used_percent "$WORKFOLIO_DATA")
  if [ "$used" -ge "$DISK_FAIL_PERCENT" ]; then fail "data filesystem ${used}% full"
  elif [ "$used" -ge "$DISK_WARN_PERCENT" ]; then soft "data filesystem ${used}% full"
  else log "data filesystem ${used}% used"; fi
fi
finished=1
exit "$rc"
