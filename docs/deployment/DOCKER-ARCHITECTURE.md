# Docker architecture (Phase D1) and deployment reliability (Phase D2)

**Status:** IMPLEMENTED IN THE REPOSITORY on 2026-12-21 (D1–D4 approved for the repository only). It was merged into `main` on 2026-12-23 (PR #21, merge commit `e295163`; CI evidence in tracker §1.1 and §1.3), and it is **not deployed**. Baseline: `main` at `bee6046`. The proposal text below is kept. Where the implementation differs, it is listed here.

### Implementation notes (2026-12-21)

| Proposal | Implemented | Why |
|---|---|---|
| §3 new variables `WORKFOLIO_ENVIRONMENT`, `WORKFOLIO_DATA_VOLUME`, `DASHBOARD_TAG_SUFFIX` | Only the first two. The dashboard tag is `sha-<c>-${WORKFOLIO_ENVIRONMENT}`, **for staging too** (`sha-<c>-staging`). | One variable fewer. A tag that always names its environment means a dashboard built for one origin can never be pulled by another environment's project. Images of `bee6046` and earlier keep their old `sha-<c>` tag, and their own commit-pinned compose file still pulls them. |
| §2 marker written by the first migration | As proposed. Plus `preflight.sh adopt-volume <env>`, which marks an existing volume once and never changes a marker. | The staging volume predates the marker. Marking it is an explicit, approved step (tracker H-1). |
| API-13 "one writer": optional lock in the API (I-9) | Fixed `container_name` per environment for `api` and `migrate`. A second project for the same environment fails at create time, before its migrate can run (CI-tested). `predeploy-check.sh` refuses a project name that does not own the volume. | No application change. I-9 (an in-process lock) still needs separate approval. |
| §7 CPU limits only after a week of evidence | Provisional limits now: api 1.0, dashboard 0.5, migrate 0.5. | Requested in D2. The host is shared with production. Revisit with `docker stats` evidence (I-6). |
| §8 retention 7 days in the volume | Encrypted backups on the host in `/var/backups/workfolio-docker/<env>`, retention 30 daily, 12 weekly, 6 monthly (and always the newest). No backup is kept in the volume; a restore keeps only the database it replaced (`backups/pre-restore-<ts>/`). | The owner's proposed retention. A backup inside the volume dies with the volume. |
| §8 method: the guide's blocks | `deploy/docker/volume-backup.sh` (encrypted only). The guide's plaintext blocks remain as CI fixtures and are not an operator procedure. It refuses an unmarked volume, except the one-time, opt-in `bootstrap-backup` of staging before adoption (OD-7, resolved in PR #21; runbook §6.0 S3). | No plaintext database copy is **kept** on the host. One exists during a run, in a 0700 work folder. |
| §8 production isolation of `bootstrap-backup` (2026-12-22, I-14, I-15) | It reads the api's mounts and volumes from Docker. Refused: a bind mount whose host path is, contains or is inside `/var/lib/workfolio` (as written, or with symlinks resolved), and any volume that is not driver `local`, without options, scope `local`, in `<Docker root>/volumes/<name>/_data`. Unknown mount types and unreadable metadata are refused. | A bind of `/var` exposes production as much as a bind of its own folder. A volume's name does not prove where its data is. `backup`, `verify` and `restore` do not repeat these two checks: the `ENVIRONMENT` marker protects `backup` and `restore`, and `verify` mounts no volume. |
| §8 plaintext handling (2026-12-22, I-16) | Helper containers run with `--log-driver none`. A restore writes one 0600 file that becomes the database, after a sha256 check that it arrived complete. A malformed `BACKUP_KEEP_*` refuses the run. | The database passes through the container's output, which Docker would log. |
| §4 staging dashboard tag `sha-<c>` | `sha-<c>-staging` (see the first row) | |
| §5 local subnet 172.31.249.0/24 | Local 172.31.248.0/24; CI 172.31.249.0/24 (and 172.31.247.0/24 for its second stack) | CI already used 249. |
| §8 "same BACKUP_UPLOAD_CMD hook" | The hook exists, is **off**, and is documented as not approved (OD-5). | No upload until the owner decides. |
| F-13 SSH pre-check (runbook §6.2) | `deploy/docker/predeploy-check.sh`, CI-tested against a live stack | Replaces a hand-typed command that depended on Docker Manager's unknown env storage. |
| I-8 digest pinning | Done 2026-12-30 (not merged): `compose.yaml` requires `WORKFOLIO_API_DIGEST` and `WORKFOLIO_DASHBOARD_DIGEST`. | Owner decision: a missing digest fails closed. `BUILD_COMMIT` proves the commit, not the bytes. |
**Principle:** keep the architecture that already works for staging, and close the gaps. Add no services and no dependencies.

---

## D1. Recommended architecture

### 1. Shape (unchanged from today)

```
                     browser / desktop app
                            │ https
                 host Caddy (systemd, :80/:443) ── the only public entry, shared by every environment
          ┌─────────────────┼──────────────────────────────┐
   <env> app host     <env> api host                (production today: IP site → systemd 3000/4000)
          │                 │
   127.0.0.1:<dash port>  127.0.0.1:<api port>        loopback only; Docker never publishes 0.0.0.0
          │                 │
 ┌────────┴─────────────────┴────────────── Compose project <env> ───────────────┐
 │  dashboard (Next.js standalone, stateless)                                    │
 │      ▲ depends_on api: service_healthy                                        │
 │  api (NestJS + FFmpeg)  ◀── depends_on migrate: service_completed_successfully│
 │  migrate (one-shot: identity, isolation, config, then check or migrate)       │
 │      network "app" (own /24 per env); gateway = the only trusted proxy        │
 └───────────────────────────────┬───────────────────────────────────────────────┘
                                 │ /var/lib/workfolio
                 external named volume insight-workfolio-<env>-data
                 (SQLite WAL + encrypted OAuth token files + timelapse cache + backups/)
```

| Component | Decision | Reason |
|---|---|---|
| Dashboard | Keep the current image and service. | Stateless. The API origin is baked in at build time (see §4). |
| API | Keep it: **exactly one container per volume** (API-13). | Locks, rate limits, OAuth state and schedulers are in memory. |
| Database | **SQLite in the volume. No database container.** | The app is built on libsql/SQLite with WAL. A Postgres or MySQL service would mean a rewrite and a new dependency. |
| migrate | Keep it as a one-shot gate. Move its script into the image (§3). | It frees compose bytes (F-03) and makes the script testable with shellcheck. |
| Reverse proxy | **The host Caddy stays.** No Traefik, and no proxy container. | Caddy already terminates TLS for production. One entry point. |
| Backup | A **host** systemd timer that runs a one-off container on the volume (§8). No sidecar. | Docker Manager has no scheduler. The timer reuses the guide's CI-tested backup code. |
| Monitoring | Extend the existing `monitor.sh` pattern with staging URLs (§9). | No new tool. |

**Not added, on purpose:** Redis, a queue, Watchtower or other auto-updaters (they would bypass the migration gate), Traefik, a log shipper and a database container.

### 2. Volumes and persistence

| Environment | Volume | Created by | Contents |
|---|---|---|---|
| local | `insight-workfolio-local` (not external) | Compose | Throwaway. `down -v` deletes it. |
| staging | **`insight-workfolio-data`** (external, exists, **preserve the name**) | By hand on 12-16 (labels null) | Staging DB at schema 0039 |
| production (future) | `insight-workfolio-prod-data` (external) | By hand, at cutover only | A copy of the systemd DB restored into it (guide §15) |

**Volume identity guard (new, I-3).** The first successful migration writes `/var/lib/workfolio/ENVIRONMENT` (for example `staging`). After that, `preflight.sh` refuses to start when the file differs from `WORKFOLIO_ENVIRONMENT`. It also refuses when the file is missing on a non-empty database, until the owner writes it once. This check, not documentation, is what stops a wrong volume variable from mounting another environment's data.

The staging volume keeps its current name. The production name is new. The compose file reads the volume name from `WORKFOLIO_DATA_VOLUME`, which is **required, with no default**, and the marker check protects it.

### 3. Compose file strategy

Hostinger allows **one file, by URL, with no `build:` and at most 8192 bytes**. Overlays are impossible there. Two options:

| | A. One parameterised `compose.yaml` (**recommended**) | B. Two files (`compose.yaml` and `compose.production.yaml`) |
|---|---|---|
| Size | Fits only after the preflight moves into the image (−1.6 KB). | Each file must stay under 8 KB. Most of the content is duplicated. |
| Drift | One definition. CI checks it once. | Two definitions to keep in step. CI must check both. |
| Cross-environment risk | Contained by required variables with no defaults, plus the volume marker (§2). | The file itself contains the production names. |

Option A, concretely:
- The migrate entrypoint becomes `/app/apps/api/docker/preflight.sh`, with the same checks plus the environment marker.
- New required settings, with no defaults: `WORKFOLIO_ENVIRONMENT` (`staging` or `production`) and `WORKFOLIO_DATA_VOLUME`.
- The dashboard image becomes `…-dashboard:sha-${WORKFOLIO_BUILD_COMMIT}${DASHBOARD_TAG_SUFFIX:-}` (§4).
- Ports, subnet and gateway stay variables. Their defaults stay staging's (4100, 3100, 172.31.252.0/24).

### 4. Images and tags

| Image | Per environment? | Tag |
|---|---|---|
| api | **No.** All config is read at run time. | `sha-<commit>` (unchanged) |
| dashboard | **Yes.** `NEXT_PUBLIC_API_URL` is baked in. | Implemented: **`sha-<commit>-<environment>`** for every environment (`-staging`, `-production`). Proposed originally: staging unchanged `sha-<commit>`. Images of `bee6046` and older keep `sha-<commit>`. |

The change is in `docker-images.yml` (named `docker-publish.yml` since PR #24):
- add an `environment` input (`staging` by default, or `production`);
- `production` reads a second repository variable, `DOCKER_PUBLIC_API_URL_PRODUCTION`, builds only the dashboard, and appends the suffix;
- `tag-absent.sh`, the bundle check and verify all apply unchanged;
- `public_api_url.py` gets the production origin in its allow-list once the owner chooses the hostname (OD-3).

A runtime-configurable dashboard origin would remove the per-environment image entirely. That is an application change, so it is out of scope.

I-8 (2026-12-30): `compose.yaml` pins both images by digest; local and CI builds drop the digest in `compose.build.yaml`.

### 5. Networking

- Each environment gets its own bridge network: staging 172.31.252.0/24 (compose default), production 172.31.253.0/24 (proposed), local 172.31.248.0/24 (implemented, F-18), CI 172.31.249.0/24 and 172.31.247.0/24. Read zoho-workflow's and n8n's subnets first (runbook R-0).
- `TRUST_PROXY` = that network's gateway only. The API trusts `X-Forwarded-For` only from Caddy's path.
- Ports bind to **127.0.0.1 only**. Staging uses 4100 and 3100. Production on Docker uses 4200 and 3200 (proposed) while systemd still holds 4000 and 3000, so cutover is a Caddy switch and not a port race.
- The dashboard talks to the API only through the browser, at the public origin. Neither service needs the other's hostname.

### 6. Health checks and dependencies (unchanged)

| Service | Check | Purpose |
|---|---|---|
| migrate | exit code | Gate. 0 = start api. |
| api | `GET /api/v1/health` every 15 s, start period 60 s, 3 retries | Liveness. Reports `commit`. |
| dashboard | `GET /login` every 15 s, start period 30 s, 3 retries | Liveness |
| (manual and monitor) | `GET /api/v1/ready` | DB and storage readiness. It stays out of the healthcheck on purpose: an unhealthy api blocks the dashboard at the next deploy, so a storage outage would block deploys. Docker never restarts an unhealthy container; a hung but running api needs the monitor (I-10) or a manual restart. |

### 7. Restart policy, shutdown, logging and resources

- `restart: unless-stopped` for api and dashboard, and `"no"` for migrate (unchanged). After a reboot the daemon restarts both without migrate. That is correct, because the schema has not changed.
- Graceful stop: tini, then SIGTERM, then Nest shutdown hooks, then the DB is closed. Grace periods are 30 s and 20 s (unchanged).
- Logs: json-file, 5 × 10 MB per container (unchanged). Logs stay on the host (`docker compose logs`). No shipper.
- Resources: keep the memory limits, and **add `cpus:` limits only after one week of `docker stats` evidence** (I-6). Proposed starting values: api 1.0, dashboard 0.5, migrate 0.5. **Implemented:** these values are already set as provisional limits (implementation notes above); the week of evidence is still open. If the measured api RSS stays far below 2 g, lower its limit to protect production on the shared 8 GiB host. **D2 (I-21):** `memswap_limit` equals `mem_limit` on every service, so no container swaps on top of its limit; CI checks memory, swap, CPU, PID limit and restart policy on the running containers, not only in the file. The evidence procedure is runbook R-1.

### 8. Backup and restore

| Item | Proposal |
|---|---|
| Method | The guide's CI-tested blocks (`VACUUM INTO`, integrity check, verify), wrapped in `deploy/scripts/docker-volume-backup.sh <volume> <image>`. |
| Schedule | `workfolio-docker-backup.timer`, nightly, offset from production's backup timer. One instance per volume (`@insight-workfolio-data`). |
| Encryption | gpg symmetric with a passphrase file owned by root, stored **outside** the volume. Same pattern as production's `BACKUP_GPG_PASSPHRASE_FILE`. |
| Off-VPS | The same `BACKUP_UPLOAD_CMD` hook as production. The destination must **not** be production's OneDrive account (F-07). |
| Retention | Proposed: in the volume, 7 days. **Implemented:** on the host, outside the volume, 30 daily / 12 weekly / 6 monthly. Off-VPS: owner decision (OD-5). |
| Restore | The guide's §14 steps 1–5 (stop the volume's users, restore through a one-off container, then deploy). Known limit: the switch is two renames, not one atomic step. A restore killed between them leaves a marked volume with no database; the gate then refuses every deploy until a restore (tracker K-11; runbook §7, warning). |

### 9. Monitoring

Add staging's `/api/v1/health`, `/api/v1/ready` and dashboard `/login` URLs to the existing monitor (I-10), plus a TLS-expiry check (P3-22). Alerts use the same channel as production.

### 10. Reverse-proxy compatibility (Caddy blocks, text only, approval required)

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

The API block does not compress, and it copies production's body limit and stream settings from `Caddyfile.ip`, which fixes P3-29. Applying this needs a Caddy restart (`admin off`), which briefly interrupts production. Back up the live Caddyfile before the blocks are appended; the order, the undo and the `install-vps.sh` warning are in the guide's Caddy section (`docs/deployment-hostinger-docker.md`).

---

## D2. Deployment reliability

Legend:
- **Yes**: works and is tested.
- **Partial**: works with a known gap.
- **No**: missing.

| Scenario | Today (staging) | Evidence | Gap → task |
|---|---|---|---|
| Fresh installation | **Yes** | D1 then D2, done 12-17 and verified 12-21 (36 migrations, schema 0039). | n/a |
| Container restart | **Yes** | `unless-stopped`. migrate does not run, and the schema matches. | n/a |
| VPS reboot | **Partial** | The restart policy brings the containers back without depends_on ordering, which is harmless. | Is `docker.service` enabled at boot? **U** (R-0). |
| Application update | **Yes**, with a caveat | Change `WORKFOLIO_BUILD_COMMIT` and the URL, then redeploy. | A failed preflight leaves the stack down (F-13). An SSH pre-check is required for production (runbook §6.2). |
| Image rollback | **Yes** (no migration) / **Partial** (after a migration) | `sha-` tags are write-once. Old builds refuse newer schemas. | A rollback after a migration needs a restore (documented). GHCR retention is unverified: list the old tags before relying on them. |
| DB persistence across redeploy | **Yes** | External volume. `down -v` keeps it (CI). | Project delete semantics are unknown: never delete the project. |
| Migration failure | **Yes** | Each migration is atomic. migrate exits non-zero and the api does not start. | Recovery = fix and redeploy, or restore plus the previous commit. |
| Backup and restore | **Partial** | The commands are CI-tested. | No backup exists yet (F-10). No schedule, encryption or off-VPS copy (I-5). |
| Health verification | **Partial** | Healthchecks run and `/ready` is checked by hand. | No external monitor (I-10). No HTTPS path until Caddy is configured. |
| Safe environment variable changes | **Partial** | A change is a redeploy, and migrate re-validates the config before the api starts. A bad value stops the deploy. | Same downtime caveat as an update. Values are stored in plaintext in Hostinger (F-06). Avoid `$ , # ' "` and spaces (template rules). |
| Wrong project or volume | **No** guard | Only documentation and the port clash. | I-1 docs, I-3 marker. |

**Verdict D2:** staging is reliable for the normal paths: install, restart, update, rollback without migration, and migration failure. The gaps are operational (backup, monitoring, the boot check) and one structural guard (volume identity). For production, two items become mandatory: the SSH pre-check (zero-downtime refusal) and scheduled, encrypted, off-VPS backups.
