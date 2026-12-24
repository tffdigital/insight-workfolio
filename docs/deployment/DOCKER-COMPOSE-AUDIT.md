# Docker Compose audit (Phase D0, read-only)

> **Historical record.** This is the D0 audit as written on 2026-12-21, before the D1–D4 implementation. Its findings, score and "nothing changed yet" statements describe `bee6046` and are kept unchanged as evidence. One thing it names no longer exists: PR #24 replaced `.github/workflows/docker-images.yml` with `docker-publish.yml` and removed its `v*` tag trigger (publishing is by manual dispatch from `main` with an approval only), so the command in §8 names the new file. For the current status of each finding, see [`DOCKER-IMPLEMENTATION-TRACKER.md`](DOCKER-IMPLEMENTATION-TRACKER.md).

- **Date:** 2026-12-21
- **Target:** `main` at `bee6046069e7e26418a7c0f54d4d6ed6b018e463`. Staging runs this commit (`sha-bee6046…`).
- **Method:**
  - Read every Docker, Compose, CI, deploy and env file in the repository.
  - Ran `bash deploy/docker/check-compose.sh` locally (Compose 5.8.1, no daemon): **PASS**.
  - Reused the host evidence collected earlier today in `evidence/phase3-full-audit/` (05:10Z–05:25Z).
- **Not done (by design):**
  - No SSH and no Hostinger API calls in this phase. `vps_docker_get` returns env values in plaintext, so it is never called again.
  - Nothing was deployed, restarted, migrated, pruned or edited on any server.
  - No application code was changed.
- **Status labels:**
  - **V**: verified on the host on 12-21 (Phase 3 evidence).
  - **R**: verified in the repository today.
  - **U**: unverified; needs the owner or SSH.

Companion documents:
- [`DOCKER-ARCHITECTURE.md`](DOCKER-ARCHITECTURE.md): D1 architecture and D2 reliability.
- [`DOCKER-ENVIRONMENT-MATRIX.md`](DOCKER-ENVIRONMENT-MATRIX.md): D4 environments.
- [`DOCKER-DEPLOYMENT-RUNBOOK.md`](DOCKER-DEPLOYMENT-RUNBOOK.md): D3 commands.
- [`DOCKER-IMPLEMENTATION-TRACKER.md`](DOCKER-IMPLEMENTATION-TRACKER.md): sequence and status.

---

## 1. Readiness score: **60 %** (66 / 110)

**Scope of the score:** a Compose deployment that can be built, configured, started, updated, verified and recovered, for **local, staging and production**. Production does not run on Docker today; it runs on systemd. The score therefore measures how close the repository and the host are to running every environment on Compose. It does not grade the application.

**Method:** 12 areas. Ten are weighted 10 and two are weighted 5. Each area gets a score for its evidence:
- full marks: implemented, tested and verified;
- partial marks: implemented but untested, or untested on the host;
- 0: missing.

| # | Area | Weight | Score | Why not full marks |
|---|---|---|---|---|
| 1 | Images (Dockerfiles, build identity, non-root, pinned base) | 10 | **10** | n/a |
| 2 | Image publishing (GHCR, gates, tags) | 10 | **6** | The dashboard image depends on its environment, but its tag does not say which one (F-04). Compose pins by tag, not digest (F-11). The packages are private and depend on root's credential (F-15). |
| 3 | Compose definition (services, hardening, health, restart, logs, limits) | 10 | **8** | Only 132 bytes are left under Hostinger's 8192-byte limit (F-03). No CPU limits; the RAM total is unverified (F-14). |
| 4 | Environment and secrets | 10 | **5** | Staging secrets are stored in plaintext in Docker Manager and were exposed on 12-21 (F-06). Staging is bound to production's OneDrive account (F-07). No production Docker env exists. |
| 5 | Database persistence and volume | 10 | **6** | The staging volume is external and survives `down -v` (R, V). The volume name is hard-coded to staging. Nothing ties a volume to its environment (F-05). |
| 6 | Migrations | 10 | **9** | Per-commit approval, check-only by default, atomic per migration (R). D3 is still pending: the approval line is still set (F-09, an operational item). |
| 7 | Networking and reverse proxy | 10 | **3** | Containers bind to loopback only (V). Caddy has no `.tech` routes or TLS (F-08). Staging has no `/desktop-downloads` route (F-16). Production routing to Docker is not designed. |
| 8 | Backup and restore | 10 | **4** | The commands are documented and CI-tested (R). No backup of the migrated staging DB exists (F-10). There is no schedule, no encryption and no automatic off-VPS copy (F-12). |
| 9 | Update and rollback | 10 | **6** | Rollback by commit works, and tags are write-once by workflow (R). A failed preflight takes the stack down (F-13). Image retention is unverified. |
| 10 | Health verification and monitoring | 5 | **3** | Container healthchecks exist (R, V). `/ready` is checked only by hand, nothing watches staging, and there is no TLS-expiry check. |
| 11 | Environment separation (local, staging, production) | 10 | **4** | Local and staging exist. Production on Docker does not. Project names are inconsistent (F-01). |
| 12 | Documentation accuracy | 5 | **2** | The wrong project name is used throughout (F-01). The host path is confusing (F-02). The Caddy block is deficient (P3-29). |
| | **Total** | **110** | **66 → 60 %** | |

**Two narrower views of the same evidence:**
- **Staging only** (areas 1–10 and 12, leaving out the production half of 7 and 11): about **70 %**.
- **Production on Docker:** about **35 %**. The images and Compose design carry over. The environment, volume, routing, backup schedule and cutover do not exist yet.

The Phase 3 staging-closure score from this morning (≈35 %, 37/106) measures something different: whether staging is **operationally closed**, which covers credentials, backup, Caddy, admin and handover. Both scores are consistent with each other.

---

## 2. Existing files and their responsibilities

### 2.1 Images

| File | Responsibility | Findings |
|---|---|---|
| `apps/api/Dockerfile` | Builds the NestJS API image in stages: base, build, prod-deps, runtime. | Node 24.23 bookworm-slim pinned by digest. pnpm comes from `packageManager` (11.9.0) through corepack, with a frozen lockfile. The runtime installs ffmpeg, tini and ca-certificates. `BUILD_COMMIT` must be 40 hex and is a root-owned 0444 file. Runs as `USER node`. `/var/lib/workfolio/{db,secrets,tmp/timelapses}` is created and owned by node, so a fresh named volume is writable. Image HEALTHCHECK: `/api/v1/health`. Entrypoint `tini --`, then `node dist/main.js`. **R: good.** |
| `apps/dashboard/Dockerfile` | Builds the Next.js standalone image. | `NEXT_PUBLIC_API_URL` is a required build argument and is **baked into the bundle, so the image only works for one environment**. The same `BUILD_COMMIT` rules apply. tmpfs-backed `.next/cache` and `route-cache`. HEALTHCHECK `/login`. **R: good, see F-04.** |
| `.dockerignore` | Defines the build context: the repository root. | Excludes `.env*` (except `.example`), keys, `*.db`, docs, `.git`, and the desktop and extension sources. **R: good.** |

**Node and package manager consistency (R):**
- The root `package.json` has `engines.node >=24.7` and `packageManager pnpm@11.9.0`.
- `.nvmrc` = 24.
- CI uses `node-version: 24` with `pnpm/action-setup` (which reads `packageManager`).
- Both images use node 24.23.0.
- Result: consistent.

### 2.2 Compose

| File | Responsibility | Used by |
|---|---|---|
| `compose.yaml` (root, **8060 bytes**) | The staging stack for Hostinger Docker Manager ("Compose from URL"). Services: `migrate`, a one-shot preflight that migrates only on approval; `api`; `dashboard`. Images: `ghcr.io/tffdigital/insight-workfolio-{api,dashboard}:sha-${WORKFOLIO_BUILD_COMMIT}`. External volume `insight-workfolio-data`. Network `app` at 172.31.252.0/24. Ports `127.0.0.1:4100` and `127.0.0.1:3100`. | Docker Manager project **`insight-workfolio`** (V) |
| `deploy/docker/compose.build.yaml` | Overlay: builds the images locally instead of pulling them. | Local, CI |
| `deploy/docker/compose.local.yaml` + `local.env` | Overlay: local development. NODE_ENV=development, its own non-external volume `insight-workfolio-local`, ports 4200 and 3200, migrations on every start, local screenshot storage. | Developers |
| `deploy/docker/compose.ci.yaml` | Overlay: CI. A throwaway volume, plus a Caddy TLS proxy standing in for the host Caddy. | `ci-check.sh` |
| `deploy/docker/compose.yml` + `blue.env`, `green.env` | An unused "host Blue/Green with bind mounts" plan, documented as future. It uses `env_file: /etc/workfolio/api.env` and binds `/var/lib/workfolio`. | Nobody. **Risk: it binds production's data directory by default (F-17).** |

### 2.3 Checks and CI

| File | Responsibility |
|---|---|
| `deploy/docker/check-compose.sh` | Renders `compose.yaml` statically and checks it. Required variables fail closed, settings get through either way they are delivered, the template is the complete contract, and the hardening, restart, health and limit settings are present. **PASS locally today.** |
| `deploy/docker/ci-check.sh` | End-to-end check on a CI runner. It builds the images and runs the stack behind TLS with the real browser flow, the backup and restore blocks taken from the guide, the `down -v` volume-keep test, and a secret-leak scan of the logs. |
| `apps/api/test/docker-stack-config.test.ts` | Unit-level checks of the compose and env contract. |
| `deploy/docker/public_api_url.py` (+ test) | Guard on the API origin that gets baked into the dashboard. It must be an https DNS name, never the production IP or `srv2130302.hstgr.cloud`. |
| `deploy/docker/check-dashboard-image.sh` | Checks that the dashboard bundle contains the approved origin and no production address. |
| `deploy/docker/tag-absent.sh` | Refuses to overwrite a published `sha-` or version tag. |
| `.github/workflows/ci.yml`, job `docker-stack` | Runs `ci-check.sh`. It is a gate for publishing. |
| `.github/workflows/docker-images.yml` (since PR #24: `docker-publish.yml`, without the tag trigger) | Builds and publishes to GHCR. Triggered by manual dispatch (from main, with a 40-hex SHA) or a `v*` tag. Gates: green docker-stack CI, commit on main, a required reviewer on `docker-publish`, write-once tags, a bundle check, SBOM and max provenance. The `verify` job pulls the images back and checks their revision label and `BUILD_COMMIT`. |

### 2.4 Configuration and documentation

| File | Responsibility | Findings |
|---|---|---|
| `docs/deployment/hostinger-environment-template.txt` | The env contract for Docker Manager: a paste block of 12 lines plus optional lines. | Placeholders only, good (R). Uses the `.tech` hosts. |
| `docs/deployment-hostinger-docker.md` | The full staging guide, §1–§17. | Thorough, but it names the project `insight-workfolio-staging` (F-01). |
| `deploy/docker/README.md` | Index of the Docker files. | Accurate. |
| `apps/api/.env.example`, `apps/dashboard/.env.example`, `deploy/env/*.example` | Env for systemd and local non-Docker setups. | Not used by Compose. That is fine, but the matrix must say so. |
| `deploy/caddy/Caddyfile`, `Caddyfile.ip` | The production host Caddy, with one IP site: `/api` → 4000, `/desktop-downloads`, everything else → 3000. | No `.tech` blocks (V). `admin off`, so changes need a restart. |
| `deploy/systemd/*`, `deploy/scripts/*` | **Production (systemd)**: deploy, backup, restore, monitor. | Out of scope for change. `backup-db.sh` targets the host DB path only. |
| `render.yaml` | Superseded Render plan. | Dead config, marked SUPERSEDED. Candidate for removal (not in D-scope). |

---

## 3. Findings: the 17 D0 audit items

| # | Item | Status | Evidence / note |
|---|---|---|---|
| 1 | Dockerfiles | **PASS** (R) | §2.1 |
| 2 | Compose files | **PASS for staging, partial overall** (R) | Root file plus 3 overlays. No production stack. An unused Blue/Green file binds production's path (F-17). |
| 3 | Build contexts and arguments | **PASS** (R) | Context = repository root. Arguments: `WORKFOLIO_BUILD_COMMIT` (both images), `NEXT_PUBLIC_API_URL` (dashboard), and the optional `NODE_IMAGE` override. |
| 4 | Node and pnpm consistency | **PASS** (R) | §2.1 |
| 5 | Production build commands | **PASS** (R) | api: `pnpm --filter ./packages/* build && pnpm --filter @workfolio/api build`. dashboard: `next build` with `WORKFOLIO_DASHBOARD_STANDALONE=1`. |
| 6 | Runtime commands and entrypoints | **PASS** (R) | tini as PID 1 in the API image, and in the dashboard through the compose entrypoint. The `migrate` entrypoint is an inline `/bin/sh` script in compose.yaml (F-03). |
| 7 | Environment variables | **PARTIAL** | The contract is complete: 58 settings in `env.ts`, 45 passed through, 3 left out on purpose, and CI checks it (R). Secrets are plaintext in Docker Manager (F-06). |
| 8 | Database type, path, persistence | **PASS for staging** (R, V) | SQLite (libsql) at `file:/var/lib/workfolio/db/workfolio.db` inside the volume, WAL. On the host, `/var/lib/docker/volumes/insight-workfolio-data/_data/db/workfolio.db`. **The host path `/var/lib/workfolio/db/workfolio.db` is PRODUCTION (F-02).** |
| 9 | Migrations and initialization | **PASS** (R, V) | 36 migrations in `packages/database/src/migrations.ts`. D2 applied them all; schema 0039 (V). D3 pending (F-09). |
| 10 | API and frontend networking | **PARTIAL** | Bridge network `app`. Host Caddy reaches the containers through the gateway 172.31.252.1, which is also `TRUST_PROXY`. The dashboard calls the API through the browser at the baked origin, so there is no server-side API call. Caddy routes are missing (F-08). |
| 11 | Health checks and dependencies | **PASS** (R, V) | migrate → `service_completed_successfully` → api → `service_healthy` → dashboard. `/ready` is not in any healthcheck, by design (storage outages must not restart the API). |
| 12 | Restart policy and graceful shutdown | **PASS, one caveat** (R) | `unless-stopped`, and `"no"` for migrate. tini, `app.enableShutdownHooks()`, the DB is closed in `onApplicationShutdown`, `stop_grace_period` 30 s for api and 20 s for the dashboard. Caveat: after a VPS reboot, the Docker daemon restarts containers **without** `depends_on` ordering. That is harmless here, because migrate does not re-run and the schema already matches. Whether `docker.service` is enabled at boot is **U**. |
| 13 | Logging and resources | **PARTIAL** | json-file, 5 × 10 MB per container (R). Memory limits: api 2 g, dashboard 1.5 g, migrate 512 m. PIDs 256. **No CPU limits.** Combined RAM on the 8 GiB / 2 vCPU host (production, staging, zoho-workflow with mongo, n8n) is unverified (F-14, P3-16). |
| 14 | Uploads and persistent storage | **PASS** (R) | Screenshots go to OneDrive or Graph, never to the VPS. The volume holds the DB, the encrypted OAuth token files, the timelapse cache (24 h TTL) and manual backups. The dashboard has no state. The root filesystem is read-only everywhere. |
| 15 | Authentication and secret handling | **FAIL (config), PASS (code)** | The code side is strong: HS256 with iss/aud, AES-GCM token files, redacted logs, a `CHANGE_ME` refusal, and the production-folder refusal. The configuration fails: F-06 and F-07. |
| 16 | GHCR publishing and tagging | **PARTIAL** | Gates are solid (R). Gaps: F-04, F-11, F-15, and the pre-push-only bundle check (P3-24). |
| 17 | Deployment documentation | **PARTIAL** | Detailed and CI-tested where it matters (backup and restore blocks). Wrong project name (F-01). Caddy block deficient (P3-29). |

---

## 4. Missing or incorrect configuration

Severity follows the Phase 3 scale. "Fix type": **doc**, **repo** (code or config in git), **host** (VPS or Hostinger state), **owner** (decision).

| ID | Sev | Finding | Fix type |
|---|---|---|---|
| **F-01** | **High** | **Project name mismatch.** The guide names the project `insight-workfolio-staging` in 5 places, including every `P=` and `-p` command. So do the Phase 3 checklists in `evidence/`. The deployed Docker Manager project is **`insight-workfolio`** (V). Following the guide on the host would create a **second project on the same external volume**. Its `migrate` would run, and while `WORKFOLIO_MIGRATE_COMMIT` is still set (D3 pending) it would **apply migrations beside a live API**. Its api would then fail to bind 4100. The `-p insight-workfolio-staging` read commands silently show nothing. | doc + owner |
| **F-02** | **High** | **The host DB path is ambiguous.** The container path `/var/lib/workfolio/db/workfolio.db` is identical to **production's host path**. Any host-side command copied from the container docs (sqlite3, cp, backup) would hit production. | doc |
| **F-03** | Medium | **compose.yaml is at 8060 of 8192 bytes.** Any new guard or setting will exceed Hostinger's limit. The `migrate` preflight is about 1.6 KB of inline shell that belongs in the image. | repo |
| **F-04** | **High (production blocker)** | **The dashboard image is per environment, but its tag is not.** `sha-<commit>` bakes the single repository variable `DOCKER_PUBLIC_API_URL`. A production dashboard for the same commit needs another origin, but `tag-absent.sh` refuses to republish the tag, and reusing it would sign production users in to staging. | repo + owner |
| **F-05** | Medium | **The volume name is hard-coded to staging, and nothing guards the volume's identity.** Production on Compose needs its own volume. Making the name configurable without an identity check would let one wrong variable mount another environment's data. | repo |
| **F-06** | **High** | **Staging secrets** (`JWT_SECRET`, `ONEDRIVE_CLIENT_SECRET`, `ONEDRIVE_TOKEN_KEY`) are stored in plaintext by Docker Manager, are returned by the Hostinger API, and were exposed in this morning's audit session (P3-01). **Rotate them.** | host + owner |
| **F-07** | **High** | Staging OneDrive is bound to the IT@ account, the same one production uses for its DB backups (P3-02). It is also unknown whether staging reuses production's Entra app (P3-07). | owner |
| **F-08** | **High** | No Caddy site and no TLS for `workfolio.tffdigital.tech` or `workfolio-app.tffdigital.tech` (P3-04). The guide's block compresses API responses and lacks a body limit, flush and streaming, logs and noindex (P3-29). | host + doc |
| **F-09** | Medium | D3 is pending: `WORKFOLIO_MIGRATE_COMMIT` is still set in the project (P3-08). The risk is narrow, but it compounds F-01. | host |
| **F-10** | **High** | No backup of the migrated staging DB exists (P3-03). | host |
| **F-12** | Medium | Backups of the Docker volume are manual only: no schedule, no gpg, no off-VPS copy. Production's systemd backup does not cover the volume. | repo + host |
| **F-11** | Low | Compose pins images by tag, not digest (P3-12). `BUILD_COMMIT` proves which commit an image came from, but not which exact build. | repo (optional) |
| **F-13** | Medium | **A failed preflight takes the stack down.** Compose removes the old `api` before the new `migrate` runs (measured, and asserted in CI). That is acceptable for staging, but **not for production**, without an SSH pre-check before the deploy. | doc (+ repo optional) |
| **F-14** | Medium | No CPU limits. The RAM limits add up to 3.5 GiB for staging on an 8 GiB host shared with production, zoho-workflow (mongo) and n8n (no cap). The OOM killer could pick production (P3-16). | host evidence → repo |
| **F-15** | Medium | The GHCR packages are private, and pulls rely on root's `docker login`, which probably also serves zoho-workflow (P3-17). The token's scope and expiry are unknown. | owner |
| **F-16** | Low | Staging has no `/desktop-downloads/` route. The dashboard falls back to its bundled release list (R), so downloads may point to the wrong or missing files on staging. | host (Caddy) |
| **F-17** | Low | `deploy/docker/compose.yml` (Blue/Green, unused) defaults to binding **`/var/lib/workfolio`**, production's data directory, together with `/etc/workfolio/api.env`. `blue.env` uses production's ports 4000/3000. Running it by mistake would put a second API on production's DB. | repo (delete or quarantine) |
| **F-18** | Low | `local.env` and `blue.env` use the same subnet (172.31.250.0/24). They would only clash if both ran on one machine. | repo |
| **F-19** | Medium | The compose source URL in Docker Manager is unknown (P3-20). If it is a branch URL rather than a commit-pinned one, an *Update* can pull a newer compose.yaml. | host evidence |
| **F-20** | Low | Nothing watches staging's `/health` and `/ready` from outside, and there is no TLS-expiry check (P3-22). | repo + host |

---

## 5. Security risks

| Risk | Source | Effect | Mitigation (proposed, not applied) |
|---|---|---|---|
| Exposed staging secrets | F-06 | Forged staging JWTs. Decryption of the staging OneDrive token file if the volume leaks. | Rotate all three. Never call `vps_docker_get`. Never run `docker compose config` or `docker inspect` in a shared terminal or log (both print values). |
| Staging can reach production's OneDrive | F-07 | Once OAuth is connected, staging tokens can read or delete production's `db-backups`. | A dedicated staging M365 account and a dedicated Entra app, **before** any OAuth connect. |
| Accidental second stack on one volume | F-01, F-17 | Two writers on one SQLite DB (API-13), or migrations under a live API. | Fix the docs. Quarantine `compose.yml`. Add a volume identity marker (I-3). |
| Host path confusion | F-02 | A command meant for staging reads or writes production's DB. | Every host-side command addresses the volume by name through a one-off container. Never use a host path. |
| Public n8n, no network firewall | P3-05, P3-18 | Unrelated to Workfolio, but on the same host. Docker publishes bypass ufw. | Owner decision. **Out of scope; n8n is not to be touched.** Workfolio publishes only to loopback (V). |
| Private GHCR credential shared with zoho-workflow | F-15 | A pull fails when it expires, or an over-scoped token leaks. | A dedicated `read:packages` token, or public packages. |
| Mutable tags | F-11 | A re-pushed tag could swap the build. | Optional digest pinning (I-8). The workflow already refuses to overwrite tags. |

No secret value appears in this document or in any file read in this phase.

## 6. Database and volume risks

| Risk | Status | Note |
|---|---|---|
| `docker compose down -v` | **Safe**, because the volume is external (R; CI asserts it). Still never run it (policy). | |
| `docker volume prune -a` / `docker system prune --volumes` | **Deletes the volume** whenever no container is using it. | Never run it. The VPS also hosts zoho-workflow and n8n volumes. |
| Deleting the Hostinger project | **Unknown** for external volumes. | Hostinger says delete removes "volumes". Never delete the project. |
| Creating a project with an existing name | **Replaces** the project (Hostinger API). | Never create `insight-workfolio` again. Never create `insight-workfolio-staging` (F-01). |
| No backup since D2 | **FAIL** (F-10) | The first action after credential rotation and D3. |
| Restore while the API runs | Prevented: the restore block refuses while any container uses the volume (R). | |
| Rollback after a migration | Requires a DB restore (there are no down-migrations, and old builds refuse unknown migrations) (R). | |
| Two API containers on one DB | Not technically prevented. Only the port clash and documentation stop it. | I-3 marker; optional I-9 lock. |
| `insight-workfolio-data` labels | `null`, meaning it was created by hand and is not owned by a Compose project (V, 12-17). | Keep it that way. |

---

## 7. Files that need changes (proposed; nothing changed yet)

| File | Change | Task |
|---|---|---|
| `docs/deployment-hostinger-docker.md` | Project name `insight-workfolio`. A host-path warning box. Corrected Caddy block. An SSH pre-check step before production. | I-1 |
| `docs/deployment/hostinger-environment-template.txt` | `WORKFOLIO_ENVIRONMENT` and the volume variable. | I-3 |
| `deploy/docker/README.md` | Quarantine note for `compose.yml`. | I-7 |
| `apps/api/docker/preflight.sh` (new) | The migrate preflight moved out of compose.yaml, unchanged in behaviour. | I-2 |
| `apps/api/Dockerfile` | `COPY` the preflight script, root-owned 0555. | I-2 |
| `compose.yaml` | migrate `entrypoint: ["/app/apps/api/docker/preflight.sh"]`. Then the environment marker, the per-environment volume and the dashboard tag suffix. | I-2, I-3, I-4 |
| `deploy/docker/check-compose.sh`, `deploy/docker/ci-check.sh`, `apps/api/test/docker-stack-config.test.ts` | Follow the moved script. Add tests for the marker and the tag suffix. | I-2, I-3, I-4 |
| `.github/workflows/docker-images.yml` (since PR #24: `docker-publish.yml`) | An `environment` input (`staging`, `production`). A per-environment API origin variable. A dashboard tag suffix for production. | I-4 |
| `deploy/docker/public_api_url.py` (+ test) | Allow-list the production Docker origin once the owner names it. | I-4 |
| `deploy/scripts/docker-volume-backup.sh` (new), `deploy/systemd/workfolio-docker-backup.{service,timer}` (new) | Scheduled, verified, gpg-encrypted backup of a named volume, with an off-VPS upload hook. | I-5 |
| `deploy/docker/compose.yml`, `blue.env`, `green.env` | Delete, or move under `deploy/docker/legacy/` with fail-closed defaults (no default data directory). | I-7 |
| `deploy/docker/local.env` | Use a subnet no other file uses. | I-7 |

---

## 8. Validation commands (run after each implementation task)

All local and read-only unless marked.

```bash
bash deploy/docker/check-compose.sh                       # static compose contract (PASS today)
wc -c compose.yaml                                        # must stay ≤ 8192 (8060 today)
pnpm --filter @workfolio/api test -- test/docker-stack-config.test.ts  # compose/env contract unit tests
python3 -I deploy/docker/test_public_api_url.py           # origin guard
shellcheck deploy/docker/*.sh apps/api/docker/*.sh        # once I-2 adds the script
actionlint .github/workflows/docker-publish.yml           # workflow syntax (I-4); docker-images.yml until PR #24
bash deploy/docker/ci-check.sh                            # full stack, CI or a machine with a daemon [builds and runs containers]
```

Host verification after any approved deploy is listed in the runbook (§5 there), and it is read-only.
