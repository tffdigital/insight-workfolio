# Docker files

| File | Purpose |
|---|---|
| `../../compose.yaml` (repo root) | **Hostinger Docker Manager staging stack** (GHCR images only). Guide: `docs/deployment-hostinger-docker.md` |
| `compose.build.yaml` | Overlay: build the root stack's images from this checkout (local and CI) |
| `compose.local.yaml` + `local.env` | Overlay: local development (own volume, ports 4200/3200, development mode, migrations on start) |
| `compose.ci.yaml` | Overlay: CI only (throwaway volume, TLS proxy standing in for host Caddy) |
| `check-compose.sh` | Static checks of the root `compose.yaml` (read-only, runs anywhere) |
| `ci-check.sh` | End-to-end stack test on a disposable CI runner |
| `compose.yml` + `blue.env` / `green.env` | Separate future plan: host Blue/Green with bind mounts (below) |

Local development with Docker:

```bash
export WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD)
docker compose -p workfolio-local --env-file deploy/docker/local.env \
  -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.local.yaml up -d --build
# dashboard http://localhost:3200, API http://localhost:4200; first admin:
docker compose -p workfolio-local exec api node dist/cli/create-admin.js --email you@example.com --super-admin
docker compose -p workfolio-local down        # keeps the local volume; add -v to delete it
```

## Host Blue/Green plan (not used by Docker Manager)

Images are built from the repo root and are free of secrets.

```bash
docker build -f apps/api/Dockerfile --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) -t workfolio-api:$(git rev-parse --short=12 HEAD) .
docker build -f apps/dashboard/Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://<api host> --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) -t workfolio-dashboard:$(git rev-parse --short=12 HEAD) .
```

## Colours

`compose.yml` with `blue.env` or `green.env` describes one colour.

| | API | Dashboard | Network |
|---|---|---|---|
| blue | 127.0.0.1:4000 | 127.0.0.1:3000 | 172.31.250.0/24 |
| green | 127.0.0.1:4001 | 127.0.0.1:3001 | 172.31.251.0/24 |

Every port binds to loopback only. Caddy on the host is the public entry.

**Never run two API containers against one database (API-13).** The API sits behind the `api` profile so a plain `up` never starts it. The dashboard is stateless, so both colours may run at once.

## Per-host variables (never committed)

- `WORKFOLIO_UID`, `WORKFOLIO_GID`: the host `workfolio` user, which owns `/var/lib/workfolio`.
- `API_IMAGE`, `DASHBOARD_IMAGE`: pinned by SHA tag, never `:latest`.
- `API_ENV_FILE`: defaults to `/etc/workfolio/api.env`.
- `WORKFOLIO_DATA_DIR`: defaults to `/var/lib/workfolio`.
- `LOG_DRIVER`: defaults to `journald`. Use `json-file` on a laptop.

## Local test (laptop, copy of the dev database)

Write a throwaway production-shaped env file outside the repo with:
- `NODE_ENV=production`
- an absolute `file:` `DATABASE_URL`
- a random `JWT_SECRET`
- https `CORS_ORIGINS` / `DASHBOARD_URL`
- dummy OneDrive values (`/ready` then reports storage down, by design)

Copy the database with SQLite's online backup API from a **read-only** connection. A read-write connection checkpoints the source WAL when it closes.

The data directory must be under `$HOME`: Colima only shares that with the VM.

```bash
mkdir -p ~/wf-docker-test/db && sqlite3 -readonly apps/api/data/dev.db ".backup $HOME/wf-docker-test/db/workfolio.db"
export WORKFOLIO_UID=$(id -u) WORKFOLIO_GID=$(id -g) LOG_DRIVER=json-file \
  WORKFOLIO_DATA_DIR=$HOME/wf-docker-test API_ENV_FILE=$HOME/wf-docker-test/prodlike.api.env \
  API_IMAGE=workfolio-api:local DASHBOARD_IMAGE=workfolio-dashboard:local
docker compose -f deploy/docker/compose.yml --env-file deploy/docker/green.env --profile api up -d
```

Migrations are one-off runs and never happen at boot:

```bash
docker compose ... run --rm api node dist/cli/migrate.js
```
