#!/usr/bin/env bash
# Developer-machine self-test of the deploy scripts against a TEMPORARY database (never the VPS, never
# apps/api/data/dev.db). Needs: node >= 24, sqlite3, curl, and a built API (pnpm build:packages &&
# pnpm --filter @workfolio/api build). Run from anywhere: deploy/scripts/selftest.sh
#
# Checks, in order: db:migrate on a fresh production file (WAL on, migrations applied) -> backup-db.sh
# (consistent copy, integrity ok) -> restore-db.sh over a modified live file (sidecars moved aside, WAL set,
# API start skipped with SYSTEMCTL=:) -> restore of an older-schema backup stops with PENDING (exit 3) ->
# the API boots in production mode on the restored file, listens on 127.0.0.1 only, /health 200, /ready 503
# (OneDrive not connected) -> healthcheck.sh reports that as exit 2 -> monitor.sh (WARN, alert once, FAIL
# after the API stops) -> verify-backup.sh (restorable / pending / corrupt) -> backup-db.sh refuses to run an
# upload command for an unencrypted backup -> backup-upload CLI refuses an unencrypted file before any network.
# -> off-site bookkeeping (failed, killed, missed, corrupt) and monitor.sh around a running backup, with a stand-in
# uploader and systemctl. gpg is the real one when installed, else a stand-in; no real OneDrive upload (no tenant).
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
api="$repo/apps/api"
[ -f "$api/dist/main.js" ] || { echo "build the API first: pnpm build:packages && pnpm --filter @workfolio/api build" >&2; exit 1; }
for t in node sqlite3 curl gzip; do command -v "$t" >/dev/null || { echo "$t missing" >&2; exit 1; }; done

tmp=$(mktemp -d "${TMPDIR:-/tmp}/workfolio-selftest.XXXXXX")
api_pid=""
holder=""
# `|| true`: under set -e a kill of an already-exited process inside the trap would turn a clean run into exit 1.
cleanup() { [ -z "$api_pid" ] || kill "$api_pid" 2>/dev/null || true; [ -z "$holder" ] || kill "$holder" 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT
port=$((20000 + RANDOM % 20000))
pass=0; fail=0
ok() { echo "  PASS: $*"; pass=$((pass + 1)); }
bad() { echo "  FAIL: $*" >&2; fail=$((fail + 1)); [ -n "${SELFTEST_DEBUG:-}" ] && [ -n "${debug_file:-}" ] && [ -f "$debug_file" ] && sed 's/^/      | /' "$debug_file" >&2; return 0; }
debug_file=""
check() { local msg=$1; shift; if "$@"; then ok "$msg"; else bad "$msg"; fi; }

# Production-shaped environment with placeholder (non-secret, non-working) OneDrive values: the API must
# boot with it; it just reports storage as not connected.
export WORKFOLIO_DATA="$tmp/data"
export WORKFOLIO_DB="$tmp/data/db/workfolio.db"
export WORKFOLIO_BACKUP_DIR="$tmp/backups"
export WORKFOLIO_API_DIR="$api"
export WORKFOLIO_API_ENV="$tmp/api.env"
export WORKFOLIO_API_URL="http://127.0.0.1:$port"
export SYSTEMCTL=:
# The developer machine's disk usage must not decide these checks (this Mac sits at 95 %).
export DISK_WARN_PERCENT=101 DISK_FAIL_PERCENT=101
mkdir -p "$tmp/data/db" "$tmp/data/secrets" "$tmp/data/tmp/timelapses" "$tmp/backups"
sed -e "s#^PORT=.*#PORT=$port#" \
    -e "s#^DATABASE_URL=.*#DATABASE_URL=file:$WORKFOLIO_DB#" \
    -e "s#^JWT_SECRET=.*#JWT_SECRET=selftest-only-$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')#" \
    -e "s#^ONEDRIVE_TOKEN_FILE=.*#ONEDRIVE_TOKEN_FILE=$tmp/data/secrets/onedrive.json#" \
    -e "s#^ONEDRIVE_TOKEN_KEY=.*#ONEDRIVE_TOKEN_KEY=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')#" \
    -e "s#^TIMELAPSE_DIR=.*#TIMELAPSE_DIR=$tmp/data/tmp/timelapses#" \
    -e "s#^FFMPEG_PATH=.*#FFMPEG_PATH=ffmpeg#" \
    "$here/../env/api.env.example" > "$WORKFOLIO_API_ENV"
chmod 600 "$WORKFOLIO_API_ENV"
echo "temp dir $tmp, API port $port"

echo "1. db:migrate on a fresh production file"
out=$(cd "$api" && node --env-file="$WORKFOLIO_API_ENV" dist/cli/migrate.js --dry-run)
check "dry run lists pending migrations and writes nothing" bash -c "grep -q '^PENDING' <<<'$out' && [ ! -e '$WORKFOLIO_DB' ]"
out=$(cd "$api" && node --env-file="$WORKFOLIO_API_ENV" dist/cli/migrate.js)
check "real run applied migrations and switched to WAL" bash -c "grep -q '^APPLIED' <<<'$out' && grep -q '^Journal mode wal' <<<'$out' && grep -q '^Foreign keys enforced' <<<'$out'"
check "file is in WAL mode" test "$(sqlite3 "$WORKFOLIO_DB" 'PRAGMA journal_mode;')" = wal
schema=$(sqlite3 "$WORKFOLIO_DB" 'SELECT max(id) FROM schema_migrations;')

echo "2. backup-db.sh"
check "backup runs" "$here/backup-db.sh"
backup=$(ls -1 "$WORKFOLIO_BACKUP_DIR"/workfolio-*.db.gz | head -1)
check "backup file exists, mode 600" bash -c "[ -f '$backup' ] && [ \"\$(stat -f %Lp '$backup' 2>/dev/null || stat -c %a '$backup')\" = 600 ]"
check "backup is a valid gzip" gzip -t "$backup"
gzip -dc "$backup" > "$tmp/check.db"
check "backup copy passes integrity_check and carries the schema" bash -c "[ \"\$(sqlite3 '$tmp/check.db' 'PRAGMA integrity_check;')\" = ok ] && [ \"\$(sqlite3 '$tmp/check.db' 'SELECT max(id) FROM schema_migrations;')\" = '$schema' ]"
check "no stray temp dir left in the backup dir" bash -c "! ls -d '$WORKFOLIO_BACKUP_DIR'/.tmp-* 2>/dev/null"

echo "3. restore-db.sh over a modified live database (sidecars present)"
# A connection that stays open (like the running API on the VPS) so the -wal/-shm sidecars exist throughout:
# the last connection to close removes them, and restore-db.sh itself opens the live file for its log line.
node --input-type=module -e "
  import { createDatabase } from '$repo/packages/database/dist/index.js';
  const db = createDatabase({ url: 'file:$WORKFOLIO_DB' });
  await db.execute('CREATE TABLE selftest_marker (x INTEGER) STRICT');
  await db.execute('INSERT INTO selftest_marker VALUES (1)');
  setInterval(() => {}, 1000);
" &
holder=$!
for _ in $(seq 1 50); do [ -e "$WORKFOLIO_DB-wal" ] && [ -e "$WORKFOLIO_DB-shm" ] && break; sleep 0.1; done
check "live file has -wal/-shm sidecars before the restore (a connection is open)" test -e "$WORKFOLIO_DB-wal" -a -e "$WORKFOLIO_DB-shm"
check "restore completes (API start skipped: SYSTEMCTL=:)" "$here/restore-db.sh" "$backup" --yes
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true; holder=""
aside=$(ls -1d "$WORKFOLIO_BACKUP_DIR"/pre-restore-* | head -1)
ls -la "$aside" > "$tmp/aside.log" 2>&1; debug_file="$tmp/aside.log"
check "previous database moved aside with its sidecars" bash -c "[ -f '$aside/workfolio.db' ] && ls '$aside' | grep -qE 'workfolio.db-(wal|shm)'"
check "restored file is WAL, integrity ok, marker table gone (it is the backup, not the old file)" bash -c "[ \"\$(sqlite3 '$WORKFOLIO_DB' 'PRAGMA journal_mode;')\" = wal ] && [ \"\$(sqlite3 '$WORKFOLIO_DB' 'PRAGMA integrity_check;')\" = ok ] && [ \"\$(sqlite3 '$WORKFOLIO_DB' \"SELECT count(*) FROM sqlite_master WHERE name='selftest_marker';\")\" = 0 ]"
check "restored file mode 600" test "$(stat -f %Lp "$WORKFOLIO_DB" 2>/dev/null || stat -c %a "$WORKFOLIO_DB")" = 600

echo "4. restore of an older-schema backup stops before starting the API"
node --input-type=module -e "
  import { createDatabase, MIGRATIONS } from '$repo/packages/database/dist/index.js';
  import { createHash } from 'node:crypto';
  const db = createDatabase({ url: 'file:$tmp/older.db' });
  await db.execute(\"CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT 'x', checksum TEXT) STRICT\");
  for (const m of MIGRATIONS.slice(0, 3)) await db.batch([...m.statements, { sql: 'INSERT INTO schema_migrations (id, checksum) VALUES (?, ?)', args: [m.id, createHash('sha256').update(JSON.stringify(m.statements)).digest('hex')] }], 'write');
  db.close();
"
set +e
"$here/restore-db.sh" "$tmp/older.db" --yes > "$tmp/older.log" 2>&1
rc=$?
set -e
check "exit 3 with PENDING migrations listed" bash -c "[ $rc = 3 ] && grep -q '^PENDING' '$tmp/older.log' && grep -q 'left STOPPED' '$tmp/older.log'"
check "the older file was installed in WAL mode nonetheless (ready for db:migrate)" test "$(sqlite3 "$WORKFOLIO_DB" 'PRAGMA journal_mode;')" = wal
# put the full backup back for the boot test
"$here/restore-db.sh" "$backup" --yes > /dev/null

echo "5. API boots in production mode on the restored file, loopback only"
(cd "$api" && exec env NODE_ENV=production node --env-file="$WORKFOLIO_API_ENV" dist/main.js > "$tmp/api.log" 2>&1) &
api_pid=$!
for _ in $(seq 1 40); do
  curl -sf -o /dev/null "$WORKFOLIO_API_URL/api/v1/health" 2>/dev/null && break
  kill -0 "$api_pid" 2>/dev/null || break
  sleep 0.5
done
check "API process is up" kill -0 "$api_pid"
check "/api/v1/health is 200" test "$(curl -s -o /dev/null -w '%{http_code}' "$WORKFOLIO_API_URL/api/v1/health")" = 200
check "/api/v1/ready is 503 (OneDrive not connected: storage check down, database up)" bash -c "r=\$(curl -s -w ' %{http_code}' '$WORKFOLIO_API_URL/api/v1/ready'); [[ \$r == *'\"database\":{\"status\":\"up\"'* ]] && [[ \$r == *' 503' ]]"
check "startup log shows verify-only boot (no 'Applied migrations') and the schema version" bash -c "! grep -q 'Applied migrations' '$tmp/api.log' && grep -q 'Schema version $schema' '$tmp/api.log'"
if command -v lsof >/dev/null; then
  listen=$(lsof -nP -a -p "$api_pid" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $9}' | tr '\n' ' ' || true)
  check "listening on 127.0.0.1:$port only (lsof: ${listen:-none})" bash -c "[[ '$listen' == *'127.0.0.1:$port'* ]] && [[ '$listen' != *'*:$port'* ]] && [[ '$listen' != *'[::]:$port'* ]]"
elif command -v ss >/dev/null; then
  listen=$(ss -ltnp 2>/dev/null | grep "pid=$api_pid," | awk '{print $4}' | tr '\n' ' ' || true)
  check "listening on 127.0.0.1:$port only (ss: ${listen:-none})" bash -c "[[ '$listen' == *'127.0.0.1:$port'* ]] && [[ '$listen' != *'*:$port'* ]]"
fi
set +e
"$here/healthcheck.sh" --no-dashboard > "$tmp/health.log" 2>&1
rc=$?
set -e
check "healthcheck.sh: exit 2 (healthy with the ready warning)" bash -c "[ $rc = 2 ] && grep -q 'api health: 200' '$tmp/health.log' && grep -q 'ready: 503' '$tmp/health.log'"
set +e
STORAGE_EXPECTED_DOWN=1 "$here/healthcheck.sh" --no-dashboard > "$tmp/health2.log" 2>&1
rc=$?
set -e
check "healthcheck.sh with STORAGE_EXPECTED_DOWN=1: exit 0, storage reported as expected, database up" bash -c "[ $rc = 0 ] && grep -q 'database up, storage not connected (expected' '$tmp/health2.log' && ! grep -q WARNING '$tmp/health2.log'"

echo "6. monitor.sh: verdict, state, alert on change only"
export MONITOR_STATE_DIR="$tmp/monitor" ALERT_CMD="cat \"\$2\" >> '$tmp/alerts.log'" TIMELAPSE_DIR="$tmp/data/tmp/timelapses"
run_monitor() { set +e; "$here/monitor.sh" --no-dashboard > "$tmp/monitor.log" 2>&1; rc=$?; set -e; debug_file="$tmp/monitor.log"; }
run_monitor
check "API up but not ready: WARN (exit 2), alert sent once (state changed from the initial OK)" bash -c "[ $rc = 2 ] && grep -q '^WARN: health' '$tmp/monitor.log' && grep -q 'backup: a backup younger' '$tmp/monitor.log' && [ \"\$(grep -c '^Severity: WARNING (now WARN, was OK)' '$tmp/alerts.log')\" = 1 ] && grep -q '^Affected: API' '$tmp/alerts.log' && grep -q '^Next step (API): ' '$tmp/alerts.log' && grep -q -E '^Time: 20[0-9-]+ [0-9:]+ UTC' '$tmp/alerts.log'"
run_monitor
check "same verdict again: no second alert" test "$(grep -c '^Severity: ' "$tmp/alerts.log")" = 1
BACKUP_MAX_AGE_HOURS=0 run_monitor
check "stale backup: FAIL (exit 1) and an alert" bash -c "[ $rc = 1 ] && grep -q 'FAIL: backup: no backup younger' '$tmp/monitor.log' && grep -q '^Severity: CRITICAL (now FAIL, was WARN)' '$tmp/alerts.log' && grep -q '^Next step (Backups): ' '$tmp/alerts.log'"
echo "6b. alert channels: Teams (all events) and ntfy (critical only), independent of each other"
hook_port=$((port + 1)); hooks="$tmp/hooks.jsonl"; : > "$hooks"
node -e "
  const http = require('http'), fs = require('fs');
  http.createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)).on('end', () => {
    fs.appendFileSync(process.argv[1], JSON.stringify({ path: q.url, title: q.headers.title || null, priority: q.headers.priority || null, type: q.headers['content-type'] || null, body: b }) + '\\n');
    r.statusCode = q.url === '/fail' ? 500 : 200; r.end('ok'); }); }).listen(Number(process.argv[2]), '127.0.0.1');
" "$hooks" "$hook_port" &
holder=$!
for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$hook_port/ping" && break; sleep 0.1; done
: > "$hooks"
teams_url="http://127.0.0.1:$hook_port/teams"; ntfy_url="http://127.0.0.1:$hook_port/ntfy"
hits() { grep -c "\"path\":\"/$1\"" "$hooks" || true; }
run_channels() { set +e; env MONITOR_STATE_DIR="$tmp/monitor2" ALERT_CMD= ALERT_TEAMS_WEBHOOK_URL="$teams_url" ALERT_NTFY_URL="$ntfy_url" "$@" "$here/monitor.sh" --no-dashboard > "$tmp/monitor2.log" 2>&1; rc=$?; set -e; debug_file="$tmp/monitor2.log"; }
run_channels
check "WARN event: Teams gets it, ntfy does not (routine events are not duplicated to the phone)" bash -c "[ $rc = 2 ] && [ $(hits teams) = 1 ] && [ $(hits ntfy) = 0 ] && grep -q 'alert: teams sent' '$tmp/monitor2.log'"
run_channels BACKUP_MAX_AGE_HOURS=0
check "FAIL event: both channels; Teams body is an Adaptive Card naming severity, service and next step; ntfy is urgent" node -e "
  const rows = require('fs').readFileSync('$hooks', 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const teams = rows.filter((r) => r.path === '/teams'), ntfy = rows.filter((r) => r.path === '/ntfy');
  const card = JSON.parse(teams.at(-1).body), content = card.attachments[0].content, text = content.body.map((b) => b.text).join('\\n');
  const ok = $rc === 1 && teams.length === 2 && ntfy.length === 1 && card.type === 'message' && card.attachments[0].contentType === 'application/vnd.microsoft.card.adaptive'
    && content.type === 'AdaptiveCard' && /\\[CRITICAL\\] Insight Workfolio/.test(text) && /Severity: CRITICAL \\(now FAIL, was WARN\\)/.test(text) && /Time: 20.* UTC/.test(text)
    && /Affected: .*Backups/.test(text) && /Next step \\(Backups\\): /.test(text)
    && ntfy[0].priority === 'urgent' && /^\\[CRITICAL\\]/.test(ntfy[0].title) && /Severity: CRITICAL/.test(ntfy[0].body) && !/password|secret|token|passphrase/i.test(text + ntfy[0].body);
  process.exit(ok ? 0 : 1);
"
run_channels
check "recovery from FAIL: both channels are told" bash -c "[ $(hits teams) = 3 ] && [ $(hits ntfy) = 2 ]"
rm -rf "$tmp/monitor2"; before=$(hits ntfy)
run_channels ALERT_TEAMS_WEBHOOK_URL="http://127.0.0.1:$hook_port/fail" BACKUP_MAX_AGE_HOURS=0
check "Teams endpoint failing: ntfy still receives the critical alert, the failure is logged, state is saved" bash -c "[ $(hits ntfy) = $((before + 1)) ] && grep -q 'alert: teams FAILED' '$tmp/monitor2.log' && grep -q 'alert: ntfy sent' '$tmp/monitor2.log' && grep -q '^FAIL ' '$tmp/monitor2/state'"
rm -rf "$tmp/monitor2"; before=$(hits teams)
run_channels ALERT_NTFY_URL="http://127.0.0.1:$((hook_port + 7))/closed" BACKUP_MAX_AGE_HOURS=0
check "ntfy endpoint unreachable: Teams still receives the critical alert" bash -c "[ $(hits teams) = $((before + 1)) ] && grep -q 'alert: ntfy FAILED' '$tmp/monitor2.log' && grep -q 'alert: teams sent' '$tmp/monitor2.log'"
state_before=$(cat "$tmp/monitor2/state"); t=$(hits teams); n=$(hits ntfy)
set +e
out=$(env MONITOR_STATE_DIR="$tmp/monitor2" ALERT_TEAMS_WEBHOOK_URL="$teams_url" ALERT_NTFY_URL="$ntfy_url" "$here/monitor.sh" --test-alert all 2>&1); rc=$?
out2=$(env MONITOR_STATE_DIR="$tmp/monitor2" ALERT_TEAMS_WEBHOOK_URL="http://127.0.0.1:$hook_port/fail" ALERT_NTFY_URL="$ntfy_url" "$here/monitor.sh" --test-alert teams 2>&1); rc2=$?
out3=$(env MONITOR_STATE_DIR="$tmp/monitor2" ALERT_TEAMS_WEBHOOK_URL= ALERT_NTFY_URL="$ntfy_url" "$here/monitor.sh" --test-alert all 2>&1); rc3=$?
set -e
check "--test-alert: each channel tested on its own, failures reported per channel, state untouched, URLs never printed" bash -c "[ $rc = 0 ] && grep -q 'teams: sent' <<<'$out' && grep -q 'ntfy: sent' <<<'$out' && [ $rc2 = 1 ] && grep -q 'teams: FAILED' <<<'$out2' && [ $rc3 = 0 ] && grep -q 'teams: not configured' <<<'$out3' && [ $(hits teams) = $((t + 1)) ] && [ $(hits ntfy) = $((n + 2)) ] && [ '$(cat "$tmp/monitor2/state")' = '$state_before' ] && ! grep -q '127.0.0.1:$hook_port' <<<'$out$out2$out3' && ! grep -q '127.0.0.1:$hook_port' '$tmp/monitor2.log'"
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true; holder=""

kill "$api_pid" 2>/dev/null; wait "$api_pid" 2>/dev/null || true; api_pid=""
run_monitor
check "API down: FAIL with the health failure named" bash -c "[ $rc = 1 ] && grep -q 'FAIL: health: api health' '$tmp/monitor.log'"
unset MONITOR_STATE_DIR ALERT_CMD TIMELAPSE_DIR
debug_file=""

echo "7. verify-backup.sh (restore rehearsal on a copy; the live file is untouched)"
live_hash=$(shasum -a 256 "$WORKFOLIO_DB" 2>/dev/null | cut -d' ' -f1 || sha256sum "$WORKFOLIO_DB" | cut -d' ' -f1)
check "newest backup is restorable (exit 0, migration check clean)" bash -c "'$here/verify-backup.sh' > '$tmp/verify.log' 2>&1 && grep -q 'RESTORABLE' '$tmp/verify.log' && grep -q 'integrity ok' '$tmp/verify.log' && grep -q 'users: ' '$tmp/verify.log' && ! grep -q '^PENDING' '$tmp/verify.log'"
check "older-schema file: restorable but PENDING migrations are reported" bash -c "'$here/verify-backup.sh' '$tmp/older.db' > '$tmp/verify2.log' 2>&1 && grep -q 'PENDING' '$tmp/verify2.log' && grep -q 'would leave migrations pending' '$tmp/verify2.log'"
head -c 3000 "$WORKFOLIO_DB" > "$tmp/corrupt.db"
check "truncated file: exit 1" bash -c "! '$here/verify-backup.sh' '$tmp/corrupt.db' > '$tmp/verify3.log' 2>&1 && grep -q 'integrity_check' '$tmp/verify3.log'"
check "live database untouched by the rehearsals" test "$(shasum -a 256 "$WORKFOLIO_DB" 2>/dev/null | cut -d' ' -f1 || sha256sum "$WORKFOLIO_DB" | cut -d' ' -f1)" = "$live_hash"

debug_file="$tmp/verify2.log"
echo "8. off-site upload safety"
check "backup-db.sh refuses to run BACKUP_UPLOAD_CMD for an unencrypted backup (local file kept)" bash -c "! BACKUP_UPLOAD_CMD='touch $tmp/uploaded' '$here/backup-db.sh' > '$tmp/bk.log' 2>&1 && grep -q 'not encrypted' '$tmp/bk.log' && [ ! -e '$tmp/uploaded' ] && [ \"\$(ls -1 '$WORKFOLIO_BACKUP_DIR'/workfolio-*.db.gz | wc -l | tr -d ' ')\" = 2 ]"
set +e
out=$(cd "$api" && node --env-file="$WORKFOLIO_API_ENV" dist/cli/backup-upload.js upload "$backup" 2>&1); rc=$?
set -e
check "backup-upload CLI refuses an unencrypted file (exit 2) before touching OneDrive" bash -c "[ $rc = 2 ] && grep -q 'REFUSED' <<<'$out'"
set +e
out=$(cd "$api" && node --env-file="$WORKFOLIO_API_ENV" dist/cli/backup-upload.js check 2>&1); rc=$?
set -e
check "backup-upload CLI 'check' without a connection fails cleanly (exit 1, 'not connected', no secret echoed)" bash -c "[ $rc = 1 ] && grep -q 'not connected' <<<'$out' && ! grep -q 'REPLACE_CLIENT_SECRET' <<<'$out'"

echo "8b. off-site bookkeeping: failed, killed and missed uploads"
debug_file="$tmp/off.log"
mkdir -p "$tmp/bin" "$tmp/remote" "$tmp/obk"
if ! command -v gpg >/dev/null; then
  echo "  (no gpg here: stand-in used)"
  cat > "$tmp/bin/gpg" <<'SH'
#!/usr/bin/env bash
out=""; mode=enc; prev=""
for a in "$@"; do [ "$prev" = --output ] && out=$a; [ "$a" = --decrypt ] && mode=dec; prev=$a; done
if [ "$mode" = dec ]; then [ "$(head -c1 "$prev" | od -An -tx1 | tr -d ' ')" = 8c ] && tail -c +2 "$prev"
else { printf '\214'; [ -n "${GPG_BREAKS:-}" ] || cat "$prev"; } > "$out"; fi
SH
fi
# Stand-in uploader: $OFF = ok | fail | kill; refuses a duplicate so that one would be noticed.
cat > "$tmp/bin/uploader" <<'SH'
#!/usr/bin/env bash
case "$OFF" in fail) exit 1 ;; kill) kill -9 "$PPID"; exit 1 ;; esac
[ ! -e "$REMOTE/$(basename "$1")" ] || { echo "DUPLICATE $1"; exit 1; }
cp "$1" "$REMOTE/"
SH
# Second stand-in: the first upload of a run works, the next fails; counts the tries.
mkdir -p "$tmp/bin2"
cat > "$tmp/bin2/uploader" <<SH
#!/usr/bin/env bash
n=\$((\$(cat "$tmp/tries" 2>/dev/null || echo 0) + 1)); echo \$n > "$tmp/tries"
[ \$n = 1 ] && exec "\$REAL" "\$1"; exit 1
SH
chmod 700 "$tmp/bin/"* "$tmp/bin2/"*
echo selftest-passphrase > "$tmp/pass"
off() { local mode=$1; shift; sleep 1; set +e; env PATH="$tmp/bin:$PATH" OFF="$mode" REMOTE="$tmp/remote" WORKFOLIO_BACKUP_DIR="$tmp/obk" BACKUP_GPG_PASSPHRASE_FILE="$tmp/pass" BACKUP_UPLOAD_CMD='exec uploader "$1"' "$@" "$here/backup-db.sh" > "$tmp/off.log" 2>&1; rc=$?; set -e; }
left() { grep -c . "$tmp/obk/.offsite-pending" || true; }
locals() { find "$tmp/obk" -maxdepth 1 -name 'workfolio-*.gpg' | wc -l | tr -d ' '; }
remotes() { find "$tmp/remote" -type f | wc -l | tr -d ' '; }
off ok
check "encrypted, uploaded, nothing pending" test "$rc/$(left)/$(locals)/$(remotes)" = 0/0/1/1
off fail
check "upload fails: exit 1, local backup kept, listed as pending" test "$rc/$(left)/$(locals)/$(remotes)" = 1/1/2/1
off kill
check "killed during the upload: still listed as pending" bash -c "[ $rc != 0 ] && [ $(left)/$(locals)/$(remotes) = 2/3/1 ]"
off ok OFFSITE_CATCHUP_MAX=1
check "catch-up is bounded: newest and one missed sent, one left, exit 1" test "$rc/$(left)/$(locals)/$(remotes)" = 1/1/4/3
off ok
check "next run sends the rest, each file once" bash -c "[ $rc/$(left)/$(locals)/$(remotes) = 0/0/5/5 ] && grep -q 'missed off-site upload recovered' '$tmp/off.log' && ! grep -q DUPLICATE '$tmp/off.log'"
off fail; off fail
off ok OFFSITE_CATCHUP_SECONDS=0
check "catch-up stops starting uploads after its time limit" test "$rc/$(left)" = 1/2
off ok PATH="$tmp/bin2:$tmp/bin:$PATH" REAL="$tmp/bin/uploader"
check "catch-up stops at the first failed upload (newest sent, one older tried)" test "$rc/$(left)/$(cat "$tmp/tries")" = 1/2/2
off ok
check "and the run after that completes it" test "$rc/$(left)" = 0/0
sent=$(remotes)
off fail; off fail
victim=$(tail -1 "$tmp/obk/.offsite-pending"); printf 'damaged' > "$tmp/obk/$victim"
expired=workfolio-20200101T000000Z.db.gz.gpg; echo old > "$tmp/obk/$expired"; touch -t 202001010000 "$tmp/obk/$expired" "$tmp/obk/$victim"
off ok OFFSITE_CATCHUP_MAX=1
check "retention still runs when an older upload is missing, but keeps a backup that is not off-site" bash -c "[ ! -e '$tmp/obk/$expired' ] && [ -e '$tmp/obk/$victim' ]"
check "a damaged local file is never sent; the newest and a healthy older one are" bash -c "[ $rc/$(left)/$(remotes) = 1/1/$((sent + 2)) ] && [ ! -e '$tmp/remote/$victim' ] && grep -q 'does not decrypt' '$tmp/off.log'"
mv "$tmp/obk/$victim" "$tmp/gone"
off ok
check "a pending file that is gone locally is reported and dropped" bash -c "[ $rc/$(left) = 0/0 ] && grep -q 'no longer on this server' '$tmp/off.log'"
mkdir -p "$tmp/bin3" "$tmp/remote3"; printf '#!/usr/bin/env bash\nexit 2\n' > "$tmp/bin3/grep"; chmod 700 "$tmp/bin3/grep"
off ok PATH="$tmp/bin3:$tmp/bin:$PATH" WORKFOLIO_BACKUP_DIR="$tmp/obk3" REMOTE="$tmp/remote3"
check "the pending list cannot be updated: exit 1, list intact" bash -c "[ $rc = 1 ] && [ \$(wc -l < '$tmp/obk3/.offsite-pending') = 1 ]"
old=workfolio-20200102T000000Z.db.gz.gpg; mkdir -p "$tmp/obk4/.offsite-pending" "$tmp/remote4"; echo old > "$tmp/obk4/$old"; touch -t 202001020000 "$tmp/obk4/$old"
for cmd in 'exec uploader "$1"' ''; do
  off ok WORKFOLIO_BACKUP_DIR="$tmp/obk4" REMOTE="$tmp/remote4" BACKUP_UPLOAD_CMD="$cmd"
  check "pending list unreadable (upload command: ${cmd:-none}): exit 1, nothing sent or removed" bash -c "[ $rc = 1 ] && [ -e '$tmp/obk4/$old' ] && [ -z \"\$(ls '$tmp/remote4')\" ]"
done
rmdir "$tmp/obk4/.offsite-pending"; printf %s "$old" > "$tmp/obk4/.offsite-pending"
off ok WORKFOLIO_BACKUP_DIR="$tmp/obk4" REMOTE="$tmp/remote4" BACKUP_UPLOAD_CMD=
check "list without a final newline: its last backup is kept by retention" test -e "$tmp/obk4/$old"
off fail WORKFOLIO_BACKUP_DIR="$tmp/obk4" REMOTE="$tmp/remote4"
check "and stays on the list as a name of its own" grep -qxF "$old" "$tmp/obk4/.offsite-pending"
if [ -x "$tmp/bin/gpg" ]; then
  before=$(locals)
  off ok GPG_BREAKS=1
  check "encryption that cannot be reversed: exit 1, nothing kept, nothing sent" bash -c "[ $rc/$(locals) = 1/$before ] && grep -q 'does not decrypt to what' '$tmp/off.log'"
fi

echo "8c. monitor.sh around a backup run (no false RECOVERED)"
debug_file="$tmp/mon.log"
cat > "$tmp/bin/systemctl" <<'SH'
#!/usr/bin/env bash
case "$*" in *workfolio-backup*) cat "$UNIT" ;; *is-active*) echo active ;; esac
SH
printf '#!/usr/bin/env bash\n' > "$tmp/bin/journalctl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/bin/healthcheck.sh"
cp "$here/monitor.sh" "$here/lib.sh" "$tmp/bin/"; chmod 700 "$tmp/bin/"*
: > "$tmp/mon-alerts"
unit() { printf 'Result=%s\nActiveState=%s\nExecMainExitTimestampMonotonic=%s\nExecMainStatus=%s\n' "$1" "$2" "$3" "${4:-0}" > "$tmp/unit"; }
mon() { set +e; env UNIT="$tmp/unit" SYSTEMCTL="$tmp/bin/systemctl" JOURNALCTL="$tmp/bin/journalctl" WORKFOLIO_BACKUP_DIR="$tmp/obk" MONITOR_STATE_DIR="$tmp/mon" ALERT_CMD="echo \"\$1\" >> '$tmp/mon-alerts'" "$@" "$tmp/bin/monitor.sh" > "$tmp/mon.log" 2>&1; rc=$?; set -e; }
alerts() { grep -c "$1" "$tmp/mon-alerts" || true; }
unit success inactive 0; mon
check "never run since boot, nothing pending: OK, no alert" test "$rc/$(alerts .)" = 0/0
unit success activating 0; mon
check "nightly run in progress after a good one: still OK" test "$rc/$(alerts .)" = 0/0
unit exit-code failed 5; mon
check "run failed: FAIL, one critical alert" test "$rc/$(alerts CRITICAL)" = 1/1
unit success activating 5; mon
check "retry in progress: stays FAIL, no RECOVERED" test "$rc/$(alerts RECOVERED)" = 1/0
mon BACKUP_MAX_RUN_MINUTES=0
check "a run that never ends is a FAIL of its own" grep -q '^FAIL: backup unit: running for' "$tmp/mon.log"
unit success failed 5; mon
check "systemctl reset-failed after the failure: stays FAIL, no RECOVERED" test "$rc/$(alerts RECOVERED)" = 1/0
unit success inactive 0; mon
check "reboot after the failure: stays FAIL, no RECOVERED" test "$rc/$(alerts RECOVERED)" = 1/0
unit success inactive 7 1; mon
check "rerun failed and reset-failed before the next check: stays FAIL" test "$rc/$(alerts RECOVERED)" = 1/0
mkdir "$tmp/mon-new"; echo "FAIL $(date +%s)" > "$tmp/mon-new/state"
unit success activating 0; mon MONITOR_STATE_DIR="$tmp/mon-new"
check "first check of this version falls into a run, alert open: stays FAIL" test "$rc/$(alerts RECOVERED)" = 1/0
: > "$tmp/unit"; mon MONITOR_STATE_DIR="$tmp/mon-new"
check "systemctl gives no answer: FAIL, but not remembered" bash -c "[ $rc = 1 ] && [ ! -e '$tmp/mon-new/backup-result' ]"
# State files that cannot be written (as on a full disk): directories in their place fail the same way, also for root.
mkdir -p "$tmp/mon-full/backup-result" "$tmp/mon-full/backup-running"; before=$(alerts CRITICAL)
unit exit-code failed 5; mon MONITOR_STATE_DIR="$tmp/mon-full"
check "state files not writable: the alert still goes out" test "$rc/$(alerts CRITICAL)" = "1/$((before + 1))"
mkdir "$tmp/obk2"; cp "$tmp/obk/"workfolio-*.gpg "$tmp/obk2/"; mkdir "$tmp/obk2/.offsite-pending"
unit success inactive 9; mon MONITOR_STATE_DIR="$tmp/mon-new" WORKFOLIO_BACKUP_DIR="$tmp/obk2"
check "off-site list unreadable: FAIL, not silence" bash -c "[ $rc = 1 ] && grep -q 'cannot read' '$tmp/mon.log'"
date -u +workfolio-%Y%m%dT%H%M%SZ.db.gz.gpg > "$tmp/obk/.offsite-pending"; echo >> "$tmp/obk/.offsite-pending"
unit success activating 5; mon
check "upload in progress and a blank line are not counted as missing" grep -q '^backup off-site: nothing left over' "$tmp/mon.log"
echo workfolio-20200101T000000Z.db.gz.gpg > "$tmp/obk/.offsite-pending"
unit success inactive 9; mon
check "unit fine but an older backup is not off-site: FAIL, named separately from the local backup" bash -c "[ $rc/$(alerts RECOVERED) = 1/0 ] && grep -q '^FAIL: backup off-site: 1 ' '$tmp/mon.log' && grep -q '^backup: a backup younger' '$tmp/mon.log'"
: > "$tmp/obk/.offsite-pending"; mon
check "run finished and nothing pending: RECOVERED once" test "$rc/$(alerts RECOVERED)" = 0/1

debug_file=""
echo "9. syntax of every script"
for s in "$here"/*.sh; do check "bash -n $(basename "$s")" bash -n "$s"; done

echo
echo "selftest: $pass passed, $fail failed"
[ "$fail" = 0 ]
