# Docker deployment runbook (Phase D3)

Date: 2026-12-21. These commands match PR #21 (merged into `main` on 2026-12-23, merge commit `e295163`): `compose.yaml`, the `deploy/docker/*` scripts and overlays and the Hostinger guide. Nothing is deployed; each step on the VPS still needs its own approval.
**Status: documentation only. Nothing in this file has been run against the VPS.**
**Updated 2026-12-21 after the D1–D4 repository implementation and the final documentation audit:**
- §6.0 is the **one** approved order for the first deploy of the per-environment `compose.yaml` (tracker H-1).
- The pre-check (§6.2) is **mandatory for every deploy**, staging included.
- Backups use only the encrypted `deploy/docker/volume-backup.sh` (§7). The guide's plaintext blocks are CI fixtures, not an operator procedure.
- Saving a Docker Manager project's variables or URL **is** a deploy (§0).

**Updated 2026-12-22 (D4 completion, tracker I-14 to I-17):** S1 also reads the volume's driver, options and mountpoint; the `bootstrap-backup` checks and refusal meanings (§6.0 S3); the interrupted-restore warning (§7); the corrected undo of a restore (§8).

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
# The image of staging's api container (running or stopped), pinned. By container, not by tag: an image deployed by digest has
# no local tag. bee6046 gives …@sha256:de043f46623e1ba55dece8148c1fab6ea2c7650f9c0a47bbf2d446e3ba7357fb. No container: type the approved digest.
A=$(docker ps -aq --filter "volume=$V" --filter label=com.docker.compose.service=api | head -1)
IMG=$(docker image inspect -f '{{index .RepoDigests 0}}' "$(docker inspect -f '{{.Image}}' "$A")"); echo "$IMG"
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
docker volume inspect $V --format '{{.Driver}} {{.Scope}} {{json .Options}} {{.Mountpoint}}'   # local local null (or {}) <Docker root>/volumes/insight-workfolio-data/_data
docker info --format '{{.DockerRootDir}}'                # the Docker root in the line above (default /var/lib/docker)
docker network ls --format '{{.Name}}' | xargs -n1 docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'  # subnet clashes
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'                   # RAM evidence for I-6 (one sample; the week is R-1)
free -m; nproc; swapon --show; df -h / /var/lib/docker
ss -ltnp | grep -E ':(3000|3100|3200|4000|4100|4200)\b'
docker image ls ghcr.io/tffdigital/insight-workfolio-api --digests      # rollback candidates on disk
systemctl list-timers --all | grep -E 'workfolio|backup'                                           # which timers really exist (unverified so far)
command -v gpg gzip sha256sum flock jq realpath                                                    # volume-backup.sh and predeploy-check.sh need all six
```

**Positive identification of the staging volume** [RO]. All six must hold before any step of §6.0 changes anything. If one differs, stop.

```bash
A=$(docker ps -q --filter "volume=$V" --filter label=com.docker.compose.service=api)                # the running staging api
docker ps -a --filter "volume=$V" --format '{{.Names}} {{.Label "com.docker.compose.project"}}'    # 1. only project insight-workfolio uses $V
docker inspect -f '{{range .Mounts}}{{.Type}} {{.Name}} {{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' $A   # 2. volume $V -> /var/lib/workfolio; no "bind" line
docker inspect -f '{{.Config.Image}}' $A                                                            # 3. api:sha-<C>: the backup image (§6.0 S2)
curl -s http://127.0.0.1:4100/api/v1/health                                                         # 4. .commit = $C (the commit in 3)
docker run --rm --network none -v $V:/v:ro --entrypoint ls "$(docker inspect -f '{{.Config.Image}}' $A)" -l /v /v/db   # 5. db/workfolio.db present; ENVIRONMENT absent
docker volume inspect -f '{{.Driver}} {{.Scope}} {{json .Options}} {{.Mountpoint}}' $V               # 6. local, local, null or {}, <Docker root>/volumes/$V/_data
```

Check 6 matters because a volume's name proves nothing: the `local` driver can put a named volume on any host folder, production's included. `docker volume create insight-workfolio-data`, as documented, gives a plain volume that passes. The live volume has **not** been inspected yet. If its options are not `null` or `{}`, stop: S3 will refuse it.

---

## R-1. Evidence for the resource limits (tracker I-6) [RO, except the sample file]

The memory and CPU limits in `compose.yaml` are provisional. They are confirmed or changed from one week of measurements on the VPS. Nothing here has been run yet; each run needs the owner's approval, and the sampling writes one file on the host.

**Once, before sampling** [RO]:

```bash
nproc; free -m; swapon --show                                      # the host: 2 vCPU and 8 GiB expected; is there swap?
docker info --format '{{.NCPU}} {{.MemTotal}} {{.CgroupVersion}}'
docker inspect -f '{{.Name}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}}' $(docker compose -p $P ps -aq)
docker compose -p $P exec api node -e "console.log(require('v8').getHeapStatistics().heap_size_limit)"   # the heap Node allows itself inside the 2 GiB limit
```

The third command must print the limits of `compose.yaml` (api `2147483648 2147483648 1000000000 256`). A stack deployed before `memswap_limit` was added prints `-1` or twice the memory as its second number until its next deploy.

**Every 5 minutes for 7 days** [STATE: appends to one root-only file outside the volume]. The week must contain one timelapse encode and one deploy:

```bash
docker stats --no-stream --format '{{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}\t{{.PIDs}}' | sed "s/^/$(date -u +%FT%TZ)\t/" >> /root/workfolio-i6-stats.tsv
free -m | awk -v t="$(date -u +%FT%TZ)" 'NR == 2 { print t "\thost-available-mb\t" $7 }' >> /root/workfolio-i6-stats.tsv
```

**At the end** [RO]:

```bash
docker inspect -f '{{.Name}} OOMKilled={{.State.OOMKilled}} restarts={{.RestartCount}}' $(docker compose -p $P ps -aq)
journalctl -k --since '7 days ago' | grep -i 'out of memory\|oom-kill' | tail
```

**Decision rules** (proposed; the owner confirms them before any limit changes):

| Measured | Change |
|---|---|
| A container's peak memory stays under 50 % of its limit | Lower the limit to about twice the peak |
| Peak over 80 % of the limit, or any `OOMKilled=true` | Raise the limit, or find the leak first |
| api CPU near 100 % of its limit outside timelapse encodes | Raise `cpus` for the api |
| Host "available" memory under 1 GiB in any sample | Lower staging's limits before a production stack is created |
| `swapon --show` prints nothing | `memswap_limit` has no effect on this host; keep it (it costs nothing) |

Two stacks at today's ceilings would be 7 GiB and 3 CPUs on a host with 8 GiB and 2 vCPUs that also runs systemd production, n8n and zoho-workflow. A production stack on Docker therefore needs measured, lower limits first (Stage D).

---

## 1. Build

Images for staging and production are built **only** by `.github/workflows/docker-publish.yml`, never on the VPS.

**Publish** [STATE, GitHub]. This needs the owner's approval in the `docker-publish` environment, and the publishing credential the owner stores there (guide §5). Without that credential the run stops before the push.

```bash
gh workflow run docker-publish.yml --ref main -f sha=<40-hex commit on main with green CI and Security>
gh run watch <run-id>        # [RO] the verify job prints the compose URL and WORKFOLIO_BUILD_COMMIT line
```

A failed run may have pushed one of the two images. Nothing is deployable until the verify job is green. Whoever started the run uses *Re-run failed jobs*; the approver never re-runs it. A version is never used again for another commit (guide §4).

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
docker pull ghcr.io/tffdigital/insight-workfolio-api@<approved api digest>
docker pull ghcr.io/tffdigital/insight-workfolio-dashboard@<approved dashboard digest>
```

The pre-check (§6.2) pulls both images itself, so this step is optional.

## 5. Verify after any deploy [RO]

1. All of §3. `health.commit` = the new commit, and `RestartCount` = 0.
2. `docker compose -p $P logs --no-log-prefix migrate` ends with `pending: 0` / `No pending migrations.` or with `APPLIED …` lines.
3. `WORKFOLIO_MIGRATE_COMMIT` is **not** in the deployed variables. If this deploy applied migrations, the follow-up deploy of §6.3 step 5 is **mandatory**, and verification is complete only after it.
4. The production health check returns 200.
5. The running images are the approved ones. Both digests of the publish run must appear; if not, stop the project and find out why:
   ```bash
   for s in api dashboard; do docker image inspect -f '{{join .RepoDigests " "}}' "$(docker inspect -f '{{.Image}}' "$(docker ps -q -f "label=com.docker.compose.project=$P" -f "label=com.docker.compose.service=$s")")"; done
   ```

## 6. Update (redeploy) procedure

### 6.0 First deploy of the per-environment `compose.yaml` on staging (tracker H-1, once)

`<NEW>` is the commit on `main` that contains PR #21. Its images are the first ones that hold `adopt-volume`. The steps run **in this order**. Each [STATE] step needs its own owner approval, and a step starts only when the previous one has passed. If any step fails, stop. Staging keeps running `bee6046` until S7.

| Step | What | Tag | Passes when |
|---|---|---|---|
| **S1** | Host inventory (R-0), including the **positive identification of the staging volume** | [RO] | All six identification checks hold. Output pasted into the tracker. |
| **S2** | Backup prerequisites and the approved backup image (below) | [RO], then [STATE] for the install | Every prerequisite is met, and the backup image is the one the running staging api uses (R-0 check 3). |
| **S3** | Encrypted **pre-adoption** baseline with `bootstrap-backup`, then verify it (below, and §7b) | [STATE: one encrypted file + manifest on the host; the volume is not changed] | `BACKUP OK …staging-bootstrap-<ts>.db.gz.gpg`, `PRE-ADOPTION BASELINE`, then `VERIFIED …` with the expected last migration and user count. sha256 recorded in the tracker. Needs PR #21 merged (OD-7 is resolved in it). |
| **S4** | Publish the images of `<NEW>` for staging (§1), with separate approval | [STATE, GitHub] | The verify job is green. `api:sha-<NEW>` and `dashboard:sha-<NEW>-staging` exist. |
| **S5** | Adopt the staging volume with the **published** `api:sha-<NEW>` (below) | [STATE: adds one read-only file] | `MARKED this volume as staging` (or `already marked staging`) |
| **S6** | The mandatory pre-check (§6.2) with the complete new variable set | [STATE: pulls images, one temporary container] | Exit 0. Exit 3: back up again (§7), then §6.3. Exit 1: stop. |
| **S7** | **One** approved Docker Manager deployment: the URL, all variables and `WORKFOLIO_BUILD_COMMIT` together (below) | [STATE] | migrate exits 0. api and dashboard are healthy. |
| **S8** | Post-deployment verification (§5) | [RO] | Every point of §5. Production health 200. |

**S2: backup prerequisites** [RO, unless marked]:
- PR #21 is merged. `volume-backup.sh` and `predeploy-check.sh` are copied from `<NEW>` (`raw.githubusercontent.com/tffdigital/insight-workfolio/<NEW>/deploy/docker/…`). Installing `volume-backup.sh` as root 0755 is [STATE].
- `gpg`, `gzip`, `sha256sum`, `flock`, `jq` and GNU `realpath` (coreutils; `bootstrap-backup` needs it) exist on the host (R-0). Installing a missing package is [STATE] and needs approval. **Unverified.**
- The gpg passphrase file `/etc/workfolio/docker-backup-staging.pass` (root 0600, outside the volume, never production's) and its copy in the owner's password manager. Creating it is [STATE], and the owner does it. Without the copy, no backup can be read. The passphrase is the file's **first line**, so the file must not start with a blank line (gpg then refuses, and no backup is made).
- `/var/backups/workfolio-docker/staging/` has room for one backup (`df -h /var/backups`).
- **Approved backup image:** the image of the running staging api, `ghcr.io/tffdigital/insight-workfolio-api:sha-<C>` (R-0 check 3; staging today: `bee6046…`). It is already on the host, so S3 needs nothing published. `bootstrap-backup` takes it from the running api itself and refuses any other `BACKUP_IMAGE`. After S5 the normal `backup` needs `BACKUP_IMAGE=$IMG` until the container `insight-workfolio-staging-api` exists (S7).
- **Off-VPS copy: not available.** The target is owner decision OD-5. Until then the baseline exists only on the VPS. That risk is accepted or rejected by the owner at S3. Do not copy it anywhere ad hoc.

**OD-7 (resolved in the repository, PR #21).** The scheduled `backup` mode checks the volume's `ENVIRONMENT` marker before it reads anything, so it refuses the unmarked staging volume (`the volume is marked '', not staging`), and S5 must not run before a baseline exists. Option (a) was chosen and is implemented: a one-time, opt-in mode `volume-backup.sh bootstrap-backup`, CI-tested (`ci-check.sh` §5e). The guide's plaintext blocks remain not allowed. Changing the order (adopting before the backup) remains **not** an option.

What `bootstrap-backup` checks before it reads anything. It trusts Docker, not only the settings, and refuses unless all hold:
- `WORKFOLIO_ENVIRONMENT=staging`, and the opt-in `WORKFOLIO_BOOTSTRAP_VOLUME` repeats `WORKFOLIO_DATA_VOLUME`. The timer never runs this mode, and the opt-in variable is never put in the timer's settings file.
- Neither the volume, nor the Compose project using it, nor its container is named like production (`prod`). The volume exists and has no labels (staging's was made by hand, R-0).
- **Exactly one running container** uses the volume. It is the `api` service of the **one** Compose project that uses the volume (stopped containers included). It mounts the volume at `/var/lib/workfolio`.
- **No bind mount exposes production** (K-4). The host path of every bind mount of that api, at any container path, must not be the host's `/var/lib/workfolio`, contain it (`/`, `/var`, `/var/lib`) or be inside it. The path is compared as written and with symlinks resolved, and the same folder mounted under another name is recognised. Names that only look alike (`/var/lib/workfolio-other`) are accepted. Mount information that cannot be read safely (K-3) and mount types other than `volume`, `bind` and `tmpfs` are refused.
- **Every volume of that api is plain Docker storage** (K-5): driver `local`, no driver options, scope `local`, stored in `<Docker root>/volumes/<name>/_data`.
- It runs `ghcr.io/tffdigital/insight-workfolio-api:sha-<40 hex>`, and that image's baked `BUILD_COMMIT` is the same commit. The backup runs with exactly that image.
- That api's own settings are not production's: `WORKFOLIO_ENVIRONMENT` unset or `staging`, no `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true`, not production's OneDrive or Graph folder. Only these five names are read; no other value is stored or printed. If the settings cannot be read, it refuses.
- The volume has `db/workfolio.db` with applied migrations and **no** marker (a marked volume: use `backup`), and no baseline exists yet in the backup folder. It is taken once.

It makes the same consistent copy as `backup` (`VACUUM INTO`, which reads through the WAL while the api runs and writes only the container's `/tmp`). Then it checks the copy (`integrity_check`, `foreign_key_check`), encrypts it (gpg AES-256, mandatory) and decrypts it again to compare the sha256. The files are 0600 in a 0700 folder. No plaintext is kept: the work folder is removed on exit, and on the next run if a run was killed. Afterwards it checks that the volume still has no marker. The manifest records the pre-adoption state: `mode=bootstrap pre_adoption=true marker=none container=<name> project=<project> image_commit=<C>`, next to the usual sha256, environment, volume, last migration, user count and image. Retention never deletes a `staging-bootstrap-*` file. There is no off-server copy (OD-5).

**S3: encrypted baseline backup** [STATE]. With PR #21's `volume-backup.sh` installed (S2):

```bash
export WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=$V WORKFOLIO_BOOTSTRAP_VOLUME=$V \
  BACKUP_GPG_PASSPHRASE_FILE=/etc/workfolio/docker-backup-staging.pass
unset BACKUP_IMAGE                           # it takes the running api's own image and refuses another name for it
workfolio-volume-backup bootstrap-backup     # BACKUP OK /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg (…, sha256 …)
                                             # PRE-ADOPTION BASELINE: insight-workfolio-data is unchanged and still unmarked. …
unset WORKFOLIO_BOOTSTRAP_VOLUME
export BACKUP_IMAGE=$IMG                     # verify/restore need an image until insight-workfolio-staging-api exists
workfolio-volume-backup verify /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg   # [RO] VERIFIED …: migration=<last> users=<n>, sha256 …
cat /var/backups/workfolio-docker/staging/staging-bootstrap-<ts>.db.gz.gpg.manifest                     # [RO] paste into the tracker
```

If it refuses, stop and paste its `FAILED:` line into the tracker. Do not work around a refusal. Recovery from this baseline is §7b. A refusal by the checks below happens before the backup folder is opened and changes nothing:

| `FAILED:` line | Meaning | Look at [RO] |
|---|---|---|
| `… bind-mounts the host's <path>, which exposes /var/lib/workfolio (production's database)` | The api mounts a host folder that is, contains or is inside production's | R-0 check 2 |
| `volume <name> uses driver '<driver>', not a plain local volume` | Its data is not in Docker's local storage | R-0 check 6 |
| `volume <name> has driver options (it may be backed by a host path), not a plain local volume` | It was created with `-o …`. The data may be in a host folder. | R-0 check 6 (`Options`) |
| `volume <name> is stored at <path>, not in Docker's own volume folder` | The mountpoint is not `<Docker root>/volumes/<name>/_data`, or that `volumes` folder is a symlink | R-0 check 6, `docker info`, `ls -ld <Docker root>/volumes` |
| `volume <name> has metadata that cannot be read safely` | `docker volume inspect` or `docker info` failed, or gave an unexpected answer | Run both by hand |
| `… has mount information that cannot be read safely`, `cannot read the mounts of …` | A path holds `\|` or a newline, the mount type is unknown, or `docker inspect` failed | R-0 check 2 |
| `cannot read the settings of …` | `docker inspect` failed. Production's settings could not be ruled out. | Do not print `.Config.Env` (§0). Check that the container still runs. |

**S5: adopt the volume** [STATE: adds one read-only file]. Only with the image published at S4. `bee6046` and older images do not contain `adopt-volume`:

```bash
docker run --rm --network none -v $V:/var/lib/workfolio --entrypoint /app/apps/api/docker/preflight.sh \
  ghcr.io/tffdigital/insight-workfolio-api@<NEW's approved api digest> adopt-volume staging        # MARKED this volume as staging
```

Without the marker, the pre-check and `migrate` refuse the volume. A refused real deploy also removes the running api (F-13). That is why S6 comes before S7.

**S7: the one deployment.** Prepare the complete variable set first: today's variables, plus `WORKFOLIO_ENVIRONMENT=staging` and `WORKFOLIO_DATA_VOLUME=insight-workfolio-data`, `WORKFOLIO_BUILD_COMMIT=<NEW>` with its `WORKFOLIO_API_DIGEST` and `WORKFOLIO_DASHBOARD_DIGEST`, and **without** `WORKFOLIO_MIGRATE_COMMIT` (this also closes tracker A-2). S6 must have passed on exactly this set. Then, in one Docker Manager save:
- URL `https://github.com/tffdigital/insight-workfolio/blob/<NEW>/compose.yaml` (form unverified on Hostinger: see guide §6 for the fallback);
- all variables;
- Deploy.

Compose then gives the containers their new names (`insight-workfolio-staging-api`, `…-migrate`) and recreates them. That is expected. If S6 returned exit 3, follow §6.3 instead, which adds `WORKFOLIO_MIGRATE_COMMIT=<NEW>` to this one deployment and makes a follow-up deployment mandatory.

### 6.1 Later deploys without new migrations

1. [RO] `git diff <C> <NEW> -- packages/database/src/migrations.ts | grep -E '^\+ +id: "'` prints nothing.
2. Publish `<NEW>` (§1) [STATE, approval].
3. Run the pre-check (§6.2). It is **mandatory for every deploy, staging included**. Exit 0 is required.
4. Docker Manager, in **one** save: the URL `https://github.com/tffdigital/insight-workfolio/blob/<NEW>/compose.yaml` and `WORKFOLIO_BUILD_COMMIT=<NEW>` with its two digests (and any other variable change already pre-checked), then **Deploy** [STATE].
5. Verify (§5).

### 6.2 Pre-check: the new commit against the live volume, without stopping anything

**Mandatory before every deploy, in every environment, staging included.** No pre-check with exit 0 (or exit 3 followed by §6.3) against the exact variable set means no deploy.

A failed `migrate` during a deploy leaves the stack down (F-13). `deploy/docker/predeploy-check.sh` runs the **new** image's gate first, as a separate one-off container, while the current stack keeps serving. CI (`ci-check.sh`) asserts four things:
- a good configuration passes;
- a `CHANGE_ME`, a missing variable, a wrong project name or a digest no image has is refused;
- the live api is the same running container afterwards;
- no secret value appears in its output.

Two limits of the pre-check:
- It reads `predeploy.env` as Docker Compose reads a `.env` file: a space at the end of a value and an inline ` # note` are dropped. If Docker Manager hands the same text over unchanged, the gate refuses it during the deploy, after the api is removed (`JWT_SECRET`, `API_RATE_LIMIT_PER_MINUTE`, `TIMELAPSE_MIN_FREE_MB` and `REPORT_SCHEDULER_SECONDS` accept no space). Keep every value free of trailing spaces and inline notes.
- Use the `compose.yaml` of the **same commit** as the image. The gate needs `API_HOST_PORT` and `DASHBOARD_HOST_PORT`, which only this commit's file (or a later one) passes to `migrate`; an older file with a newer image is refused.

[STATE: pulls the two images and runs one temporary container. That container reads the DB with SELECTs only and is removed afterwards. It never stops, recreates or migrates anything.]

```bash
umask 077; vi /root/predeploy.env      # the project's variables exactly as they will be deployed (new commit and its two digests)
curl -fsSLo /root/compose.yaml https://raw.githubusercontent.com/tffdigital/insight-workfolio/<NEW>/compose.yaml
bash predeploy-check.sh $P /root/predeploy.env /root/compose.yaml; echo "exit $?"
shred -u /root/predeploy.env
# 0 = deploy will pass; 3 = migrations pending (back up, then approve); 1 = DO NOT DEPLOY, fix what it names
```

- `WORKFOLIO_API_DIGEST` and `WORKFOLIO_DASHBOARD_DIGEST` (`sha256:…`) are in the summary of the publish run. `compose.yaml` names the images by them. A missing one stops every deploy, over SSH and in Docker Manager; one that is not in the repository cannot be pulled, and a dashboard of another environment or commit refuses to start. The check finds all of these while the api still runs. It also refuses a compose file that does not name the digests, which is every release before this change (going back to `bee6046`: §8).
- The script removes the migration approval itself (`WORKFOLIO_MIGRATE_COMMIT=` empty), so it **only checks**, even if the env file still has an approval line.
- It reads **only** the env file. The caller's exported variables are dropped, so the result does not depend on the shell.
- The env file holds secrets. It is root-only and outside any repository, and it is shredded afterwards. The script prints variable names, never values.
- Copy `predeploy-check.sh` from the same commit (`raw.githubusercontent.com/…/<NEW>/deploy/docker/predeploy-check.sh`).

### 6.3 With new migrations

Do steps 1 to 4 in one sitting that does not cross 02:15 UTC: the host's nightly `docker image prune -af` deletes unused images older than a day, which includes the previous release you would go back to. Check that `docker pull` of the previous image still works before you start.

1. Pre-check (§6.2): expect exit 3 with the expected `PENDING` ids.
2. Stop the api (`docker compose -p $P stop api`), then back up and verify (§7) [STATE, downtime starts]. A backup taken while the api runs misses what is written after it, and going back would lose that.
3. Docker Manager, in **one** save: the URL, `WORKFOLIO_BUILD_COMMIT=<NEW>` with its two digests **plus** `WORKFOLIO_MIGRATE_COMMIT=<NEW>`, then Deploy [STATE, approval].
4. Check the `APPLIED …` lines in migrate's log.
5. **Mandatory follow-up deployment** [STATE, approval]: remove `WORKFOLIO_MIGRATE_COMMIT` and save. Saving is a redeploy of the same commit (D3). Run the pre-check on the reduced variable set first: it must exit 0. migrate must then print `pending: 0`. The migration is not finished until this deployment has passed. A stale approval line is never left in place, even though it only works for one commit.
6. Verify (§5).

## 7. Backup and restore (encrypted only)

The only operator procedure is `deploy/docker/volume-backup.sh`. Every backup is gpg-encrypted (AES-256), checked, and decrypted again before it is kept. Every database step runs in a one-off api container without network. Its `backup` and `restore` modes refuse a volume whose `ENVIRONMENT` marker differs from `WORKFOLIO_ENVIRONMENT`, **including an unmarked volume**. The only exception is the one-time `bootstrap-backup` of staging before adoption (§6.0 S3). CI tests backup while the api runs, the gpg round trip, a damaged file (one byte XOR-flipped: always different, always refused, original unchanged), a wrong environment, a restore while running, a restore with the stack stopped, a restore of a damaged or incomplete copy (the volume stays unchanged), retention, a malformed retention setting, a backup killed halfway, a backup during concurrent writes, and the `bootstrap-backup` refusals and recovery (§7b).

**Where plaintext exists.** The helper containers have no Docker log (`--log-driver none`), because the database passes through their output. On the host, a plaintext copy exists only during a run, in a 0700 `.work-*` folder under the backup folder. After a SIGKILL or power loss it stays there until the next run removes it. In the volume, a restore writes one 0600 file, `db/workfolio.db.restoring`, which becomes the database. It is removed on any failure except a SIGKILL or power loss; the next restore then removes it. The replaced database in `backups/pre-restore-<ts>/` is plaintext too.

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
| Restore, step 3 | `workfolio-volume-backup restore <file>`. It must print `RESTORED into staging`. The old DB moves to `backups/pre-restore-<ts>/` inside the volume. **No `RESTORED` line: do not deploy; read the warning below.** | [STATE] |
| Restore, step 4 | Only after `RESTORED`: deploy in Docker Manager (same commit, or with migration approval, or the previous commit). Pre-check first (§6.2). | [STATE] |

Back up by hand before every migration and every restore, also once the timer below is installed.

> **Warning: an interrupted restore.** Restore moves the old database aside and then puts the new one in place. If it is killed between the two (SIGKILL, power loss, Docker stopped), the volume keeps its marker but has **no database**.
> - **Run `restore <file>` again, before any deploy.** It works on a volume without a database.
> - **Never set `WORKFOLIO_MIGRATE_COMMIT` in this state.** `migrate` would create a new, empty database and staging would start on it. The gate also refuses it: with or without the approval, the deploy and the pre-check stop with exit 1, `is marked '…' but has no database`. Images older than this rule stop with exit 3 instead, which here does **not** mean "approve the migration".
> - The old data is not lost: it is in `backups/pre-restore-<ts>/` in the volume.
> - To check [RO]: `docker run --rm --network none -v $V:/v:ro --entrypoint ls $IMG -l /v/db` must list `workfolio.db`.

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
| Settings | `deploy/env/docker-backup.env.example` → `/etc/workfolio/docker-backup-staging.env` (root 0600). Whole numbers only for `BACKUP_KEEP_*`, with no comment on the same line (`30d` or `30 # days` makes every backup refuse). No `WORKFOLIO_ENVIRONMENT` line: it would override the unit's instance name. | [STATE] |
| Units | `deploy/systemd/workfolio-docker-backup@.service` and `.timer` → `/etc/systemd/system/`, then `systemctl daemon-reload` | [STATE] |
| First run, by hand | `systemctl start workfolio-docker-backup@staging.service; journalctl -u workfolio-docker-backup@staging -n 20` must show `BACKUP OK` | [STATE] |
| Enable | `systemctl enable --now workfolio-docker-backup@staging.timer` (03:15 UTC; production's systemd backup timer is documented at 02:30, unverified on the host) | [STATE] |

**A failed nightly backup alerts nobody yet.** The unit has no `OnFailure`, and the monitor does not watch it (tracker K-12, H-3/I-10). Until then, check `systemctl status workfolio-docker-backup@staging.service` and the newest file's date by hand [RO].

**Retention** (one rule, everywhere): every backup of the last 30 days, the oldest of each of the last 12 weeks, the oldest of each of the last 6 months, and always the newest one. Backups live only in `/var/backups/workfolio-docker/<environment>/` (root 0700), never in the volume. Each has a `.manifest` with its sha256, environment, volume, last migration, user count and image.

## 8. Rollback

| Situation | Steps |
|---|---|
| Bad deploy, no migration applied | Pre-check the previous commit (§6.2), then Docker Manager, in one save: the URL, `WORKFOLIO_BUILD_COMMIT` **and both digests** of the previous commit, then Deploy. First confirm the old tag still exists: `docker manifest inspect ghcr.io/tffdigital/insight-workfolio-api:sha-<OLD> >/dev/null && echo ok` [RO]. |
| Back to `bee6046`, the release before the digest rule, no migration applied | The one exception to the rule, with its own owner approval. Its compose file has no digests, so this pre-check refuses it. Use the block below. |
| Bad deploy after a migration | (1) Restore the encrypted backup taken before the migration (§7, restore steps 1–3). (2) Pre-check, then deploy the previous commit, **without** `WORKFOLIO_MIGRATE_COMMIT`. Do not start the api in between. |
| Undo a restore | Stop the volume's users (§7, restore step 2), then run the block below, then deploy (pre-check first). |

**Back to `bee6046`** [STATE]. By then the nightly clean-up may have deleted its images, so fetch them by digest and give them back the tags its compose file uses. `old.env` holds the variables saved before S7; `old.yaml` is that commit's `compose.yaml`.

```bash
O=bee6046069e7e26418a7c0f54d4d6ed6b018e463 r=ghcr.io/tffdigital/insight-workfolio
for x in api@sha256:de043f46623e1ba55dece8148c1fab6ea2c7650f9c0a47bbf2d446e3ba7357fb dashboard@sha256:c3ba8c32b6b8430c42e788e467cb457e4fb8f22f49225e47b7dd0cd93177b073; do
  docker pull "$r-$x" && docker tag "$r-$x" "$r-${x%@*}:sha-$O" || echo "STOP: $x"
done
docker compose -p $P --env-file /root/old.env -f /root/old.yaml up -d --no-build --pull never      # only if no STOP was printed
```

Not rehearsed on a server. The api container then has its old name, so the backup timer does not find its image: until the next deploy, set `BACKUP_IMAGE` in the timer's settings to the api digest above.

**Undo a restore: the move** [STATE]. Only with every user of the volume stopped. It first moves the current database **and** its `-wal` and `-shm` files away together, then moves the old three back. A `-wal` left behind from the other database can damage the one moved in. This block is **not CI-tested** on a volume; rehearse it on a scratch volume first.

```bash
docker run --rm --network none -v $V:/var/lib/workfolio -e R=pre-restore-<ts> --entrypoint /bin/sh $IMG -c '
  set -eu; cd /var/lib/workfolio; [ -f "backups/$R/workfolio.db" ]
  away=backups/undone-$(date -u +%Y%m%dT%H%M%SZ); mkdir -m 700 "$away"
  for x in "" -wal -shm; do [ ! -e "db/workfolio.db$x" ] || mv "db/workfolio.db$x" "$away/"; done
  for x in "" -wal -shm; do [ ! -e "backups/$R/workfolio.db$x" ] || mv "backups/$R/workfolio.db$x" db/; done
  echo "UNDONE: backups/$R is the database again; the restored one is in $away"'
```

No `UNDONE` line: the volume may have no database. Do not deploy. Read `ls -l` of `db/` and `backups/` (R-0 check 5) and finish the move first.

## 9. Troubleshooting

Guide §13 and §17 cover the error strings. Additions:

| Symptom | Likely cause | Action |
|---|---|---|
| `docker compose -p insight-workfolio-staging ps` shows nothing | Wrong project name (F-01) | Use `-p insight-workfolio`. **Do not create a project with that name.** |
| `Pool overlaps with other one on this address space` | Another project (zoho-workflow, n8n) uses the subnet | R-0 subnet list. Set `DOCKER_NETWORK_SUBNET` and `DOCKER_NETWORK_GATEWAY`. |
| `pull access denied` after it used to work | root's GHCR token expired or was replaced (shared with zoho-workflow, F-15) | Owner: a dedicated `read:packages` token (OD-4) |
| API OOM-killed, or production slow during staging work | Memory pressure on the shared 8 GiB host (F-14) | `docker stats --no-stream`, `dmesg -T \| grep -i oom` [RO]. Stop staging (`docker compose -p $P stop`) [STATE] before touching production. |
| `BACKUP_KEEP_DAILY_DAYS, _WEEKLY_WEEKS and _MONTHLY_MONTHS must be whole numbers …` | A retention setting such as `30d` | Correct the settings file (§7a). Nothing was backed up or deleted: run `backup` again. |
| `RESTORE FAILED, database not touched: the copy did not arrive complete` | The helper container or the Docker client was cut off | The old database is still in place. Run `restore` again. |
| Pre-check or deploy refuses with `is marked '…' but has no database` (older images: exit 3 with every migration pending) | The restore was interrupted and the volume has no database | §7 warning. Restore again. Do not approve a migration. |
| Refuses with `files are left in db/ or backups/` | The volume has no marker and no database, but is not new | Wrong volume, or a lost database. Find out what the files are. For a new environment use a new volume. |
| Refuses with `holds a database without any applied migration` (production) | The database file has no tables | Restore a backup. Do not approve a migration. |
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
