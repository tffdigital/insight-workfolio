# Deploying with Hostinger Docker Manager

The repository-root `compose.yaml` is the Docker Manager entry point. It runs **prebuilt images** from GHCR: Hostinger's API reference says services with a `build` section "are not supported and fail to deploy", so nothing is built on the VPS. This guide covers what it runs, how to deploy it, and how it sits next to the current systemd production.

## 1. Where things are

| Item | Value |
|---|---|
| Compose file | `compose.yaml` at the **repository root**. Images only, no `build:`. `docker compose` and Hostinger's GitHub Action find it there. |
| What to deploy | A commit, not a branch: see §5. Merging to `main` deploys nothing. |
| Images | `ghcr.io/tffdigital/insight-workfolio-{api,dashboard}:sha-<40-hex commit>`, built and pushed by `.github/workflows/docker-images.yml` (`v*` tag or manual dispatch; the commit's CI run must include a passing "Docker images build and compose stack runs" job). `WORKFOLIO_BUILD_COMMIT` picks the tag. `sha-` and version tags are write-once: the workflow refuses to push a tag that already exists. |
| Dockerfiles | `apps/api/Dockerfile`, `apps/dashboard/Dockerfile` (build context = repo root, `.dockerignore` at the root) |
| Local / CI build | `deploy/docker/compose.build.yaml`, added with a second `-f`. Docker Manager never reads it. |
| Env template | `.env.example` (names and placeholders only) |
| Not used here | `deploy/docker/compose.yml`: the separate host Blue/Green plan (GHCR images, host bind mounts) |

## 2. What the stack runs

| Service | What | Port on the VPS | Health |
|---|---|---|---|
| `migrate` | One-off. A read-only dry run, or applies migrations when `WORKFOLIO_RUN_MIGRATIONS=true`. Refuses the production OneDrive folder. Exits. | none | exit code (the API waits for exit 0) |
| `api` | NestJS production build (`node dist/main.js`), with FFmpeg | `127.0.0.1:4100` | image healthcheck `GET /api/v1/health` |
| `dashboard` | Next.js standalone (`node server.js`). Only this image is built standalone (`WORKFOLIO_DASHBOARD_STANDALONE=1` in its Dockerfile); the systemd build stays on `next start` | `127.0.0.1:3100` | image healthcheck `GET /login` |

- **Data:** the **external** volume `insight-workfolio-data` is mounted at `/var/lib/workfolio`. It holds `db/workfolio.db` (SQLite, WAL), `secrets/` (OneDrive token) and `tmp/timelapses`. Screenshots are stored off-box (OneDrive or Graph), never in the volume. On the VPS the data lives at `/var/lib/docker/volumes/insight-workfolio-data/_data`. It is created once by hand (§5) and Compose never creates or deletes it, so replacing the Docker Manager project (the API replaces a project with the same name), deleting it, or `down -v` cannot remove the database.
- **Network:** a private bridge network `172.31.252.0/24`. The API trusts only its gateway as a proxy (`TRUST_PROXY`), because that is where host Caddy's requests come from.
- **Hardening:** read-only root filesystem, every capability dropped, `no-new-privileges`, non-root `node` user, memory and PID limits, rotated json-file logs.
- **Exactly one API per database.** Never run this stack's API and the systemd API against the same SQLite file.

## 3. Impact on the current production (systemd)

The stack is built to **coexist** with production, not replace it:

- It binds no public port and nothing on 80/443, 3000 or 4000. Production traffic is unchanged.
- It uses its own volume. It cannot read or write `/var/lib/workfolio` or `/etc/workfolio`.
- **Nothing is built on the VPS.** A deploy pulls two images. Leave room for the running containers (limits: API 2 GB, dashboard 1.5 GB) and watch `free -m` on the first deploy.
- Making it public means **editing the host Caddyfile**, which is production infrastructure (§6). That is a separate, approved step.
- Switching production over to it means **moving the data** (§8). That is a separate, approved cutover. Until then the stack is a parallel instance with an empty database.

The host Blue/Green plan (`deploy/docker/`, Phase 4) stays a separate future project. It runs on the host without Docker Manager. Do not run both plans' API containers against one database.

## 4. Environment variables

Enter them in Docker Manager's environment variables. Values are never committed. See `.env.example` for placeholders and `apps/api/.env.example` for every API option.

**Required by Compose:** `WORKFOLIO_BUILD_COMMIT`, the full 40-hex SHA being deployed (lower-case; not a branch, tag or short SHA). It picks the image tags, so it must equal the commit in the compose URL. Without it, deploy fails with an explicit message.

**Build identity.** Each image carries its build commit in a root-owned, read-only `BUILD_COMMIT` file written at build time (the build refuses anything but 40 hex characters). Before any database access, `migrate` refuses to run unless `WORKFOLIO_BUILD_COMMIT` is 40 hex characters **and** equals the api image's file; the `dashboard` refuses to start on the same check. So a moved or re-pushed tag cannot silently deploy another commit. `GET /api/v1/health` reports the file, never the environment: setting `WORKFOLIO_BUILD_COMMIT` (or anything else) on the container cannot change it.

**Not set here:** the dashboard's API origin (`NEXT_PUBLIC_API_URL`). CI bakes it into the dashboard image from the repository variable `DOCKER_PUBLIC_API_URL`. `docker-images.yml` checks it with `deploy/docker/public_api_url.py` and bakes in only the canonical form it prints: `https://` plus a DNS name (optional port), no credentials, path, query or fragment. Any IP literal is refused in every spelling (dotted, integer, hex, octal, IPv6, IPv4-mapped), as are wildcard-DNS names (`*.nip.io`, `*.sslip.io` and similar), the production address `189.72.144.117` embedded in any name, and the production hostname `srv2130302.hstgr.cloud` (and its subdomains). DNS is not consulted: this stack shares the VPS with production, so its own domain (for example `api-docker.<your-domain>`) legitimately resolves to the same IP and is accepted before and after its DNS record exists. What keeps it off the production API is the name and Caddy routing that name to this stack's port (§6). Before pushing, the workflow builds the dashboard once more without pushing and checks that the bundle contains that origin and no production address. So a Docker dashboard cannot sign users in to production.

**Required by the API in production:** `JWT_SECRET`, `CORS_ORIGINS`, `DASHBOARD_URL` and `SCREENSHOT_STORAGE`. With `onedrive`, also `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_CLIENT_SECRET`, `ONEDRIVE_REDIRECT_URI`, `ONEDRIVE_TOKEN_FILE`, `ONEDRIVE_TOKEN_KEY` and `ONEDRIVE_ACCOUNT_EMAIL`. `graph` needs `GRAPH_*` instead.

**OneDrive folder (`ONEDRIVE_ROOT_FOLDER`):** every file this stack stores goes under this folder. The API's default, `InsightWorkfolio`, is the production folder, so:
- Compose uses `InsightWorkfolio-Docker` when the variable is absent or empty.
- `migrate` refuses `InsightWorkfolio` (in any letter case), and the API then does not start. `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true` lifts that, for an approved cutover only (§8).
- The API refuses a connection file that was made for another folder, for example production's `onedrive.json` copied into the volume. Connect this stack itself (Settings › Microsoft OneDrive).
- `SCREENSHOT_STORAGE=graph`: Compose sets `GRAPH_FOLDER=Workfolio Screenshots Docker` when absent. `migrate` refuses the API default `Workfolio Screenshots` (production's folder name, any case or spacing) and refuses any `GRAPH_FOLDER_ID` (an ID cannot be told apart from production's): leave the ID out and the API addresses the stack's folder by name under `GRAPH_DRIVE_ID`. The same cutover switch lifts both.
- `SCREENSHOT_STORAGE=google-drive` is isolated by design: connecting always creates a new `InsightWorkfolio` folder and keeps its IDs in `GOOGLE_DRIVE_TOKEN_FILE` (scope `drive.file`, the app never looks folders up by name), and that file can only live in this stack's volume. Connect the stack itself; never copy production's token file in.

**Optional:** `API_HOST_PORT`, `DASHBOARD_HOST_PORT`, `DOCKER_NETWORK_SUBNET`, `DOCKER_NETWORK_GATEWAY`, `WORKFOLIO_RUN_MIGRATIONS`, `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE`, `ONEDRIVE_ROOT_FOLDER`, `DATABASE_URL` / `DATABASE_AUTH_TOKEN` (hosted libSQL only), `LOG_LEVEL`, `API_RATE_LIMIT_PER_MINUTE`, `REPORT_MAIL_PROVIDER`, `INVITATION_MAIL_PROVIDER`, `MAIL_SENDER`, `WEBSITE_TRACKING_APPROVED`, `WEBSITE_RETENTION_APPROVED`, `DESKTOP_UPDATER_PUBKEY`.

Rules:
- Leave a variable out rather than setting it empty. Enums such as `SCREENSHOT_STORAGE` reject an empty value.
- `ONEDRIVE_TOKEN_FILE` must be under `/var/lib/workfolio/` (the volume).
- The compose file fixes `NODE_ENV`, `HOST`, `PORT`, `TIMELAPSE_DIR`, `FFMPEG_PATH` and `TRUST_PROXY`, and these override the environment.
- The dashboard's API origin is baked into its image, so changing it means changing `DOCKER_PUBLIC_API_URL`, building new images, and deploying them.
- If the API logs `JWT_SECRET is required in production` although it is set, Docker Manager did not write the project `.env`. Check `/docker/<project>/.env` on the VPS.

## 5. Deploy procedure (Docker Manager)

### Which commit gets deployed

Hostinger's documentation describes the source in three ways. They are not equivalent:

| Method | What is known | For this repository |
|---|---|---|
| Plain repository URL `https://github.com/<owner>/<repo>` | Hostinger's API reference says it resolves to `docker-compose.yaml` in the **`master`** branch. | The default branch here is `main` and the file is `compose.yaml`. This is why hPanel reported "No Docker compose files found". **Do not use it**, also not after merging, and do not create a `master` branch for it. |
| Commit-pinned URL `https://github.com/<owner>/<repo>/blob/<40-hex sha>/…` | This is what Hostinger's own GitHub Action (`hostinger/deploy-on-vps`) sends to the API. Its README lists `compose.yaml` among the files it detects. The branch does not matter. | **Preferred:** the commit is explicit, so it is also the rollback mechanism. |
| Pasted YAML | The API's single `content` field (URL **or** YAML) has `maxLength: 8192`. | `compose.yaml` is kept under that (about 6.1 KB; `ci-check.sh` fails above 8192), so pasting works, but nothing records which commit it came from. Prefer the URL. |
| Raw URL `https://raw.githubusercontent.com/<owner>/<repo>/<40-hex sha>/compose.yaml` | The API reference says a non-repository URL must return the compose file's contents, which this does. | Alternative to the `blob` URL, also commit-pinned. |

**Size limit.** Hostinger's OpenAPI spec (`VPS.V1.VirtualMachine.DockerManager.UpRequest`) has one `content` field, "URL pointing to docker-compose.yaml file, Github repository or raw YAML content", with `maxLength: 8192`. With a URL, the 8192 characters apply to the URL string. The spec states no limit for the file fetched from it, and this is not verified. `compose.yaml` therefore stays under 8192 characters either way: its comments are short pointers to this guide, and CI fails if it grows past the limit.

**Not verified. Check on a test project before relying on it:**
- that the hPanel field "Compose from URL" accepts a commit-pinned URL (Hostinger documents only the API and the Action this way);
- that variables typed in hPanel are written to the project's `.env`. This stack reads them from there.

**The GitHub Action** needs a Hostinger API key and the VM id as GitHub secrets/variables, and deploys every time its workflow runs. This repository has **no** such workflow, so nothing deploys by itself. Adding one is a separate decision. The Docker Manager API is marked experimental by Hostinger, and a project created with an existing name **replaces** that project.

### Prerequisites

- **Images for the commit:** run `Docker images` (`v*` tag, or manual dispatch with the SHA) after CI is green, and check its summary for both `sha-<commit>` tags. The packages are private: add a registry credential in hPanel → Docker Manager → Credentials (`ghcr.io`, a token with `read:packages` only), or make the two packages public (owner decision; the images hold no secrets).
- **The data volume, once:** `docker volume create insight-workfolio-data` on the VPS. Deploy fails with "external volume not found" until it exists.
- **Docker Manager on the VPS:** hPanel → Docker Manager → *Install*. **Never** change the VPS operating system to a Docker template for this: that erases the server, production included. If hPanel offers only the template, stop.
- **Docker Compose 2.24.0 or newer** (`docker compose version`): the optional `env_file` syntax needs it.
- **Repository access:** check the repository's visibility on GitHub first. Public: nothing to set up. Private: the VPS needs a read-only deploy key (Hostinger: "deploy from private GitHub repository").
- **Free RAM and disk** (§3), and ports 4100 and 3100 free on loopback.
- **Every variable of §4**, with a OneDrive folder that is not the production one.
- **Entra:** this stack's redirect URI added to the app registration. **DNS and Caddy** (§6), only to make it public.
- **A backup job for the new volume** (§7). The nightly systemd backup does not cover it.

### Steps

1. Pick the commit: CI green, including "Docker images build and compose stack runs", and its images pushed (Prerequisites).
2. hPanel → VPS → Docker Manager → new project `insight-workfolio`, from the commit-pinned URL above.
3. Environment: enter the variables from §4, with `WORKFOLIO_RUN_MIGRATIONS=true` for the **first** deploy only (empty database) and `WORKFOLIO_BUILD_COMMIT=<the sha>`.
4. Deploy. Expected order: images pull → `migrate` applies every migration and exits 0 → `api` starts. `dashboard` starts independently.
5. Set `WORKFOLIO_RUN_MIGRATIONS=false` and redeploy. `migrate` now does a dry run and lists nothing pending.
6. Verify from the VPS terminal:
   ```bash
   docker compose -p <project> ps -a                 # api and dashboard "healthy", migrate "exited (0)"
   curl -s http://127.0.0.1:4100/api/v1/health       # 200, and "commit" is the sha you picked
   curl -s http://127.0.0.1:4100/api/v1/ready        # 200 (503 means storage or DB not ready: read the body)
   curl -sI http://127.0.0.1:3100/login              # 200
   docker compose -p <project> exec api printenv ONEDRIVE_ROOT_FOLDER   # not InsightWorkfolio
   docker compose -p <project> logs migrate api --tail 100
   ```
7. First admin (once):
   ```bash
   docker compose -p <project> exec api node dist/cli/create-admin.js --email you@company.com --super-admin
   ```
   It prints a one-time setup link (72 h). Its host is `DASHBOARD_URL`.

**Redeploys** of another commit pull that commit's images: change both the URL and `WORKFOLIO_BUILD_COMMIT`. The `sha-` tags never move, so redeploying the same commit changes nothing.

## 6. Domain and TLS

Caddy on the host already owns 80/443 and issues certificates. Keep it the only public entry. Do **not** enable Docker Manager's Traefik or bind 80/443 in this stack.

1. DNS: create an A record, e.g. `workfolio.<your-domain>` → the VPS IPv4. Owner action.
2. Host Caddy: add a site block. This is a production change, so take a backup, run `caddy validate` and restart in a quiet window (`admin off` means no hot reload):
   ```caddy
   workfolio.<your-domain> {
       encode zstd gzip
       handle /api/* {
           reverse_proxy 127.0.0.1:4100
       }
       handle {
           reverse_proxy 127.0.0.1:3100
       }
   }
   ```
3. Single origin: repository variable `DOCKER_PUBLIC_API_URL=https://workfolio.<your-domain>`. `CORS_ORIGINS` and `DASHBOARD_URL` use the same origin, and `ONEDRIVE_REDIRECT_URI=https://workfolio.<your-domain>/api/v1/storage/onedrive/oauth/callback`. Add that redirect URI to the Entra app registration.
4. Build new images (the origin is baked into the dashboard) and deploy them. Then sign in and connect OneDrive (Settings → Storage).

## 7. Migrations and backups

- The production API **never** migrates at boot. It refuses to start while a migration is pending. That is the signal to migrate. In this stack the `api` container then restarts every few seconds and logs `Database has N pending migration(s)`; the `pnpm … db:migrate` command that message names is for the systemd host. Here, set `WORKFOLIO_RUN_MIGRATIONS=true` and redeploy.
- Every deploy runs `migrate` as a dry run (SELECT only) unless `WORKFOLIO_RUN_MIGRATIONS=true`. A dry run fails (exit 1) on an unknown or edited migration, and the API then does not start.
- Upgrade with a new migration:
  1. Back up (below).
  2. Set `WORKFOLIO_RUN_MIGRATIONS=true` and deploy. Check `docker compose logs migrate` for `APPLIED …` and `Foreign keys enforced.`
  3. Set it back to `false`.
- Backup (online, consistent, safe while the API runs), on the VPS:
  ```bash
  DB=/var/lib/docker/volumes/insight-workfolio-data/_data/db/workfolio.db
  sudo install -d -m 700 /var/backups/workfolio-docker
  sudo sqlite3 -readonly "$DB" ".backup /var/backups/workfolio-docker/workfolio-$(date -u +%Y%m%dT%H%M%SZ).db"
  ```
  Copy backups off the VPS too. The nightly `workfolio-backup.timer` covers the systemd database only.
- Never delete the `insight-workfolio-data` volume. It is external, so `docker compose down -v` and a project replace keep it. It **is** deleted by `docker volume rm`, and by `docker volume prune -a` (also `docker system prune -a --volumes`) whenever no container is using it, for example while the stack is stopped or between a project delete and a redeploy. Never run those on this VPS. Plain `docker volume prune` (no `-a`) skips named volumes on Docker 23+, and the VPS's daily `docker image prune -af` cron removes images only.

## 8. Moving production data (future cutover, needs approval)

Not part of this change. Outline only:
1. Quiet window. Back up the systemd DB (`deploy/scripts/backup-db.sh`).
2. Stop the systemd API. From then on there is one writer.
3. Copy the DB with `sqlite3 -readonly … ".backup"` into the volume's `db/workfolio.db`, and the OneDrive token file into `secrets/`. Use the same `ONEDRIVE_TOKEN_KEY`. Then `chown 1000:1000`.
4. The deployed commit must match the DB schema. Run a dry run first. A newer schema than the build makes the API refuse to boot.
   A production DB at `0036` shows two pending migrations, `0037` and `0039` (§9). Back up, then apply them with `WORKFOLIO_RUN_MIGRATIONS=true`.
   For the copied OneDrive connection, set `ONEDRIVE_ROOT_FOLDER=InsightWorkfolio` and `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true`. Only now, with the systemd API stopped.
5. Point Caddy's `/api/*` and `/*` at 4100/3100 and restart Caddy.
6. Keep the systemd units installed but stopped, for rollback.

## 9. Migration 0037 and rollback

**Where production is.** The production build `91d5e3f` ends at `0036_employee_shifts`. Its live database was not inspected for this guide; confirm before any release:
```bash
sudo -u workfolio sqlite3 /var/lib/workfolio/db/workfolio.db 'SELECT max(id) FROM schema_migrations;'
```

**What 0037 changes.** It adds two tables, `shift_notification_settings` (one row, every reminder off) and `shift_notifications`, with three indexes and one trigger. It changes no existing table or row.

**What 0039 changes.** It adds one nullable column, `break_sessions.cause` (`SCREEN_LOCK`, or empty for a break started by hand). Existing breaks stay as they are, with an empty cause. `0038` is reserved for Leave Management: a database that already has 0039 applies 0038 later, once. Everything below about 0037 holds for 0039 too. A database at `0036` gets both in one run, and one backup taken before that run covers both. A database already at `0037` needs a new backup before 0039, or a rollback would also lose what was written since 0037.

**Why the old build then stops working.** Every build refuses to start on a database that records a migration it does not know (`Database has migrations this build does not know (0037_shift_notifications); refusing to start`). That is deliberate, and it holds although 0037 is additive. There are no down-migrations. **So after 0037, going back to old code always means going back to the old database.**

This applies to the systemd release of `main` as much as to Docker, because `main` already contains 0037.

**Before applying 0037:** take a backup and check it. Keep the file name; it is the only way back.
- systemd: `deploy.sh <ref> --migrate` runs `backup-db.sh` first. Then run `deploy/scripts/verify-backup.sh`. Load `/etc/workfolio/backup.env` in that shell first, or this backup is unencrypted and stays only on the VPS (`docs/releases/P0-PRE-MERGE-CHECKLIST.md` §3).
- Docker: the backup command in §7.

**Rolling back after 0037, systemd.** The order matters:
1. `sudo deploy/scripts/restore-db.sh <backup taken before 0037>`. It stops the API, keeps the current database aside in `pre-restore-<ts>/`, and ends with exit 3 and the API stopped, because the current release sees 0037 as pending. That is expected here. Do **not** run `--migrate-only`.
2. `deploy/scripts/deploy.sh --rollback`. It switches to the previous release and starts it.

`deploy.sh --rollback` on its own is refused while the database is newer than the previous release. Nothing is switched, and the current release keeps serving.

If another release was deployed after the migration, step 2 is refused too, because the previous release is also newer than the restored database. Deploy the old commit by name instead: `deploy.sh <old commit>`.

After step 2 the "previous" release is the newer one, so running `--rollback` a second time is refused too: its migrations are pending on the restored database and its API would not start. To go forward again, use `deploy.sh <ref> --migrate`.

**What is lost.** Everything written after the backup: attendance, breaks, leave, settings, users, and the records of screenshots taken since (their files stay in OneDrive without a record). Nothing merges the two databases. Take the backup right before migrating, in a quiet window, and decide about a rollback early.

| Situation (Docker stack) | Action |
|---|---|
| Bad deploy, no migration applied | Deploy the previous commit (§5) |
| Bad deploy after a migration | Stop `api`. Restore the pre-migration backup into the volume (`db/workfolio.db`, owner 1000:1000, `-wal`/`-shm` removed), then deploy the previous commit |
| Docker stack unwanted | `docker compose -p <project> down` (keeps the volume). Remove the Caddy site block. Production on systemd was never touched |
| After a cutover (§8) | Revert the Caddyfile, `systemctl start workfolio-api workfolio-dashboard`. Data written after the cutover stays in the Docker DB |
