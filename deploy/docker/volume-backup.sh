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
#   volume-backup.sh import <file> <sha256>  by hand: an encrypted backup into a NEW, empty volume, which it then marks:
#                                      production's cutover, or disaster recovery. See import_() below.
#   volume-backup.sh prune-plan        stdin: backup file names → stdout: those retention would delete (no change)
#   volume-backup.sh bootstrap-backup  ONCE, by hand, staging only: the encrypted baseline of the staging volume BEFORE
#                                      its adoption (OD-7, runbook §6.0 S3), the only mode that reads a volume without
#                                      an ENVIRONMENT marker. Changes nothing in the volume. See bootstrap() below.
#
# Settings (environment; deploy/env/docker-backup.env.example):
#   WORKFOLIO_ENVIRONMENT        required; the volume's ENVIRONMENT marker must equal it (environment identity)
#   WORKFOLIO_DATA_VOLUME        required; the Docker volume
#   BACKUP_GPG_PASSPHRASE_FILE   required for backup/verify/restore; root-only, OUTSIDE the volume. Every backup is
#                                encrypted: there is no unencrypted mode.
#   BACKUP_DIR                   default /var/backups/workfolio-docker/<environment> (never production's folder)
#   BACKUP_IMAGE                 default: the image of container insight-workfolio-<environment>-api. For staging and
#                                production it must end in @sha256:<approved digest>.
#   BACKUP_KEEP_DAILY_DAYS=30 BACKUP_KEEP_WEEKLY_WEEKS=12 BACKUP_KEEP_MONTHLY_MONTHS=6
#   WORKFOLIO_BOOTSTRAP_VOLUME   bootstrap-backup only: the explicit opt-in, the volume's name typed again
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
# A malformed value would make every "is it young enough?" test false, and retention would then delete what it must keep.
keep_ok() { [[ $KEEP_D =~ ^[0-9]{1,4}$ && $KEEP_W =~ ^[0-9]{1,4}$ && $KEEP_M =~ ^[0-9]{1,4}$ ]] || die "BACKUP_KEEP_DAILY_DAYS, _WEEKLY_WEEKS and _MONTHLY_MONTHS must be whole numbers (got '$KEEP_D', '$KEEP_W', '$KEEP_M'): nothing backed up or deleted"; }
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
  case $(cd "$DIR" 2> /dev/null && pwd -P || echo "$DIR") in /var/backups/workfolio | /var/backups/workfolio/) die "BACKUP_DIR is the systemd production backup folder" ;; esac
  PASS=${BACKUP_GPG_PASSPHRASE_FILE:-}
  [ -n "$PASS" ] && [ -r "$PASS" ] && [ -s "$PASS" ] || die "BACKUP_GPG_PASSPHRASE_FILE must name a readable, non-empty file"
  docker volume inspect "$VOL" > /dev/null 2>&1 || die "volume $VOL does not exist (nothing is created)"
  IMG=${BACKUP_IMAGE:-$(docker inspect -f '{{.Config.Image}}' "insight-workfolio-$ENV-api" 2>/dev/null || true)}
  [[ $IMG =~ ^ghcr\.io/tffdigital/insight-workfolio-api[:@] ]] || die "no api image: set BACKUP_IMAGE=ghcr.io/tffdigital/insight-workfolio-api@<approved digest> (container insight-workfolio-$ENV-api not found)"
  # This image reads the data and may write the volume: approved bytes only, like compose.yaml's. bootstrap() checks the
  # running api's image itself. The variable is for tests (ci-check.sh), whose images are built and have no digest.
  case $ENV in staging | production)
    [[ $IMG =~ @sha256:[0-9a-f]{64}$ ]] || [ "${1:-}" = bootstrap ] || [ "${BACKUP_IMAGE_BUILT_HERE:-}" = true ] || die "$IMG is not pinned: set BACKUP_IMAGE=ghcr.io/tffdigital/insight-workfolio-api@<approved digest>" ;;
  esac
  mkdir -p "$DIR"; chmod 700 "$DIR"
  exec 9> "$DIR/.lock"; flock -n 9 || die "another backup or restore of $ENV is running"
  # A run killed without its EXIT trap (SIGKILL, power loss) leaves a plaintext copy in .work-*: removed here, under the lock.
  rm -rf "$DIR"/.work-*
  work=$(mktemp -d "$DIR/.work-XXXXXX"); trap 'rm -rf "$work"' EXIT; trap 'exit 1' INT TERM HUP
  export GNUPGHOME="$work/gnupg"; mkdir -m 700 "$GNUPGHOME"
}
gpg_() { gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$PASS" "$@"; }
# box <docker run args…> -- <shell command>: the api image, no network, bounded memory, never privileged. No container
# log: take() streams the plaintext database through stdout, and Docker would keep it (journald and remote drivers for good).
box() { local a=(); while [ "$1" != -- ]; do a+=("$1"); shift; done; shift
  docker run --rm -i --log-driver none --network none --memory 512m --cpus 0.5 --cap-drop ALL --security-opt no-new-privileges:true \
    "${a[@]}" --entrypoint /bin/sh "$IMG" -c "$1"; }
# Database checks of /tmp/b.db inside the container; prints "migration=<id> users=<n>".
CHECK_JS='import { createDatabase } from "@workfolio/database";
const db = createDatabase({ url: "file:/tmp/b.db" }), one = async (q) => (await db.execute(q)).rows[0]?.[0];
const fail = (m) => { console.error(`NOT USABLE: ${m}`); process.exit(1); };
try {
  const c = await one("PRAGMA integrity_check"); if (c !== "ok") fail(`integrity_check: ${c}`);
  if ((await db.execute("PRAGMA foreign_key_check")).rows.length) fail("foreign_key_check found broken references");
  const m = await one("SELECT max(id) FROM schema_migrations"); if (m == null) fail("no applied migration: not a Workfolio database");
  console.log(`migration=${m} users=${await one("SELECT count(*) FROM users")}`);
} catch (e) { fail(e.message); }'
MARKER_SH='m=$(cat /var/lib/workfolio/ENVIRONMENT 2>/dev/null); [ "$m" = "$WANT" ] || { echo "the volume is marked '"'"'$m'"'"', not $WANT (environment identity)" >&2; exit 1; }'

# take <file name> <shell check run in the container first> <manifest suffix>: a consistent copy while the api runs
# (VACUUM INTO reads through the WAL and writes only the container's /tmp), checked, streamed out, gzip + gpg, decrypted
# again and compared. Sets name. The plaintext copy lives only in $work (0700, removed on exit).
take() {
  local sum; name=$1
  [ ! -e "$DIR/$name" ] || die "$name already exists"
  log "backing up volume $VOL ($ENV) with $IMG"
  box -v "$VOL:/var/lib/workfolio" -e WANT="$ENV" -e CHECK_JS="$CHECK_JS" -- "$2"'
    [ -f /var/lib/workfolio/db/workfolio.db ] || { echo "the volume has no db/workfolio.db" >&2; exit 1; }
    node --input-type=module -e "import { createDatabase } from \"@workfolio/database\";
      await createDatabase({ url: \"file:/var/lib/workfolio/db/workfolio.db\" }).execute(\"VACUUM INTO '"'"'/tmp/b.db'"'"'\")" >&2 &&
    node --input-type=module -e "$CHECK_JS" >&2 && cat /tmp/b.db' > "$work/plain.db" 2> "$work/log" \
    || die "backup of $VOL: $(cat "$work/log")"
  meta=$(grep -o '^migration=.*' "$work/log") || die "no check result: $(cat "$work/log")"
  sum=$(sha256sum < "$work/plain.db" | cut -d' ' -f1)
  gzip -9 -c "$work/plain.db" | gpg_ --symmetric --cipher-algo AES256 --output "$work/$name"
  rm -f "$work/plain.db"
  # What is kept must decrypt back to exactly what was checked.
  [ "$(gpg_ --decrypt "$work/$name" | gunzip | sha256sum | cut -d' ' -f1)" = "$sum" ] || die "the encrypted file does not decrypt to the checked copy"
  printf 'sha256=%s environment=%s volume=%s %s image=%s%s\n' "$sum" "$ENV" "$VOL" "$meta" "$IMG" "$3" > "$work/$name.manifest"
  chmod 600 "$work/$name" "$work/$name.manifest"
  mv "$work/$name.manifest" "$DIR/"; mv "$work/$name" "$DIR/"
  log "BACKUP OK $DIR/$name ($(du -h "$DIR/$name" | cut -f1), $meta, sha256 $sum)"
}

backup() {
  keep_ok; setup
  take "$ENV-$(date -u +%Y%m%dT%H%M%SZ).db.gz.gpg" "$MARKER_SH" ""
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
  box -v "$VOL:/var/lib/workfolio" -e WANT="$ENV" -e SUM="$(sha256sum < "$work/plain.db" | cut -d' ' -f1)" -- "$MARKER_SH"'
    # The only plaintext copy in the volume is the one that becomes the database; any failure removes it.
    t=/var/lib/workfolio/db/workfolio.db.restoring
    mkdir -p "${t%/*}" && umask 077 && trap "rm -f $t*" EXIT && trap "exit 1" INT TERM HUP || exit 1
    rm -f "$t"*; cat > "$t"
    [ "$(sha256sum < "$t" | cut -d" " -f1)" = "$SUM" ] || { echo "RESTORE FAILED, database not touched: the copy did not arrive complete" >&2; exit 1; }
    node --input-type=module - <<'"'JS'"'
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { createDatabase, enableWal } from "@workfolio/database";
const root = "/var/lib/workfolio", db = `${root}/db/workfolio.db`, tmp = `${db}.restoring`;
const fail = (m) => { console.error(`RESTORE FAILED, database not touched: ${m}`); process.exit(1); };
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

# bootstrap-backup: the one encrypted baseline of the staging volume before `preflight.sh adopt-volume staging`
# (OD-7; runbook §6.0 S3). Run by hand only: the timer runs `backup`, which keeps refusing an unmarked volume.
# The settings alone are not trusted: Docker itself must show that this is staging's volume, used by staging's api.
# It refuses unless ALL of these hold:
#   - WORKFOLIO_ENVIRONMENT=staging, and WORKFOLIO_BOOTSTRAP_VOLUME repeats WORKFOLIO_DATA_VOLUME (explicit opt-in);
#   - neither the volume, its Compose project nor its container is named like production (prod);
#   - the volume exists and is not Compose-owned (no labels: staging's was made by hand);
#   - exactly ONE running container uses it, the api service of the one Compose project that uses it, mounting it at
#     /var/lib/workfolio;
#   - no bind mount of that api, at any destination, has a host path that is, contains or is inside the host's
#     /var/lib/workfolio (production's systemd database), as written or with symlinks resolved. Mount information that
#     cannot be read safely, or a mount type other than volume, bind or tmpfs, is refused;
#   - every volume of that api is a plain local one: driver local, no driver options (they can point it at a host path),
#     scope local, stored in Docker's own folder <DockerRootDir>/volumes/<name>/_data, which must not overlap production's;
#   - that api runs ghcr.io/tffdigital/insight-workfolio-api:sha-<40 hex>, and the image's baked BUILD_COMMIT is that commit;
#     the backup runs with exactly that image (BACKUP_IMAGE may only repeat it);
#   - that api's own settings are not production's: WORKFOLIO_ENVIRONMENT unset or staging, no
#     WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true, not production's OneDrive or Graph folder (only these names are read);
#   - the volume has db/workfolio.db with applied migrations, and NO ENVIRONMENT marker (a marked volume: use backup);
#   - no baseline exists yet (it is taken once; move an old one aside deliberately to take another).
# The volume is not adopted or written: the copy goes to the container's /tmp, and the marker is checked absent again
# afterwards. The manifest records the pre-adoption state. Off-server upload is not done here (OD-5).
# Recovery: verify works as for any backup. restore needs the marker, so it only runs after adopt-volume staging.
UNMARKED_SH='[ ! -e /var/lib/workfolio/ENVIRONMENT ] || { echo "the volume is already marked '"'"'$(cat /var/lib/workfolio/ENVIRONMENT)'"'"': use backup, not bootstrap-backup" >&2; exit 1; }'
PROD=/var/lib/workfolio # production's systemd database folder, on the host
# exposes <host path>: true if it is, contains or is inside $PROD: as written, with symlinks resolved, or as the same
# folder (or its db/) mounted elsewhere on the host (-ef). Also true if it cannot be resolved. Needs GNU realpath.
exposes() {
  local p q a
  for q in "$PROD" "$(realpath -m -- "$PROD" 2>/dev/null)"; do
    for p in "$(realpath -ms -- "$1" 2>/dev/null)" "$(realpath -m -- "$1" 2>/dev/null)"; do
      [[ $p == /* && $q == /* ]] || return 0
      [[ ${p%/}/ != "${q%/}"/* && ${q%/}/ != "${p%/}"/* ]] || return 0
    done
  done
  a=$p; while [ -n "$a" ]; do [ ! "$a" -ef "$PROD" ] && [ ! "$a" -ef "$PROD/db" ] || return 0; a=${a%/*}; done
  a=$q; while [ ! "${a:-/}" -ef "$p" ]; do [ -n "$a" ] || return 1; a=${a%/*}; done
}
# plain_volume <volume> <Source of its mount>: refuses all but a local volume without options in Docker's own folder.
plain_volume() {
  local m root driver scope at opts bad="volume $1 has metadata that cannot be read safely"
  local re='^([^|]+)\|([^|]+)\|([^|]*)\|([^|]*)\|(null|\{.*\})$'
  m=$(docker volume inspect -f '{{.Name}}|{{.Driver}}|{{.Scope}}|{{.Mountpoint}}|{{json .Options}}' "$1" 2>/dev/null) || die "$bad"
  root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null) || die "$bad"
  [[ $m$root != *$'\n'* && $root == /* && $m =~ $re && ${BASH_REMATCH[1]} == "$1" ]] || die "$bad"
  driver=${BASH_REMATCH[2]} scope=${BASH_REMATCH[3]} at=${BASH_REMATCH[4]} opts=${BASH_REMATCH[5]}
  [ "$driver" = local ] || die "volume $1 uses driver '$driver', not a plain local volume"
  [[ $opts == null || $opts == '{}' ]] || die "volume $1 has driver options (it may be backed by a host path), not a plain local volume"
  [[ $scope == local && $at == /* ]] || die "$bad"
  [ "$at" = "${root%/}/volumes/$1/_data" ] && [ "$at" = "$2" ] && ! exposes "$at" \
    && [ "$(realpath -m -- "$at")" = "$(realpath -m -- "$root")/volumes/$1/_data" ] \
    || die "volume $1 is stored at $at, not in Docker's own volume folder"
}
low() { tr '[:upper:]' '[:lower:]' | tr -d ' '; }
bootstrap() {
  local run proj cname cimg svc c mounts envs we type vol src
  [ "$ENV" = staging ] || die "bootstrap-backup is only for the staging volume before its adoption, not WORKFOLIO_ENVIRONMENT=$ENV"
  VOL=${WORKFOLIO_DATA_VOLUME:-}
  [ -n "$VOL" ] && [ "${WORKFOLIO_BOOTSTRAP_VOLUME:-}" = "$VOL" ] \
    || die "bootstrap-backup needs the explicit opt-in WORKFOLIO_BOOTSTRAP_VOLUME=<volume>, equal to WORKFOLIO_DATA_VOLUME"
  [[ $(low <<< "$VOL") != *prod* ]] || die "volume $VOL is named like production's"
  need docker; need realpath
  [ "$(docker volume inspect -f '{{len .Labels}}' "$VOL" 2>/dev/null)" = 0 ] || die "volume $VOL does not exist or is Compose-owned (it has labels): not the hand-made staging volume"
  run=$(docker ps -q --no-trunc --filter "volume=$VOL")
  [ "$(wc -w <<< "$run")" = 1 ] || die "exactly one running container must use $VOL (the staging api); found $(wc -w <<< "$run")"
  proj=$(docker ps -a --filter "volume=$VOL" --format '{{.Label "com.docker.compose.project"}}' | sort -u)
  [ -n "$proj" ] && [ "$(wc -l <<< "$proj")" = 1 ] && [[ $(low <<< "$proj") != *prod* ]] \
    || die "every container on $VOL must belong to one Compose project not named like production; found: ${proj//$'\n'/ }"
  read -r cname cimg svc <<< "$(docker inspect -f '{{.Name}} {{.Config.Image}} {{index .Config.Labels "com.docker.compose.service"}}' "$run")"
  cname=${cname#/}
  [ "$svc" = api ] || die "the container using $VOL ($cname) is not a Compose api service"
  [[ $(low <<< "$cname") != *prod* ]] || die "the container using $VOL ($cname) is named like production's"
  [[ $cimg =~ ^ghcr\.io/tffdigital/insight-workfolio-api:sha-([0-9a-f]{40})(@sha256:[0-9a-f]{64})?$ ]] || die "$cname runs $cimg, not ghcr.io/tffdigital/insight-workfolio-api:sha-<40-hex commit>"
  c=${BASH_REMATCH[1]}
  [ -z "${BACKUP_IMAGE:-}" ] || [ "$BACKUP_IMAGE" = "$cimg" ] || die "BACKUP_IMAGE must be the running api's image $cimg"
  # One line per mount, '|'-separated: a bind mount has no name, and an empty field must not shift the ones after it.
  mounts=$(docker inspect -f '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}{{"\n"}}{{end}}' "$run") || die "cannot read the mounts of $cname"
  # Anything but exactly four fields with the ones its type needs (a path holding '|' or a newline, no mounts) is refused,
  # and so is an unknown type. A tmpfs has no host path; compose's `tmpfs:` is not listed here at all.
  awk -F'|' 'NF != 4 || $1 !~ /^(volume|bind|tmpfs)$/ || ($1 == "tmpfs" && $3 != "") || $4 !~ /^\// || ($1 == "bind" && $3 !~ /^\//) || ($1 == "volume" && ($2 == "" || $3 !~ /^\//)) { bad = 1 } END { exit bad }' <<< "$mounts" \
    || die "$cname has mount information that cannot be read safely"
  awk -F'|' -v v="$VOL" '$1 == "volume" && $2 == v && $4 == "/var/lib/workfolio" { f = 1 } END { exit !f }' <<< "$mounts" \
    || die "$cname does not mount $VOL at /var/lib/workfolio"
  while IFS='|' read -r type vol src _; do
    case $type in
      bind) ! exposes "$src" || die "$cname bind-mounts the host's $src, which exposes $PROD (production's database)" ;;
      volume) plain_volume "$vol" "$src" ;;
    esac
  done <<< "$mounts"
  # Only these non-secret names are kept; nothing else of the container's environment is stored or printed.
  envs=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$run" \
    | awk '/^(WORKFOLIO_ENVIRONMENT|WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE|ONEDRIVE_ROOT_FOLDER|GRAPH_FOLDER|SCREENSHOT_STORAGE)=/') || die "cannot read the settings of $cname"
  ev() { sed -n "s/^$1=//p" <<< "$envs" | tail -1; }
  we=$(ev WORKFOLIO_ENVIRONMENT)
  [ -z "$we" ] || [ "$we" = staging ] || die "$cname runs with WORKFOLIO_ENVIRONMENT=$we"
  [ "$(ev WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE)" != true ] || die "$cname is allowed production's OneDrive folder"
  [ "$(ev ONEDRIVE_ROOT_FOLDER | low)" != insightworkfolio ] || die "$cname uses production's OneDrive folder"
  [ "$(ev SCREENSHOT_STORAGE)" != graph ] || [ "$(ev GRAPH_FOLDER | low)" != workfolioscreenshots ] || die "$cname uses production's Graph folder"
  BACKUP_IMAGE=$cimg; setup bootstrap
  [ "$(box -- 'cat /app/apps/api/BUILD_COMMIT' 2>/dev/null)" = "$c" ] || die "the image $cimg was not built from commit $c (build identity)"
  ! compgen -G "$DIR/$ENV-bootstrap-*.db.gz.gpg" > /dev/null || die "a baseline already exists: $(cd "$DIR" && echo "$ENV"-bootstrap-*.db.gz.gpg). It is taken once."
  local ts; ts=$(date -u +%Y%m%dT%H%M%SZ)
  take "$ENV-bootstrap-$ts.db.gz.gpg" "$UNMARKED_SH" " mode=bootstrap pre_adoption=true marker=none container=$cname project=$proj image_commit=$c"
  box -v "$VOL:/var/lib/workfolio:ro" -- '[ ! -e /var/lib/workfolio/ENVIRONMENT ]' || die "the volume got an ENVIRONMENT marker during the backup"
  log "PRE-ADOPTION BASELINE: $VOL is unchanged and still unmarked. Next: verify, record the sha256, then adopt (runbook §6.0 S5)."
}

# import: the data of an encrypted backup into a new volume (guide §15). It takes
#   - production's own backup, workfolio-<time>.db.gz.gpg (deploy/scripts/backup-db.sh), into production only;
#   - or a backup this script made for the same environment.
# <sha256> is that of the encrypted file, noted where the backup was made. The passphrase is the one it was made with.
# It refuses a volume that holds any file, that any container (running or not) uses, or that is not a plain local volume.
# The volume gets its marker last; on any failure before that, everything written is removed again. Killed outright
# (power loss) it leaves files in the volume, and then every deploy and a second import refuse it: use another new volume.
# The host's /var/lib/workfolio is never opened; the file is only read.
COUNT_JS='import { createDatabase, enableWal, migrationStatus } from "@workfolio/database";
const db = createDatabase({ url: `file:${process.env.DB}` }), rows = async (q) => (await db.execute(q)).rows;
if (process.env.WAL) await enableWal(db);
const s = await migrationStatus(db);
if (s.unknown.length || s.edited.length) { console.error(`NOT USABLE with this image: unknown or edited migrations ${[...s.unknown, ...s.edited].join(" ")}`); process.exit(1); }
for (const { name } of await rows("SELECT name FROM sqlite_master WHERE type = \u0027table\u0027 AND name NOT LIKE \u0027sqlite_%\u0027 ORDER BY name"))
  console.log(`${name}=${(await rows(`SELECT count(*) FROM "${name}"`))[0][0]}`);
db.close();'
IMPORT_SH='v=/var/lib/workfolio; d=$v/db/workfolio.db; t=$d.importing
  no() { echo "IMPORT FAILED, the volume is empty again: $*" >&2; exit 1; }
  left=$(find "$v" -mindepth 1 ! -type d -print -quit) || { echo "the volume cannot be read" >&2; exit 1; }
  [ -z "$left" ] || { echo "the volume is not new: it holds $left" >&2; exit 1; }
  umask 077; done=
  trap "[ -n \"\$done\" ] || rm -f $d $d-* $t $v/ENVIRONMENT" EXIT; trap "exit 1" INT TERM HUP
  mkdir -p "$v/db" && cat > "$t" || no "cannot write"
  [ "$(sha256sum < "$t" | cut -d" " -f1)" = "$SUM" ] || no "the copy did not arrive complete"
  sync "$t" && mv "$t" "$d" || no "cannot rename"
  got=$(DB=$d WAL=1 node --input-type=module -e "$COUNT_JS") || no "cannot count the rows"
  [ "$got" = "$COUNTS" ] || no "row counts differ from the backup"
  (set -C; printf "%s\n" "$WANT" > "$v/ENVIRONMENT") && chmod 0444 "$v/ENVIRONMENT" || no "cannot write the marker"
  done=1'
import_() {
  local file=${1:-} want=${2:-} name time='[0-9]{8}T[0-9]{6}Z\.db\.gz\.gpg$' users at sum counts
  [[ $# = 2 && $want =~ ^[0-9a-f]{64}$ ]] || die "usage: volume-backup.sh import <file> <sha256 of the encrypted file>"
  name=${file##*/}
  if [[ $name =~ ^workfolio-$time ]]; then
    [ "$ENV" = production ] || die "$name is a production backup: only into WORKFOLIO_ENVIRONMENT=production, not $ENV"
  else
    [[ $name =~ ^$ENV-(bootstrap-)?$time ]] || die "$name is not an encrypted backup of $ENV (workfolio-<time>.db.gz.gpg or $ENV-<time>.db.gz.gpg)"
  fi
  [ -f "$file" ] || die "$file does not exist"
  need realpath; setup
  users=$(docker ps -aq --filter "volume=$VOL") || die "cannot list the containers"
  [ -z "$users" ] || die "containers use $VOL (running or stopped): it is not a new volume"
  at=$(docker volume inspect -f '{{.Mountpoint}}' "$VOL") || die "cannot read volume $VOL"
  plain_volume "$VOL" "$at"
  cp "$file" "$work/in.gpg" # what is checked is what is read
  [ "$(sha256sum < "$work/in.gpg" | cut -d' ' -f1)" = "$want" ] || die "$name is not the approved sha256 $want"
  gpg_ --decrypt "$work/in.gpg" 2> "$work/log" | gunzip > "$work/plain.db" || die "cannot decrypt $name: $(cat "$work/log")"
  sum=$(sha256sum < "$work/plain.db" | cut -d' ' -f1)
  box -e CHECK_JS="$CHECK_JS" -- 'cat > /tmp/b.db && node --input-type=module -e "$CHECK_JS"' < "$work/plain.db" > "$work/check" 2>&1 || die "$(cat "$work/check")"
  counts=$(box -e COUNT_JS="$COUNT_JS" -e DB=/tmp/b.db -- 'cat > /tmp/b.db && node --input-type=module -e "$COUNT_JS"' < "$work/plain.db" 2> "$work/log") || die "$(cat "$work/log")"
  log "$name: $(cat "$work/check"), sha256 $want"
  box -v "$VOL:/var/lib/workfolio" -e WANT="$ENV" -e SUM="$sum" -e COUNTS="$counts" -e COUNT_JS="$COUNT_JS" -- "$IMPORT_SH" < "$work/plain.db" || die "import of $name into $VOL"
  log "IMPORTED into $VOL, marked $ENV. Rows per table, the same in the backup and in the volume:"
  while IFS= read -r at; do log "  $at"; done <<< "$counts"
  log "Next: predeploy-check.sh (guide §15). Do not start the api by hand."
}

case ${1:-} in
  import) shift; import_ "$@" ;;
  backup) backup ;;
  verify) verify "${2:-}" ;;
  restore) restore "${2:-}" ;;
  prune-plan) keep_ok; prune_plan ;;
  bootstrap-backup) bootstrap ;;
  *) echo "usage: volume-backup.sh backup | verify <file> | restore <file> | import <file> <sha256> | prune-plan | bootstrap-backup" >&2; exit 2 ;;
esac
