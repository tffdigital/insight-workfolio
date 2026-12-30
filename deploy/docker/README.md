# Docker files

One `compose.yaml` (repo root) serves every environment. `WORKFOLIO_ENVIRONMENT` and `WORKFOLIO_DATA_VOLUME` choose the environment and have no default. Guide: `docs/deployment-hostinger-docker.md`. Plan and status: `docs/deployment/DOCKER-IMPLEMENTATION-TRACKER.md`.

| File | Purpose |
|---|---|
| `../../compose.yaml` (repo root) | **Hostinger Docker Manager stack** (GHCR images only). Staging = project `insight-workfolio`, volume `insight-workfolio-data`. Production on Docker (future) = `insight-workfolio-prod`, `insight-workfolio-prod-data` |
| `../../apps/api/docker/preflight.sh` | The deploy gate that `migrate` runs, baked into the api image: build identity, placeholders, storage isolation, **volume environment marker**, then migrations or a check. `adopt-volume <env>` marks an existing volume once |
| `predeploy-check.sh` | **Run over SSH before every deploy.** Runs the new image's gate in a one-off container, without migration approval and without touching the running api |
| `volume-backup.sh` | Encrypted backup of one volume (gpg AES-256), plus `verify`, `restore`, `import` into a new volume, and retention (30 daily, 12 weekly, 6 monthly). Units: `../systemd/workfolio-docker-backup@.service` / `.timer`. Settings: `../env/docker-backup.env.example` |
| `compose.build.yaml` | Overlay: build the root stack's images from this checkout (local and CI) |
| `compose.local.yaml` + `local.env` | Overlay: local development (environment `local`, own volume, ports 4200/3200, subnet 172.31.248.0/24, development mode, migrations on start) |
| `compose.ci.yaml` | Overlay: CI only (environment `ci`, throwaway volume, TLS proxy standing in for host Caddy) |
| `check-compose.sh` | Static checks of the root `compose.yaml` (read-only, runs anywhere) |
| `ci-check.sh` | End-to-end stack test on a disposable CI runner |
| `public_api_url.py` (+ test) | Guard for the API origin baked into the dashboard image |
| `publish-gate.sh`, `tag-absent.sh`, `version-tag.sh`, `check-dashboard-image.sh` | Publishing guards used by `.github/workflows/docker-publish.yml` |
| `legacy/` | **Quarantined** host Blue/Green files (D0 F-17). Not used. They refuse to render without an explicit data directory, because their old default was production's `/var/lib/workfolio` |

Container paths are not host paths. `/var/lib/workfolio` inside a container is the Docker volume. On the VPS, the host's own `/var/lib/workfolio` is the **systemd production** database.

Local development with Docker:

```bash
export WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD)
docker compose -p workfolio-local --env-file deploy/docker/local.env \
  -f compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.local.yaml up -d --build
# dashboard http://localhost:3200, API http://localhost:4200; first admin:
# every later command needs the same --env-file and -f flags as the first one (shown as …):
docker compose -p workfolio-local … exec api node dist/cli/create-admin.js --email you@example.com --super-admin
docker compose -p workfolio-local … down      # keeps the local volume; add -v to delete it (local only)
```

Images are built from the repo root and contain no secrets:

```bash
docker build -f apps/api/Dockerfile --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) -t workfolio-api:$(git rev-parse --short=12 HEAD) .
docker build -f apps/dashboard/Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://<api host> --build-arg WORKFOLIO_BUILD_COMMIT=$(git rev-parse HEAD) -t workfolio-dashboard:$(git rev-parse --short=12 HEAD) .
```

**Never run two API containers against one database (API-13).** The root stack enforces one per environment through fixed container names, and one environment per volume through the marker.
