# Deploying the staging stack with Hostinger Docker Manager

The repository-root `compose.yaml` runs Insight Workfolio **staging** on the production VPS. It runs beside the systemd production and touches none of production's data, ports or folders. Hostinger Docker Manager loads it with **Compose from URL**. It pulls prebuilt images and builds nothing on the VPS.

Every command below is marked **[read-only]** or **[changes state]**. Commands marked **[DESTRUCTIVE]** delete data and are listed only so you can recognise them and avoid them.

## 1. Architecture overview

```
 browser ──https──▶ host Caddy (:443, already production's entry)
                     ├─ workfolio-app.tffdigital.tech ─▶ 127.0.0.1:3100 ─▶ dashboard  (Next.js standalone)
                     └─ workfolio.tffdigital.tech     ─▶ 127.0.0.1:4100 ─▶ api        (NestJS + FFmpeg)
                                                                  ▲ depends_on: service_completed_successfully
                                                                  migrate (one-shot preflight / migrations)
 Docker volume $WORKFOLIO_DATA_VOLUME (external; staging: insight-workfolio-data) ─▶ /var/lib/workfolio in migrate + api
 GHCR: ghcr.io/tffdigital/insight-workfolio-api:sha-<40-hex commit>
       ghcr.io/tffdigital/insight-workfolio-dashboard:sha-<40-hex commit>-<environment>   (API origin baked in)
```

| Service | Does | Restart | Health | Host port |
|---|---|---|---|---|
| `migrate` | Runs once per deploy, then exits. Its script is baked into the api image (`apps/api/docker/preflight.sh`). In order: it checks the build identity, refuses leftover `CHANGE_ME` values, checks storage isolation, checks the volume's environment marker (§8) and validates the full API configuration. Then it either applies migrations, if the deploy approves them, or checks that none are pending. | `no` | its exit code | none |
| `api` | API, starts only after `migrate` exits 0 | `unless-stopped` | `GET /api/v1/health` every 15 s (start period 60 s, 3 retries) | `127.0.0.1:4100` |
| `dashboard` | Web app, starts only once `api` is healthy | `unless-stopped` | `GET /login` every 15 s (start period 30 s, 3 retries) | `127.0.0.1:3100` |

How the stack is kept separate from production and locked down:
- **Ports.** It binds only to loopback, on ports 4100 and 3100. Nothing listens on 80, 443, 3000 or 4000, and Traefik is not used.
- **Storage.** It has its own external volume, its own OneDrive folder and its own secrets.
- **Containers.** Every container has a read-only root filesystem, runs as the non-root user `node`, drops all capabilities and sets `no-new-privileges`. Each has a memory limit (`migrate` 512 MB, `api` 2 GB, `dashboard` 1.5 GB) with no swap on top of it (`memswap_limit` equals the limit, so a container over its limit is stopped instead of swapping the shared host), a CPU limit (`api` 1.0, `dashboard` 0.5, `migrate` 0.5) and a PID limit (256). The memory and CPU numbers are provisional until a week of `docker stats` evidence (I-6; runbook R-1), and logs go to json-file with rotation (5 × 10 MB).
- **One API per database.** Never run this API and the systemd API against the same database file. `api` and `migrate` have fixed names per environment (`insight-workfolio-<environment>-api`), so a second project for the same environment cannot create them, and `migrate` refuses a volume marked for another environment (§8).
- **One file, every environment.** `WORKFOLIO_ENVIRONMENT` and `WORKFOLIO_DATA_VOLUME` have no default (§7). Staging is project `insight-workfolio` on volume `insight-workfolio-data`. Production on Docker, when it is approved, is project `insight-workfolio-prod` on `insight-workfolio-prod-data`, ports 4200 and 3200.

> **Container paths are not host paths.** `/var/lib/workfolio/…` in this guide is the path **inside** the containers. On the host, the staging volume is `/var/lib/docker/volumes/insight-workfolio-data/_data`. **The host's own `/var/lib/workfolio` is the systemd production database.** Never run a host command (`sqlite3`, `cp`, `rm`, a backup) on a container path copied from this guide. Use `deploy/docker/volume-backup.sh` (§14).

The configuration lives in four files:

| Purpose | Files | Who uses them |
|---|---|---|
| **A. Hostinger** | `compose.yaml` (root), `docs/deployment/hostinger-environment-template.txt` | Docker Manager. One file, GHCR images, no `build:` |
| **B. Local development** | `compose.yaml` plus `deploy/docker/compose.build.yaml`, `compose.local.yaml` and `local.env` | developers |
| **C. CI** | `compose.yaml` plus `deploy/docker/compose.build.yaml` and `compose.ci.yaml`, run by `ci-check.sh` and `check-compose.sh` | `.github/workflows/ci.yml`, job `docker-stack` |

B and C are overlays on the same `compose.yaml`, so the service definitions exist only once. The old host Blue/Green file is quarantined in `deploy/docker/legacy/compose.yml`: it is not used, and it refuses to render without an explicit data directory.

## 2. Prerequisites

- **Docker Manager installed** on the VPS: hPanel → VPS → Docker Manager. Hostinger's API reference says Docker Manager is "only available for VPS instances using Docker OS templates". **Never reinstall the VPS with a Docker template to get it: that erases production.** If hPanel offers only the template, stop and ask Hostinger.
- Docker Compose **2.24 or newer** on the VPS. Check with `docker compose version` [read-only].
- Free memory for the containers (limits: api 2 GB, dashboard 1.5 GB, and migrate 512 MB while it runs) and CPU (api 1.0, dashboard 0.5, and migrate 0.5 while it runs). Check with `free -m` and `nproc` [read-only].
- Ports 4100 and 3100 free on loopback. Check with `ss -ltnp | grep -E ':(4100|3100)\b'` [read-only]. It should print nothing.
- A green CI run on the commit you deploy, including the job "Docker images build and compose stack runs".
- An Entra app registration for staging, or staging's redirect URI added to an existing one (§10).

## 3. GitHub repository variable setup

| Name | Kind | Value | Needed |
|---|---|---|---|
| `DOCKER_PUBLIC_API_URL` | Actions **variable** (public, not a secret) | `https://workfolio.tffdigital.tech` | Staging. Optional: it defaults to this value. |
| `DOCKER_PUBLIC_API_URL_PRODUCTION` | Actions **variable** | The production Docker API origin (owner decision OD-3) | Production only. No default: unset, a production run publishes nothing. It must differ from staging's origin. |

The variable is baked into the dashboard image at build time. `deploy/docker/public_api_url.py` refuses these values:
- anything but `https://` plus a DNS name;
- any IP literal;
- wildcard-DNS names;
- the production address `189.72.144.117`, in any spelling;
- the production hostname `srv2130302.hstgr.cloud`.

Changing the origin means building new images. These are repository variables. The one other thing publishing needs is its credential, which belongs to the environment `docker-publish` and not to the repository (§5).

## 4. Docker image publishing

`.github/workflows/docker-publish.yml` runs only by **manual dispatch** from `main` with a full 40-hex SHA. A tag publishes nothing. **Every run then waits for an approval** in the GitHub environment `docker-publish`. Its required reviewer is the owner (`tffdigital-admin`), whoever starts or re-runs the run cannot approve it, and administrators cannot bypass it. It is meant to hold one secret, the publishing credential (§5; not set yet); without it nothing is pushed. Merging to `main` publishes nothing. **Do not run it until the owner approves publishing.** The older `docker-images.yml` stays disabled in the Actions settings; never enable it.

1. Actions → Docker publish → Run workflow. In `sha`, enter the full commit. Choose `environment` (`staging`, the default, or `production`). `version` is optional.
   - **staging** builds both images. The dashboard is tagged `sha-<commit>-staging`.
   - **production** builds **only the dashboard**, tagged `sha-<commit>-production`, with `DOCKER_PUBLIC_API_URL_PRODUCTION` baked in. The api image is the same for every environment, so publish staging for the commit first. Job verify fails if `sha-<commit>` of the api does not exist.
2. Job **resolve** checks these things:
   - the SHA is 40 hex characters and exists in the repository;
   - the latest CI run on `main` for it passed, with every job passed that says something about a server image: lint/test, docker-stack and any job added later. The desktop jobs and the installers do not decide (no desktop code is in an image), and the manual browser suites may be skipped;
   - the latest Security run on `main` for it passed, every job within the last 24 hours. Too old: open that run and use *Re-run all jobs* (possible for 30 days after the run first started);
   - only runs started by a push or by the schedule count. A CI or Security run started by hand (*Run workflow*) does not count, so re-run the existing run instead;
   - the API URL passes the guard;
   - the environment `docker-publish` has a required reviewer, prevents self-review and gives administrators no bypass, and no ref but the branch `main` may use it (a tag entry such as `v*` refuses);
   - the commit is on `main`, and a manual run was started from `main`;
   - a person started the run. A run started or re-run by an app or by another workflow (a login ending in `[bot]`) is refused.
3. **Approval.** The run stops with "Waiting for review". Check the commit and the API origin in the run summary, then use *Review deployments* to approve or reject. Nothing is built or pushed before that. Only one publish runs at a time: a second run waits until the first has finished, also while the first waits for its review, so reject or cancel a run nobody will approve. If several runs wait, GitHub keeps the newest and cancels the others.
4. Job **image** runs once per image (api, dashboard):
   1. It refuses to publish a `sha-` or version tag that already exists (`tag-absent.sh`), so tags are write-once. With a `version`, it also refuses when that version already names another commit on any image (`deploy/docker/version-tag.sh`).
   2. Each image is built once without pushing. The dashboard's bundle is checked: it must contain the approved origin and no production address.
   3. It reads the publishing credential from the environment and logs in to GHCR with it. If the variable or the secret is missing, the job stops here and nothing is pushed.
   4. The CI and Security checks run again, and the approver must be a person other than whoever started or re-ran the run.
   5. Each image is built for `linux/amd64`, with SBOM and provenance, and pushed as `sha-<commit>` (api) or `sha-<commit>-<environment>` (dashboard). No image is ever tagged `latest`. `compose.yaml` pulls the dashboard tag its `WORKFOLIO_ENVIRONMENT` names, so a staging dashboard cannot be deployed as production's.
5. Job **verify** checks the published images:
   - it pulls both images back by digest;
   - each must have exactly one `linux/amd64` manifest;
   - its `org.opencontainers.image.revision` label must equal the commit;
   - the read-only `BUILD_COMMIT` file baked into it must equal the commit.

   It then writes the run summary: both digests, the compose URL pinned to the commit, and the exact `WORKFOLIO_BUILD_COMMIT=`, `WORKFOLIO_API_DIGEST=`, `WORKFOLIO_DASHBOARD_DIGEST=`, `WORKFOLIO_ENVIRONMENT=` and `WORKFOLIO_DATA_VOLUME=` lines to use.

**A run that failed part-way.** The two images are pushed by separate jobs, so a failed run may have pushed one image and not the other.
- Nothing is deployable until job **verify** is green. `compose.yaml` pulls both images of a commit, and `predeploy-check.sh` refuses when one is missing.
- Whoever started the run uses *Re-run failed jobs*. The approver never does: the gate refuses a run whose approver also re-ran it. The job that already pushed is not run again.
- If a job failed **after** its push (its `sha-` tag exists), it cannot be re-run: the tag is write-once. Stop and tell the owner. Do not start a new run for the commit.
- A `version` is never used again for another commit. If a run with a version failed part-way, finish that run. A run for another commit with the same version is refused.

**Older images.** The tag `v0.1.0` (commit `bf238a9`, 2026-12-03) published images from an earlier version of this workflow. Its dashboard was built for the production API. **This stack refuses them**, because they carry no `BUILD_COMMIT` file. Do not use them for staging.

Both images come from one resolved SHA, so they always match. `compose.yaml` enforces that at run time as well.

## 5. GHCR authentication

The packages `insight-workfolio-api` and `insight-workfolio-dashboard` are **private, and stay private** (owner instruction, 2026-12-21). The VPS therefore needs a **dedicated, read-only GHCR token**. Requirements (owner decision OD-4; nothing in this repository creates or stores one):
- A GitHub **classic** personal access token with **`read:packages` only**: no `repo`, no `write:packages`, no `delete:packages`. GitHub Packages does not accept fine-grained tokens.
- It belongs to a **dedicated** account (a machine user, or a member with read access to these two packages only), not to an administrator. Then a leak exposes reading two images and nothing else.
- It has an **expiry** (90 days or less), with a calendar reminder to rotate it. Rotation means a new token, then log in again, then revoke the old one.
- It lives in **one place only**: the VPS registry credential. Never in this repository, a GitHub secret, an environment template, a chat or a log.
- Where it goes, in order of preference:
  - **Registry credential in Docker Manager**: hPanel → Docker Manager → registry credentials, server `ghcr.io`. Hostinger does not document this screen, so confirm it exists.
  - **On the VPS** [changes state]: `docker login ghcr.io -u <machine-user> --password-stdin`, which reads the token from stdin, so it is not in the shell history. This stores it in `/root/.docker/config.json`. That file holds **one** credential per registry for every root-run Compose project, zoho-workflow included (D0 F-15). Read who uses `ghcr.io` there before replacing it [read-only]: `jq '.auths | keys' /root/.docker/config.json`.

To check [read-only]: `docker manifest inspect ghcr.io/tffdigital/insight-workfolio-api:sha-<commit> > /dev/null && echo ok`.

**The publishing credential (write) is a different token.** `docker-publish.yml` pushes with it and with nothing else. The owner sets it; nothing in this repository creates or stores it. **As of this change it is not set, so publishing is closed.** What must be configured, each step with the owner's approval:

| Where | Name | Value |
|---|---|---|
| Environment `docker-publish` → Environment **variables** | `GHCR_PUBLISH_USER` | The login of the account the token belongs to |
| Environment `docker-publish` → Environment **secrets** | `GHCR_PUBLISH_TOKEN` | A classic personal access token with the scope `write:packages` only (it includes reading; no `repo`, no `delete:packages`), with an expiry |
| Environment `docker-publish` → Deployment branches and tags | allowed refs | The branch `main` only. The tag entry `v*` must go: job resolve refuses while any other ref is listed (§4) |
| Each of the two packages → Package settings | "Inherit access from repository" | Off, so that the package's own lists below apply. Switching it off overwrites the package's access lists: read them again straight away, and check that the VPS token above can still pull |
| Each of the two packages → Package settings → Manage access | the account the token belongs to | Role **Write**, on **both** packages. With one only, a run pushes one image and is refused the other |
| Each of the two packages → Package settings → Manage Actions access | this repository | Role **Read** |

- The token belongs to a **dedicated** account whose only write access is to these two packages. It is not the VPS token above, and not an administrator's.
- It is a secret of the **environment** only. Never store it as a repository or organization secret: every workflow on every branch could then read it. An environment secret is given only to a job that names the environment, after the required reviewer has approved that run.
- The last row is what closes the other route. Until the repository's role on both packages is Read, a workflow on any branch that asks for package write access can still publish with the repository's own token, without the approval and without these gates. `docker-publish.yml` itself no longer asks for it.
- Rotation: store the new token in the environment, run one publish, then revoke the old token.

## 6. Hostinger project configuration

| Field | Value |
|---|---|
| Project name | Staging: **`insight-workfolio`** (the deployed project). Production on Docker: `insight-workfolio-prod`. Keep it forever: the commands below use it, and a new project with an existing name **replaces** that project. A second project for the same environment cannot start (fixed container names), and `deploy/docker/predeploy-check.sh` refuses a project name that does not own the volume. |
| Source | **Compose from URL** |
| URL | `https://github.com/tffdigital/insight-workfolio/blob/<40-hex commit>/compose.yaml`. The verify job prints it. This is the form Hostinger's own GitHub Action sends; that Docker Manager accepts it is **unverified** until the first deploy. If hPanel refuses it, use `https://raw.githubusercontent.com/tffdigital/insight-workfolio/<40-hex commit>/compose.yaml`. |
| Environment variables | §7 |

**Do not use the plain repository URL.** Hostinger resolves it to `docker-compose.yaml` on the `master` branch, which this repository does not have. That is what caused "No Docker compose files found".

**Pasting the YAML also works.** Hostinger's API limits both `content` (the compose file) and `environment` (all project variables together) to 8,192 characters each. CI checks `compose.yaml` and the template's paste block against that. However, a pasted file records no commit, so prefer the URL.

**What CI tests, and what only the first real deploy proves.** CI renders and runs this exact file:
- variables reach the containers both when delivered as the project `.env` and as process environment (whichever Docker Manager uses);
- a missing variable fails with a message naming it;
- health checks, `depends_on` conditions, restart policies and the external volume are all used.

Hostinger documents neither its Compose version nor how it stores variables, so the first staging deploy is the final check. §17 lists what to do if it differs.

## 7. Complete environment-variable template

Copy the block between the `8<` markers in **`docs/deployment/hostinger-environment-template.txt`** into the project's environment variables, then replace every `CHANGE_ME`. **Saving the variables deploys the project**: there is no way to save them first and deploy later. So prepare the complete set, pre-check exactly that set (§12, step 3), and change the URL, the variables and `WORKFOLIO_BUILD_COMMIT` together in one approved save. `CHANGE_ME` anywhere in a value, in any letter case, stops the deploy, and `migrate` names the variable. CI fails if the template, `compose.yaml` and the API's own settings (`apps/api/src/config/env.ts`) ever disagree.

**Environment and volume.** `WORKFOLIO_ENVIRONMENT` (`staging` or `production`) and `WORKFOLIO_DATA_VOLUME` (staging: `insight-workfolio-data`) are required and have no default. They choose the dashboard image (`sha-<commit>-<environment>`), the container names and the data volume, and `migrate` checks the volume's marker against `WORKFOLIO_ENVIRONMENT` (§8). Set them once when the project is created and never change them. Staging's existing project gets them once, inside the single deployment of tracker H-1 (runbook `docs/deployment/DOCKER-DEPLOYMENT-RUNBOOK.md` §6.0 S7), never in a save of their own.

**The contract.** Only the variables listed here reach the containers: every setting the API supports, except those fixed or left out on purpose (below). A variable `compose.yaml` does not name is ignored.

**Characters to avoid in values: `$`, `,`, `#`, quotes and spaces** (folder names may contain spaces). Nothing reports the damage, and Hostinger does not document how it stores the values:

| Delivery | What happens |
|---|---|
| Compose reads a `.env` file | `ab$cdEF` arrives as `ab`, and `a #b` as `a`. `'ab$cdEF'` in single quotes arrives whole. |
| Process environment | Every value arrives as it is, so the quotes would become part of the value. |
| Hostinger's own GitHub Action | Its description says that variables are separated "by commas or newlines", so a comma may end a value. |

No quoting is right for all three. The generated secrets (`base64url`, `base64`) contain none of these characters. If a Microsoft or Google secret does, create a new one. That is also why `CORS_ORIGINS` holds only the dashboard origin: `compose.yaml` adds the desktop app's two fixed origins itself.

After the first deploy, compare the stored length of each secret you pasted with the original [read-only, prints a number, never the value]:

```bash
docker compose -p insight-workfolio exec api sh -c 'printf %s "$ONEDRIVE_CLIENT_SECRET" | wc -c'
```

| Variable | Class | Purpose / rule |
|---|---|---|
| `WORKFOLIO_BUILD_COMMIT` | required | Full 40-hex commit. Selects both image tags, and both images refuse to run if their baked commit differs. |
| `JWT_SECRET` | required, **secret** | At least 32 characters, generated for staging only |
| `CORS_ORIGINS` | required | Dashboard origin only (`https://workfolio-app.tffdigital.tech`). `compose.yaml` adds the desktop origins `tauri://localhost` and `http://tauri.localhost`. |
| `DASHBOARD_URL` | required | `https://workfolio-app.tffdigital.tech`. Password-setup links point here. |
| `SCREENSHOT_STORAGE` | required | `onedrive` (staging) or `graph`. `local` is refused in production mode. `google-drive` is **not available yet**: `migrate` refuses it, because no migration lets the database record it and the API would not start. |
| `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_REDIRECT_URI`, `ONEDRIVE_ACCOUNT_EMAIL` | storage: onedrive | All required with `onedrive`. Redirect: `https://workfolio.tffdigital.tech/api/v1/storage/onedrive/oauth/callback` |
| `ONEDRIVE_CLIENT_SECRET`, `ONEDRIVE_TOKEN_KEY` | storage: onedrive, **secret** | Generate `ONEDRIVE_TOKEN_KEY` with `openssl rand -base64 32`. Never reuse production's. |
| `ONEDRIVE_ROOT_FOLDER` | safe default | Default `InsightWorkfolio-Docker`; the template uses `InsightWorkfolio-Staging`. Production's `InsightWorkfolio` is refused. |
| `ONEDRIVE_BACKUP_FOLDER`, `ONEDRIVE_BACKUP_KEEP_DAYS` | optional | Only for the API's `backup-upload` command. Defaults: `db-backups` inside `ONEDRIVE_ROOT_FOLDER`, and never delete |
| `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_DRIVE_ID` | storage: graph | All required with `graph` |
| `GRAPH_CLIENT_SECRET` | storage: graph, **secret** | Exactly one credential: this, or the certificate below |
| `GRAPH_CERT_KEY_PATH`, `GRAPH_CERT_THUMBPRINT` | storage: graph | Certificate instead of a secret. The key file must be in the volume, for example `/var/lib/workfolio/secrets/graph.key` |
| `GRAPH_SITE_ID`, `GRAPH_PERMANENT_DELETE` | storage: graph, optional | API defaults: unset and `false` |
| `GRAPH_FOLDER` | safe default | Default `Workfolio Screenshots Docker`. Production's `Workfolio Screenshots` is refused. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_REDIRECT_URI`, `GOOGLE_DRIVE_ACCOUNT_EMAIL` | storage: google-drive (not available yet) | |
| `GOOGLE_OAUTH_CLIENT_SECRET` | storage: google-drive, **secret** | |
| `GOOGLE_DRIVE_PERMANENT_DELETE` | storage: google-drive, optional | API default `false` |
| `WORKWEEK_START_DAY`, `SCHEDULED_HOURS_PER_DAY`, `OFFLINE_MAX_AGE_DAYS` | attendance policy | API defaults 1 (Monday), 8 and 7. Net time above `SCHEDULED_HOURS_PER_DAY` is overtime, so **use production's values** if staging results must match, and at a cutover (§15). |
| `ACTIVITY_SAMPLE_SECONDS`, `IDLE_THRESHOLD_SECONDS` | monitoring policy | API defaults 15 and 300. They apply until an admin saves monitoring settings in the dashboard. |
| `TIMELAPSE_TTL_HOURS`, `TIMELAPSE_MIN_FREE_MB` | optional | API defaults 24 and 1024 |
| `WORKFOLIO_MIGRATE_COMMIT` | migration-only | Approves migrations for **one** commit (§11 and §12). Any other value is ignored. |
| `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE` | migration-only, default `false` | Production cutover only (§15) |
| `API_HOST_PORT`, `DASHBOARD_HOST_PORT` | safe default | 4100 and 3100, always bound to 127.0.0.1. `migrate` refuses anything but one port number from 1024 to 65535, refuses 4000 and 3000 (systemd production's) and refuses the same port twice. |
| `DOCKER_NETWORK_SUBNET`, `DOCKER_NETWORK_GATEWAY` | safe default | `172.31.252.0/24` and `.1`. The API trusts only this gateway as its proxy. |
| `LOG_LEVEL`, `API_RATE_LIMIT_PER_MINUTE` | optional | API defaults: `info` and 600 requests a minute per session (ten times that per client address). **`0` turns both limits off**; `migrate` and the pre-check then print a `WARNING` and the deploy goes on. Only digits are accepted, so `0` (or `00`) is the one way to write "off". Login, password setup, pairing and token refresh keep their own limits. The counters are in the API's memory: a restart clears them. |
| `REPORT_MAIL_PROVIDER`, `INVITATION_MAIL_PROVIDER`, `MAIL_SENDER` | optional | Mail is off by default (`none`) |
| `MAIL_GRAPH_TENANT_ID`, `MAIL_GRAPH_CLIENT_ID` | mail: graph | Required, with the secret and `MAIL_SENDER`, for `INVITATION_MAIL_PROVIDER=graph` |
| `MAIL_GRAPH_CLIENT_SECRET` | mail: graph, **secret** | |
| `REPORT_SCHEDULER_SECONDS` | optional | API default 300; 0 turns the report scheduler off |
| `WEBSITE_TRACKING_APPROVED`, `WEBSITE_RETENTION_APPROVED` | optional | `false` until HR/Legal approve |
| `DESKTOP_UPDATER_PUBKEY` | optional | The updater **public** key |

**Fixed in `compose.yaml`, not settable:**
- `NODE_ENV=production`, `HOST`, `PORT`, `FFMPEG_PATH`, `TRUST_PROXY`;
- `DATABASE_URL=file:/var/lib/workfolio/db/workfolio.db`;
- `ONEDRIVE_TOKEN_FILE` and `GOOGLE_DRIVE_TOKEN_FILE` under `/var/lib/workfolio/secrets/`;
- `TIMELAPSE_DIR`.

**Left out on purpose:**
- `GRAPH_FOLDER_ID`: it could name production's folder.
- `DATABASE_AUTH_TOKEN`: only for a hosted database, and this stack always uses the file in its volume.
- `SCREENSHOT_LOCAL_DIR`: only for local storage, which production mode refuses.

**Failure behaviour.**
- A missing required variable stops the deploy before anything starts, for example `required variable JWT_SECRET is missing a value: set JWT_SECRET …`.
- An incomplete storage configuration stops `migrate`, naming the variables, for example `Invalid environment configuration: ONEDRIVE_CLIENT_ID: … are all required for OneDrive`.
- Values are never printed. CI checks that no secret appears in any log.
- Leave a variable out rather than leaving it empty: an empty value is refused or treated as unset. It never turns a feature off (`TIMELAPSE_MIN_FREE_MB` and `REPORT_SCHEDULER_SECONDS` need an explicit `0` for that).
- `migrate` also refuses, before the API is started, what the API would only fail on at start (when the previous container is already gone):
  - a host port that is not allowed, or a `WORKFOLIO_DATA_VOLUME` that is a path instead of a volume name;
  - `SCREENSHOT_STORAGE=google-drive`, and a `GRAPH_CERT_KEY_PATH` that names no readable file in the volume;
  - a value still in the template's angle brackets (`<...>`), like a leftover `CHANGE_ME`;
  - `CORS_ORIGINS` entries that are not exactly an origin (`https://host[:port]`, lower case, no path, no trailing slash, no `*`): they would match no browser, and the dashboard would be blocked while the stack looks healthy;
  - a `JWT_SECRET` that is one of the known placeholders or example secrets of this repository, contains a space, or has almost no variety. This is a list of known strings, not a measure of randomness: generate the secret with `openssl rand -base64 48`;
  - development mode (`NODE_ENV` other than `production`) for any environment but `local`: `deploy/docker/compose.local.yaml` must never be applied on a server.

## 8. Docker volume creation

Run once, on the VPS, before the first deploy [changes state, creates an empty volume]:

```bash
docker volume create insight-workfolio-data
docker volume inspect insight-workfolio-data --format '{{.Mountpoint}}'   # [read-only] /var/lib/docker/volumes/insight-workfolio-data/_data
```

Production on Docker uses its own volume, `insight-workfolio-prod-data`, created the same way only at cutover (§15).

Until the volume exists, deploys fail with `external volume "insight-workfolio-data" not found`. Compose never creates or deletes an external volume, so `down -v` keeps it (CI checks this). Hostinger's API describes deleting a project as removing its "volumes", without mentioning external ones, so keep an encrypted backup (§14; an off-VPS copy waits for owner decision OD-5) and do not delete the project.

| Path in the volume (`/var/lib/workfolio/…`) | Contents | Lifecycle |
|---|---|---|
| `db/workfolio.db` (+ `-wal`, `-shm`) | SQLite database | Persistent. Back up (§14). |
| `secrets/onedrive.json`, `secrets/google-drive.json` | Encrypted OAuth connection (refresh token) | Persistent. Recreate by reconnecting. |
| `tmp/timelapses/` | Generated timelapse videos | Cache, expires after 24 h, regenerable |
| `backups/` | Only `pre-restore-<time>/` folders (the database a restore replaced) and the CI fixtures' copies. Operator backups are encrypted and kept on the host, outside the volume (§14). | Remove a `pre-restore-` folder once the restore is confirmed |
| `ENVIRONMENT` | The volume's environment marker (`staging`), read-only | Written once. Never edit it. |

**Environment marker.** `migrate` refuses to touch a volume whose `ENVIRONMENT` file names another environment. So a wrong `WORKFOLIO_DATA_VOLUME` can never point production's settings at staging's data, or the other way round. The rules:
- **A new, empty volume** is marked by the first approved deploy (`new volume: marked as staging` in `migrate`'s log). Not for production: a deploy never creates production's database (§15).
- **A volume with a database but no marker** (staging's volume, created before the marker existed) is refused until it is marked **once** [changes state: adds one file]. Order (runbook `docs/deployment/DOCKER-DEPLOYMENT-RUNBOOK.md` §6.0): positively identify the volume, take and verify an encrypted baseline backup, publish the images of the new commit, **then** adopt with that **published** api image, then pre-check, then deploy. Images of `bee6046` and older do not contain `adopt-volume`:
  ```bash
  docker run --rm --network none -v insight-workfolio-data:/var/lib/workfolio \
    --entrypoint /app/apps/api/docker/preflight.sh ghcr.io/tffdigital/insight-workfolio-api:sha-<new commit> adopt-volume staging
  ```
  It prints `MARKED this volume as staging`. It refuses to change a marker that already exists.

Screenshots are stored in OneDrive or Graph, never on the VPS. The dashboard keeps no state, and its Next.js cache is in tmpfs. Nothing important is written to a container's own filesystem, which is read-only.

**[DESTRUCTIVE], never run on this VPS:**
- `docker volume rm insight-workfolio-data`;
- `docker volume prune -a`;
- `docker system prune -a --volumes`.

The last two delete the volume whenever no container uses it, for example while the stack is stopped.

## 9. Migrations and rollback

Migrations are entries in one file, **`packages/database/src/migrations.ts`**. There is no folder of migration files. To list what a new commit adds, run this in a clone that has both commits [read-only]:

```bash
git diff <deployed commit> <new commit> -- packages/database/src/migrations.ts | grep -E '^\+ +id: "'
```

Each line it prints is a migration that the deploy must approve (§12). No line means none.

| Migration | What it changes | Where it is |
|---|---|---|
| `0037_shift_notifications` | Adds two tables (`shift_notification_settings`, with one row and every reminder off, and `shift_notifications`), three indexes and one trigger. No existing table or row changes. | On `main` |
| `0039_break_cause` | Adds one nullable column, `break_sessions.cause`: `SCREEN_LOCK`, or empty for a break started by hand. Existing breaks stay as they are, with an empty cause. | On `main` since PR #14 (merge `71463d5`). A commit before that does not contain it. |

`0038` is reserved for Leave Management. A database that already has 0039 applies 0038 later, once.

**Which backup covers what.** A database at `0036` gets 0037 and 0039 in one run, and one backup taken before that run covers both. A database already at `0037` needs a new backup before 0039. Otherwise a rollback would also lose what was written since 0037.

**Why an old build stops working after a migration.** Every build refuses to start on a database that records a migration it does not know (`Database has migrations this build does not know (…); refusing to start`). That is deliberate, also when the migration only adds something. There are no down-migrations. **So after a migration, going back to old code always means going back to the old database.**

### Rolling back this Docker stack

| Situation | Action |
|---|---|
| Bad deploy, no migration applied | Redeploy the previous commit: change the URL, `WORKFOLIO_BUILD_COMMIT` **and both digests** to that release's values (its publish run's summary), and run the pre-check first (§12). With the new digests left in place, the new image starts, sees the old commit and refuses, after Compose has removed the running api. Going back to `bee6046`, which has no digests: runbook §8. Published `sha-` tags are never overwritten. |
| Bad deploy after a migration | (1) Restore the encrypted backup taken before the migration (§14, Restore 1 to 3). (2) Deploy the previous commit, without `WORKFOLIO_MIGRATE_COMMIT`. **Do not start `api` between the two.** |
| Remove the staging stack | Run `docker compose -p $P down` [changes state; **keeps the volume**] and remove the Caddy site blocks. Production was never touched. |

**What is lost.** Everything written after the backup: attendance, breaks, leave, settings, users, and the records of screenshots taken since (their files stay in OneDrive without a record). Nothing merges the two databases. Back up right before migrating, in a quiet window, and decide about a rollback early.

### Rolling back the systemd production

For reference: nothing in this guide changes production. It applies there as well, because `main` already contains 0037 and 0039. `deploy/README.md` has the scripts.

**Where production is.** The production build `91d5e3f` ends at `0036_employee_shifts`. Its live database was not inspected for this guide, so check before any release [read-only]:

```bash
sudo -u workfolio sqlite3 /var/lib/workfolio/db/workfolio.db 'SELECT max(id) FROM schema_migrations;'
```

**Before migrating.** `deploy.sh <ref> --migrate` runs `backup-db.sh` first. It reads the passphrase setting in `/etc/workfolio/backup.env` itself, and refuses to write an unencrypted backup. This backup stays only on the VPS. **The first upgrade is an exception:** `deploy.sh` calls the scripts of the release that is running, and `91d5e3f` does not do this yet. For that one deploy, load the settings in the same shell first, as `workfolio`: `set -a; . /etc/workfolio/backup.env; set +a`. Check it with `deploy/scripts/verify-backup.sh`, and keep the file name: it is the only way back.

**Going back**, in this order:
1. As root: `deploy/scripts/restore-db.sh <backup taken before the migration>`. An encrypted backup (`.gpg`) needs the passphrase file: `BACKUP_GPG_PASSPHRASE_FILE=/var/lib/workfolio/secrets/backup-passphrase sudo -E deploy/scripts/restore-db.sh <file>.gpg`. It keeps the current database in `pre-restore-<ts>/` and ends with exit 3 and the API stopped, because the current release sees pending migrations. That is expected here. Do **not** run `--migrate-only`.
2. As `workfolio` (refused as root): `deploy/scripts/deploy.sh --rollback`. If another release was deployed after the migration, this is refused, because the previous release is also newer than the restored database. Deploy the old commit by name instead: `deploy.sh <old commit>`, using the commit `/api/v1/health` showed before the upgrade. That builds the old commit first, so the API stays down longer.
3. Check `/api/v1/health`: it must show the old commit.

`deploy.sh --rollback` without step 1 is refused while the database is newer than the previous release. Nothing is switched, and the current release keeps serving. After step 2 the "previous" release is the newer one, so a second `--rollback` is refused too: its migrations are pending on the restored database and its API would not start. To go forward again, use `deploy.sh <ref> --migrate`.

## 10. DNS and Caddy reverse proxy

### DNS

Owner action, in the `tffdigital.tech` DNS zone. It needs approval, and nothing in this change does it.

| Record | Type | Value | Serves |
|---|---|---|---|
| `workfolio.tffdigital.tech` | A | VPS IPv4 | staging API (baked into the dashboard) |
| `workfolio-app.tffdigital.tech` | A | VPS IPv4 | staging dashboard (**recommended separate name**) |

Two names keep the API and the web app on separate origins, which CI tests end to end in a real browser. Both are under `tffdigital.tech`, so the browser treats them as the same site and credentialed requests work. Add `https://workfolio.tffdigital.tech/api/v1/storage/onedrive/oauth/callback` to the staging Entra app's redirect URIs.

### Caddy

**Documentation only. Do not apply it without approval.** The host Caddy is production infrastructure, and its config runs with `admin off`, so a change needs a restart.

```caddy
workfolio.tffdigital.tech {
    # Screenshot uploads are raw WebP up to 10 MB; the API caps JSON bodies at 1 MB.
    request_body {
        max_size 12MB
    }
    # No `encode` here: API responses can carry credentials.
    reverse_proxy 127.0.0.1:4100 {
        transport http {
            response_header_timeout 60s
        }
        flush_interval -1
    }
    header X-Robots-Tag "noindex, nofollow"
    log
}

workfolio-app.tffdigital.tech {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3100
    # /desktop-downloads/ is not served on staging (optional, D0 F-16).
    header X-Robots-Tag "noindex, nofollow"
    log
}
```

The API block has the same limits as production's (`deploy/caddy/Caddyfile.ip`): a 12 MB body limit for screenshot uploads, a 60 s limit for response headers, and unbuffered streaming for exports and timelapses. Caddy sets `X-Forwarded-For` and `X-Forwarded-Proto` itself and ignores the values a client sends, as long as the global options set no `trusted_proxies` (the default; the Caddyfiles in `deploy/caddy/` set none). Without an `output`, `log` writes to the journal (`journalctl -u caddy`). The same block is in `docs/deployment/DOCKER-ARCHITECTURE.md` §10: change both together.

Never replace production's block. Apply it in a quiet window, in this order:
1. **Back up the live Caddyfile before any edit** [writes one file]: `sudo cp -p /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date -u +%Y%m%dT%H%M%SZ)"`, then note the `sha256sum` of both files (they must be equal). Copy the file that is on the host at that moment, not the repository's `deploy/caddy/` copy: the live file can differ from it. A backup taken after step 2 already holds the new blocks and is not a rollback copy.
2. Append the two blocks to the existing file.
3. Validate it as the `caddy` user with its settings loaded [no service change; may create an empty log file]: `sudo -H -u caddy bash -c 'set -a; . /etc/caddy/workfolio.env; set +a; caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile'` (the same check as `deploy/scripts/install-vps.sh`). As root, it can create a log file that Caddy cannot write.
4. Run `systemctl restart caddy` [changes state, restarts production's TLS entry].

To undo: copy the backup from step 1 back over `/etc/caddy/Caddyfile` (`sudo cp -p`), validate it as in step 3, and restart Caddy.

A later run of `deploy/scripts/install-vps.sh` reinstalls `/etc/caddy/Caddyfile` from the repository and restarts Caddy (whenever `WORKFOLIO_DOMAIN` or `WORKFOLIO_PUBLIC_IP` is set). That removes these two blocks without a warning. Add them again afterwards, starting from a new backup.

Do **not** enable Docker Manager's Traefik, and do not publish 80 or 443 from this stack.

How the containers see Caddy:
- Caddy reaches them through the Docker bridge gateway (`172.31.252.1`). That gateway is the only proxy the API trusts for `X-Forwarded-For`. CI measures this through the published port (`deploy/docker/ci-check.sh`): two client addresses get two rate-limit buckets, and an address a client puts in front of the header is ignored.
- Accepted: a process on the VPS itself also arrives from the gateway, so it can name any client address. That is a process that connects to `127.0.0.1:4100`, or straight to the container's own address on port 4000, and a container that runs with host networking counts as such a process. What it gains: it can avoid, or use up in another address's name, every limit that counts per client address (login, password setup, token refresh, pairing, and the per-address ceiling). The port is on loopback only, containers on other Docker networks cannot reach it, and the systemd production API trusts loopback in the same way. Record the Docker version in the inventory (runbook R-0): versions before 28.0 are reported to have let neighbours on the same network segment reach ports published on 127.0.0.1 (not verified here).
- `DOCKER_NETWORK_SUBNET` and `DOCKER_NETWORK_GATEWAY` are changed together or not at all: the API trusts the gateway value, whatever the network really uses.
- The API sees `X-Forwarded-Proto: https` from Caddy.

## 11. First-time database initialization (empty staging volume)

The exact sequence:

1. **Before you start.** §8: the volume exists. §5: GHCR access works. The images for `<sha>` are published (the verify job is green).
2. **Pre-check (§12, step 3); expect exit 3. Then create the project (§6) without `WORKFOLIO_MIGRATE_COMMIT`, which deploys it.**
   - Expected result: **the deploy fails**, with `service "migrate" didn't complete successfully: exit 3`.
   - `migrate` has now checked the image commit, the placeholders, the storage isolation and the full configuration. It wrote nothing.
   - Its log ends with `PENDING …` lines and `REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=<sha>`.
   - `api` and `dashboard` were never started.
   - If the log shows `REFUSED: …` or `Invalid environment configuration: …` instead, fix that variable and deploy again.
3. **Add `WORKFOLIO_MIGRATE_COMMIT=<sha>`** (the same value as `WORKFOLIO_BUILD_COMMIT`) **and deploy again.** `migrate` then:
   - logs `WORKFOLIO_MIGRATE_COMMIT matches: applying pending migrations`;
   - switches the database to WAL;
   - applies every migration, each one atomically, logging `APPLIED <id>`;
   - checks foreign keys and prints `Schema version …`;
   - exits 0.

   Then `api` starts and turns healthy, and then `dashboard` starts.
4. **Remove `WORKFOLIO_MIGRATE_COMMIT`: mandatory.** Removing it saves the variables, which redeploys the same commit. That deploy needs its own approval and its own pre-check (exit 0). `migrate` must then print `pending: 0`. The approval would only work for that one commit, but a stale approval line is never left in place.
5. **Verify** [read-only]:
   ```bash
   P=insight-workfolio
   docker compose -p $P ps -a        # api and dashboard "healthy"; migrate "exited (0)"
   docker compose -p $P logs --no-log-prefix migrate
   curl -s http://127.0.0.1:4100/api/v1/health    # 200; "commit" = <sha>
   curl -s http://127.0.0.1:4100/api/v1/ready     # 503 until OneDrive is connected; the body names what is not ready
   curl -sI http://127.0.0.1:3100/login           # 200
   docker compose -p $P exec api printenv ONEDRIVE_ROOT_FOLDER   # not InsightWorkfolio
   ```
6. **First administrator** [changes state, once]:
   ```bash
   docker compose -p $P exec api node dist/cli/create-admin.js --email you@tffdigital.com --super-admin
   ```
   It prints a one-time setup link on `DASHBOARD_URL`, valid for 72 h.
7. **After DNS and Caddy (§10):** sign in, then connect OneDrive in Settings › Microsoft OneDrive, using the staging storage account. `/api/v1/ready` then returns 200.

**Why it is safe:**
- An ordinary restart never migrates. `migrate` has `restart: "no"`, so Docker restarts, VPS reboots and `restart api` never run it.
- A redeploy without approval only checks.
- A stale approval names an old commit and is ignored.
- A failed check or migration stops the deploy before `api` starts, so **a deploy** does not leave the API restarting on a pending migration.
- **The API can still crash-loop if something starts it without `migrate`.** The tested example is `docker start` on the api container after the database was replaced by an older one. The API then refuses the database, exits, and `restart: unless-stopped` starts it again and again. `docker compose start api` ran `migrate` first and refused in our test, but that can differ between Compose versions, and Hostinger does not document what Docker Manager's *Start* does. Stop it and deploy instead (§13).
- Re-running an approved migration is a no-op (`No pending migrations.`). The framework records each migration with a checksum and refuses edited or unknown ones.

## 12. Subsequent deployment / update procedure

1. Merge to `main` and wait for CI to pass. Then, with approval, publish images for the new commit (§4).
2. Check what the new commit will do [read-only]. Its `migrate` will report pending migrations, if any, when you deploy. To find out beforehand, run the `git diff` on `packages/database/src/migrations.ts` from §9. Going from a commit before PR #14 to a later one, it prints `0039_break_cause`.
3. **Run the pre-check over SSH before every deploy: mandatory in every environment, staging included.** `deploy/docker/predeploy-check.sh` runs the new image's own gate in a one-off container, with migration approval removed, while the current `api` keeps serving. It never stops, recreates or migrates anything. Put the project's variables, exactly as you will deploy them, in a root-only file outside any repository, and delete the file afterwards:
   ```bash
   umask 077; vi /root/predeploy.env           # the project's KEY=value lines, with the new commit and its two digests
   curl -fsSLo /root/compose.yaml https://raw.githubusercontent.com/tffdigital/insight-workfolio/<new sha>/compose.yaml
   bash predeploy-check.sh insight-workfolio /root/predeploy.env /root/compose.yaml; echo "exit $?"
   shred -u /root/predeploy.env
   ```
   - `WORKFOLIO_API_DIGEST` and `WORKFOLIO_DASHBOARD_DIGEST` come from the summary of the publish run. `compose.yaml` names both images by them, so a deploy with this file starts exactly these images or none, also when Docker Manager pulls again. The check refuses a missing or wrong one while staging still runs, also one of another environment or commit. An **old compose URL** names images by tag: with a new image `migrate` refuses it; with that old release's own image nothing does, so change the URL only to an approved commit.
   - Exit 0 (`PRE-CHECK PASSED`): deploy as in the next step.
   - Exit 3: migrations are pending. Follow the "new migrations" steps below.
   - Exit 1 (`DO NOT DEPLOY: …`): fix what it names. Nothing was changed, and staging is still up.

   It pulls the images, so the deploy itself is shorter. It also refuses a wrong project name, a volume marked for another environment, and a dashboard image that was not published for this environment.
4. **No new migrations.** In Docker Manager, in **one** save (which deploys):
   - the URL of the new commit;
   - `WORKFOLIO_BUILD_COMMIT`, `WORKFOLIO_API_DIGEST` and `WORKFOLIO_DASHBOARD_DIGEST` of the new commit, and any other variable change, exactly as pre-checked.
5. **New migrations:**
   1. Stop `api`, then take and verify an encrypted backup (§14). Downtime starts here. A backup taken while `api` runs is valid, but misses what is written after it, and going back would lose that.
   2. In one save, make the same changes as in step 4, and also set `WORKFOLIO_MIGRATE_COMMIT=<new sha>`. Saving deploys.
   3. Check `migrate`'s log for `APPLIED …`.
   4. **Mandatory follow-up deploy:** pre-check the variable set without `WORKFOLIO_MIGRATE_COMMIT` (exit 0), then remove it and save. `migrate` must print `pending: 0`. The update is not finished before this.

   If you forget the approval, the deploy stops at `migrate` and says so. `api` is then gone, but the backup in §14 does not need it (set `BACKUP_IMAGE`): back up, then deploy with the approval.
6. Verify as in §11, step 5. `health.commit` must be the new commit.

**Notes:**
- **Any failed preflight in a real deploy takes staging down until the next good deploy.** This covers a forgotten approval, a bad variable and a leftover `CHANGE_ME`. By the time the new `migrate` fails, Compose has already removed the old `api` (measured; CI asserts it). Data is not affected. Fix the cause, or redeploy the previous commit. **The pre-check (step 3) finds these refusals first, without stopping anything** (CI asserts that the live api survives a refused pre-check). That is why it is mandatory before every deploy.
- Docker Manager's *Update* action pulls the same tags again. With commit-pinned tags it changes nothing, so always deploy by changing the commit.
- Never deploy two commits at once against the same volume: there is one API per database.

## 13. Logs and troubleshooting

All [read-only]:

```bash
P=insight-workfolio
docker compose -p $P ps -a                                   # state + health of each service
docker compose -p $P logs --no-log-prefix migrate            # preflight / migration result
docker compose -p $P logs --tail 200 -f api                  # API (JSON lines; no secret values)
docker compose -p $P logs --tail 100 dashboard
docker inspect --format '{{json .State.Health}}' $(docker compose -p $P ps -q api) | jq   # last health probes
curl -s http://127.0.0.1:4100/api/v1/ready | jq              # which dependency is not ready
docker volume inspect insight-workfolio-data
```

| Symptom | Cause, fix |
|---|---|
| `migrate` exit 3, `REFUSED: back up, then deploy once with WORKFOLIO_MIGRATE_COMMIT=…` | Migrations are pending. Follow §11 or §12. |
| `migrate` exit 1, `REFUSED: WORKFOLIO_BUILD_COMMIT=… is not a full 40-hex commit` | Use the full lower-case SHA, not a branch, tag or short SHA. |
| `REFUSED: the api image was built from 'X', not WORKFOLIO_BUILD_COMMIT=Y` | The tag holds a different build. Republish, and never retag by hand. |
| `REFUSED: still the template placeholder CHANGE_ME: …` | Fill in the variables it names. |
| `REFUSED: volume … belongs to environment 'X', not WORKFOLIO_ENVIRONMENT=Y` | `WORKFOLIO_DATA_VOLUME` names another environment's volume, or `WORKFOLIO_ENVIRONMENT` is wrong. Fix the variable. Never edit the marker. |
| `REFUSED: volume … has a database but no environment marker` | Mark it once (§8), after checking it really is this environment's volume. |
| `REFUSED: WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true is only for WORKFOLIO_ENVIRONMENT=production` | Remove the switch. It is for the production cutover only (§15). |
| `Invalid environment configuration: <VAR>: …` | Fix the variable it names. |
| `REFUSED: ONEDRIVE_ROOT_FOLDER=… is the production folder` | Use a staging folder name. |
| `api` unhealthy | Read `docker compose logs api`, and the `State.Health` probes shown above. |
| `api` keeps restarting, log says `Database has … pending migration(s)` or `… migrations this build does not know` | It was started without `migrate` on a database that does not match its build. Stop it with `docker compose -p $P stop api`, then deploy: with the approval if migrations are pending (§12), or the matching commit (§9). Ignore the `pnpm … db:migrate` command in that message: it is for the systemd host. |
| `dashboard` never starts | It waits for a healthy `api`. Fix the api first. |
| Browser: CORS or sign-in errors | `CORS_ORIGINS` must contain the dashboard origin exactly, and the dashboard image must have been built for `https://workfolio.tffdigital.tech` (see the workflow summary). |

## 14. Backup and restore

**The operator procedure is encrypted, and it is `deploy/docker/volume-backup.sh`.** Every backup is a consistent copy (`VACUUM INTO`), checked (`integrity_check`, `foreign_key_check`), gzip-compressed, gpg-encrypted (AES-256), decrypted again and compared before it is kept. Every database step runs in a one-off api container without network, so nothing here opens production's database. The script refuses a volume whose `ENVIRONMENT` marker (§8) differs from `WORKFOLIO_ENVIRONMENT`, **including a volume with no marker yet**. It works while the api runs, after a refused deploy has removed it, and before the project exists.

Prerequisites (runbook `docs/deployment/DOCKER-DEPLOYMENT-RUNBOOK.md`, §6.0 step S2): the script installed as root from the deployed commit; `gpg`, `gzip`, `sha256sum`, `flock` and `jq` on the host; a root-only passphrase file outside the volume (not starting with a blank line), with a copy in the owner's password manager; and an api image on the host. Settings, in a root shell on the VPS:

```bash
export WORKFOLIO_ENVIRONMENT=staging WORKFOLIO_DATA_VOLUME=insight-workfolio-data \
  BACKUP_GPG_PASSPHRASE_FILE=/etc/workfolio/docker-backup-staging.pass
export BACKUP_IMAGE=ghcr.io/tffdigital/insight-workfolio-api@<approved digest of the running api>   # only until insight-workfolio-staging-api exists
```

| Step | Command | Tag |
|---|---|---|
| Back up | `workfolio-volume-backup backup` prints `BACKUP OK /var/backups/workfolio-docker/staging/staging-<time>.db.gz.gpg (…, migration=<id> users=<n>, sha256 …)` and applies retention. | [changes state: one encrypted file and its `.manifest`] |
| Verify | `workfolio-volume-backup verify <file>` must print `VERIFIED`, the last migration and the user count you expect. A damaged file fails. Run it after every backup and before every restore. | [read-only] |
| Off the VPS | **Not available.** The off-server storage is owner decision OD-5, and `BACKUP_UPLOAD_CMD` stays unset until then. Do not copy backups anywhere ad hoc. | — |
| Restore 1 | Verify the file. Note its last migration. | [read-only] |
| Restore 2 | Stop everything that uses the volume: `docker ps -q --filter "volume=$WORKFOLIO_DATA_VOLUME" \| xargs -r docker stop`. `docker ps --filter "volume=$WORKFOLIO_DATA_VOLUME"` must then list nothing. | [changes state, staging down] |
| Restore 3 | `workfolio-volume-backup restore <file>`. It refuses a backup from another environment and refuses while a container uses the volume. The replaced database, with its `-wal` and `-shm` files, moves to `backups/pre-restore-<time>/` in the volume. It must print `RESTORED into staging`. **If it does not, do not deploy:** an interrupted restore can leave the volume with no database. Run the restore again first, and never set `WORKFOLIO_MIGRATE_COMMIT` in that state, because `migrate` would create an empty database (runbook §7, warning). | [changes state] |
| Restore 4 | Bring the stack back with a deploy (pre-check first, §12). **Do not start the old `api` container by hand** (`docker start`): that skips `migrate`, and the API crash-loops if the schema does not match. Same last migration as the deployed commit: redeploy that commit. Older backup, keeping the current commit: deploy with `WORKFOLIO_MIGRATE_COMMIT=<sha>`, then the follow-up deploy without it (§12). Rolling back: deploy the previous commit (§9). | [changes state] |
| Restore 5 | Verify the stack as in §11, step 5. To undo the restore, stop everything again, move the current `workfolio.db`, `-wal` and `-shm` away **together**, then move the old three back from `pre-restore-<time>/`, with the one-off container of runbook §8. | [read-only]; the undo [changes state] |

**Retention:** every backup of the last 30 days, the oldest of each of the last 12 weeks, the oldest of each of the last 6 months, and always the newest. Backups are kept only in `/var/backups/workfolio-docker/<environment>/` (root 0700), never in the volume. A `BACKUP_KEEP_*` value that is not a whole number is refused before anything is backed up or deleted. The schedule is `deploy/systemd/workfolio-docker-backup@.timer` (instance = environment, 03:15 UTC) with the settings of `deploy/env/docker-backup.env.example`. **Installing the timer is a host change that needs approval** (tracker H-2). The nightly systemd backup covers **production only**.

**Staging's volume has no marker yet**, so `backup` refuses it until the volume is adopted (§8), and adoption must come after a baseline backup. That baseline is taken **once** with `workfolio-volume-backup bootstrap-backup` (OD-7, runbook §6.0 S3). It is staging only, needs the opt-in `WORKFOLIO_BOOTSTRAP_VOLUME`, and identifies the volume and its running api from Docker before it reads anything. It refuses an api with a bind mount that exposes the host's `/var/lib/workfolio` (a folder above it included) and any volume that is not plain Docker storage. The volume of §8 (`docker volume create insight-workfolio-data`) is plain. What each refusal means: runbook §6.0 S3. Recovery from it: runbook §7b.

### CI fixtures: plaintext, never on the VPS

> **Do not run these blocks on the VPS.** They write an **unencrypted** copy of the database into the volume (`backups/`) or into the current directory. CI extracts them from this file and runs them on a throwaway volume, as tests of the same database steps that `volume-backup.sh` uses. They are not an operator procedure for staging or production.

```bash
V=insight-workfolio-data
IMG=ghcr.io/tffdigital/insight-workfolio-api:sha-<SHA>
B=workfolio-$(date -u +%Y%m%dT%H%M%SZ).db     # for a restore: the name of the backup to restore
```

<!-- ci:backup -->
```bash
docker volume inspect "$V" > /dev/null && docker run --rm -i --network none --memory 512m -v "$V:/var/lib/workfolio" -e B="$B" \
  --entrypoint node "$IMG" --input-type=module - <<'JS'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createDatabase } from "@workfolio/database";
const root = "/var/lib/workfolio", db = `${root}/db/workfolio.db`, out = `${root}/backups/${process.env.B}`, tmp = `${out}.partial`;
const fail = (m) => { console.error(`BACKUP FAILED: ${m}`); process.exit(1); };
if (!/^[\w.-]+\.db$/.test(process.env.B ?? "")) fail("B must be a plain file name ending in .db");
if (!existsSync(db)) fail("the volume has no db/workfolio.db");
if (existsSync(out)) fail(`${process.env.B} already exists`);
mkdirSync(`${root}/backups`, { recursive: true, mode: 0o700 });
rmSync(tmp, { force: true });
await createDatabase({ url: `file:${db}` }).execute(`VACUUM INTO '${tmp}'`);
const check = (await createDatabase({ url: `file:${tmp}` }).execute("PRAGMA integrity_check")).rows[0][0];
if (check !== "ok") fail(`integrity_check: ${check}`);
chmodSync(tmp, 0o600);
renameSync(tmp, out);
console.log(`BACKUP OK backups/${process.env.B}`);
JS
```
<!-- /ci -->

<!-- ci:verify -->
```bash
docker volume inspect "$V" > /dev/null && docker run --rm -i --network none --memory 512m -v "$V:/var/lib/workfolio:ro" -e B="$B" \
  --entrypoint node "$IMG" --input-type=module - <<'JS'
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync } from "node:fs";
import { createDatabase } from "@workfolio/database";
const file = `/var/lib/workfolio/backups/${process.env.B}`, copy = "/tmp/verify.db";
const fail = (m) => { console.error(`NOT USABLE: ${m}`); process.exit(1); };
if (!existsSync(file)) fail(`backups/${process.env.B} does not exist`);
copyFileSync(file, copy);
const db = createDatabase({ url: `file:${copy}` });
const one = async (sql) => (await db.execute(sql)).rows[0]?.[0];
try {
  const check = await one("PRAGMA integrity_check");
  if (check !== "ok") fail(`integrity_check: ${check}`);
  if ((await db.execute("PRAGMA foreign_key_check")).rows.length) fail("foreign_key_check found broken references");
  console.log(`VERIFIED backups/${process.env.B}: last migration ${await one("SELECT max(id) FROM schema_migrations")}, users ${await one("SELECT count(*) FROM users")}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  console.log(`sha256 ${hash.digest("hex")}`);
} catch (e) { fail(e.message); }
JS
```
<!-- /ci -->

<!-- ci:copy-out -->
```bash
(umask 077; docker run --rm --network none -v "$V:/var/lib/workfolio:ro" --entrypoint cat "$IMG" "/var/lib/workfolio/backups/$B" > "$B") && sha256sum "$B"
```
<!-- /ci -->

<!-- ci:copy-in -->
```bash
docker volume inspect "$V" > /dev/null && docker run --rm -i --network none -v "$V:/var/lib/workfolio" -e B="$B" --entrypoint /bin/sh "$IMG" \
  -c 'umask 077; mkdir -p /var/lib/workfolio/backups && set -C && cat > "/var/lib/workfolio/backups/$B"' < "$B"
```
<!-- /ci -->

<!-- ci:stop -->
```bash
docker ps -q --filter "volume=$V" | xargs -r docker stop
docker ps --filter "volume=$V" --format '{{.Names}}'
```
<!-- /ci -->

<!-- ci:restore -->
```bash
[ -z "$(docker ps -q --filter "volume=$V")" ] && docker volume inspect "$V" > /dev/null && docker run --rm -i --network none --memory 512m \
  -v "$V:/var/lib/workfolio" -e B="$B" --entrypoint node "$IMG" --input-type=module - <<'JS' || { echo "RESTORE NOT DONE"; false; }
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createDatabase, enableWal } from "@workfolio/database";
const root = "/var/lib/workfolio", db = `${root}/db/workfolio.db`, from = `${root}/backups/${process.env.B}`, tmp = `${db}.restoring`;
const fail = (m) => { rmSync(tmp, { force: true }); console.error(`RESTORE FAILED, database not touched: ${m}`); process.exit(1); };
if (!existsSync(from)) fail(`backups/${process.env.B} does not exist`);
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
console.log(`RESTORED backups/${process.env.B}; the previous database is in ${aside.slice(root.length + 1)}`);
JS
```
<!-- /ci -->

## 15. Production cutover (future, separate approval)

Not part of this change. It needs separate written approval. Production on Docker is a **separate project** (`insight-workfolio-prod`) using the same `compose.yaml`, with `WORKFOLIO_ENVIRONMENT=production`, `WORKFOLIO_DATA_VOLUME=insight-workfolio-prod-data`, ports 4200 and 3200 and subnet `172.31.253.0/24` (template, "Production on Docker"). Its dashboard image is `sha-<commit>-production` (§4). A deploy refuses `production` on a volume without a database, with or without approval. Production's data enters a new volume only through `volume-backup.sh import` (step 2 below), which is also the way to recover onto a new volume. The pre-check (§12, step 3) is mandatory before every production deploy, and the backup timer (§14) runs with instance `production`.

Outline only, in a quiet window:
1. **Stop first, then back up.** Anything written after the backup would be missing in Docker, and nothing would report it.
   1. As root, stop and disable both units, so that a reboot cannot start a second writer: `systemctl disable --now workfolio-api workfolio-dashboard`. Downtime starts here.
   2. Back up with the passphrase setting loaded, as `workfolio`: `set -a; . /etc/workfolio/backup.env; set +a; deploy/scripts/backup-db.sh`. The file must end in `.db.gz.gpg`. One that ends in `.db.gz` is **unencrypted**: import refuses it; load the setting, back up again, and delete the unencrypted file. If only the upload fails, the script exits with an error, but the local file is good once it printed `backup written:`.
   3. Note the file's sha256, and from the stopped database the last migration and the number of users: as `workfolio`, `sqlite3 /var/lib/workfolio/db/workfolio.db 'SELECT max(id) FROM schema_migrations; SELECT count(*) FROM users;'`. Compare both with what the import prints.
2. Create the new volume and import the encrypted backup of step 1 [changes state: writes the new volume only]:
   ```bash
   f=/var/backups/workfolio/workfolio-<time>.db.gz.gpg; sha256sum "$f"     # note it with the backup of step 1
   docker volume create insight-workfolio-prod-data
   WORKFOLIO_ENVIRONMENT=production WORKFOLIO_DATA_VOLUME=insight-workfolio-prod-data \
     BACKUP_IMAGE=ghcr.io/tffdigital/insight-workfolio-api@<approved digest> BACKUP_GPG_PASSPHRASE_FILE=<production's passphrase file> \
     bash volume-backup.sh import "$f" <sha256 noted in step 1>
   ```
   It decrypts and checks the copy (integrity, foreign keys, known migrations), writes it, compares the row count of every table, and marks the volume `production` last. It never opens the host's `/var/lib/workfolio`, and only reads the backup file. It refuses a volume that holds any file or that any container uses. `IMPORT FAILED, the volume is empty again`: fix the cause and repeat. If it was killed (power loss), every deploy refuses the volume: use another new one. Afterwards copy the OneDrive token file into `secrets/` and use the same `ONEDRIVE_TOKEN_KEY`.

   **Not yet rehearsed on a server.** P-5 rehearses it first with synthetic data (evidence folder, `upgrade-rehearsal.sh <commit> --import`), then with an explicitly approved copy.
3. Copy production's policy settings (§7, attendance and monitoring policy), so that overtime is calculated as before.
4. Set `ONEDRIVE_ROOT_FOLDER=InsightWorkfolio` and `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true`. Only now, with the systemd API stopped.
5. Deploy. A database at `0036` shows `0037` and `0039` as pending (§9); one backup taken before covers both. Approve them with `WORKFOLIO_MIGRATE_COMMIT=<sha>`.
6. Point Caddy at the stack. Keep the systemd units installed, stopped and disabled.

To go back, stop the Docker api, revert the Caddyfile and run `systemctl enable --now workfolio-api workfolio-dashboard`. Data written after the cutover stays in the Docker database. The import does not change production's own database, so the old release starts on it as it was; no restore is needed.

## 16. Safe project recreation

What is known:
- Hostinger's API **replaces** a project created with an existing name.
- Its help says deleting a project removes its volumes. The external `insight-workfolio-data` volume is not the project's own volume, but **do not test that on staging data**.

Safe sequence:
1. Take and verify an encrypted backup (§14). An off-VPS copy waits for owner decision OD-5.
2. Confirm the volume is external [read-only]: `docker volume inspect insight-workfolio-data --format '{{.Labels}}'`. It must show **no** `com.docker.compose.project` label, meaning Compose did not create it.
3. Recreate the project under the **same name**, with the same URL and variables. Leave out `WORKFOLIO_MIGRATE_COMMIT`.
4. Check that `migrate` logs `pending: 0` and that the data is still there.

Never delete the project and run a prune before redeploying.

## 17. Common Hostinger Docker Manager errors

| Error | Meaning, fix |
|---|---|
| `No Docker compose files found` | You used the plain repository URL. Use the commit-pinned file URL (§6). |
| `required variable X is missing a value: set X …` | Variable `X` is not in the project's environment, or is empty. Add it (§7). |
| `external volume "insight-workfolio-data" not found` | Create the volume (§8). |
| `pull access denied` / `unauthorized` / `manifest unknown` for `ghcr.io/...` | No registry credential (§5), or no images for that commit and environment (§4). The tags are `api:sha-<full commit>` and `dashboard:sha-<full commit>-<environment>`. |
| `service "migrate" didn't complete successfully: exit 3` | Migrations are pending. Expected on the first deploy (§11). On a later one: back up (§14 works without the API), then approve (§12). |
| `service "migrate" didn't complete successfully: exit 1` | Read `migrate`'s log. It names the refused setting. |
| `dependency failed to start: container … api … is unhealthy` | The API started but its health check failed. See §13. |
| `Bind for 127.0.0.1:4100 failed: port is already allocated` | Another process holds the port. Set `API_HOST_PORT` / `DASHBOARD_HOST_PORT` and change Caddy to match. The pre-check finds this before the deploy when a container of another project holds the port. |
| `REFUSED: host port … is not allowed` / `… must each be one port number` / `… are both …` | `API_HOST_PORT` or `DASHBOARD_HOST_PORT` is 4000 or 3000 (systemd production), below 1024, a range, or the same for both (§7). |
| `REFUSED: WORKFOLIO_DATA_VOLUME must be the name of a Docker volume (letters, digits, '_', '.', '-'), not a path.` | Use the volume's name (§8), never a host folder. |
| `REFUSED: SCREENSHOT_STORAGE=google-drive is not available yet` | Use `onedrive` or `graph` (§7). |
| `REFUSED: GRAPH_CERT_KEY_PATH must be a file in the volume …` / `… names a file the api cannot read` | Put the key file in the volume under `/var/lib/workfolio/`, readable by uid 1000, or use `GRAPH_CLIENT_SECRET`. |
| `REFUSED: still a template placeholder in angle brackets: X` | Variable `X` still holds the template's `<...>` text. Set it or remove it. |
| `REFUSED: NODE_ENV='development' with WORKFOLIO_ENVIRONMENT=…` | The laptop overlay `compose.local.yaml` is applied on a server. Deploy `compose.yaml` alone. |
| `WARNING: API_RATE_LIMIT_PER_MINUTE=0 turns … rate limits OFF` | Not an error. Remove the variable to get the default of 600 (§7). |
| `Pool overlaps with other one on this address space` | Another Docker network uses `172.31.252.0/24`. Set `DOCKER_NETWORK_SUBNET` / `DOCKER_NETWORK_GATEWAY`. |
| `env_file … unknown field` / `depends_on condition` not supported | Docker Manager's Compose is older than 2.24. Ask Hostinger, or deploy over SSH with `docker compose -p insight-workfolio -f compose.yaml up -d`, using the same file and variables. |
| `Conflict. The container name "/insight-workfolio-staging-api" is already in use` | Another project already runs this environment. You are deploying under the wrong project name (§6). Do not remove the other container. |
| `manifest unknown` for `…-dashboard:sha-<commit>-production@sha256:…` | Images are looked up by digest: `WORKFOLIO_DASHBOARD_DIGEST` is wrong, or the production dashboard was not published. Run docker-publish.yml with `environment: production` (§4). |
| `REFUSED: this dashboard image is not production's` (or staging's) | `WORKFOLIO_DASHBOARD_DIGEST` is another environment's. Use the one from this environment's publish run. |
| `REFUSED: WORKFOLIO_API_DIGEST and WORKFOLIO_DASHBOARD_DIGEST must be …` | A digest is missing or malformed, or the compose URL is an older commit's. |
| Variables seem ignored | Check what Compose received [read-only]: run `docker compose -p $P exec api printenv JWT_SECRET \| wc -c` (it prints a length, never the value), then look at the project directory Docker Manager created on the VPS (Hostinger's API reference names `/docker/<project>/`). |
