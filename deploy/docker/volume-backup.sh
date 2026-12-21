#!/usr/bin/env bash
# Encrypted backup of ONE Docker data volume of the root compose.yaml, with verify, restore and retention.
# Runs on the VPS as root (it needs the Docker socket), nightly from workfolio-docker-backup@<environment>.timer,
# or by hand. Every database access happens in a one-off container of the api image (no network): the host needs
# no sqlite3, and nothing here can open production's systemd database (/var/lib/workfolio on the host).
#
#   volume-backup.sh backup            consistent copy (VACUUM INTO) → integrity + foreign-key check → gzip + gpg
#                                      → decrypt again and compare the checksum → keep → retention
#   volume-backup.sh verify <file>     read-only: decrypt, compare the checksum, integrity + foreign-key check
#   volume-backup.sh restore <file>    verify, then replace the volume's database; refuses while any container uses
#                                      the volume. The old database is kept in the volume's backups/pre-restore-<time>/
#   volume-backup.sh prune-plan        stdin: backup file names → stdout: those retention would delete (no change)
#
# Settings (environment; deploy/env/docker-backup.env.example):
#   WORKFOLIO_ENVIRONMENT        required; the volume's ENVIRONMENT marker must equal it (environment identity)
#   WORKFOLIO_DATA_VOLUME        required; the Docker volume
#   BACKUP_GPG_PASSPHRASE_FILE   required for backup/verify/restore; root-only, OUTSIDE the volume. Every backup is
#                                encrypted: there is no unencrypted mode.
#   BACKUP_DIR                   default /var/backups/workfolio-docker/<environment> (never production's folder)
#   BACKUP_IMAGE                 default: the image of container insight-workfolio-<environment>-api
#   BACKUP_KEEP_DAILY_DAYS=30 BACKUP_KEEP_WEEKLY_WEEKS=12 BACKUP_KEEP_MONTHLY_MONTHS=6
#   BACKUP_UPLOAD_CMD            empty = no off-server copy. Off-server storage is an owner decision (OD-5): leave it
#                                empty until that is approved. Run as `bash -c "$BACKUP_UPLOAD_CMD" upload <file>`.
# Exit code != 0 on any failure; nothing partial is kept.
# shellcheck disable=SC2016  # the single-quoted scripts run in the container, which expands them
set -euo pipefail
umask 077
die() { echo "FAILED: $*" >&2; exit 1; }
log() { echo "$*"; }
ENV=${WORKFOLIO_ENVIRONMENT:-}
[[ $ENV =~ ^[a-z][a-z0-9-]{1,30}$ ]] || die "set WORKFOLIO_ENVIRONMENT (staging or production)"
DIR=${BACKUP_DIR:-/var/backups/workfolio-docker/$ENV}
KEEP_D=${BACKUP_KEEP_DAILY_DAYS:-30} KEEP_W=${BACKUP_KEEP_WEEKLY_WEEKS:-12} KEEP_M=${BACKUP_KEEP_MONTHLY_MONTHS:-6}
NAME_RE="^$ENV-([0-9]{4})([0-9]{2})([0-9]{2})T[0-9]{6}Z\\.db\\.gz\\.gpg\$"

# Days since 1970-01-01 of a calendar date (H. Hinnant's days_from_civil), in plain bash arithmetic.
days() {
  local y=$((10#$1)) m=$((10#$2)) d=$((10#$3)) era yoe doy doe
  y=$((y - (m <= 2))); era=$((y / 400)); yoe=$((y - era * 400))
  doy=$(((153 * ((m + 9) % 12) + 2) / 5 + d - 1)); doe=$((yoe * 365 + yoe / 4 - yoe / 100 + doy))
  echo $((era * 146097 + doe - 719468))
}

# Retention: every backup younger than KEEP_D days; the oldest backup of each of the last KEEP_W weeks (Monday to
# Sunday, UTC); the oldest of each of the last KEEP_M calendar months; and always the newest. Everything else goes.
prune_plan() {
  local today=${BACKUP_TODAY:-$(date -u +%Y%m%d)} files=() f dn wk mo last_wk=x last_mo=x keep
  local tdn; tdn=$(days "${today:0:4}" "${today:4:2}" "${today:6:2}")
  local twk=$(((tdn + 3) / 7)) tmo=$((10#${today:0:4} * 12 + 10#${today:4:2}))
  while IFS= read -r f; do if [[ $f =~ $NAME_RE ]]; then files+=("$f"); fi; done
  [ "${#files[@]}" -gt 0 ] || return 0
  while IFS= read -r f; do
    [[ $f =~ $NAME_RE ]]
    dn=$(days "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}")
    wk=$(((dn + 3) / 7)) mo=$((10#${BASH_REMATCH[1]} * 12 + 10#${BASH_REMATCH[2]})) keep=
    [ $((tdn - dn)) -lt "$KEEP_D" ] && keep=1
    [ "$wk" != "$last_wk" ] && [ $((twk - wk)) -lt "$KEEP_W" ] && keep=1
    [ "$mo" != "$last_mo" ] && [ $((tmo - mo)) -lt "$KEEP_M" ] && keep=1
    last_wk=$wk last_mo=$mo
    [ -n "$keep" ] || echo "$f"
  done < <(printf '%s\n' "${files[@]}" | sort | sed '$d')
}

need() { command -v "$1" > /dev/null || die "$1 is not installed"; }
setup() {
  need docker; need gpg; need gzip; need sha256sum; need flock
  VOL=${WORKFOLIO_DATA_VOLUME:-}
  [ -n "$VOL" ] || die "set WORKFOLIO_DATA_VOLUME"
  case $DIR in /var/backups/workfolio | /var/backups/workfolio/) die "BACKUP_DIR is the systemd production backup folder" ;; esac
  PASS=${BACKUP_GPG_PASSPHRASE_FILE:-}
  [ -n "$PASS" ] && [ -r "$PASS" ] && [ -s "$PASS" ] || die "BACKUP_GPG_PASSPHRASE_FILE must name a readable, non-empty file"
  docker volume inspect "$VOL" > /dev/null 2>&1 || die "volume $VOL does not exist (nothing is created)"
  IMG=${BACKUP_IMAGE:-$(docker inspect -f '{{.Config.Image}}' "insight-workfolio-$ENV-api" 2>/dev/null || true)}
  [[ $IMG =~ ^ghcr\.io/tffdigital/insight-workfolio-api[:@] ]] || die "no api image: set BACKUP_IMAGE=ghcr.io/tffdigital/insight-workfolio-api:sha-<commit> (container insight-workfolio-$ENV-api not found)"
  mkdir -p "$DIR"; chmod 700 "$DIR"
  exec 9> "$DIR/.lock"; flock -n 9 || die "another backup or restore of $ENV is running"
  work=$(mktemp -d "$DIR/.work-XXXXXX"); trap 'rm -rf "$work"' EXIT
  export GNUPGHOME="$work/gnupg"; mkdir -m 700 "$GNUPGHOME"
}
gpg_() { gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$PASS" "$@"; }
# box <docker run args…> -- <shell command>: the api image, no network, bounded memory, never privileged.
box() { local a=(); while [ "$1" != -- ]; do a+=("$1"); shift; done; shift
  docker run --rm -i --network none --memory 512m --cpus 0.5 --cap-drop ALL --security-opt no-new-privileges:true \
    "${a[@]}" --entrypoint /bin/sh "$IMG" -c "$1"; }
# Database checks of /tmp/b.db inside the container; prints "migration=<id> users=<n>".
CHECK_JS='import { createDatabase } from "@workfolio/database";
const db = createDatabase({ url: "file:/tmp/b.db" }), one = async (q) => (await db.execute(q)).rows[0]?.[0];
const fail = (m) => { console.error(`NOT USABLE: ${m}`); process.exit(1); };
try {
  const c = await one("PRAGMA integrity_check"); if (c !== "ok") fail(`integrity_check: ${c}`);
  if ((await db.execute("PRAGMA foreign_key_check")).rows.length) fail("foreign_key_check found broken references");
  console.log(`migration=${await one("SELECT max(id) FROM schema_migrations")} users=${await one("SELECT count(*) FROM users")}`);
} catch (e) { fail(e.message); }'
MARKER_SH='m=$(cat /var/lib/workfolio/ENVIRONMENT 2>/dev/null); [ "$m" = "$WANT" ] || { echo "the volume is marked '"'"'$m'"'"', not $WANT (environment identity)" >&2; exit 1; }'

backup() {
  setup
  local ts name meta sum
  ts=$(date -u +%Y%m%dT%H%M%SZ); name="$ENV-$ts.db.gz.gpg"
  [ ! -e "$DIR/$name" ] || die "$name already exists"
  log "backing up volume $VOL ($ENV) with $IMG"
  # A consistent copy while the api runs (VACUUM INTO reads through the WAL), checked, then streamed out.
  box -v "$VOL:/var/lib/workfolio" -e WANT="$ENV" -e CHECK_JS="$CHECK_JS" -- "$MARKER_SH"'
    [ -f /var/lib/workfolio/db/workfolio.db ] || { echo "the volume has no db/workfolio.db" >&2; exit 1; }
    node --input-type=module -e "import { createDatabase } from \"@workfolio/database\";
      await createDatabase({ url: \"file:/var/lib/workfolio/db/workfolio.db\" }).execute(\"VACUUM INTO '"'"'/tmp/b.db'"'"'\")" >&2 &&
    node --input-type=module -e "$CHECK_JS" >&2 && cat /tmp/b.db' > "$work/plain.db" 2> "$work/log" \
    || die "backup of $VOL: $(cat "$work/log")"
  meta=$(grep -o '^migration=.*' "$work/log") || die "no check result: $(cat "$work/log")"
  sum=$(sha256sum < "$work/plain.db" | cut -d' ' -f1)
  gzip -9 -c "$work/plain.db" | gpg_ --symmetric --cipher-algo AES256 --output "$work/$name"
  # What is kept must decrypt back to exactly what was checked.
  [ "$(gpg_ --decrypt "$work/$name" | gunzip | sha256sum | cut -d' ' -f1)" = "$sum" ] || die "the encrypted file does not decrypt to the checked copy"
  printf 'sha256=%s environment=%s volume=%s %s image=%s\n' "$sum" "$ENV" "$VOL" "$meta" "$IMG" > "$work/$name.manifest"
  chmod 600 "$work/$name" "$work/$name.manifest"
  mv "$work/$name.manifest" "$DIR/"; mv "$work/$name" "$DIR/"
  log "BACKUP OK $DIR/$name ($(du -h "$DIR/$name" | cut -f1), $meta, sha256 $sum)"
  if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
    log "off-server copy: $BACKUP_UPLOAD_CMD"
    bash -c "$BACKUP_UPLOAD_CMD" upload "$DIR/$name" || die "off-server copy failed (the local backup is kept)"
  fi
  local f
  while IFS= read -r f; do rm -f "$DIR/$f" "$DIR/$f.manifest"; log "retention: removed $f"; done \
    < <(cd "$DIR" && printf '%s\n' "$ENV"-*.db.gz.gpg | prune_plan)
}

# verify_ <file>: leaves the checked plain copy in $work/plain.db and its manifest line in $manifest.
verify_() {
  local file=$1 sum
  [ -f "$file" ] && [ -f "$file.manifest" ] || die "$file or its .manifest does not exist"
  manifest=$(cat "$file.manifest")
  gpg_ --decrypt "$file" 2> "$work/log" | gunzip > "$work/plain.db" || die "cannot decrypt $file: $(cat "$work/log")"
  sum=$(sha256sum < "$work/plain.db" | cut -d' ' -f1)
  [ "sha256=$sum" = "${manifest%% *}" ] || die "checksum differs from the manifest: the file is damaged"
  box -e CHECK_JS="$CHECK_JS" -- 'cat > /tmp/b.db && node --input-type=module -e "$CHECK_JS"' < "$work/plain.db" > "$work/check" 2>&1 \
    || die "$(cat "$work/check")"
  log "VERIFIED $file: $(cat "$work/check"), sha256 $sum"
}
verify() { setup; verify_ "${1:?usage: volume-backup.sh verify <file>}"; }

restore() {
  setup
  local file=${1:?usage: volume-backup.sh restore <file>} running
  verify_ "$file"
  [[ " $manifest " == *" environment=$ENV "* ]] || die "the backup is not from $ENV ($manifest)"
  running=$(docker ps -q --filter "volume=$VOL")
  [ -z "$running" ] || die "containers still use $VOL; stop them first: docker ps -q --filter volume=$VOL | xargs -r docker stop"
  box -v "$VOL:/var/lib/workfolio" -e WANT="$ENV" -e F="restore-$(date -u +%Y%m%dT%H%M%SZ).db" -- "$MARKER_SH"'
    mkdir -p /var/lib/workfolio/backups && (set -C; cat > "/var/lib/workfolio/backups/$F") && exec node --input-type=module - <<'"'JS'"'
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createDatabase, enableWal } from "@workfolio/database";
const root = "/var/lib/workfolio", db = `${root}/db/workfolio.db`, from = `${root}/backups/${process.env.F}`, tmp = `${db}.restoring`;
const fail = (m) => { rmSync(tmp, { force: true }); console.error(`RESTORE FAILED, database not touched: ${m}`); process.exit(1); };
mkdirSync(`${root}/db`, { recursive: true });
copyFileSync(from, tmp);
chmodSync(tmp, 0o600);
const one = (sql) => createDatabase({ url: `file:${tmp}` }).execute(sql).then((r) => r.rows[0][0], (e) => e.message);
const check = await one("PRAGMA integrity_check");
if (check !== "ok") fail(`integrity_check: ${check}`);
if (!(Number(await one("SELECT count(*) FROM schema_migrations")) > 0)) fail("not a Workfolio database");
const aside = `${root}/backups/pre-restore-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`;
mkdirSync(aside, { recursive: true, mode: 0o700 });
for (const x of ["", "-wal", "-shm"]) if (existsSync(db + x)) renameSync(db + x, `${aside}/workfolio.db${x}`);
renameSync(tmp, db);
await enableWal(createDatabase({ url: `file:${db}` }));
console.log(`RESTORED into ${process.env.WANT}; the previous database is in ${aside.slice(root.length + 1)}`);
JS' < "$work/plain.db" || die "restore of $file into $VOL"
  log "Now deploy the same project in Docker Manager (it runs migrate first). Do not docker start the old api."
}

case ${1:-} in
  backup) backup ;;
  verify) verify "${2:-}" ;;
  restore) restore "${2:-}" ;;
  prune-plan) prune_plan ;;
  *) echo "usage: volume-backup.sh backup | verify <file> | restore <file> | prune-plan" >&2; exit 2 ;;
esac
