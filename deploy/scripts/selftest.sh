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
# The encrypted backup case runs only where gpg is installed (CI checks that it is). A real OneDrive upload is not exercised.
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
port=$((20000 + RANDOM % 10000)) # below Linux's outgoing ports (from 32768)
pass=0; fail=0
ok() { echo "  PASS: $*"; pass=$((pass + 1)); }
bad() { echo "  FAIL: $*" >&2; fail=$((fail + 1)); [ -n "${SELFTEST_DEBUG:-}" ] && [ -n "${debug_file:-}" ] && [ -f "$debug_file" ] && sed 's/^/      | /' "$debug_file" >&2; return 0; }
debug_file=""
# Permission bits. GNU stat first: on Linux `stat -f` is "file system status", prints to stdout and then fails, so
# trying the BSD/macOS form first would mix its output into the answer.
mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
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
# Never the VPS's own /etc/workfolio/backup.env. Plaintext backups are allowed only because this database is a test one.
export WORKFOLIO_ENV_DIR="$tmp/env" BACKUP_ALLOW_PLAINTEXT=1
# The developer machine's disk usage must not decide these checks (this Mac sits at 95 %).
export DISK_WARN_PERCENT=101 DISK_FAIL_PERCENT=101
mkdir -p "$tmp/data/db" "$tmp/data/secrets" "$tmp/data/tmp/timelapses" "$tmp/backups"
sed -e "s#^PORT=.*#PORT=$port#" \
    -e "s#^DATABASE_URL=.*#DATABASE_URL=file:$WORKFOLIO_DB#" \
    -e "s#^JWT_SECRET=.*#JWT_SECRET=$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')#" \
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
check "backup file exists, mode 600" bash -c "[ -f '$backup' ] && [ '$(mode_of "$backup")' = 600 ]"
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
check "restored file mode 600" test "$(mode_of "$WORKFOLIO_DB")" = 600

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

echo "5b. deploy.sh --rollback: refused while the database is newer or older than the previous release"
# Both releases are this build; a newer database is one that records a migration this build does not know.
root="$tmp/root"; mkdir -p "$root/releases/old/apps" "$root/releases/new/apps"
ln -s "$api" "$root/releases/old/apps/api"; ln -s "$api" "$root/releases/new/apps/api"
ln -s "$root/releases/new" "$root/current"; ln -s "$root/releases/old" "$root/current.previous"
gzip -dc "$backup" > "$tmp/newer.db"
sqlite3 "$tmp/newer.db" "INSERT INTO schema_migrations (id, checksum) VALUES ('9999_from_a_newer_build', 'x');"
sed "s#^DATABASE_URL=.*#DATABASE_URL=file:$tmp/newer.db#" "$WORKFOLIO_API_ENV" > "$tmp/newer.env"
rollback() { set +e; env -u WORKFOLIO_API_DIR WORKFOLIO_ROOT="$root" WORKFOLIO_API_ENV="$tmp/newer.env" WORKFOLIO_DASHBOARD_URL="$WORKFOLIO_API_URL/api/v1/health" "$here/deploy.sh" --rollback > "$tmp/rollback.log" 2>&1; rc=$?; set -e; debug_file="$tmp/rollback.log"; }
if [ "$(id -u)" = 0 ]; then
  echo "  SKIP: deploy.sh refuses to run as root; run the selftest as a normal user for this part"
else
  rollback
  check "newer database: refused, the unknown migration is named, current is not switched" bash -c "[ $rc != 0 ] && grep -q 'UNKNOWN  9999_from_a_newer_build' '$tmp/rollback.log' && grep -q 'Nothing was switched' '$tmp/rollback.log' && [ \"\$(readlink -f '$root/current')\" = '$(readlink -f "$root/releases/new")' ]"
  sqlite3 "$tmp/newer.db" "DELETE FROM schema_migrations WHERE id = '9999_from_a_newer_build';"
  rollback
  check "after the matching backup is restored: rollback switches current and passes the health check" bash -c "[ $rc = 0 ] && [ \"\$(readlink -f '$root/current')\" = '$(readlink -f "$root/releases/old")' ]"
  # --rollback again: the previous release is now the newer one. A database without its last migration stands for that.
  sqlite3 "$tmp/newer.db" "DELETE FROM schema_migrations WHERE id = '$schema';"
  rollback
  check "older database: refused, the pending migration is named, current is not switched" bash -c "[ $rc != 0 ] && grep -q '^PENDING  $schema' '$tmp/rollback.log' && grep -q 'Nothing was switched' '$tmp/rollback.log' && [ \"\$(readlink -f '$root/current')\" = '$(readlink -f "$root/releases/old")' ]"
fi
debug_file=""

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

echo "6b. backups are encrypted or refused (B-20): also for deploy.sh --migrate, which does not load backup.env itself"
mkdir -p "$tmp/env" "$tmp/enc"; openssl rand -base64 32 > "$tmp/pass"; chmod 600 "$tmp/pass"
enc() { env BACKUP_ALLOW_PLAINTEXT=0 WORKFOLIO_BACKUP_DIR="$tmp/enc" "$here/backup-db.sh" > "$tmp/enc.log" 2>&1; }
files() { (cd "$tmp/enc" && ls | sed 's/[0-9]*T[0-9]*Z/X/' | tr '\n' ' '); }
rc=0; enc || rc=$?; check "no backup.env: refused, nothing written" test "$rc $(files)$(grep -c "refusing to write an unencrypted backup" "$tmp/enc.log")" = "1 1"
echo "BACKUP_GPG_PASSPHRASE_FILE=$tmp/missing" > "$tmp/env/backup.env"
rc=0; enc || rc=$?; check "backup.env names an unreadable passphrase file: refused, nothing written" test "$rc $(files)" = "1 "
if command -v gpg > /dev/null; then
  echo "BACKUP_GPG_PASSPHRASE_FILE=$tmp/pass" > "$tmp/env/backup.env"
  rc=0; enc || rc=$?; check "backup.env read by the script itself: only an encrypted file is written" test "$rc $(files)" = "0 workfolio-X.db.gz.gpg "
fi
rm -f "$tmp/env/backup.env"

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

echo "9. syntax of every script"
for s in "$here"/*.sh; do check "bash -n $(basename "$s")" bash -n "$s"; done

echo
echo "selftest: $pass passed, $fail failed"
[ "$fail" = 0 ]
