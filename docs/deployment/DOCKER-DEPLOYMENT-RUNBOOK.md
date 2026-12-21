# Docker deployment runbook (Phase D3)

Date: 2026-12-21. These commands match `main` at `bee6046`: `compose.yaml`, the `deploy/docker/*` overlays and the Hostinger guide.
**Status: documentation only. Nothing in this file has been run against the VPS.**
**Updated 2026-12-21 after the D1–D4 repository implementation.** §6.2 now uses `deploy/docker/predeploy-check.sh` (CI-tested against a live stack). §7a adds the scheduled backup script. §6.0 adds the one-time marker step, which the first deploy of a commit with the new `compose.yaml` needs.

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
| Start or redeploy | Docker Manager → project `insight-workfolio` → **Deploy** | [STATE] | The preferred path. It runs `migrate` first. |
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
docker pull ghcr.io/tffdigital/insight-workfolio-dashboard:sha-<NEW>
```

## 5. Verify after any deploy [RO]

1. All of §3. `health.commit` = the new commit, and `RestartCount` = 0.
2. `docker compose -p $P logs --no-log-prefix migrate` ends with `pending: 0` / `No pending migrations.` or with `APPLIED …` lines.
3. The `WORKFOLIO_MIGRATE_COMMIT` line has been removed from the project variables afterwards (D3 rule).
4. The production health check returns 200.

## 6. Update (redeploy) procedure

### 6.0 First deploy of a commit with the per-environment `compose.yaml` (once)

These are the steps of tracker task H-1. Each one needs approval.
1. Add `WORKFOLIO_ENVIRONMENT=staging` and `WORKFOLIO_DATA_VOLUME=insight-workfolio-data` to the project variables. Without them the deploy stops at rendering, and nothing is touched.
2. Mark the existing staging volume once [STATE: adds one read-only file]:
   ```bash
   docker run --rm --network none -v $V:/var/lib/workfolio --entrypoint /app/apps/api/docker/preflight.sh \
     ghcr.io/tffdigital/insight-workfolio-api:sha-<NEW> adopt-volume staging     # MARKED this volume as staging
   ```
   Without the marker, `migrate` refuses the volume. A refused real deploy also removes the running api (F-13).
3. The dashboard image is now `dashboard:sha-<NEW>-staging`. docker-images.yml publishes it (environment `staging`).
4. The containers get new names (`insight-workfolio-staging-api`), so Compose recreates them. That is a normal redeploy.
5. Run the pre-check (§6.2) and deploy (§6.1 / §6.3).

### 6.1 Without new migrations

1. [RO] `git diff <C> <NEW> -- packages/database/src/migrations.ts | grep -E '^\+ +id: "'` prints nothing.
2. Publish `<NEW>` (§1) [STATE, approval].
3. Run the pre-check (§6.2). It also pulls the images. It is optional for staging and **mandatory for production**.
4. Docker Manager: set the URL to `https://github.com/tffdigital/insight-workfolio/blob/<NEW>/compose.yaml` and `WORKFOLIO_BUILD_COMMIT=<NEW>`, then **Deploy** [STATE].
5. Verify (§5).

### 6.2 Pre-check: the new commit against the live volume, without stopping anything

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
3. Docker Manager: set the URL and `WORKFOLIO_BUILD_COMMIT=<NEW>`, **plus** `WORKFOLIO_MIGRATE_COMMIT=<NEW>`, then Deploy [STATE].
4. Check the `APPLIED …` lines in migrate's log.
5. **Remove `WORKFOLIO_MIGRATE_COMMIT`** and Deploy again [STATE]. This is D3: it should only check and print `pending: 0`.
6. Verify (§5).

## 7. Backup and restore

Use the **CI-tested blocks** in guide §14 exactly as they are. Do not retype them.

| Step | Guide block | Tag |
|---|---|---|
| Set variables | §14, the `V`, `IMG` and `B` block. Use `V=insight-workfolio-data` and `IMG=$IMG` from §0. | [RO] |
| Back up | `ci:backup` (VACUUM INTO, then integrity_check) | [STATE: one new file in `backups/`] |
| Verify | `ci:verify`. It must print `VERIFIED`, the last migration, the user count and the sha256. | [RO] |
| Copy off the VPS | `ci:copy-out`, then `scp` to an owner machine and compare the sha256. **Encrypt it before storing** (`gpg -c`). | [RO for the volume] |
| Restore, step 2 | `ci:stop`. It stops every container that uses `$V`. | [STATE, staging down] |
| Restore, step 3 | `ci:restore`. The old DB moves to `backups/pre-restore-<ts>/`. | [STATE] |
| Restore, step 4 | Deploy in Docker Manager (same commit, or with approval, or the previous commit) | [STATE] |

Until the timer below is installed, back up by hand before every migration and every restore.

## 7a. Scheduled, encrypted backup (`deploy/docker/volume-backup.sh`)

The repository implementation is done and CI-tested (backup while the api runs, gpg check, damaged file refused, wrong environment refused, restore refused while running, restore with the stack stopped, retention). **Installing it is a host change that needs approval (tracker H-2).**

| Step | Command | Tag |
|---|---|---|
| Install the script | `install -m 0755 -o root -g root volume-backup.sh /usr/local/sbin/workfolio-volume-backup` (from the deployed commit) | [STATE] |
| Passphrase | `(umask 077; openssl rand -base64 48 > /etc/workfolio/docker-backup-staging.pass)`, then store a copy in the password manager | [STATE] |
| Settings | `deploy/env/docker-backup.env.example` → `/etc/workfolio/docker-backup-staging.env` (root 0600) | [STATE] |
| Units | `deploy/systemd/workfolio-docker-backup@.service` and `.timer` → `/etc/systemd/system/`, then `systemctl daemon-reload` | [STATE] |
| First run, by hand | `systemctl start workfolio-docker-backup@staging.service; journalctl -u workfolio-docker-backup@staging -n 20` must show `BACKUP OK` | [STATE] |
| Enable | `systemctl enable --now workfolio-docker-backup@staging.timer` (03:15 UTC, after production's 02:30) | [STATE] |
| Verify a backup | `WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=$V BACKUP_GPG_PASSPHRASE_FILE=… workfolio-volume-backup verify <file>` | [RO] |
| Restore | Stop the volume's users (`ci:stop`), then `… workfolio-volume-backup restore <file>`, then deploy in Docker Manager | [STATE, staging down] |

Backups stay in `/var/backups/workfolio-docker/staging/` (root 0700). Each one has a `.manifest` with its sha256, environment, volume, last migration and user count. **No off-server copy until OD-5**: `BACKUP_UPLOAD_CMD` stays unset.

## 8. Rollback

| Situation | Steps |
|---|---|
| Bad deploy, no migration applied | Docker Manager: set the URL and `WORKFOLIO_BUILD_COMMIT` back to the previous commit, then Deploy. First confirm the old tag still exists: `docker manifest inspect ghcr.io/tffdigital/insight-workfolio-api:sha-<OLD> >/dev/null && echo ok` [RO]. |
| Bad deploy after a migration | (1) Restore the backup taken before the migration (§7, restore steps 2–3). (2) Deploy the previous commit, **without** `WORKFOLIO_MIGRATE_COMMIT`. Do not start the api in between. |
| Undo a restore | Stop the volume's users (`ci:stop`), move the three files back from `backups/pre-restore-<ts>/` with a one-off container, then deploy. |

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
