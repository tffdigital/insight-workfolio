#!/usr/bin/env bash
# Deploy controller (P2-11.08; architecture: P2-11.06 revision 4.2, §3–§13). Run as the workfolio user on the VPS
# (it owns /opt/workfolio; the sudoers rule from install-vps.sh lets it reset-failed/restart the two units).
#
#   deploy.sh [<ref>] [--migrate]                 build <ref> (default origin/main), gate, activate, verify; on a
#                                                 post-activation failure: exactly ONE automatic application rollback
#   deploy.sh <ref> --force "<reason>"            prod is unhealthy at preflight: deploy anyway (D5); no automatic
#                                                 rollback if it then fails (D9)
#   deploy.sh <ref> --first-deploy "<reason>"     no valid rollback target exists (D6); no automatic rollback
#   deploy.sh --migrate-only                      back up and migrate with the CURRENT release's build (after a restore)
#   deploy.sh --rollback                          one validated step back to current.previous (no open incident)
#   deploy.sh --close-investigation <release> "<reason>"   mark a DEPLOY_FAILED release's investigation closed (D7)
# Recovery from a CRITICAL incident (D4/D9/D10; each needs the OPEN incident id, else exit 44):
#   deploy.sh <ref> --recover <id> "<reason>" [--migrate]   fix-forward; never rolls back automatically
#   deploy.sh --rollback --recover <id> --target <release> "<reason>" [--accept-unhealthy-target "<reason>"]
#   deploy.sh --restore-links --recover <id> "<reason>"     exact pre-switch pair after an interrupted switch
#   deploy.sh --verify-recovery --recover <id> "<reason>"   verify only; clears CRITICAL when healthy
#
# Exit codes: 0 succeeded/recovered · 10 failed before activation (prod untouched) · 20 rolled back · 30 CRITICAL ·
# 40 lock busy · 41 blocked by CRITICAL/INTERRUPTED · 42 no valid rollback target · 43 prod unhealthy ·
# 44 recovery command without the matching open incident · 1 usage error (nothing done).
# The database is never restored and no service is ever stopped by this script (D2, D8).
#
# Layout: $WORKFOLIO_ROOT/repo (clone), releases/<ts>-<sha>/ (git archive + build), current -> release,
# current.previous -> the one before, deploy.state (key=value), deploy-events.jsonl (audit, also in journald),
# deploy.lock (flock), deploys.log (one line per activation, kept for compatibility).
# Timing (PROVISIONAL, not an approved contract: R4.2 Q4, OD-8, SC-3 OPEN): API_DEADLINE 60 s, DASH_DEADLINE 90 s,
# SOAK_SECONDS 30 s (R4.2 §3), DEPLOY_POLL_INTERVAL 5 s (implementation default, OD-8 OPEN).
scripts="$(dirname "$(readlink -f "$0")")"
. "$scripts/lib.sh"
: "${ALERT_ENV_FILE:=$WORKFOLIO_ENV_DIR/monitor.env}"
. "$scripts/alert.sh"
# Review C1 (R4.2 §13a rule 6): in the controller, writing a log line can never fail or kill the run. After an SSH
# drop the terminal returns EIO; with SIGPIPE ignored a dead pipe returns EPIPE instead of killing the shell.
# Console lines go through the EXTERNAL printf: a failed write by the builtin leaves bash's own stdout in an error
# state (bash 3.2), and later builtin output inside $(...) then comes back empty.
log() { local ts; ts=$(date -u +%Y-%m-%dT%H:%M:%SZ); env printf '[%s] %s\n' "$ts" "$*" 2>/dev/null || :; }
warn() { log "WARNING: $*" >&2; }
show() { env printf '%s\n' "$1" 2>/dev/null || :; }   # child output, printed only after it was captured
trap '' PIPE

: "${WORKFOLIO_REPO_URL:=}"
: "${KEEP_RELEASES:=3}"
: "${API_DEADLINE:=60}"
: "${DASH_DEADLINE:=90}"
: "${SOAK_SECONDS:=30}"
: "${DEPLOY_POLL_INTERVAL:=5}"
: "${DISK_FAIL_PERCENT:=95}"
: "${FAILED_RETENTION_DAYS:=7}"
repo="$WORKFOLIO_ROOT/repo"
dashboard_env="$WORKFOLIO_ENV_DIR/dashboard.env"
host=$(hostname -s 2>/dev/null || hostname)

# ---- arguments ------------------------------------------------------------------------------------------
MODE=deploy; REF=""; MIGRATE=0; FORCE_REASON=""; FIRST_DEPLOY_REASON=""; RECOVER_ID=""; RECOVER_REASON=""
TARGET_ARG=""; ACCEPT_UNHEALTHY_REASON=""; CLOSE_REL=""; CLOSE_REASON=""
# Justification text (§9): control characters stripped, at most 500 characters, must not be empty.
reason() {
  case "$2" in --*) die "$1 needs a \"<reason>\" (got the option $2)" ;; esac
  local r; r=$(printf '%s' "$2" | LC_ALL=C tr -d '\000-\037\177' | cut -c1-500)
  [ -n "${r// /}" ] || die "$1 needs a non-empty \"<reason>\""
  printf '%s' "$r"
}
set_mode() { [ "$MODE" = deploy ] || die "$1 cannot be combined with --$MODE"; MODE=${1#--}; }
while [ $# -gt 0 ]; do
  case "$1" in
    --migrate) MIGRATE=1 ;;
    --migrate-only|--rollback|--restore-links|--verify-recovery) set_mode "$1" ;;
    --close-investigation)
      set_mode "$1"; [ $# -ge 3 ] || die "usage: --close-investigation <release> \"<reason>\""
      CLOSE_REL=$2; CLOSE_REASON=$(reason "$1" "$3"); shift 2 ;;
    --force) [ $# -ge 2 ] || die "--force needs a \"<reason>\""; FORCE_REASON=$(reason "$1" "$2"); shift ;;
    --first-deploy) [ $# -ge 2 ] || die "--first-deploy needs a \"<reason>\""; FIRST_DEPLOY_REASON=$(reason "$1" "$2"); shift ;;
    --recover)   # its "<reason>" is the next argument that is not an option (R4.2 §8 forms)
      [ $# -ge 2 ] || die "usage: --recover <incident-id> \"<reason>\""
      [[ "$2" =~ ^[0-9A-Za-z][0-9A-Za-z-]{0,63}$ ]] || die "--recover: not an incident id: $2"
      RECOVER_ID=$2; shift ;;
    --target) [ $# -ge 2 ] && [ "${2#-}" = "$2" ] || die "--target needs a release"; TARGET_ARG=$2; shift ;;
    --accept-unhealthy-target)
      [ $# -ge 2 ] || die "--accept-unhealthy-target needs a \"<reason>\""; ACCEPT_UNHEALTHY_REASON=$(reason "$1" "$2"); shift ;;
    -*) die "unknown option $1" ;;
    *) if [ -n "$RECOVER_ID" ] && [ -z "$RECOVER_REASON" ]; then RECOVER_REASON=$(reason --recover "$1")
       else [ -z "$REF" ] || die "more than one ref: $REF $1"; REF=$1; fi ;;
  esac
  shift
done
[ -z "$RECOVER_ID" ] || [ -n "$RECOVER_REASON" ] || die "--recover <incident-id> needs a \"<reason>\""
[ -z "$RECOVER_ID" ] || [ -z "$FORCE_REASON$FIRST_DEPLOY_REASON" ] || die "--recover cannot be combined with --force or --first-deploy"
[ "$MODE" = deploy ] || [ -z "$REF$FORCE_REASON$FIRST_DEPLOY_REASON" ] || die "a ref, --force and --first-deploy apply to a deploy only"
[ "$MIGRATE" = 0 ] || [ "$MODE" = deploy ] || die "--migrate applies to a deploy only"
case "$MODE" in restore-links|verify-recovery) [ -n "$RECOVER_ID" ] || die "--$MODE needs --recover <incident-id> \"<reason>\"" ;; esac
case "$MODE" in migrate-only|close-investigation) [ -z "$RECOVER_ID" ] || die "--$MODE cannot be combined with --recover" ;; esac
if [ -n "$TARGET_ARG$ACCEPT_UNHEALTHY_REASON" ] && { [ "$MODE" != rollback ] || [ -z "$RECOVER_ID" ]; }; then
  die "--target and --accept-unhealthy-target apply to --rollback --recover only"
fi
for v in API_DEADLINE DASH_DEADLINE SOAK_SECONDS DEPLOY_POLL_INTERVAL KEEP_RELEASES FAILED_RETENTION_DAYS DISK_FAIL_PERCENT; do
  eval "val=\$$v"; [[ "$val" =~ ^[0-9]+$ ]] || die "$v must be a whole number"
done
[ "$DEPLOY_POLL_INTERVAL" -ge 1 ] || die "DEPLOY_POLL_INTERVAL must be at least 1"
[ "$MODE" != deploy ] || : "${REF:=origin/main}"
[ "$(id -u)" != 0 ] || die "run as $WORKFOLIO_USER, not root"

# ---- helpers --------------------------------------------------------------------------------------------
enter_switching() {   # phase SWITCHING + an empty switch journal in ONE atomic write (review S1)
  PHASE=SWITCHING
  state_save phase=SWITCHING switch_kind= switch_step= orig_cur= orig_prev= new_cur= new_prev= || warn "state: could not record phase SWITCHING"
  return 0
}
# Alerts carry the sub-state and a runbook pointer, never log content (§9, §10).
dalert() {
  local level=$1 sub=$2 sev=WARNING
  case "$level" in FAIL) sev=CRITICAL ;; RECOVERY) sev=RECOVERED ;; esac
  alert "$level" "[$sev] Insight Workfolio deploy on $host: $sub" \
"Severity: $sev"$'\n'"Time: $(date -u '+%Y-%m-%d %H:%M UTC')"$'\n'"Server: $host"$'\n'"Event: $sub"$'\n'"Deploy: ${DEPLOY_ID:-none}"$'\n'"Incident: ${INCIDENT_ID:-none}"$'\n'"Candidate: ${CAND_SHA:-n/a}"$'\n'"Next step: deploy/README.md CRITICAL runbook ($sub); tail -n 20 $DEPLOY_EVENTS_FILE"
}
record_legacy_log() {   # deploys.log, one line per activation (compatibility, §9)
  printf '%s %s %s ref=%s migrate=%s by=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "$(id -un)" \
    >> "$WORKFOLIO_ROOT/deploys.log" 2>/dev/null || log "WARNING: could not write deploys.log" >&2
  return 0
}
kind_flags() { [ "$1" != api ] || printf '%s' --no-dashboard; }        # SC-2 OPEN: recorded direction (API step without the dashboard)
deadline_for() { if [ "$1" = api ]; then echo "$API_DEADLINE"; else echo "$DASH_DEADLINE"; fi; }   # Q4 OPEN: provisional
# One reset-failed + one restart, then poll the FULL check until healthy or the deadline (§6a, §13c, SC-1).
restart_verify() {
  local flags; flags=$(kind_flags "$2")
  if ! svc reset-failed "$1"; then LAST_RESTART_ERR=RESTART_REFUSED; return 1; fi
  if ! svc restart "$1"; then LAST_RESTART_ERR=RESTART_REFUSED; return 1; fi
  LAST_RESTART_ERR=TARGET_START_FAILED
  # shellcheck disable=SC2086
  wait_until "$(deadline_for "$2")" health_ok --deploy ${3:+--expect-commit "$3"} $flags
}
# After a rollback's API step passed: refused dashboard reset-failed/restart -> RESTART_REFUSED (§6a r6), else API_ONLY.
dash_failure() { if [ "$LAST_RESTART_ERR" = RESTART_REFUSED ]; then echo RESTART_REFUSED; else echo API_ONLY; fi; }
in_open_incident() {   # is canonical release $1 named by the open CRITICAL incident?
  local k v
  is_critical || return 1
  for k in incident_release candidate rollback_target pre_cur pre_prev preflight_unhealthy incident_orig_cur incident_orig_prev incident_new_cur; do
    v=$(state_get "$k"); [ -n "$v" ] || continue
    [ "$(canon "$v" || echo "$v")" != "$1" ] || return 0
  done
  return 1
}
investigation_open() { [ "$(sed -n 's/^investigation=//p' "$1/DEPLOY_FAILED" 2>/dev/null | tail -1)" != closed ]; }
# D7 retention: keep the newest KEEP_RELEASES; never remove current, current.previous, a release named by an open
# incident, or a DEPLOY_FAILED release younger than FAILED_RETENTION_DAYS or still under investigation. Best-effort.
prune_protected() {
  local keep_cur keep_prev old c n=0 now ep
  keep_cur=$(canon "$CURRENT_LINK" || true); keep_prev=$(canon "$PREVIOUS_LINK" || true); now=$(date +%s)
  for old in $(ls -1dt "$RELEASES_DIR"/*/ 2>/dev/null || true); do
    n=$((n + 1)); old=${old%/}
    [ "$n" -gt "$KEEP_RELEASES" ] || continue
    c=$(canon "$old" || echo "$old")
    if [ "$c" = "$keep_cur" ] || [ "$c" = "$keep_prev" ] || in_open_incident "$c"; then continue; fi
    if [ -f "$old/DEPLOY_FAILED" ]; then
      investigation_open "$old" && { log "keeping $old (DEPLOY_FAILED, investigation open)"; continue; }
      ep=$(sed -n 's/^failed_epoch=//p' "$old/DEPLOY_FAILED" | head -1)
      if ! [[ "$ep" =~ ^[0-9]+$ ]] || [ $((now - ep)) -lt $((FAILED_RETENTION_DAYS * 86400)) ]; then
        log "keeping $old (DEPLOY_FAILED, younger than $FAILED_RETENTION_DAYS days)"; continue
      fi
    fi
    log "pruning $old"; rm -rf -- "$old" || log "WARNING: prune of $old failed" >&2
  done
  return 0
}

# ---- preflight / build / gate (pre-activation: every failure is fail_pre, exit 10) -----------------------
preflight_tools_env_disk() {
  local t used
  for t in git "$NODE" pnpm curl; do command -v "$t" >/dev/null 2>&1 || { log "preflight: $t is not installed" >&2; return 1; }; done
  [ -r "$dashboard_env" ] || { log "preflight: cannot read $dashboard_env" >&2; return 1; }
  [ -r "$WORKFOLIO_API_ENV" ] || { log "preflight: cannot read $WORKFOLIO_API_ENV" >&2; return 1; }
  # Link targets are compared as raw text: the root must be a real (symlink-free) path.
  [ "$(canon "$WORKFOLIO_ROOT" || true)" = "$WORKFOLIO_ROOT" ] || { log "preflight: $WORKFOLIO_ROOT is not a canonical path" >&2; return 1; }
  mkdir -p "$RELEASES_DIR" || return 1
  used=$(disk_used_percent "$WORKFOLIO_ROOT") || return 1
  [[ "$used" =~ ^[0-9]+$ ]] && [ "$used" -lt "$DISK_FAIL_PERCENT" ] || { log "preflight: disk ${used:-?}% used (fail threshold $DISK_FAIL_PERCENT%)" >&2; return 1; }
}
build_release() {
  if [ ! -d "$repo/.git" ]; then
    [ -n "$WORKFOLIO_REPO_URL" ] || { log "first deploy: set WORKFOLIO_REPO_URL" >&2; return 1; }
    git clone --quiet "$WORKFOLIO_REPO_URL" "$repo" || return 1
  fi
  git -C "$repo" fetch --quiet --prune origin || return 1
  CAND_SHA=$(git -C "$repo" rev-parse --verify --quiet "$REF^{commit}") || { log "unknown ref $REF" >&2; CAND_SHA=""; return 1; }
  CAND="$RELEASES_DIR/$(date -u +%Y%m%dT%H%M%SZ)-${CAND_SHA:0:12}"
  [ ! -e "$CAND" ] || { log "release $CAND already exists" >&2; CAND=""; return 1; }
  mkdir -p "$CAND" || return 1
  state_save candidate="$CAND" || event journal_write_failed step=candidate
  log "release $CAND from $REF ($CAND_SHA)"
  git -C "$repo" archive "$CAND_SHA" | tar -x -C "$CAND" || return 1
  printf '%s\n' "$CAND_SHA" > "$CAND/RELEASE_SHA" || return 1
  # Read by workfolio-api.service (EnvironmentFile=-/opt/workfolio/current/release.env): /api/v1/health shows the commit.
  printf 'WORKFOLIO_BUILD_COMMIT=%s\n' "$CAND_SHA" > "$CAND/release.env" || return 1
  # NEXT_PUBLIC_API_URL is the only build-time value; read just that key (no sourcing of the whole file).
  NEXT_PUBLIC_API_URL=$(sed -n 's/^NEXT_PUBLIC_API_URL=//p' "$dashboard_env" | tail -1)
  [ -n "$NEXT_PUBLIC_API_URL" ] || { log "NEXT_PUBLIC_API_URL missing in $dashboard_env" >&2; return 1; }
  ( cd "$CAND" && export NODE_ENV=production NEXT_PUBLIC_API_URL && log "installing dependencies (frozen lockfile)" &&
    pnpm install --frozen-lockfile --prod=false --reporter=append-only && log "building packages and API" &&
    pnpm build:packages && pnpm --filter @workfolio/api build && log "building dashboard" &&
    pnpm --filter @workfolio/dashboard build )
}
# Never returns non-zero: every outcome ends inside it (fail_pre, critical MIGRATION_FAILED) or continues (§13c).
migration_gate() {
  local out rc=0 ids backup=""
  out=$(run_migrate "$CAND" --dry-run 2>&1) || rc=$?
  show "$out"
  [ "$rc" = 0 ] || fail_pre migration_gate reason=candidate_dry_run_failed dry_run_rc="$rc"
  grep -q '^PENDING' <<<"$out" || return 0
  [ "$MIGRATE" = 1 ] || fail_pre migration_gate reason=pending_without_migrate
  ids=$(awk '/^PENDING/ {printf "%s%s", sep, $2; sep=","}' <<<"$out")
  if [ -f "$WORKFOLIO_DB" ]; then
    log "backup before migrating"
    out=$("$scripts/backup-db.sh" 2>&1) || { show "$out"; fail_pre backup; }; show "$out"
    backup=$(ls -1t "$WORKFOLIO_BACKUP_DIR"/workfolio-*.db.gz* 2>/dev/null | head -1 || true)
  else
    log "no database yet at $WORKFOLIO_DB (first deploy): nothing to back up"
  fi
  state_save migrated=1 applied_ids="$ids" backup="$backup" || event journal_write_failed step=migrate
  MIGRATED=1
  log "applying migrations: $ids"
  rc=0; out=$(run_migrate "$CAND" 2>&1) || rc=$?
  show "$out"
  if [ "$rc" != 0 ]; then   # G9: the old release keeps serving but must NOT be restarted
    event stage_failed stage=migrate applied="$ids" backup="$backup" migrate_rc="$rc"
    critical MIGRATION_FAILED
  fi
  event migration_applied applied="$ids" backup="$backup"
}

# ---- post-activation failure: the single rollback path (§4; D1, D6, D9, D10) -----------------------------
on_failure() {
  trap - HUP INT TERM                             # no re-entry through a second signal
  if [ "${ROLLING_BACK:-0}" = 1 ]; then critical ROLLBACK_REENTRY; fi; ROLLING_BACK=1
  event stage_failed stage="$1" health_rc="${HEALTH_RC:-}"
  if [ "${PHASE:-}" != ACTIVATED ] || ! link_is "$CURRENT_LINK" "$CAND"; then critical SYMLINK_FAILED; fi
  mark "$CAND" DEPLOY_FAILED investigation=open incident="${INCIDENT_ID:-$DEPLOY_ID}" deploy_id="$DEPLOY_ID" stage="$1"
  # Guards BEFORE any rollback step: none of these paths can reach a switch.
  if [ -n "$RECOVER_ID" ]; then event recovery_failed reason="$1" recovery_action=fix_forward; critical RECOVERY_FAILED; fi
  if [ -n "$FORCE_REASON" ]; then critical FORCED_NO_VALID_TARGET; fi
  if [ "${NO_AUTO_ROLLBACK:-0}" = 1 ] || [ -z "$TARGET" ]; then critical NO_ROLLBACK_TARGET; fi
  phase ROLLING_BACK; event rollback_started stage="$1"
  if ! { valid_release "$TARGET" && [ "$TARGET" != "$CAND" ]; }; then critical TARGET_INVALID; fi
  if ! db_compatible "$TARGET"; then critical DB_INCOMPATIBLE; fi   # dry-run: SELECT-only, the DB is never written
  TARGET_SHA=$(release_sha "$TARGET") || critical TARGET_INVALID
  r=0; with_signals_deferred switch_pair "$PRE_CUR" "$PRE_PREV" rollback || r=$?   # signals stay deferred to the end
  case "$r" in
    0) : ;;
    1) critical ROLLBACK_SWITCH_FAILED ;;
    *) critical SYMLINK_FAILED ;;
  esac
  if ! restart_verify "$API_SERVICE" api "$TARGET_SHA"; then critical "$LAST_RESTART_ERR"; fi
  if ! restart_verify "$DASHBOARD_SERVICE" dash; then critical "$(dash_failure)"; fi
  [ "$SIG_PENDING" = 0 ] || event signal_deferred during=rollback
  event rollback_succeeded final_status=ROLLED_BACK rollback=succeeded recovery_action=auto_application_rollback db_action=none stage="$1"
  dalert WARN ROLLED_BACK
  state_save state=IDLE || event journal_write_failed step=rolled_back; phase IDLE
  log "ROLLED BACK to $TARGET ($TARGET_SHA); the failed release $CAND is kept and marked DEPLOY_FAILED" >&2
  exit 20
}

# ---- CRITICAL clearing: the ONLY place state goes back to IDLE from CRITICAL (D4) -------------------------
verify_and_clear() {
  local cur sha
  cur=$(canon "$CURRENT_LINK" || true)
  if ! links_consistent || ! sha=$(release_sha "$cur"); then
    event recovery_failed reason=links_inconsistent; dalert FAIL RECOVERY_FAILED; exit 30
  fi
  if health_ok --deploy --expect-commit "$sha"; then
    stamp_if_marked "$cur" verified_healthy
    if ! state_save state=IDLE sub_state= incident_switch=0 incident_orig_cur= incident_orig_prev= incident_new_cur= incident_release=; then
      event recovery_failed reason=state_write_failed; dalert FAIL RECOVERY_FAILED; exit 30
    fi
    event recovery_succeeded final_status=RECOVERED release="${cur##*/}" health_rc="$HEALTH_RC"
    event critical_cleared final_status=RECOVERED
    dalert RECOVERY critical_cleared; phase IDLE
    log "RECOVERED: incident $INCIDENT_ID cleared; current = $cur ($sha)"
    exit 0
  fi
  event recovery_failed reason=verification health_rc="$HEALTH_RC"; dalert FAIL RECOVERY_FAILED; exit 30
}

# ---- modes ----------------------------------------------------------------------------------------------
deploy_main() {   # deploy.sh <ref> [--migrate] [--force|--first-deploy|--recover <id>] "<reason>"
  begin_run
  if [ -n "$RECOVER_ID" ]; then require_incident
  elif is_critical; then event blocked_by_critical; exit 41; fi
  DEPLOY_ID=$(new_id); NO_AUTO_ROLLBACK=0; MIGRATED=0; CAND=""; CAND_SHA=""; TARGET=""
  event deploy_started migrate="$MIGRATE"
  if [ "$START_STATE" != CRITICAL ]; then
    state_save state=DEPLOYING deploy_id="$DEPLOY_ID" candidate= rollback_target= pre_cur= pre_prev= preflight_unhealthy= \
      migrated=0 applied_ids= backup= forced= first_deploy= || fail_pre state
  else
    state_save deploy_id="$DEPLOY_ID" candidate= migrated=0 applied_ids= backup= || event journal_write_failed step=recover_start
  fi
  phase PREFLIGHT
  if ! { preflight_tools_env_disk && sudo_perms_ok; }; then fail_pre preflight; fi
  if ! links_consistent --allow-missing-current; then fail_pre links_inconsistent; fi
  PRE_CUR=$(link_get "$CURRENT_LINK" || true); PRE_PREV=$(link_get "$PREVIOUS_LINK" || true)
  TARGET=$(canon "$CURRENT_LINK" || true)
  if [ -n "$RECOVER_ID" ]; then                   # D10: a recovery never rolls back automatically
    event recovery_started recovery_action=fix_forward justification="$RECOVER_REASON"; NO_AUTO_ROLLBACK=1; TARGET=""
  else
    if [ -z "$PRE_CUR" ] || ! valid_release "$TARGET"; then
      if [ -z "$FIRST_DEPLOY_REASON" ]; then
        event refused reason=no_rollback_target; state_save state=IDLE || event journal_write_failed step=refused; phase IDLE; exit 42
      fi
      FIRST_USED=1; state_save first_deploy=1 || event journal_write_failed step=first_deploy
      event first_deploy_authorized justification="$FIRST_DEPLOY_REASON"; dalert WARN first_deploy_authorized
      TARGET=""; NO_AUTO_ROLLBACK=1
    fi
    if ! health_ok --deploy; then
      if [ -z "$FORCE_REASON" ]; then
        event refused reason=prod_unhealthy health_rc="$HEALTH_RC"; state_save state=IDLE || event journal_write_failed step=refused; phase IDLE; exit 43
      fi
      FORCE_USED=1; state_save forced=1 || event journal_write_failed step=forced
      event force_override justification="$FORCE_REASON" health_rc="$HEALTH_RC"; dalert WARN force_override
      state_save preflight_unhealthy="$(canon "$CURRENT_LINK" || true)" || event journal_write_failed step=force
      NO_AUTO_ROLLBACK=1; TARGET=""               # D9: an unhealthy target is not a validated candidate
    fi
  fi
  phase BUILD;  if ! build_release; then mark "$CAND" BUILD_FAILED deploy_id="$DEPLOY_ID"; fail_pre build; fi
  phase VERIFY; if ! artifacts_present "$CAND"; then fail_pre artifact; fi
  phase MIGRATE; migration_gate
  ACT_PREV=""; if [ -n "$PRE_CUR" ]; then ACT_PREV=$PRE_CUR; fi
  state_save pre_cur="$PRE_CUR" pre_prev="$PRE_PREV" rollback_target="$TARGET" || fail_pre state

  enter_switching                                 # NOT ACTIVATED: signals deferred, outcome from verification only
  r=0; with_signals_deferred switch_pair "$CAND" "$ACT_PREV" activate || r=$?
  case "$r" in
    0) phase ACTIVATED; event activated
       trap 'on_failure signal' HUP INT TERM
       if [ "$SIG_PENDING" = 1 ]; then on_failure signal; fi ;;
    1) trap - HUP INT TERM
       mark "$CAND" ACTIVATION_FAILED deploy_id="$DEPLOY_ID"
       fail_pre activate current_unchanged=true ;;
    *) trap - HUP INT TERM; critical SYMLINK_FAILED ;;
  esac

  # P7-P9: any failure, or a HUP/INT/TERM, takes the single rollback path (on_failure).
  if ! restart_verify "$API_SERVICE" api "$CAND_SHA"; then on_failure api; fi
  if ! restart_verify "$DASHBOARD_SERVICE" dash; then on_failure dashboard; fi
  sleep "$SOAK_SECONDS" & wait $! || :
  if ! health_ok --deploy --expect-commit "$CAND_SHA"; then on_failure soak; fi
  trap - HUP INT TERM
  event deploy_succeeded final_status=SUCCEEDED health_rc="$HEALTH_RC" migrated="$MIGRATED"
  record_legacy_log deploy "$CAND_SHA" "$REF" "$MIGRATE"
  if [ -n "$RECOVER_ID" ]; then verify_and_clear; fi   # recovery: clear only via verification (D4); exits 0 or 30
  prune_protected
  state_save state=IDLE || event journal_write_failed step=succeeded; phase IDLE
  log "deployed $CAND_SHA -> $CURRENT_LINK"
  exit 0
}

manual_rollback() {   # --rollback with NO open incident: one validated step back (§7 rule 7)
  local cur_raw prev_raw t t_sha
  begin_run
  if is_critical; then event blocked_by_critical; exit 41; fi
  DEPLOY_ID=$(new_id); state_save state=DEPLOYING deploy_id="$DEPLOY_ID" || fail_pre state; phase PREFLIGHT
  if ! { sudo_perms_ok && links_consistent; }; then fail_pre links_inconsistent; fi
  cur_raw=$(link_get "$CURRENT_LINK"); prev_raw=$(link_get "$PREVIOUS_LINK" || true); t=$(canon "$PREVIOUS_LINK" || true)
  if ! { [ -n "$prev_raw" ] && valid_release "$t" && [ "$t" != "$(canon "$CURRENT_LINK" || true)" ]; }; then
    event refused reason=no_valid_previous; state_save state=IDLE || event journal_write_failed step=refused; phase IDLE; exit 42
  fi
  if ! db_compatible "$t"; then fail_pre db_incompatible; fi   # refused BEFORE any switch
  t_sha=$(release_sha "$t") || fail_pre target_sha
  TARGET=$t; event rollback_started manual=true target_release="${t##*/}" target_sha="$t_sha"
  enter_switching
  r=0; with_signals_deferred switch_pair "$prev_raw" "$cur_raw" manual_rollback || r=$?
  case "$r" in
    0) phase ACTIVATED_ROLLBACK ;;                # no automatic re-flip on a later failure (D1)
    1) fail_pre switch current_unchanged=true ;;
    *) critical SYMLINK_FAILED ;;
  esac
  if ! restart_verify "$API_SERVICE" api "$t_sha"; then critical "$LAST_RESTART_ERR"; fi
  if ! restart_verify "$DASHBOARD_SERVICE" dash; then critical "$(dash_failure)"; fi
  [ "$SIG_PENDING" = 0 ] || event signal_deferred during=manual_rollback
  event rollback_succeeded manual=true final_status=SUCCEEDED target_release="${t##*/}"
  record_legacy_log rollback "$t_sha" "${t##*/}" 0
  state_save state=IDLE || event journal_write_failed step=manual_rollback; phase IDLE
  log "rollback complete: current -> $t"
  exit 0
}

verify_recovery() {   # changes nothing except the verified_healthy stamp on success
  begin_run; require_incident
  event recovery_started recovery_action=verify_only justification="$RECOVER_REASON"
  verify_and_clear
}

restore_links() {     # exact pre-switch pair from the INCIDENT snapshot; no restart
  local oc op nc
  begin_run; require_incident
  if [ "$(state_get incident_switch)" != 1 ]; then event recovery_target_refused reason=no_switch_journal; exit 30; fi
  oc=$(state_get incident_orig_cur); op=$(state_get incident_orig_prev); nc=$(state_get incident_new_cur)
  if [ -z "$oc" ]; then event recovery_target_refused reason=no_original_current; exit 30; fi   # §7 r2: never remove current
  if ! { link_is "$CURRENT_LINK" "$oc" || link_is "$CURRENT_LINK" "$nc"; }; then
    event recovery_target_refused reason=current_unknown; exit 30
  fi
  event recovery_started recovery_action=restore_links justification="$RECOVER_REASON" orig_cur="$oc" orig_prev="$op"
  r=0; with_signals_deferred switch_pair "$oc" "$op" restore || r=$?
  case "$r" in
    0) event links_restored; log "links restored; CRITICAL stays until --verify-recovery passes"; exit 0 ;;
    1) event recovery_failed reason=switch_failed current_unchanged=true; dalert FAIL RECOVERY_FAILED; exit 30 ;;
    *) event recovery_failed reason=symlink; critical SYMLINK_FAILED ;;
  esac
}

manual_recovery_rollback() {   # --rollback --recover <id> --target <release> "<reason>" (D9/D10/D12)
  local t was_unhealthy=false keep_prev t_sha
  begin_run; require_incident
  [ -n "$TARGET_ARG" ] || { event recovery_target_refused reason=no_target; exit 30; }
  case "$TARGET_ARG" in */*) ;; *) TARGET_ARG="$RELEASES_DIR/$TARGET_ARG" ;; esac
  t=$(canon "$TARGET_ARG") || { event recovery_target_refused reason=not_a_release; exit 30; }
  if [ "$t" = "$(state_get preflight_unhealthy)" ]; then was_unhealthy=true; fi
  event recovery_started recovery_action=manual_rollback target_release="${t##*/}" target_was_unhealthy="$was_unhealthy" \
    justification="$RECOVER_REASON" accept_unhealthy_target="$ACCEPT_UNHEALTHY_REASON"
  if [ "$was_unhealthy" = true ] && [ -z "$ACCEPT_UNHEALTHY_REASON" ]; then
    event recovery_target_refused reason=unhealthy_target_not_authorized target_was_unhealthy=true; exit 30
  fi
  if ! links_consistent; then event recovery_target_refused reason=links_inconsistent; exit 30; fi
  if ! { valid_release "$t" && [ "$t" != "$(canon "$CURRENT_LINK" || true)" ]; }; then event recovery_target_refused reason=invalid; exit 30; fi
  if ! db_compatible "$t"; then event recovery_target_refused reason=db_incompatible; exit 30; fi
  t_sha=$(release_sha "$t") || { event recovery_target_refused reason=invalid; exit 30; }
  TARGET=$t
  keep_prev=$(link_get "$PREVIOUS_LINK" || true)   # previous is left exactly as it is (step 1 = verified no-op)
  r=0; with_signals_deferred switch_pair "$t" "$keep_prev" manual_rollback || r=$?
  case "$r" in
    0) : ;;
    1) event recovery_failed reason=switch_failed current_unchanged=true; dalert FAIL RECOVERY_FAILED; exit 30 ;;
    *) event recovery_failed reason=symlink; critical SYMLINK_FAILED ;;
  esac
  if ! { restart_verify "$API_SERVICE" api "$t_sha" && restart_verify "$DASHBOARD_SERVICE" dash; }; then
    mark "$t" DEPLOY_FAILED investigation=open incident="$INCIDENT_ID" stage=manual_recovery
    event recovery_failed recovery_action=manual_rollback; critical RECOVERY_FAILED
  fi
  verify_and_clear
}

close_investigation() {   # D7: investigation=closed on a DEPLOY_FAILED release, refused while in the open incident
  local rel
  begin_run
  case "$CLOSE_REL" in */*) rel=$CLOSE_REL ;; *) rel="$RELEASES_DIR/$CLOSE_REL" ;; esac
  rel=$(canon "$rel" || true)
  if [ -z "$rel" ] || ! is_release_path "$rel" || [ ! -f "$rel/DEPLOY_FAILED" ]; then
    log "ERROR: $CLOSE_REL is not a release marked DEPLOY_FAILED" >&2; exit 1
  fi
  if in_open_incident "$rel"; then event blocked_by_critical release="${rel##*/}"; exit 41; fi
  printf 'investigation=closed\nclosed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$rel/DEPLOY_FAILED" || { log "ERROR: cannot write $rel/DEPLOY_FAILED" >&2; exit 1; }
  event investigation_closed release="${rel##*/}" justification="$CLOSE_REASON"
  exit 0
}

migrate_only() {   # blocked while CRITICAL (§8), serialized by the lock; a failed migration is MIGRATION_FAILED
  local out rc=0 cur ids
  begin_run
  if is_critical; then event blocked_by_critical; exit 41; fi
  DEPLOY_ID=$(new_id); event deploy_started mode=migrate_only
  cur=$(canon "$CURRENT_LINK" || true)
  [ -n "$cur" ] && [ -f "$cur/apps/api/dist/cli/migrate.js" ] && [ -r "$WORKFOLIO_API_ENV" ] || fail_pre migrate_only reason=no_build_or_env
  out=$(run_migrate "$cur" --dry-run 2>&1) || rc=$?
  show "$out"
  [ "$rc" = 0 ] || fail_pre migrate_only reason=dry_run_failed dry_run_rc="$rc"
  grep -q '^PENDING' <<<"$out" || { log "nothing pending"; event deploy_succeeded mode=migrate_only migrated=0; exit 0; }
  ids=$(awk '/^PENDING/ {printf "%s%s", sep, $2; sep=","}' <<<"$out")
  if [ -f "$WORKFOLIO_DB" ]; then log "backup before migrating"; out=$("$scripts/backup-db.sh" 2>&1) || { show "$out"; fail_pre backup; }; show "$out"; fi
  log "applying migrations: $ids"
  rc=0; out=$(run_migrate "$cur" 2>&1) || rc=$?
  show "$out"
  if [ "$rc" != 0 ]; then event stage_failed stage=migrate mode=migrate_only applied="$ids" migrate_rc="$rc"; critical MIGRATION_FAILED; fi
  event migration_applied mode=migrate_only applied="$ids"
  log "migrated; restart the API: sudo systemctl restart $API_SERVICE"
  exit 0
}

case "$MODE" in
  deploy) deploy_main ;;
  rollback) if [ -n "$RECOVER_ID" ]; then manual_recovery_rollback; else manual_rollback; fi ;;
  restore-links) restore_links ;;
  verify-recovery) verify_recovery ;;
  close-investigation) close_investigation ;;
  migrate-only) migrate_only ;;
esac
