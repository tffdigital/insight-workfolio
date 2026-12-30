# shellcheck shell=bash
# Alert delivery, shared by monitor.sh and deploy.sh (R4.2 D3: delivery logic exists in one place only).
# Sourced after lib.sh. Channels (each optional and independent: one failing never stops another):
#   ALERT_TEAMS_WEBHOOK_URL  Microsoft Teams "Workflows" webhook (Adaptive Card); ALERT_TEAMS_MIN_LEVEL=WARN (default)
#                            takes every event, FAIL = critical events only
#   ALERT_NTFY_URL           ntfy topic URL (phone push); ALERT_NTFY_MIN_LEVEL=FAIL (default): critical events only
#   ALERT_WEBHOOK_URL / ALERT_CMD   generic JSON {"text"} webhook / any command: every event
# URLs are handed to curl through a config on stdin (-K -), never as an argument: they are secrets and must not
# show up in the process list or in any log line.
# ALERT_ENV_FILE (deploy.sh only): read the ALERT_* keys above from that file (monitor.env) when they are not
# already set in the environment. Only those keys are read; the file is never sourced.

if [ -n "${ALERT_ENV_FILE:-}" ] && [ -r "$ALERT_ENV_FILE" ]; then
  for _k in ALERT_TEAMS_WEBHOOK_URL ALERT_TEAMS_MIN_LEVEL ALERT_NTFY_URL ALERT_NTFY_MIN_LEVEL ALERT_WEBHOOK_URL ALERT_CMD; do
    eval "_set=\${$_k+x}"
    [ -z "$_set" ] || continue
    _v=$(sed -n "s/^$_k=//p" "$ALERT_ENV_FILE" | tail -1)
    case "$_v" in \"*\") _v=${_v#\"}; _v=${_v%\"} ;; \'*\') _v=${_v#\'}; _v=${_v%\'} ;; esac
    [ -z "$_v" ] || printf -v "$_k" '%s' "$_v"
  done
  unset _k _v _set
fi
: "${ALERT_WEBHOOK_URL:=}"
: "${ALERT_CMD:=}"
: "${ALERT_TEAMS_WEBHOOK_URL:=}"
: "${ALERT_TEAMS_MIN_LEVEL:=WARN}"
: "${ALERT_NTFY_URL:=}"
: "${ALERT_NTFY_MIN_LEVEL:=FAIL}"

# Microsoft Teams (Workflows "post to a channel when a webhook request is received"): the flow posts each
# attachment's Adaptive Card. $1 title, $2 body text (one TextBlock per line), $3 level.
send_teams() {
  local payload
  payload=$(TITLE="$1" BODY="$2" LEVEL="$3" "$NODE" -e '
    const { TITLE, BODY, LEVEL } = process.env;
    const color = { CRITICAL: "Attention", WARNING: "Warning", RECOVERED: "Good", TEST: "Accent" }[LEVEL] || "Default";
    const card = { type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.4", msteams: { width: "Full" },
      body: [{ type: "TextBlock", text: TITLE, weight: "Bolder", size: "Medium", color, wrap: true },
        ...BODY.split("\n").filter(Boolean).map((text) => ({ type: "TextBlock", text, wrap: true, spacing: "Small" }))] };
    process.stdout.write(JSON.stringify({ type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] }));
  ') || return 1
  printf 'url = "%s"\n' "$ALERT_TEAMS_WEBHOOK_URL" | curl -fsS --max-time 20 -o /dev/null -H 'content-type: application/json' --data-binary "$payload" -K -
}

# ntfy topic (phone push). $1 title (ASCII), $2 body text, $3 level.
send_ntfy() {
  local priority=default tags=information_source
  case "$3" in
    CRITICAL) priority=urgent; tags=rotating_light ;;
    WARNING) priority=default; tags=warning ;;
    RECOVERED) priority=default; tags=white_check_mark ;;
    TEST) priority=low; tags=test_tube ;;
  esac
  printf 'url = "%s"\n' "$ALERT_NTFY_URL" | curl -fsS --max-time 15 -o /dev/null -H "Title: $1" -H "Priority: $priority" -H "Tags: $tags" --data-binary "$2" -K -
}

# Which channels take an event: $1 channel minimum level (WARN = everything, FAIL = critical events only),
# $2 = 1 when the event is critical (FAIL now, or recovering from FAIL).
wants() { [ "$1" != FAIL ] || [ "$2" = 1 ]; }

# alert_send TITLE BODY LEVEL CRITICAL: every configured channel is tried; a failure is logged (to the journal)
# and never stops the others. The ALERT_CMD body file goes to ALERT_TMPDIR (monitor: its private state dir).
alert_send() {
  local title=$1 body=$2 level=$3 critical=$4 payload bodyfile
  if [ -n "$ALERT_TEAMS_WEBHOOK_URL" ] && wants "$ALERT_TEAMS_MIN_LEVEL" "$critical"; then
    if send_teams "$title" "$body" "$level"; then log "alert: teams sent"; else warn "alert: teams FAILED"; fi
  fi
  if [ -n "$ALERT_NTFY_URL" ] && wants "$ALERT_NTFY_MIN_LEVEL" "$critical"; then
    if send_ntfy "$title" "$body" "$level"; then log "alert: ntfy sent"; else warn "alert: ntfy FAILED"; fi
  fi
  if [ -n "$ALERT_WEBHOOK_URL" ]; then
    # Generic JSON {"text"} webhook; JSON-escaped through node (always present on the VPS).
    payload=$(printf '%s\n%s' "$title" "$body" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({text:s})))')
    if printf 'url = "%s"\n' "$ALERT_WEBHOOK_URL" | curl -fsS --max-time 15 -o /dev/null -H 'content-type: application/json' --data-binary "$payload" -K -; then log "alert: webhook sent"; else warn "alert: webhook FAILED"; fi
  fi
  if [ -n "$ALERT_CMD" ]; then
    if bodyfile=$(mktemp "${ALERT_TMPDIR:-${TMPDIR:-/tmp}}/alert.XXXXXX"); then
      printf '%s\n' "$body" > "$bodyfile"
      if bash -c "$ALERT_CMD" alert "$title" "$bodyfile"; then log "alert: command sent"; else warn "alert: command FAILED"; fi
      rm -f "$bodyfile"
    else
      warn "alert: command FAILED (no temp file)"
    fi
  fi
}

# alert LEVEL TITLE BODY (deploy.sh): LEVEL FAIL | WARN | RECOVERY. Best-effort: never returns non-zero, so it can
# never abort a failure path halfway (R4.2 §13a rule 6). FAIL and RECOVERY are critical events (Teams + ntfy).
alert() {
  local level=WARNING critical=0
  case "$1" in FAIL) level=CRITICAL; critical=1 ;; RECOVERY) level=RECOVERED; critical=1 ;; esac
  alert_send "$2" "$3" "$level" "$critical" >&2 || true
  return 0
}
