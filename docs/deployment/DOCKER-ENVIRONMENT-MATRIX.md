# Docker environment matrix (Phase D4)

Date: 2026-12-21. Baseline: `main` at `bee6046`. **Updated after the D1–D4 repository implementation** (PR #21, branch `docs/docker-compose-d0`, commit `dd1b138` plus the documentation corrections, the OD-7/K-2 and K-3 remediation and the D4 completion of 2026-12-22; merged into `main` on 2026-12-23, merge commit `e295163`): rows marked *(repo: done)* are implemented and CI-tested in the repository and merged, but not deployed.

Each column is a separate trust domain. **No database, volume, credential, OAuth token, JWT secret, encryption key, OneDrive account or Entra app is shared between columns.**

Status labels:
- **exists**: in the repository or on the host today.
- **proposed**: needs approval. See [`DOCKER-IMPLEMENTATION-TRACKER.md`](DOCKER-IMPLEMENTATION-TRACKER.md).
- **repo: done**: implemented in the repository; it reaches the host only with a separately approved deploy.

## 1. Matrix

| | Local development | Staging | Production (Docker, future) | Production (today, for reference) |
|---|---|---|---|---|
| Status | exists | exists, running (V) | **proposed** | systemd, running |
| Where | Developer laptop | VPS srv2130302, Docker Manager | VPS srv2130302, Docker Manager or SSH | VPS srv2130302 |
| Compose files | `compose.yaml` + `deploy/docker/compose.build.yaml` + `compose.local.yaml` | `compose.yaml` only (commit-pinned URL) | the **same** `compose.yaml` (repo: done) | none (`deploy/systemd/*.service`) |
| Compose project | `workfolio-local` | **`insight-workfolio`** (the guide now says so too; repo: done) | `insight-workfolio-prod` (OD-2 recommendation) | n/a |
| Images | Built locally, named `ghcr.io/…:sha-<HEAD>`, `…dashboard:sha-<HEAD>-local` (never pushed) | GHCR `api:sha-<c>`, `dashboard:sha-<c>-staging` (repo: done; `bee6046` and earlier were published as `dashboard:sha-<c>`) | GHCR `api:sha-<c>`, `dashboard:sha-<c>-production` (repo: done) | Built on the VPS by `deploy.sh` |
| Env source | `deploy/docker/local.env` (placeholders, committed) | Hostinger project variables (paste block from `docs/deployment/hostinger-environment-template.txt`). **Saving them deploys.** | Hostinger project variables, separate project | `/etc/workfolio/api.env`, `dashboard.env` (root-only) |
| `NODE_ENV` | development | production | production | production |
| `WORKFOLIO_ENVIRONMENT` (required, no default; repo: done) | `local` | `staging` | `production` | n/a |
| `WORKFOLIO_DATA_VOLUME` (required, no default; repo: done) | `insight-workfolio-local` (not external, disposable) | **`insight-workfolio-data`** (external, preserve) | `insight-workfolio-prod-data` (external, created at cutover) | Host directory `/var/lib/workfolio` |
| Volume marker `/var/lib/workfolio/ENVIRONMENT` (repo: done) | written on first start | **must be written once** (`adopt-volume staging`, with the **published** image of the new commit) after the encrypted baseline backup and before the pre-check (runbook §6.0) | **not written by a deploy**: production without a database is refused; written by `volume-backup.sh import` (guide §15), rehearsed with synthetic data only | n/a |
| Fixed container names (repo: done) | `insight-workfolio-local-api` / `-migrate` | `insight-workfolio-staging-api` / `-migrate` | `insight-workfolio-production-api` / `-migrate` | n/a |
| DB file (inside the container) | `/var/lib/workfolio/db/workfolio.db` | same path, **inside the volume** | same path, inside its own volume | — |
| DB file (on the host) | Docker VM | `/var/lib/docker/volumes/insight-workfolio-data/_data/db/workfolio.db` | `/var/lib/docker/volumes/insight-workfolio-prod-data/_data/db/workfolio.db` | **`/var/lib/workfolio/db/workfolio.db`** |
| Migrations | Automatic on every start (`compose.local.yaml`) | Only with `WORKFOLIO_MIGRATE_COMMIT=<c>`, once, after an encrypted backup. Pre-check `deploy/docker/predeploy-check.sh` **mandatory before every deploy**. A follow-up deploy without `WORKFOLIO_MIGRATE_COMMIT` is **mandatory** after a migration. | Same as staging | `deploy.sh <ref> --migrate` |
| API port (loopback) | 4200 | 4100 | 4200 (proposed) | 4000 |
| Dashboard port (loopback) | 3200 | 3100 | 3200 (proposed) | 3000 |
| Docker subnet | **172.31.248.0/24** (repo: done, F-18). CI: 172.31.249.0/24, plus 172.31.247.0/24 for its second, temporary stack. Quarantined Blue/Green files: 250 and 251. | 172.31.252.0/24 (compose default; the live staging network is unverified until R-0) | 172.31.253.0/24 (template; check for clashes first, runbook R-0) | n/a |
| Memory limits (repo: done, provisional until I-6) | as staging | api 2 GiB, dashboard 1536 MiB, migrate 512 MiB; no swap on top (`memswap_limit`); 256 processes each | same; two stacks at these ceilings do not fit the 8 GiB, 2 vCPU host beside production, so measure first (runbook R-1) | none |
| CPU limits (repo: done, provisional) | as staging | api 1.0, dashboard 0.5, migrate 0.5 | same; revisit with `docker stats` evidence (I-6) | none |
| Public API origin | `http://localhost:4200` | `https://workfolio.tffdigital.tech` (DNS set up, **no Caddy site yet**) | Owner decision (OD-3) | `https://189.72.144.117` (IP) |
| Public dashboard origin | `http://localhost:3200` | `https://workfolio-app.tffdigital.tech` | Owner decision (OD-3) | `https://189.72.144.117` |
| `CORS_ORIGINS` / `DASHBOARD_URL` | `http://localhost:3200` | the staging app origin | the production app origin | the IP origin, plus tauri |
| Screenshot storage | `local` (in the volume) | `onedrive`, folder `InsightWorkfolio-Staging` | `onedrive`, folder `InsightWorkfolio` with `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true` (cutover only) | `onedrive`, `InsightWorkfolio` |
| OneDrive / M365 account | none | **A dedicated staging account (required, OD-1)**. Today it is IT@, shared with production's backups (F-07). | Production's IT@ account | IT@ |
| Entra app | none | **A dedicated staging app** with redirect `https://workfolio.tffdigital.tech/api/v1/storage/onedrive/oauth/callback` (P3-07 unverified) | Production's app, with the production redirect | Production's app |
| `JWT_SECRET` | Committed placeholder (local only) | Staging only. **Rotate (F-06).** | Production's current value, moved at cutover (otherwise every session is logged out) | `/etc/workfolio/api.env` |
| `ONEDRIVE_TOKEN_KEY` | n/a | Staging only. **Rotate (F-06).** | Production's value. It must match the token file copied at cutover. | api.env |
| Mail | none | `none` (default) | As production | As configured |
| TLS | none (http on localhost) | Host Caddy, Let's Encrypt (pending, F-08) | Host Caddy | Host Caddy, IP certificate |
| Backups | none | **None today** (F-10). Only `volume-backup.sh` (encrypted) is allowed. The first one is the one-time pre-adoption baseline `bootstrap-backup` (OD-7, repo: done in PR #21; **running it needs approval**, H-1 S3); `backup` refuses the volume until it is adopted. Timer `workfolio-docker-backup@staging.timer` (repo: done; **install needs approval**): gpg AES-256, 30 daily / 12 weekly / 6 monthly, in `/var/backups/workfolio-docker/staging`, never in the volume. Retention values must be whole numbers. A failed run alerts nobody yet (tracker K-12). | `workfolio-docker-backup@production.timer`, installed **before** cutover | `workfolio-backup.timer` |
| Backup destination off the VPS | n/a | **None until OD-5.** Never production's OneDrive | Owner decision (OD-5) | Production's existing target |
| GHCR pull credential | none (local build) | root's `docker login` today (shared with zoho-workflow, F-15). Requirement documented (guide §5): a dedicated classic PAT, `read:packages` only, with an expiry | The same dedicated token (OD-4). Packages stay private | n/a |
| Monitoring | none | Proposed: add to the monitor (I-10) | Monitor plus TLS expiry | `workfolio-monitor.timer` |
| Who may deploy | Developer | Owner, in Docker Manager | Owner, with written approval per deploy | Owner, with `deploy.sh` |

## 2. Separation rules (enforced or proposed)

| Rule | Enforced by | Status |
|---|---|---|
| Staging never uses production's DB file | The fixed `DATABASE_URL` inside the volume (compose.yaml). The host path is never mounted. | **enforced** (R) |
| Staging never writes production's OneDrive folder | migrate refuses `InsightWorkfolio` / `Workfolio Screenshots` unless `WORKFOLIO_ALLOW_PRODUCTION_ONEDRIVE=true` | **enforced** (R) |
| Staging cannot reach production's OneDrive **account** | Only a separate account achieves this, because the folder check does not | **not enforced** (F-07, OD-1) |
| Staging's dashboard never calls production's API | `public_api_url.py` plus the bundle check in CI | **enforced** (R) |
| A volume belongs to one environment | The `ENVIRONMENT` marker, checked by `migrate` (`apps/api/docker/preflight.sh`), by `volume-backup.sh` and by `predeploy-check.sh` | **repo: done** (CI-tested) |
| The one read of an unmarked volume (staging's pre-adoption baseline) cannot reach production | `volume-backup.sh bootstrap-backup`: staging only, explicit opt-in, refuses production-named volumes, projects and containers, a bind mount that is, contains or is inside the host's `/var/lib/workfolio`, any volume of the api that is not plain local Docker storage (driver, options, scope, location), an api with production's environment or OneDrive/Graph folder, a marked volume, and more than one running user of the volume. Writes nothing to the volume. | **repo: done** (tested, ci-check §5e and `docker-stack-config.test.ts`); not run on the host. The live volume's driver and options are not inspected yet (R-0 check 6) |
| The database is never kept in plaintext outside its volume | `volume-backup.sh`: gpg is mandatory, no Docker log for the helper containers, a 0700 work folder removed on exit (after a SIGKILL: by the next run) | **repo: done** (tested, ci-check §5d) |
| One API per volume | Fixed container names per environment (a second project for the same environment cannot start; CI-tested). The marker (one environment per volume). `predeploy-check.sh` refuses a project that does not own the volume. A lock file in the API (I-9) is still an app change needing approval. | **repo: done**, except I-9 |
| A failed deploy does not stop the live API | `predeploy-check.sh` runs the gate beforehand, without stopping anything (CI-tested). A real failed deploy still removes the api (a Compose behaviour). | **repo: done** (process) |
| Secrets differ per environment | Generator commands in the template. Compare hashes, never values. | **process only** (P3-21) |
| Local never touches the VPS | `local.env` placeholders, non-external volume, `NODE_ENV=development` | **enforced** (R) |

## 3. Owner decisions referenced here

| ID | Decision | Recommendation |
|---|---|---|
| OD-1 | Staging M365 account and Entra app | A dedicated account and a dedicated app, before any OAuth connect |
| OD-2 | Canonical project names | Keep **`insight-workfolio` = staging**, because renaming means recreating the project. Name the production project `insight-workfolio-prod`. |
| OD-3 | Production Docker hostnames | Two DNS names, as staging has (for example `workfolio.<domain>` and `workfolio-app.<domain>`). The IP origin cannot be baked into the dashboard, because the guard refuses IP literals. |
| OD-4 | GHCR access | A dedicated classic PAT with `read:packages` only, on a dedicated account, with an expiry. The packages stay private (owner instruction, 2026-12-21). |
| OD-5 | Off-VPS backup target for Docker volumes | A target outside production's OneDrive account. Retention is set in the repository: 30 daily, 12 weekly, 6 monthly. Nothing is uploaded until this is decided. |
