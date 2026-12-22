# Docker deployment runbook (Phase D3)

Date: 2026-12-21. These commands match branch `docs/docker-compose-d0` (PR #21, base `main` at `bee6046`): `compose.yaml`, the `deploy/docker/*` scripts and overlays and the Hostinger guide. They apply on the VPS only after PR #21 is merged.
**Status: documentation only. Nothing in this file has been run against the VPS.**
**Updated 2026-12-21 after the D1–D4 repository implementation and the final documentation audit:**
- §6.0 is the **one** approved order for the first deploy of the per-environment `compose.yaml` (tracker H-1).
- The pre-check (§6.2) is **mandatory for every deploy**, staging included.
- Backups use only the encrypted `deploy/docker/volume-backup.sh` (§7). The guide's plaintext blocks are CI fixtures, not an operator procedure.
- Saving a Docker Manager project's variables or URL **is** a deploy (§0).

The detailed reference is still `docs/deployment-hostinger-docker.md` (the "guide"). This runbook:
- corrects its project name (F-01);
- adds the host inventory (R-0) and the pre-check before an update (§6.2);
- collects every command in one place.

## 0. Conventions

Every command is tagged:
- **[RO]**: read-only.
- **[STATE]**: changes state; owner approval is needed for each run on the VPS.
- **[NEVER]**: listed only so you recognise it.

```bash
# VPS, staging. The deployed Docker Manager project is "insight-workfolio" (NOT insight-workfolio-staging).
P=insight-workfolio
V=insight-workfolio-data
C=<40-hex commit currently deployed>          # staging today: bee6046069e7e26418a7c0f54d4d6ed6b018e463
IMG=ghcr.io/tffdigital/insight-workfolio-api:sha-$C
D=/docker/$P                                  # project directory Docker Manager uses (Hostinger API docs; confirm in R-0)
```

**Access.** `tffdigitaladmin` is not in the `docker` group. Run the Docker commands as root, through `sudo` with one command per call, and run `sudo -k` afterwards. `curl` to loopback works without sudo.

**Never print secrets.**
- `docker compose config`, `docker inspect <container>` (its `.Config.Env`) and `printenv` without a variable name all print secret values. Do not run them where the output is logged or shared.
- To check a secret, print its **length** only (§3).
- Never call the Hostinger `vps_docker_get` API: it returns the env in plaintext.

**Every save in Docker Manager is a deploy.** Treat any change to the project's URL or environment variables as a redeploy. There is no "save now, deploy later". So the URL, every variable and `WORKFOLIO_BUILD_COMMIT` change **together, in one approved deployment**, and only after the pre-check (§6.2) has passed against exactly that set of values. Never edit one variable "in advance".

**Two paths that must never be confused:**
- `/var/lib/workfolio/db/workfolio.db` on the **host** is **PRODUCTION**.
- Staging's DB is inside the volume. Reach it only through a one-off container that mounts `$V`.

---

## R-0. Host inventory before any change [RO]

Run this before the first change after a gap. Paste the output into the tracker.

```bash
docker compose version                                   # need ≥ 2.24
systemctl is-enabled docker; systemctl is-active docker  # reboot survival (D2)
ls -la /docker/                                          # Docker Manager project dirs: expect insight-workfolio, zoho-workflow
docker compose ls                                        # projects and their config files
docker volume inspect $V --format '{{.Name}} {{.Labels}} {{.CreatedAt}}'   # labels must stay map[] (not compose-owned)
docker network ls --format '{{.Name}}' | xargs -n1 docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'  # subnet clashes
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'                   # RAM evidence for I-6
free -m; df -h / /var/lib/docker
ss -ltnp | grep -E ':(3000|3100|3200|4000|4100|4200)\b'
docker image ls ghcr.io/tffdigital/insight-workfolio-api --format '{{.Tag}} {{.CreatedSince}}'      # rollback candidates on disk
systemctl list-timers --all | grep -E 'workfolio|backup'                                           # which timers really exist (unverified so far)
command -v gpg gzip sha256sum flock jq                                                             # volume-backup.sh and predeploy-check.sh need all five
```

**Positive identification of the staging volume** [RO]. All five must hold before any step of §6.0 changes anything. If one differs, stop.

```bash
A=$(docker ps -q --filter "volume=$V" --filter label=com.docker.compose.service=api)                # the running staging api
docker ps -a --filter "volume=$V" --format '{{.Names}} {{.Label "com.docker.compose.project"}}'    # 1. only project insight-workfolio uses $V
docker inspect -f '{{range .Mounts}}{{.Name}} -> {{.Destination}}{{"\n"}}{{end}}' $A                # 2. $V -> /var/lib/workfolio; no host path
docker inspect -f '{{.Config.Image}}' $A                                                            # 3. api:sha-<C>: the backup image (§6.0 S2)
curl -s http://127.0.0.1:4100/api/v1/health                                                         # 4. .commit = $C (the commit in 3)
docker run --rm --network none -v $V:/v:ro --entrypoint ls "$(docker inspect -f '{{.Config.Image}}' $A)" -l /v /v/db   # 5. db/workfolio.db present; ENVIRONMENT absent
```

---

## 1. Build

Images for staging and production are built **only** by `.github/workflows/docker-images.yml`, never on the VPS.

**Publish** [STATE, GitHub]. This needs the owner's approval in the `docker-publish` environment.

```bash
gh workflow run docker-images.yml --ref main -f sha=<40-hex commit on main with green docker-stack CI>
gh run watch <run-id>        # [RO] the verify job prints the compose URL and WORKFOLIO_BUILD_COMMIT line
```

**Local build and run** (laptop, its own volume, never the VPS):

```bash
export WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD)
docker compose -p workfolio-local --env-file deploy/docker/local.env \
  -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.local.yaml up -d --build
docker compose -p workfolio-local exec api node dist/cli/create-admin.js --email you@example.com --super-admin
docker compose -p workfolio-local down          # keeps the local volume
```

**Static checks** [RO, local]:

```bash
bash deploy/docker/check-compose.sh && wc -c compose.yaml   # PASS and ≤ 8192
```

## 2. Start, stop, restart (VPS, staging)

| Action | Command | Tag | Note |
|---|---|---|---|
| Start or redeploy | Docker Manager → project `insight-workfolio` → **Deploy** | [STATE] | The preferred path. It runs `migrate` first. Pre-check (§6.2) first, always. |
| Start (SSH fallback) | `cd $D && docker compose -p $P up -d` | [STATE] | Uses the project's own file and `.env`. Confirm both exist in R-0 first. |
| Stop | `docker compose -p $P stop` | [STATE] | Keeps the containers and the volume. |
| Restart the API only | `docker compose -p $P restart api` | [STATE] | Does not run migrate. Safe only when the schema matches the build. |
| Restart the dashboard only | `docker compose -p $P restart dashboard` | [STATE] | Stateless |
| Remove the containers | `docker compose -p $P down` | [STATE] | Keeps the external volume. Prefer `stop`. |

**Do not** use `docker start <api container>` after a restore or a failed deploy. It skips `migrate` and can crash-loop the API (guide §11). Redeploy instead.

## 3. Logs, status, health [RO]

```bash
docker compose -p $P ps -a                                   # api/dashboard "healthy", migrate "exited (0)"
docker compose -p $P logs --no-log-prefix migrate            # preflight / migration outcome
docker compose -p $P logs --tail 200 api                     # add -f to follow
docker compose -p $P logs --tail 100 dashboard
docker inspect --format '{{json .State.Health}}' $(docker compose -p $P ps -q api)
docker inspect --format '{{.RestartCount}}' $(docker compose -p $P ps -q api)    # crash-loop indicator
curl -s  http://127.0.0.1:4100/api/v1/health                 # 200; .commit must equal $C
curl -s  http://127.0.0.1:4100/api/v1/ready                  # 503 until OneDrive is connected (expected)
curl -sI http://127.0.0.1:3100/login                         # 200
docker compose -p $P exec api sh -c 'printf %s "$JWT_SECRET" | wc -c'    # length only, never the value
# after Caddy (F-08):
curl -sI https://workfolio.tffdigital.tech/api/v1/health
curl -sI https://workfolio-app.tffdigital.tech/login
```

Check production after **every** staging action: `curl -sk https://189.72.144.117/api/v1/health` must return 200 [RO].

## 4. Pull updated images

Docker Manager pulls on deploy. Its **Update** action re-pulls the same tags, which changes nothing for commit-pinned tags. To change version, always change the commit (§6).

Pre-pull over SSH, to shorten the deploy window [STATE: downloads only, nothing restarts]:

```bash
docker pull ghcr.io/tffdigital/insight-workfolio-api:sha-<NEW>
docker pull ghcr.io/tffdigital/insight-workfolio-dashboard:sha-<NEW>-staging     # the dashboard tag always names its environment
```

The pre-check (§6.2) pulls both images itself, so this step is optional.

## 5. Verify after any deploy [RO]

1. All of §3. `health.commit` = the new commit, and `RestartCount` = 0.
2. `docker compose -p $P logs --no-log-prefix migrate` ends with `pending: 0` / `No pending migrations.` or with `APPLIED …` lines.
3. `WORKFOLIO_MIGRATE_COMMIT` is **not** in the deployed variables. If this deploy applied migrations, the follow-up deploy of §6.3 step 5 is **mandatory**, and verification is complete only after it.
4. The production health check returns 200.

## 6. Update (redeploy) procedure

### 6.0 First deploy of the per-environment `compose.yaml` on staging (tracker H-1, once)

`<NEW>` is the commit on `main` that contains PR #21. Its images are the first ones that hold `adopt-volume`. The steps run **in this order**. Each [STATE] step needs its own owner approval, and a step starts only when the previous one has passed. If any step fails, stop. Staging keeps running `bee6046` until S7.

| Step | What | Tag | Passes when |
|---|---|---|---|
| **S1** | Host inventory (R-0), including the **positive identification of the staging volume** | [RO] | All five identification checks hold. Output pasted into the tracker. |
| **S2** | Backup prerequisites and the approved backup image (below) | [RO], then [STATE] for the install | Every prerequisite is met, and the backup image is the one the running staging api uses (R-0 check 3). |
| **S3** | Encrypted **pre-adoption** baseline with `bootstrap-backup`, then verify it (below, and §7b) | [STATE: one encrypted file + manifest on the host; the volume is not changed] | `BACKUP OK …staging-bootstrap-<ts>.db.gz.gpg`, `PRE-ADOPTION BASELINE`, then `VERIFIED …` with the expected last migration and user count. sha256 recorded in the tracker. Needs PR #21 merged (OD-7 is resolved in it). |
| **S4** | Publish the images of `<NEW>` for staging (§1), with separate approval | [STATE, GitHub] | The verify job is green. `api:sha-<NEW>` and `dashboard:sha-<NEW>-staging` exist. |
| **S5** | Adopt the staging volume with the **published** `api:sha-<NEW>` (below) | [STATE: adds one read-only file] | `MARKED this volume as staging` (or `already marked staging`) |
| **S6** | The mandatory pre-check (§6.2) with the complete new variable set | [STATE: pulls images, one temporary container] | Exit 0. Exit 3: back up again (§7), then §6.3. Exit 1: stop. |
| **S7** | **One** approved Docker Manager deployment: the URL, all variables and `WORKFOLIO_BUILD_COMMIT` together (below) | [STATE] | migrate exits 0. api and dashboard are healthy. |
| **S8** | Post-deployment verification (§5) | [RO] | Every point of §5. Production health 200. |

**S2: backup prerequisites** [RO, unless marked]:
- PR #21 is merged. `volume-backup.sh` and `predeploy-check.sh` are copied from `<NEW>` (`raw.githubusercontent.com/tffdigital/insight-workfolio/<NEW>/deploy/docker/…`). Installing `volume-backup.sh` as root 0755 is [STATE].
- `gpg`, `gzip`, `sha256sum`, `flock` and `jq` exist on the host (R-0). Installing a missing package is [STATE] and needs approval. **Unverified.**
- The gpg passphrase file `/etc/workfolio/docker-backup-staging.pass` (root 0600, outside the volume, never production's) and its copy in the owner's password manager. Creating it is [STATE], and the owner does it. Without the copy, no backup can be read.
- `/var/backups/workfolio-docker/staging/` has room for one backup (`df -h /var/backups`).
- **Approved backup image:** the image of the running staging api, `ghcr.io/tffdigital/insight-workfolio-api:sha-<C>` (R-0 check 3; staging today: `bee6046…`). It is already on the host, so S3 needs nothing published. `bootstrap-backup` takes it from the running api itself and refuses any other `BACKUP_IMAGE`. After S5 the normal `backup` needs `BACKUP_IMAGE=$IMG` until the container `insight-workfolio-staging-api` exists (S7).
- **Off-VPS copy: not available.** The target is owner decision OD-5. Until then the baseline exists only on the VPS. That risk is accepted or rejected by the owner at S3. Do not copy it anywhere ad hoc.

**OD-7 (resolved in the repository, PR #21).** The scheduled `backup` mode checks the volume's `ENVIRONMENT` marker before it reads anything, so it refuses the unmarked staging volume (`the volume is marked '', not staging`), and S5 must not run before a baseline exists. Option (a) was chosen and is implemented: a one-time, opt-in mode `volume-backup.sh bootstrap-backup`, CI-tested (`ci-check.sh` §5e). The guide's plaintext blocks remain not allowed. Changing the order (adopting before the backup) remains **not** an option.

What `bootstrap-backup` checks before it reads anything. It trusts Docker, not only the settings, and refuses unless all hold:
- `WORKFOLIO_ENVIRONMENT=staging`, and the opt-in `WORKFOLIO_BOOTSTRAP_VOLUME` repeats `WORKFOLIO_DATA_VOLUME`. The timer never runs this mode, and the opt-in variable is never put in the timer's settings file.
- Neither the volume, nor the Compose project using it, nor its container is named like production (`prod`). The volume exists and has no labels (staging's was made by hand, R-0).
- **Exactly one running container** uses the volume. It is the `api` service of the **one** Compose project that uses the volume (stopped containers included). It mounts the volume at `/var/lib/workfolio`, with no bind mount of the host's `/var/lib/workfolio` (production) or a folder in it, at any container path. Mount information that cannot be read safely is refused (K-3).
- It runs `ghcr.io/tffdigital/insight-workfolio-api:sha-<40 hex>`, and that image's baked `BUILD_COMMIT` is the same commit. The backup runs with exactly that image.
- That api's own settings are not production's: `WORKFOLIO_ENVIRONMENT` unset or `staging`, no `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true`, not production's OneDrive or Graph folder. Only these five names are read; no other value is stored or printed.
- The volume has `db/workfolio.db` with applied migrations and **no** marker (a marked volume: use `backup`), and no baseline exists yet in the backup folder. It is taken once.

It makes the same consistent copy as `backup` (`VACUUM INTO`, which reads through the WAL while the api runs and writes only the container's `/tmp`). Then it checks the copy (`integrity_check`, `foreign_key_check`), encrypts it (gpg AES-256, mandatory) and decrypts it again to compare the sha256. The files are 0600 in a 0700 folder. No plaintext is kept: the work folder is removed on exit, and on the next run if a run was killed. Afterwards it checks that the volume still has no marker. The manifest records the pre-adoption state: `mode=bootstrap pre_adoption=true marker=none container=<name> project=<project> image_commit=<C>`, next to the usual sha256, environment, volume, last migration, user count and image. Retention never deletes a `staging-bootstrap-*` file. There is no off-server copy (OD-5).

**S3: encrypted baseline backup** [STATE]. With PR #21's `volume-backup.sh` installed (S2):

```bash
export WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=$V WORKFOLIO_BOOTSTRAP_VOLUME=$V \
  BACKUP_GPG_PASSPHRASE_FILE=/etc/workfolio/docker-backup-staging.pass
workfolio-volume-backup bootstrap-backup     # BACKUP OK /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg (…, sha256 …)
                                             # PRE-ADOPTION BASELINE: insight-workfolio-data is unchanged and still unmarked. …
unset WORKFOLIO_BOOTSTRAP_VOLUME
export BACKUP_IMAGE=$IMG                     # verify/restore need an image until insight-workfolio-staging-api exists
workfolio-volume-backup verify /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg   # [RO] VERIFIED …: migration=<last> users=<n>, sha256 …
cat /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg.manifest                     # [RO] paste into the tracker
```

If it refuses, stop and paste its `FAILED:` line into the tracker. Do not work around a refusal. Recovery from this baseline is §7b.

**S5: adopt the volume** [STATE: adds one read-only file]. Only with the image published at S4. `bee6046` and older images do not contain `adopt-volume`:

```bash
docker run --rm --network none -v $V:/var/lib/workfolio --entrypoint /app/apps/api/docker/preflight.sh \
  ghcr.io/tffdigital/insight-workfolio-api:sha-<NEW> adopt-volume staging        # MARKED this volume as staging
```

Without the marker, the pre-check and `migrate` refuse the volume. A refused real deploy also removes the running api (F-13). That is why S6 comes before S7.

**S7: the one deployment.** Prepare the complete variable set first: today's variables, plus `WORKFOLIO_ENVIRONMENT=staging` and `WORKFOLIO_DATA_VOLUME=insight-workfolio-data`, `WORKFOLIO_BUILD_COMMIT=<NEW>`, and **without** `WORKFOLIO_MIGRATE_COMMIT` (this also closes tracker A-2). S6 must have passed on exactly this set. Then, in one Docker Manager save:
- URL `https://github.com/tffdigital/insight-workfolio/blob/<NEW>/compose.yaml` (form unverified on Hostinger: see guide §6 for the fallback);
- all variables;
- Deploy.

Compose then gives the containers their new names (`insight-workfolio-staging-api`, `…-migrate`) and recreates them. That is expected. If S6 returned exit 3, follow §6.3 instead, which adds `WORKFOLIO_MIGRATE_COMMIT=<NEW>` to this one deployment and makes a follow-up deployment mandatory.

### 6.1 Later deploys without new migrations

1. [RO] `git diff <C> <NEW> -- packages/database/src/migrations.ts | grep -E '^\+ +id: "'` prints nothing.
2. Publish `<NEW>` (§1) [STATE, approval].
3. Run the pre-check (§6.2). It is **mandatory for every deploy, staging included**. Exit 0 is required.
4. Docker Manager, in **one** save: the URL `https://github.com/tffdigital/insight-workfolio/blob/<NEW>/compose.yaml` and `WORKFOLIO_BUILD_COMMIT=<NEW>` (and any other variable change already pre-checked), then **Deploy** [STATE].
5. Verify (§5).

### 6.2 Pre-check: the new commit against the live volume, without stopping anything

**Mandatory before every deploy, in every environment, staging included.** No pre-check with exit 0 (or exit 3 followed by §6.3) against the exact variable set means no deploy.

A failed `migrate` during a deploy leaves the stack down (F-13). `deploy/docker/predeploy-check.sh` runs the **new** image's gate first, as a separate one-off container, while the current stack keeps serving. CI (`ci-check.sh`) asserts four things:
- a good configuration passes;
- a `CHANGE_ME`, a missing variable, a wrong project name or a missing environment image is refused;
- the live api is the same running container afterwards;
- no secret value appears in its output.

[STATE: pulls the two images and runs one temporary container. That container reads the DB with SELECTs only and is removed afterwards. It never stops, recreates or migrates anything.]

```bash
umask 077; vi /root/predeploy.env      # the project's variables exactly as they will be deployed (new WORKFOLIO_BUILD_COMMIT)
curl -fsSLo /root/compose.yaml https://raw.githubusercontent.com/tffdigital/insight-workfolio/<NEW>/compose.yaml
bash predeploy-check.sh $P /root/predeploy.env /root/compose.yaml; echo "exit $?"
shred -u /root/predeploy.env
# 0 = deploy will pass; 3 = migrations pending (back up, then approve); 1 = DO NOT DEPLOY, fix what it names
```

- The script removes the migration approval itself (`WORKFOLIO_MIGRATE_COMMIT=` empty), so it **only checks**, even if the env file still has an approval line.
- It reads **only** the env file. The caller's exported variables are dropped, so the result does not depend on the shell.
- The env file holds secrets. It is root-only and outside any repository, and it is shredded afterwards. The script prints variable names, never values.
- Copy `predeploy-check.sh` from the same commit (`raw.githubusercontent.com/…/<NEW>/deploy/docker/predeploy-check.sh`).

### 6.3 With new migrations

1. Back up and verify (§7) [STATE].
2. Pre-check (§6.2): expect exit 3 with the expected `PENDING` ids.
3. Docker Manager, in **one** save: the URL, `WORKFOLIO_BUILD_COMMIT=<NEW>` **plus** `WORKFOLIO_MIGRATE_COMMIT=<NEW>`, then Deploy [STATE, approval].
4. Check the `APPLIED …` lines in migrate's log.
5. **Mandatory follow-up deployment** [STATE, approval]: remove `WORKFOLIO_MIGRATE_COMMIT` and save. Saving is a redeploy of the same commit (D3). Run the pre-check on the reduced variable set first: it must exit 0. migrate must then print `pending: 0`. The migration is not finished until this deployment has passed. A stale approval line is never left in place, even though it only works for one commit.
6. Verify (§5).

## 7. Backup and restore (encrypted only)

The only operator procedure is `deploy/docker/volume-backup.sh`. Every backup is gpg-encrypted (AES-256), checked, and decrypted again before it is kept. Every database step runs in a one-off api container without network. Its `backup`, `verify` and `restore` modes refuse a volume whose `ENVIRONMENT` marker differs from `WORKFOLIO_ENVIRONMENT`, **including an unmarked volume**. The only exception is the one-time `bootstrap-backup` of staging before adoption (§6.0 S3). CI tests backup while the api runs, the gpg round trip, a damaged file (one byte XOR-flipped: always different, always refused, original unchanged), a wrong environment, a restore while running, a restore with the stack stopped, retention, and every `bootstrap-backup` refusal and its recovery (§7b).

**Not an operator procedure.** The guide's §14 blocks (`ci:backup`, `ci:copy-out` and the rest) write an **unencrypted** database into the volume or the current directory. They remain in the guide because CI runs them as test fixtures. Do not run them on the VPS.

Settings, used by every command below [RO]:

```bash
export WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=$V \
  BACKUP_GPG_PASSPHRASE_FILE=/etc/workfolio/docker-backup-staging.pass
export BACKUP_IMAGE=$IMG     # needed until the container insight-workfolio-staging-api exists (H-1 S7); afterwards the default is that container's image
```

| Step | Command | Tag |
|---|---|---|
| Back up | `workfolio-volume-backup backup`. It prints `BACKUP OK <file> (…, migration=<id> users=<n>, sha256 …)` and applies retention. | [STATE: one new encrypted file in `/var/backups/workfolio-docker/staging/`] |
| Verify | `workfolio-volume-backup verify <file>`. It must print `VERIFIED`, the last migration, the user count and the sha256 of the manifest. | [RO] |
| Off the VPS | **Not available until OD-5.** `BACKUP_UPLOAD_CMD` stays unset. Do not copy backups anywhere ad hoc. | — |
| Restore, step 1 | Verify the file (above). Note its last migration. | [RO] |
| Restore, step 2 | `docker ps -q --filter "volume=$V" \| xargs -r docker stop`. Then `docker ps --filter "volume=$V"` must list nothing. | [STATE, staging down] |
| Restore, step 3 | `workfolio-volume-backup restore <file>`. The old DB moves to `backups/pre-restore-<ts>/` inside the volume. | [STATE] |
| Restore, step 4 | Deploy in Docker Manager (same commit, or with migration approval, or the previous commit). Pre-check first (§6.2). | [STATE] |

Back up by hand before every migration and every restore, also once the timer below is installed.

## 7b. Recovery from the pre-adoption baseline (`staging-bootstrap-*`)

`restore` writes only into a volume marked for its environment, so it **never** writes into the unmarked volume. This is CI-tested. The baseline's manifest says `environment=staging`, so after adoption it restores like any staging backup. CI runs exactly this sequence (`ci-check.sh` §5e).

| Situation | Steps | Tag |
|---|---|---|
| Any time | `workfolio-volume-backup verify <baseline>` must print `VERIFIED` and the manifest's sha256. Compare the sha256 with the one recorded in the tracker at S3. | [RO] |
| Before S5, data damaged | Do **not** restore into the unmarked volume. Stop and get owner approval. Adopt first (S5 needs the image published at S4), then follow the row below. | — |
| After S5 (marked `staging`) | §7 restore steps 2–4 with the baseline file: stop everything on the volume, `workfolio-volume-backup restore <baseline>`, then deploy (pre-check first). The replaced database moves to `backups/pre-restore-<ts>/` in the volume. | [STATE] |
| Bootstrap refuses because a baseline exists | Expected: it is taken once. A new one needs owner approval, and the old file and its manifest moved aside by hand (never deleted). | [STATE] |

## 7a. Scheduled backup (timer, tracker H-2)

Installing the timer is a host change that needs approval. It runs `backup` for one environment, after H-1 (the default image is that of `insight-workfolio-<environment>-api`).

| Step | Command | Tag |
|---|---|---|
| Install the script | `install -m 0755 -o root -g root volume-backup.sh /usr/local/sbin/workfolio-volume-backup` (from the deployed commit). Already done if S2 of §6.0 ran. | [STATE] |
| Passphrase | `(umask 077; openssl rand -base64 48 > /etc/workfolio/docker-backup-staging.pass)`, then the owner stores a copy in the password manager. Already done if S2 ran. | [STATE] |
| Settings | `deploy/env/docker-backup.env.example` → `/etc/workfolio/docker-backup-staging.env` (root 0600) | [STATE] |
| Units | `deploy/systemd/workfolio-docker-backup@.service` and `.timer` → `/etc/systemd/system/`, then `systemctl daemon-reload` | [STATE] |
| First run, by hand | `systemctl start workfolio-docker-backup@staging.service; journalctl -u workfolio-docker-backup@staging -n 20` must show `BACKUP OK` | [STATE] |
| Enable | `systemctl enable --now workfolio-docker-backup@staging.timer` (03:15 UTC; production's systemd backup timer is documented at 02:30, unverified on the host) | [STATE] |

**Retention** (one rule, everywhere): every backup of the last 30 days, the oldest of each of the last 12 weeks, the oldest of each of the last 6 months, and always the newest one. Backups live only in `/var/backups/workfolio-docker/<environment>/` (root 0700), never in the volume. Each has a `.manifest` with its sha256, environment, volume, last migration, user count and image.

## 8. Rollback

| Situation | Steps |
|---|---|
| Bad deploy, no migration applied | Pre-check the previous commit (§6.2), then Docker Manager, in one save: the URL and `WORKFOLIO_BUILD_COMMIT` of the previous commit, then Deploy. First confirm the old tag still exists: `docker manifest inspect ghcr.io/tffdigital/insight-workfolio-api:sha-<OLD> >/dev/null && echo ok` [RO]. |
| Bad deploy after a migration | (1) Restore the encrypted backup taken before the migration (§7, restore steps 1–3). (2) Pre-check, then deploy the previous commit, **without** `WORKFOLIO_MIGRATE_COMMIT`. Do not start the api in between. |
| Undo a restore | Stop the volume's users (§7, restore step 2), move the three files back from `backups/pre-restore-<ts>/` with a one-off container, then deploy. |

## 9. Troubleshooting

Guide §13 and §17 cover the error strings. Additions:

| Symptom | Likely cause | Action |
|---|---|---|
| `docker compose -p insight-workfolio-staging ps` shows nothing | Wrong project name (F-01) | Use `-p insight-workfolio`. **Do not create a project with that name.** |
| `Pool overlaps with other one on this address space` | Another project (zoho-workflow, n8n) uses the subnet | R-0 subnet list. Set `DOCKER_NETWORK_SUBNET` and `DOCKER_NETWORK_GATEWAY`. |
| `pull access denied` after it used to work | root's GHCR token expired or was replaced (shared with zoho-workflow, F-15) | Owner: a dedicated `read:packages` token (OD-4) |
| API OOM-killed, or production slow during staging work | Memory pressure on the shared 8 GiB host (F-14) | `docker stats --no-stream`, `dmesg -T \| grep -i oom` [RO]. Stop staging (`docker compose -p $P stop`) [STATE] before touching production. |
| `/ready` 503, `storage: down` | OneDrive not connected, or the token was revoked | Expected until OAuth. After that, reconnect in Settings. |
| Browser CORS or 401 on refresh | The dashboard image was built for another origin, or `CORS_ORIGINS` is wrong | Check the workflow summary's baked origin. `CORS_ORIGINS` must equal the app origin exactly. |

## 10. Never run on this VPS [NEVER]

- `docker compose down -v` (unneeded, and a bad habit next to non-external volumes)
- `docker volume rm insight-workfolio-data`
- `docker volume prune`, `docker system prune` (any flags), `docker image prune -a`
- Creating a Docker Manager project named `insight-workfolio` (it replaces the live one), or `insight-workfolio-staging` (a second stack on the same volume)
- Deleting the Docker Manager project
- Any command on `/var/lib/workfolio/…` **on the host** (production)
- `systemctl stop|restart workfolio-api|workfolio-dashboard`, or anything that touches n8n or zoho-workflow
- `systemctl reload caddy` (it fails with `admin off`). A restart needs separate approval.
- The guide's §14 `ci:` blocks (plaintext database copies; CI fixtures only). Use `volume-backup.sh` (§7).
- Saving a Docker Manager variable or URL "in advance": every save deploys (§0).
