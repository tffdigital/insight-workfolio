# Deploying with Hostinger Docker Manager

The repository-root `compose.yaml` is the Docker Manager entry point. This guide covers what it runs, how to deploy it, and how it sits next to the current systemd production.

## 1. Where things are

| Item | Value |
|---|---|
| Compose file | `compose.yaml` at the **repository root**. Docker Manager clones the repo to `/docker/<project>` and looks there only. |
| Branch | `deploy/hostinger-compose`. `main` has no Docker files yet. |
| Dockerfiles | `apps/api/Dockerfile`, `apps/dashboard/Dockerfile` (build context = repo root, `.dockerignore` at the root) |
| Env template | `.env.example` (names and placeholders only) |
| Not used here | `deploy/docker/compose.yml`: the separate host Blue/Green plan (GHCR images, host bind mounts) |

## 2. What the stack runs

| Service | What | Port on the VPS | Health |
|---|---|---|---|
| `migrate` | One-off. A read-only dry run, or applies migrations when `WORKFOLIO_RUN_MIGRATIONS=true`. Exits. | none | exit code (the API waits for exit 0) |
| `api` | NestJS production build (`node dist/main.js`), with FFmpeg | `127.0.0.1:4100` | image healthcheck `GET /api/v1/health` |
| `dashboard` | Next.js standalone (`node server.js`) | `127.0.0.1:3100` | image healthcheck `GET /login` |

- **Data:** the named volume `insight-workfolio-data` is mounted at `/var/lib/workfolio`. It holds `db/workfolio.db` (SQLite, WAL), `secrets/` (OneDrive token) and `tmp/timelapses`. Screenshots are stored off-box (OneDrive or Graph), never in the volume. On the VPS the data lives at `/var/lib/docker/volumes/insight-workfolio-data/_data`.
- **Network:** a private bridge network `172.31.252.0/24`. The API trusts only its gateway as a proxy (`TRUST_PROXY`), because that is where host Caddy's requests come from.
- **Hardening:** read-only root filesystem, every capability dropped, `no-new-privileges`, non-root `node` user, memory and PID limits, rotated json-file logs.
- **Exactly one API per database.** Never run this stack's API and the systemd API against the same SQLite file.

## 3. Impact on the current production (systemd)

The stack is built to **coexist** with production, not replace it:

- It binds no public port and nothing on 80/443, 3000 or 4000. Production traffic is unchanged.
- It uses its own volume. It cannot read or write `/var/lib/workfolio` or `/etc/workfolio`.
- **Builds run on the VPS.** Building the Next.js dashboard and the API takes CPU and about 1–2 GB of RAM for several minutes, on the same host that serves production. Deploy in a quiet window and watch `free -m`.
- Making it public means **editing the host Caddyfile**, which is production infrastructure (§6). That is a separate, approved step.
- Switching production over to it means **moving the data** (§8). That is a separate, approved cutover. Until then the stack is a parallel instance with an empty database.

The host Blue/Green plan (`deploy/docker/`, Phase 4) stays a separate future project. It runs on the host without Docker Manager. Do not run both plans' API containers against one database.

## 4. Environment variables

Enter them in Docker Manager's environment variables. Values are never committed. See `.env.example` for placeholders and `apps/api/.env.example` for every API option.

**Required by Compose:** `NEXT_PUBLIC_API_URL`. Without it, deploy fails with an explicit message.

**Required by the API in production:** `JWT_SECRET`, `CORS_ORIGINS`, `DASHBOARD_URL` and `SCREENSHOT_STORAGE`. With `onedrive`, also `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_CLIENT_SECRET`, `ONEDRIVE_REDIRECT_URI`, `ONEDRIVE_TOKEN_FILE`, `ONEDRIVE_TOKEN_KEY` and `ONEDRIVE_ACCOUNT_EMAIL`. `graph` needs `GRAPH_*` instead.

**Optional:** `API_HOST_PORT`, `DASHBOARD_HOST_PORT`, `DOCKER_NETWORK_SUBNET`, `DOCKER_NETWORK_GATEWAY`, `WORKFOLIO_RUN_MIGRATIONS`, `WORKFOLIO_BUILD_COMMIT`, `DATABASE_URL` / `DATABASE_AUTH_TOKEN` (hosted libSQL only), `LOG_LEVEL`, `API_RATE_LIMIT_PER_MINUTE`, `REPORT_MAIL_PROVIDER`, `INVITATION_MAIL_PROVIDER`, `MAIL_SENDER`, `WEBSITE_TRACKING_APPROVED`, `WEBSITE_RETENTION_APPROVED`, `DESKTOP_UPDATER_PUBKEY`.

Rules:
- Leave a variable out rather than setting it empty. Enums such as `SCREENSHOT_STORAGE` reject an empty value.
- `ONEDRIVE_TOKEN_FILE` must be under `/var/lib/workfolio/` (the volume).
- The compose file fixes `NODE_ENV`, `HOST`, `PORT`, `TIMELAPSE_DIR`, `FFMPEG_PATH` and `TRUST_PROXY`, and these override the environment.
- `NEXT_PUBLIC_API_URL` is baked in at build time, so changing it needs a redeploy (rebuild).
- If the API logs `JWT_SECRET is required in production` although it is set, Docker Manager did not write the project `.env`. Check `/docker/<project>/.env` on the VPS.

## 5. Deploy procedure (Docker Manager)

1. Merge or push `deploy/hostinger-compose`. Docker Manager deploys a repository's **default branch** unless it offers a branch choice. If it does not, either make this the default branch or merge it into `main` first.
2. hPanel → VPS → Docker Manager → the `insight-workfolio` project (or create one) → source: `https://github.com/tffdigital/insight-workfolio`. The repo is private, so the VPS needs a read-only deploy key (Hostinger: "deploy from private GitHub repository").
3. Environment: enter the variables from §4, with `WORKFOLIO_RUN_MIGRATIONS=true` for the **first** deploy only (empty database).
4. Deploy. Expected order: images build → `migrate` applies every migration and exits 0 → `api` starts → `dashboard` starts.
5. Set `WORKFOLIO_RUN_MIGRATIONS=false` and redeploy. `migrate` now does a dry run and lists nothing pending.
6. Verify from the VPS terminal:
   ```bash
   docker compose -p <project> ps                    # api and dashboard "healthy", migrate "exited (0)"
   curl -s http://127.0.0.1:4100/api/v1/health       # 200, status ok
   curl -s http://127.0.0.1:4100/api/v1/ready        # 200 (503 means storage or DB not ready: read the body)
   curl -sI http://127.0.0.1:3100/login              # 200
   docker compose -p <project> logs migrate api --tail 100
   ```
7. First admin (once):
   ```bash
   docker compose -p <project> exec api node dist/cli/create-admin.js --email you@company.com --super-admin
   ```
   It prints a one-time setup link (72 h). Its host is `DASHBOARD_URL`.

**Redeploys** rebuild both images from the selected commit (`pull_policy: build`). Docker Manager does not redeploy on push. Use its redeploy button, or add a GitHub Actions workflow later.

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
3. Single origin: `NEXT_PUBLIC_API_URL=https://workfolio.<your-domain>`. `CORS_ORIGINS` and `DASHBOARD_URL` use the same origin, and `ONEDRIVE_REDIRECT_URI=https://workfolio.<your-domain>/api/v1/storage/onedrive/oauth/callback`. Add that redirect URI to the Entra app registration.
4. Redeploy, because `NEXT_PUBLIC_API_URL` is baked in at build. Then sign in and connect OneDrive (Settings → Storage).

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
- Never delete the `insight-workfolio-data` volume. `docker compose down` keeps it. `down -v` deletes it.

## 8. Moving production data (future cutover, needs approval)

Not part of this change. Outline only:
1. Quiet window. Back up the systemd DB (`deploy/scripts/backup-db.sh`).
2. Stop the systemd API. From then on there is one writer.
3. Copy the DB with `sqlite3 -readonly … ".backup"` into the volume's `db/workfolio.db`, and the OneDrive token file into `secrets/`. Use the same `ONEDRIVE_TOKEN_KEY`. Then `chown 1000:1000`.
4. The deployed commit must match the DB schema. Run a dry run first. A newer schema than the build makes the API refuse to boot.
   This branch is based on `main` 1e3def5 (migrations up to `0037_shift_notifications`). The systemd production build 91d5e3f stops at `0036`, so a copied production DB shows exactly one pending migration (0037, additive: new table + settings). Back up, then apply it with `WORKFOLIO_RUN_MIGRATIONS=true`. After that the old systemd build refuses the copied DB, so roll back with the pre-migration backup, not the migrated file.
5. Point Caddy's `/api/*` and `/*` at 4100/3100 and restart Caddy.
6. Keep the systemd units installed but stopped, for rollback.

## 9. Rollback

| Situation | Action |
|---|---|
| Bad deploy, no migration applied | Redeploy the previous commit (revert on the branch, or select it) |
| Bad deploy after a migration | Stop `api`. Restore the pre-migration backup into the volume (`sqlite3 … ".backup"` copy, with `-wal`/`-shm` removed), redeploy the previous commit. An old build refuses a DB with unknown migrations. |
| Docker stack unwanted | `docker compose -p <project> down` (keeps the volume). Remove the Caddy site block. Production on systemd was never touched. |
| After a cutover (§8) | Revert the Caddyfile, `systemctl start workfolio-api workfolio-dashboard`. Data written after the cutover stays in the Docker DB. |
