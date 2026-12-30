# shellcheck shell=bash
# Shared defaults and helpers for deploy/scripts/*.sh. Every path can be overridden through the environment
# (selftest.sh does that to run the scripts against a temporary database on a developer machine).
set -euo pipefail

: "${WORKFOLIO_USER:=workfolio}"
: "${WORKFOLIO_ROOT:=/opt/workfolio}"
: "${WORKFOLIO_ENV_DIR:=/etc/workfolio}"
: "${WORKFOLIO_DATA:=/var/lib/workfolio}"
: "${WORKFOLIO_DB:=$WORKFOLIO_DATA/db/workfolio.db}"
: "${WORKFOLIO_BACKUP_DIR:=/var/backups/workfolio}"
# The release currently serving (deploy.sh switches this symlink); the API's build lives under it.
: "${WORKFOLIO_API_DIR:=$WORKFOLIO_ROOT/current/apps/api}"
: "${WORKFOLIO_API_ENV:=$WORKFOLIO_ENV_DIR/api.env}"
# Loopback only, everywhere (systemd units, Caddyfile, health checks): never a public address.
: "${WORKFOLIO_API_URL:=http://127.0.0.1:4000}"
: "${WORKFOLIO_DASHBOARD_URL:=http://127.0.0.1:3000}"
: "${API_SERVICE:=workfolio-api}"
: "${DASHBOARD_SERVICE:=workfolio-dashboard}"
# Tools (overridable for tests: SYSTEMCTL=: skips service control).
: "${SYSTEMCTL:=systemctl}"
: "${SQLITE3:=sqlite3}"
: "${NODE:=node}"

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { log "WARNING: $*" >&2; }
die() { log "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed"; }

# `systemctl <verb> <unit>`; with SYSTEMCTL=: (tests) it is a no-op. Needs root or the sudoers rule from install-vps.sh.
svc() {
  if [ "$SYSTEMCTL" = ":" ]; then return 0; fi
  if [ "$(id -u)" = 0 ]; then "$SYSTEMCTL" "$@"; else sudo -n "$SYSTEMCTL" "$@"; fi
}

# PRAGMA integrity_check must answer exactly "ok"; anything else is a corrupt or truncated file.
integrity_check() {
  local result
  result=$("$SQLITE3" "$1" "PRAGMA integrity_check;") || die "integrity_check could not run on $1"
  [ "$result" = "ok" ] || die "integrity_check FAILED on $1: $result"
}

journal_mode() { "$SQLITE3" "$1" "PRAGMA journal_mode;"; }
schema_version() { "$SQLITE3" "$1" "SELECT coalesce(max(id), 'none') FROM schema_migrations;" 2>/dev/null || echo "no schema_migrations table"; }

# One GET of $1 with curl --max-time $2: sets http_code (000 when nothing usable answered) and http_body.
http_get() {
  local resp
  resp=$(curl -sS --max-time "$2" -w '\n%{http_code}' "$1" 2>/dev/null || true)
  http_code=${resp##*$'\n'}
  http_body=${resp%$'\n'*}
  if ! [[ "$http_code" =~ ^[0-9]{3}$ ]] || [ "$resp" = "$http_code" ]; then http_code=000; http_body=""; fi
}

# Classifies ONE /ready response: $1 = its HTTP code, its body on stdin. Parsed as JSON with node, never by
# substring (R4.2 §6). Prints exactly one token:
#   ready         200, status "ready", checks.database and checks.storage both "up"
#   db_down       503, status "not_ready", checks.database "down" (storage "up" or "down")
#   storage_down  503, status "not_ready", checks.database "up", checks.storage "down"
#   bad:<why>     anything else (CL-2, CL-4); <why> is a fixed word, never body content:
#                 empty (empty or whitespace-only body), unparseable (not JSON), inconsistent (missing or unknown
#                 values, wrong types, or a body that contradicts itself or the HTTP code)
ready_class() {
  "$NODE" -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let out = s.trim() ? "bad:unparseable" : "bad:empty";
      try {
        const b = JSON.parse(s), c = (b && b.checks) || {};
        out = "bad:inconsistent";
        const db = c.database && c.database.status, st = c.storage && c.storage.status;
        const known = (v) => v === "up" || v === "down";
        if (known(db) && known(st)) {
          const allUp = db === "up" && st === "up";
          if (process.argv[1] === "200" && b.status === "ready" && allUp) out = "ready";
          else if (process.argv[1] === "503" && b.status === "not_ready" && !allUp) out = db === "down" ? "db_down" : "storage_down";
        }
      } catch {}
      process.stdout.write(out + "\n");
    });' "$1"
}

# Percent used of the filesystem holding $1.
disk_used_percent() { df -P "$1" | awk 'NR==2 {gsub("%", "", $5); print $5}'; }

# The migrate CLI of the current release against the production env file; prints its output, returns its exit code.
migrate_cli() {
  [ -f "$WORKFOLIO_API_DIR/dist/cli/migrate.js" ] || die "no API build at $WORKFOLIO_API_DIR (run deploy.sh first)"
  [ -r "$WORKFOLIO_API_ENV" ] || die "cannot read $WORKFOLIO_API_ENV"
  # umask 077: the first run creates the database file; it must be 0600 whatever the caller's umask is.
  (umask 077; cd "$WORKFOLIO_API_DIR" && "$NODE" --env-file="$WORKFOLIO_API_ENV" dist/cli/migrate.js "$@")
}
# Note: helpers open files read-write on purpose. A read-only open (-readonly) of a WAL database fails with
# "unable to open database file" when its -shm sidecar is absent (after a clean close), and these PRAGMAs do
# not modify the database anyway; the transient sidecars are removed again when the connection closes.

# ==== deploy controller primitives (P2-11.07/.08; R4.2 §3a, §6b, §7, §8, §9, §13a–§13c) ====================
# Rules (R4.2 §13a): never rely on errexit; a status that matters is taken as `r=0; fn || r=$?` or `if ! fn`;
# no `|| true` after a link, state or restart operation; the exit status of ln/mv/rm is evidence only, the
# result is the link read back. The audit helpers (event, mark, stamp_if_marked, phase, record_legacy_log,
# prune_protected, alert) never return non-zero.
: "${DEPLOY_STATE_FILE:=$WORKFOLIO_ROOT/deploy.state}"
: "${DEPLOY_EVENTS_FILE:=$WORKFOLIO_ROOT/deploy-events.jsonl}"
: "${DEPLOY_LOCK_FILE:=$WORKFOLIO_ROOT/deploy.lock}"
: "${HEALTHCHECK:=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/healthcheck.sh}"
: "${LOGGER:=logger}"
RELEASES_DIR="$WORKFOLIO_ROOT/releases"
CURRENT_LINK="$WORKFOLIO_ROOT/current"
PREVIOUS_LINK="$WORKFOLIO_ROOT/current.previous"

# ---- persisted state (§3a): key=value lines, replaced atomically (temp file + rename), mode 0640 -----------
state_get() { [ -r "$DEPLOY_STATE_FILE" ] || return 0; sed -n "s/^$1=//p" "$DEPLOY_STATE_FILE" 2>/dev/null | tail -1 || true; }
is_critical() { [ "$(state_get state)" = CRITICAL ]; }
# state_save key=value ...: returns the REAL status (checked where it guards a mutation, §13a rule 6).
state_save() {
  local f=$DEPLOY_STATE_FILE tmp="$DEPLOY_STATE_FILE.tmp.$$" kv k line keys=" " now um rc=0
  now="updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for kv in "$@" "$now"; do
    case "$kv" in *=*) ;; *) return 1 ;; esac
    k=${kv%%=*}
    case "$k" in ''|*[!a-z0-9_]*) return 1 ;; esac
    case "$kv" in *$'\n'*|*$'\r'*) return 1 ;; esac
    keys="$keys$k "
  done
  [ ! -e "$f" ] || [ -r "$f" ] || return 1
  um=$(umask); umask 027
  {
    if [ -f "$f" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        k=${line%%=*}
        case "$keys" in *" $k "*) ;; *) printf '%s\n' "$line" ;; esac
      done < "$f"
    fi
    for kv in "$@" "$now"; do printf '%s\n' "$kv"; done
  } > "$tmp" || rc=$?
  umask "$um"
  if [ "$rc" != 0 ]; then rm -f -- "$tmp"; return "$rc"; fi
  mv -f -- "$tmp" "$f" || { rc=$?; rm -f -- "$tmp"; return "$rc"; }
}
phase() { PHASE=$1; state_save phase="$1" || warn "state: could not record phase $1"; return 0; }
new_id() { printf '%s-%s' "$(date -u +%Y%m%dT%H%M%SZ)" "$(od -An -N2 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || echo 0000)"; }

# ---- event log (§9): one JSON object per line, built only by JSON.stringify, single append, mirrored to journald.
# Free text (justifications) is stripped of control characters and cut to 500 characters; keys must be [a-z_].
# Never logged: env-file contents, URLs, tokens, journal excerpts, the /ready body. Never returns non-zero.
event() {
  local line
  line=$(EV="$1" EV_DEPLOY_ID="${DEPLOY_ID:-}" EV_INCIDENT_ID="${INCIDENT_ID:-}" EV_REF="${REF:-}" \
    EV_CAND_SHA="${CAND_SHA:-}" EV_CAND="${CAND:-}" EV_TARGET="${TARGET:-}" EV_FORCED="${FORCE_USED:+true}" \
    EV_FIRST="${FIRST_USED:+true}" EV_ACTOR="$(id -un 2>/dev/null || echo unknown)" \
    EV_HOST="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)" "$NODE" -e '
    const e = process.env, clean = (v, n) => String(v).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, n);
    const base = (p) => (p ? p.split("/").pop() : null);
    const o = { v: 1, ts: new Date().toISOString().replace(/\.\d+Z$/, "Z"), deploy_id: e.EV_DEPLOY_ID || null,
      incident_id: e.EV_INCIDENT_ID || null, event: e.EV, actor: e.EV_ACTOR, host: e.EV_HOST, ref: e.EV_REF || null,
      candidate_sha: e.EV_CAND_SHA || null, candidate_release: base(e.EV_CAND), previous_release: base(e.EV_TARGET),
      forced: e.EV_FORCED === "true", first_deploy: e.EV_FIRST === "true" };
    for (const a of process.argv.slice(1)) {
      const i = a.indexOf("="); if (i < 1) continue;
      const k = a.slice(0, i); if (!/^[a-z_]+$/.test(k)) continue;
      const v = clean(a.slice(i + 1), 500);
      o[k] = v === "true" ? true : v === "false" ? false : /^(0|[1-9][0-9]{0,8})$/.test(v) ? Number(v) : v;
    }
    let s = JSON.stringify(o);
    if (s.length > 4000) { for (const k of Object.keys(o)) if (typeof o[k] === "string") o[k] = o[k].slice(0, 120); s = JSON.stringify(o); }
    process.stdout.write(s);' "${@:2}" 2>/dev/null) || line=""
  if [ -z "$line" ]; then   # node unavailable: a minimal fixed line (only controller constants)
    line="{\"v\":1,\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"$1\",\"deploy_id\":\"${DEPLOY_ID:-}\",\"note\":\"fields unavailable (node failed)\"}"
  fi
  { printf '%s\n' "$line" >> "$DEPLOY_EVENTS_FILE"; } 2>/dev/null || log "WARNING: event log write failed ($1)" >&2
  "$LOGGER" -t workfolio-deploy -- "$line" 2>/dev/null || log "WARNING: journald mirror failed ($1)" >&2
  log "event: $1" >&2
  return 0
}

# ---- release markers (§7 rule 1, 8): additions to an otherwise immutable release; best-effort ---------------
mark() {   # mark RELEASE MARKER [key=value ...]
  local r=$1 m=$2; shift 2
  if [ -z "$r" ] || [ ! -d "$r" ]; then log "WARNING: mark $m: no release directory '$r'" >&2; return 0; fi
  { printf 'marked_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if [ "$m" = DEPLOY_FAILED ]; then printf 'failed_epoch=%s\n' "$(date +%s)"; fi
    for kv in "$@"; do printf '%s\n' "$kv"; done; } >> "$r/$m" 2>/dev/null || log "WARNING: could not write $r/$m" >&2
  return 0
}
stamp_if_marked() {   # stamp_if_marked RELEASE KEY: KEY=<ts> on its DEPLOY_FAILED marker, if it has one
  [ -n "$1" ] && [ -f "$1/DEPLOY_FAILED" ] || return 0
  printf '%s=%s\n' "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$1/DEPLOY_FAILED" 2>/dev/null || log "WARNING: could not stamp $1" >&2
  return 0
}

# ---- releases (§7 rule 3) ----------------------------------------------------------------------------------
canon() { local c; c=$(readlink -f -- "$1" 2>/dev/null) || return 1; [ -n "$c" ] || return 1; printf '%s' "$c"; }
# Raw link text is a release path: absolute, a direct child of $WORKFOLIO_ROOT/releases, an existing real directory.
is_release_path() {
  local n
  case "$1" in "$RELEASES_DIR"/*) ;; *) return 1 ;; esac
  n=${1#"$RELEASES_DIR"/}
  case "$n" in ''|*/*|.|..) return 1 ;; esac
  [ -d "$1" ] && [ ! -L "$1" ]
}
artifacts_present() {
  [ -f "$1/apps/api/dist/main.js" ] && [ -f "$1/apps/api/dist/cli/migrate.js" ] && \
    [ -f "$1/apps/dashboard/.next/BUILD_ID" ] && [ -f "$1/RELEASE_SHA" ]
}
release_sha() { local s; s=$(cat "$1/RELEASE_SHA" 2>/dev/null) || return 1; [[ "$s" =~ ^[0-9a-f]{40}$ ]] || return 1; printf '%s' "$s"; }
# valid_release CANONICAL_PATH: a usable rollback / recovery target (the DB gate is separate: db_compatible).
valid_release() {
  [ -n "${1:-}" ] && is_release_path "$1" || return 1
  release_sha "$1" >/dev/null || return 1
  artifacts_present "$1" || return 1
  [ ! -e "$1/BUILD_FAILED" ] && [ ! -e "$1/ACTIVATION_FAILED" ] || return 1
  if [ -e "$1/DEPLOY_FAILED" ]; then grep -q '^verified_healthy=' "$1/DEPLOY_FAILED" || return 1; fi
}

# ---- link primitives (§13b) --------------------------------------------------------------------------------
link_get() {   # raw target, "" if absent, a sentinel if not a symlink
  if [ -L "$1" ]; then readlink -- "$1"
  elif [ -e "$1" ]; then printf '%s' '<not-a-symlink>'
  fi
}
link_is() {    # $1 link, $2 expected raw target ("" = must be absent)
  local actual; actual=$(link_get "$1" || true)
  [ "$actual" = "$2" ] || return 1
  [ -z "$2" ] || [ -d "$2" ]
}
links_consistent() {   # [--allow-missing-current]; well-formed pair and no open switch journal (4.2)
  local c p; c=$(link_get "$CURRENT_LINK" || true); p=$(link_get "$PREVIOUS_LINK" || true)
  [ "$(state_get switch_active)" != 1 ] || return 1
  if [ -z "$c" ]; then [ "${1:-}" = --allow-missing-current ] || return 1
  else is_release_path "$c" || return 1; fi
  [ -z "$p" ] || is_release_path "$p"
}
atomic_link() {   # $1 target ("" = planned removal), $2 link. Returns the REAL status (never masked).
  local tmp="$2.tmp.$$" rc=0
  if [ -z "$1" ]; then
    rm -f -- "$2" || rc=$?
    return "$rc"
  fi
  ln -sfn -- "$1" "$tmp" || { rc=$?; rm -f -- "$tmp"; return "$rc"; }
  mv -Tf -- "$tmp" "$2" || { rc=$?; rm -f -- "$tmp"; return "$rc"; }
  return 0
}
# set_link_verified LINK NEW ORIG -> 0 verified NEW; 1 failed AND verified still ORIG; 2 unknown
set_link_verified() {
  local link=$1 new=$2 orig=$3 rc=0
  atomic_link "$new" "$link" || rc=$?
  if link_is "$link" "$new"; then
    [ "$rc" = 0 ] || event link_rc_mismatch link="$link" rc="$rc"
    return 0
  fi
  if [ "$rc" != 0 ] && link_is "$link" "$orig"; then return 1; fi
  return 2
}
restore_link() { local r=0; set_link_verified "$1" "$2" "$(link_get "$1" || true)" || r=$?; [ "$r" = 0 ]; }
# switch_pair NEW_CUR NEW_PREV KIND -> 0 pair verified new; 1 verified original (nothing changed); 2 unsafe.
# Order: current.previous first, then current; each verified by exact readlink. Writes ONLY journal keys.
switch_pair() {
  local new_cur=$1 new_prev=$2 kind=$3 orig_cur orig_prev r
  orig_cur=$(link_get "$CURRENT_LINK" || true); orig_prev=$(link_get "$PREVIOUS_LINK" || true)
  if ! state_save switch_active=1 switch_kind="$kind" switch_step=0 \
         orig_cur="$orig_cur" orig_prev="$orig_prev" new_cur="$new_cur" new_prev="$new_prev"; then
    event switch_failed kind="$kind" step=journal changed=false; return 1
  fi
  r=0; set_link_verified "$PREVIOUS_LINK" "$new_prev" "$orig_prev" || r=$?
  case "$r" in
    0) state_save switch_step=1 || event journal_write_failed step=1 ;;
    1) state_save switch_active=0 || event journal_write_failed step=close
       event switch_failed kind="$kind" step=previous changed=false; return 1 ;;
    *) if restore_link "$PREVIOUS_LINK" "$orig_prev"; then
         state_save switch_active=0 || event journal_write_failed step=close
         event switch_failed kind="$kind" step=previous changed=false restored=true; return 1
       fi
       event switch_failed kind="$kind" step=previous restore_failed=true; return 2 ;;
  esac
  r=0; set_link_verified "$CURRENT_LINK" "$new_cur" "$orig_cur" || r=$?
  case "$r" in
    0) state_save switch_step=2 switch_active=0 || event journal_write_failed step=close; return 0 ;;
    1) if restore_link "$PREVIOUS_LINK" "$orig_prev"; then
         state_save switch_active=0 || event journal_write_failed step=close
         event switch_failed kind="$kind" step=current changed=false restored=true; return 1
       fi
       event switch_failed kind="$kind" step=current previous_restore_failed=true; return 2 ;;
    *) event switch_failed kind="$kind" step=current state=unknown; return 2 ;;
  esac
}
# Run a command with HUP/INT/TERM deferred: the handler only records the signal (§13a rule 5).
with_signals_deferred() {
  local r=0
  SIG_PENDING=0; trap 'SIG_PENDING=1' HUP INT TERM
  "$@" || r=$?
  return "$r"
}

# ---- lock (§8): kernel-released flock on fd 9, no PID file --------------------------------------------------
acquire_lock() { exec 9>>"$DEPLOY_LOCK_FILE" || return 1; flock -n 9; }

# ---- health, polling, compatibility, permissions ------------------------------------------------------------
# The check's own output is captured, then printed with a write that cannot fail: a dead console never turns a
# healthy check into a failure (review C1). 2 = healthy with warnings.
health_ok() {
  local out; HEALTH_RC=0
  out=$("$HEALTHCHECK" "$@" 2>&1) || HEALTH_RC=$?
  env printf '%s\n' "$out" 2>/dev/null || :   # external printf: see deploy.sh log()
  [ "$HEALTH_RC" = 0 ] || [ "$HEALTH_RC" = 2 ]
}
# wait_until SECONDS cmd...: run cmd until it succeeds or the deadline passes. PROVISIONAL semantics (SC-3 OPEN):
# a check that STARTS before or at the deadline runs to completion and its result counts; no check starts after
# the deadline; the wait between checks is DEPLOY_POLL_INTERVAL (OD-8/Q4 OPEN), cut to the time left.
wait_until() {
  local end=$((SECONDS + $1)) left; shift
  while :; do
    if "$@"; then return 0; fi
    left=$((end - SECONDS))
    [ "$left" -gt 0 ] || return 1
    [ "$left" -le "$DEPLOY_POLL_INTERVAL" ] || left=$DEPLOY_POLL_INTERVAL
    sleep "$left" & wait $! || :   # interruptible by a trapped signal; a probe wait, not a mutation
  done
}
# migrate.js of release $1 against the live env file; prints its output; returns its exit code. Never dies.
run_migrate() { (umask 077; cd "$1/apps/api" && "$NODE" --env-file="$WORKFOLIO_API_ENV" dist/cli/migrate.js "${@:2}"); }
# DB compatibility gate (§4 step 2, §5): the release's own dry-run (SELECT-only) must exit 0 and list no PENDING.
db_compatible() {
  local out rc=0
  [ -f "$1/apps/api/dist/cli/migrate.js" ] && [ -r "$WORKFOLIO_API_ENV" ] || return 1
  out=$(run_migrate "$1" --dry-run 2>&1) || rc=$?
  { env printf '%s\n' "$out" | sed 's/^/  compat dry-run: /'; } >&2 2>/dev/null || :   # shown on stderr; never fails
  [ "$rc" = 0 ] || return 1
  ! grep -q '^PENDING' <<<"$out"
}
# §6a rule 5: restart AND reset-failed allowed for both units (sudo -n -l), unless root or SYSTEMCTL=: (tests).
sudo_perms_ok() {
  local l u v
  [ "$SYSTEMCTL" != ":" ] || return 0
  [ "$(id -u)" != 0 ] || return 0
  l=$(sudo -n -l 2>/dev/null) || return 1
  for u in "$API_SERVICE" "$DASHBOARD_SERVICE"; do
    for v in restart reset-failed; do
      grep -qE "systemctl $v $u(,|[[:space:]]|\$)" <<<"$l" || return 1
    done
  done
}

# ---- run lifecycle shared by every controller mode (§8, §13c) --------------------------------------------
# A SIGKILL leaves run_active=1 (the EXIT trap cannot run): that is exactly what the next run detects.
begin_run() {
  command -v flock >/dev/null 2>&1 || die "flock is required (util-linux)"
  if ! acquire_lock; then event lock_busy; exit 40; fi
  convert_interrupted_to_incident
  START_STATE=$(state_get state); INCIDENT_ID=""
  if [ "$START_STATE" = CRITICAL ]; then INCIDENT_ID=$(state_get incident_id); fi
  state_save run_active=1 || event journal_write_failed step=run_active
  trap 'run_exit' EXIT
}
run_exit() {
  local st=$?
  state_save run_active=0 || log "WARNING: could not clear run_active" >&2
  case "$st" in 0|10|20|30|40|41|42|43|44) ;; *) log "ERROR: deploy.sh ended unexpectedly (exit $st, phase ${PHASE:-?}); the state file is left as it is and the next run treats an unfinished run as INTERRUPTED" >&2 ;; esac
}
# Derived ONLY from persisted keys and the actual links; never auto-repairs (D2, 4.2).
convert_interrupted_to_incident() {
  local st; st=$(state_get state)
  [ "$(state_get run_active)" = 1 ] || [ "$st" = DEPLOYING ] || [ "$(state_get switch_active)" = 1 ] || return 0
  if [ "$st" != CRITICAL ]; then
    INCIDENT_ID=$(new_id)
    state_save state=CRITICAL sub_state=INTERRUPTED incident_id="$INCIDENT_ID" incident_release="$(state_get candidate)" \
      || event journal_write_failed step=interrupted
  else
    INCIDENT_ID=$(state_get incident_id)   # a recovery run died: same incident (D10)
  fi
  if [ "$(state_get switch_active)" = 1 ] || { [ "$(state_get phase)" = SWITCHING ] && [ -n "$(state_get new_cur)" ]; }; then
    if [ "$(state_get incident_switch)" != 1 ]; then   # captured ONCE: a crashed --restore-links cannot overwrite it
      state_save incident_switch=1 incident_orig_cur="$(state_get orig_cur)" \
                 incident_orig_prev="$(state_get orig_prev)" incident_new_cur="$(state_get new_cur)" || event journal_write_failed step=snapshot
    fi
  fi
  state_save run_active=0 switch_active=0 || event journal_write_failed step=interrupted_close
  event critical sub=INTERRUPTED phase="$(state_get phase)" switch_step="$(state_get switch_step)" \
        journal_pair="$(state_get orig_cur)|$(state_get orig_prev)" actual_pair="$(link_get "$CURRENT_LINK" || true)|$(link_get "$PREVIOUS_LINK" || true)"
  dalert FAIL INTERRUPTED
}
# Pre-activation failure: prod links and services untouched; NEVER clears an open incident (4.2, A2).
fail_pre() {
  event stage_failed stage="$1" final_status=FAILED_PRE_ACTIVATION "${@:2}"
  if [ "$START_STATE" = CRITICAL ]; then
    event recovery_failed reason=pre_activation stage="$1"; dalert FAIL RECOVERY_FAILED; phase RECOVERY_PRE_FAILED
  else
    state_save state=IDLE || event journal_write_failed step=fail_pre; phase IDLE
  fi
  log "FAILED before activation ($1): production was not changed" >&2
  exit 10
}
# Never stops services; opens an incident, or keeps the open one (D10: same id). Exit 30.
critical() {
  trap - HUP INT TERM
  if [ "$(state_get state)" = CRITICAL ] && [ -n "${INCIDENT_ID:-}" ]; then
    state_save state=CRITICAL sub_state="$1" incident_id="$INCIDENT_ID" || event journal_write_failed step=critical
  else   # a new incident: record the release it is about, once (D7 protection; cleared only by critical_cleared)
    INCIDENT_ID=$(new_id)
    state_save state=CRITICAL sub_state="$1" incident_id="$INCIDENT_ID" incident_release="${CAND:-$(link_get "$CURRENT_LINK" || true)}" \
      || event journal_write_failed step=critical
  fi
  event critical sub="$1" final_status=CRITICAL db_action=none journal_pair="$(state_get orig_cur)|$(state_get orig_prev)" \
        actual_pair="$(link_get "$CURRENT_LINK" || true)|$(link_get "$PREVIOUS_LINK" || true)"
  dalert FAIL "$1"
  log "CRITICAL $1 (incident $INCIDENT_ID): services were NOT stopped and the database was NOT touched; see deploy/README.md (CRITICAL runbook)" >&2
  exit 30
}
require_incident() {
  if is_critical && [ "$RECOVER_ID" = "$INCIDENT_ID" ]; then return 0; fi
  event refused reason=no_matching_incident given="$RECOVER_ID"; exit 44
}
