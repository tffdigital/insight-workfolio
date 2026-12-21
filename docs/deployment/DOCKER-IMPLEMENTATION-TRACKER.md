# Docker implementation tracker

- **Created:** 2026-12-21 (Phase D0).
- **Baseline:** `main` at `bee6046`.
- **Readiness:** **60 %** (66/110). The method is in `DOCKER-COMPOSE-AUDIT.md` §1.
- **Rule:** every task needs its own owner approval.
- **2026-12-21 update:** the owner approved the **repository** implementation of D1–D4 (VPS, Hostinger, deploys, migrations, Caddy and production are NOT approved). It is done and uncommitted. The statuses below say what is repository-done and what still needs the host.

## 1. Phase tracker

| Phase | Scope | Status | Output |
|---|---|---|---|
| **D0** | Full read-only Docker audit | **DONE, awaiting review** | `DOCKER-COMPOSE-AUDIT.md` |
| **D1** | Docker architecture implementation | **REPO DONE** (uncommitted): one parameterised compose file, per-environment names, volumes and tags, Blue/Green quarantined | `compose.yaml`, `DOCKER-ARCHITECTURE.md` (implementation notes) |
| **D2** | Environment and deployment reliability | **REPO DONE**: in-image preflight, volume marker, SSH pre-check, CPU limits | `apps/api/docker/preflight.sh`, `deploy/docker/predeploy-check.sh` |
| **D3** | CI/CD and GHCR | **REPO DONE**: per-environment dashboard publishing, CI coverage of every deploy script. The read-only GHCR token requirement is documented. | `.github/workflows/docker-images.yml`, `ci.yml`, guide §4–§5 |
| **D4** | Database and backup | **REPO DONE**: encrypted backup, verify, restore, retention, systemd timer. **Install, off-server target and first backup are host/owner steps.** | `deploy/docker/volume-backup.sh`, `deploy/systemd/workfolio-docker-backup@.*` |
| Host roll-out | Stage A, Stage C below | NOT STARTED (needs approval) | — |

## 2. Implementation sequence (proposed)

The order is chosen so that each step is small, reversible and verified before the next one starts.

**Columns:**
- **Kind:** repo (PR), host (VPS or Hostinger), owner (decision).
- **Validation:** the commands from audit §8 and runbook §5.

### Stage A: make staging safe (operational; no code)

These are the Phase 3 tasks T1–T7, kept here because Docker readiness depends on them.

| # | Task | Kind | Depends on | Validation | Approval phrase |
|---|---|---|---|---|---|
| A-0 | Run the host inventory (runbook R-0) | host [RO] | — | Output pasted here | none (read-only) |
| A-1 | OD-1: a dedicated staging M365 account and Entra app. **Rotate** `JWT_SECRET`, `ONEDRIVE_TOKEN_KEY` and `ONEDRIVE_CLIENT_SECRET` (F-06, F-07). | owner + host | A-0 | Secret lengths printed (never the values). migrate passes. | "approve staging OneDrive credential change" + "approve Entra staging app change" |
| A-2 | D3: remove `WORKFOLIO_MIGRATE_COMMIT` and redeploy (in the same redeploy as A-1) | host | A-1 | migrate log shows `pending: 0`. health 200, commit bee6046. | "approve D3" |
| A-3 | First staging backup: verify, encrypt, copy off the VPS, record the sha256 (F-10) | host | A-2 | `VERIFIED`, schema 0039, sha256 matches off-host | "approve staging baseline backup" |
| A-4 | Caddy `.tech` sites, using the corrected blocks (architecture §10): back up, validate, restart in a quiet hour (F-08) | host | A-3 | HTTPS health and login return 200. Production health returns 200. | "approve Caddy staging change" |
| A-5 | First staging admin (`-p insight-workfolio`) | host | A-4 | Setup link received. Login works over HTTPS. | "approve staging admin" |

### Stage B: repository changes (PRs; no server change)

| # | Task | Files | Kind | Depends on | Validation |
|---|---|---|---|---|---|
| I-1 ✅ repo | **Docs reconciliation:** project name `insight-workfolio` (5 places in the guide), a host-path warning box, the corrected Caddy block, a link to this runbook (F-01, F-02, P3-29) | `docs/deployment-hostinger-docker.md`, `deploy/docker/README.md` | repo | — | `grep -c insight-workfolio-staging docs/deployment-hostinger-docker.md` = 0. Markdown review. |
| I-1b ✅ repo | **Rehearse the pre-check in CI** (now `predeploy-check.sh`, ci-check §5): run `docker compose run --rm --no-deps migrate` with a new commit next to a live stack, and assert that the live api stays up (F-13) | `deploy/docker/ci-check.sh` | repo | I-1 | `ci-check.sh` green in CI |
| I-2 ✅ repo | **Move the migrate preflight into the API image**, with no change in behaviour (F-03) | `apps/api/docker/preflight.sh` (new), `apps/api/Dockerfile`, `compose.yaml`, `deploy/docker/check-compose.sh`, `deploy/docker/ci-check.sh`, `apps/api/test/docker-stack-config.test.ts` | repo | — | check-compose PASS. `wc -c compose.yaml` ≤ about 6.5 KB. shellcheck. ci-check green. Every guide §13 error string still produced. |
| I-3 ✅ repo | **Environment marker and per-environment volume** (+ `adopt-volume`, fixed container names): required `WORKFOLIO_ENVIRONMENT` and `WORKFOLIO_DATA_VOLUME` (no defaults). preflight writes or checks `/var/lib/workfolio/ENVIRONMENT` (F-05) | `apps/api/docker/preflight.sh`, `compose.yaml`, `docs/deployment/hostinger-environment-template.txt`, guide, tests | repo | I-2 | CI cases: matching marker passes; mismatch refuses; missing marker on a non-empty DB refuses; fresh volume writes it. |
| I-4 ✅ repo | **Environment-specific dashboard tag:** `environment` input, `DOCKER_PUBLIC_API_URL_PRODUCTION`, `sha-<c>-<environment>` for every environment (no `DASHBOARD_TAG_SUFFIX` variable needed) (F-04) | `.github/workflows/docker-images.yml`, `compose.yaml`, `deploy/docker/public_api_url.py` (+ test), guide | repo + owner (OD-3) | I-2 | actionlint. public_api_url tests. A dispatch dry run refuses without the variable. |
| I-5 ✅ repo | **Scheduled Docker-volume backup** (implemented as `deploy/docker/volume-backup.sh`, `deploy/env/docker-backup.env.example`; retention 30/12/6): a script that wraps the guide's blocks, adds gpg and an upload hook, and has a systemd timer (F-12) | `deploy/scripts/docker-volume-backup.sh` (new), `deploy/systemd/workfolio-docker-backup@.service` and `.timer` (new), `deploy/env/backup.env.example` | repo | — | shellcheck. A CI run against a throwaway volume restores and verifies. |
| I-6 ◐ repo | **Resource limits from evidence** (provisional CPU limits added: api 1.0, dashboard 0.5, migrate 0.5; the evidence review is still open): CPU limits; revisit the memory limits (F-14) | `compose.yaml`, guide §1 | repo | A-0 (+1 week of stats) | check-compose limit assertions updated |
| I-7 ✅ repo | **Quarantine Blue/Green** (moved to `deploy/docker/legacy/`, fails closed; local subnet 172.31.248.0/24): delete `deploy/docker/compose.yml`, `blue.env` and `green.env`, or move them to `legacy/` with no default data directory. Give `local.env` its own subnet (F-17, F-18). | those files, `deploy/docker/README.md`, guide §1 | repo | — | `grep -rn 'compose.yml\b' docs deploy` gives no live references. Local stack starts. |
| I-8 ⏸ | Optional: digest pinning (F-11), not done | `compose.yaml`, template | repo | I-2 | check-compose |
| I-9 ⏸ | Optional: an exclusive lock file per volume in the API (the single-writer guard is now container names + marker + pre-check) (one writer, API-13). **This is an app change and needs separate approval.** | `apps/api/src/…` | repo | — | A unit test: a second API refuses |
| I-10 ⏸ | **Monitoring** (not in the D1–D4 scope): staging URLs and a TLS-expiry check in the monitor (F-20, P3-22) | `deploy/scripts/monitor.sh`, `deploy/env/monitor.env.example` | repo | A-4 | Selftest |

### Stage C: host roll-out of Stage B (each one approved separately)

| # | Task | Depends on |
|---|---|---|
| H-1 | Publish images for the merged I-2/I-3 commit (environment `staging`), add `WORKFOLIO_ENVIRONMENT=staging` and `WORKFOLIO_DATA_VOLUME=insight-workfolio-data`, mark the volume once (`adopt-volume staging`, runbook §6.0), run the pre-check, then deploy. | I-2, I-3, A-3 (a fresh backup) |
| H-2 | Install the Docker backup timer for `insight-workfolio-data` | I-5, OD-5 |
| H-3 | Install the monitor change | I-10 |

### Stage D: production on Docker (future; separate written approval)

| # | Task | Depends on |
|---|---|---|
| P-1 | OD-2/OD-3: production project name and hostnames, plus DNS | owner |
| P-2 | Publish `dashboard:sha-<c>-production` | I-4, P-1 |
| P-3 | Create the volume `insight-workfolio-prod-data` and a Docker Manager project `insight-workfolio-prod` on ports 4200/3200, then do a dry deploy against an **empty** volume (exit 3 expected) | H-1, P-2 |
| P-4 | Backup timer for the production volume, and an off-site target | I-5 |
| P-5 | Cutover rehearsal on a copy of production's DB, restored into a scratch volume (never the live path) | P-3, P-4 |
| P-6 | Cutover (guide §15): stop the systemd API, back up, restore into the volume, migrate with approval, switch Caddy. Keep the systemd units installed for rollback. | P-5 + written approval |

## 3. Owner decisions pending

| ID | Decision | Blocks |
|---|---|---|
| OD-1 | Staging M365 account and Entra app | A-1 |
| OD-2 | Project names: keep `insight-workfolio` for staging; production = `insight-workfolio-prod` | I-1, P-1 |
| OD-3 | Production Docker hostnames | I-4, P-1 |
| OD-4 | GHCR access: a dedicated classic `read:packages` PAT (requirement in guide §5). The packages stay private (owner, 2026-12-21). | H-1 (soft), P-3 |
| OD-5 | Off-VPS backup target. Retention is set: 30 daily, 12 weekly, 6 monthly. | off-server copy only (H-2 can run local-only) |
| OD-6 | ~~Option A or B~~ **A implemented** (one parameterised compose file) under the D1 approval | — |

## 4. Score after each stage (projection, same method)

| After | Score | Main contributors |
|---|---|---|
| Today | 60 % | — |
| Stage A | about 72 % | Secrets, backup exists, Caddy and TLS, docs partly fixed |
| Stage B and Stage C | about 88 % | Volume guard, environment tags, scheduled backups, monitoring, pre-check |
| Stage D up to P-5 | about 97 % | A production environment exists and has been rehearsed |
| P-6 | 100 % | Every environment on Compose |

## 5. Change log

| Date | Change |
|---|---|
| 2026-12-21 | D0 audit and D1–D4 documents created in worktree `insight-workfolio-docker-d0` (branch `docs/docker-compose-d0`, uncommitted). No server contact. |
| 2026-12-21 | **D1–D4 repository implementation** (approved for the repository only): I-1, I-1b, I-2, I-3, I-4, I-5, I-7 done; I-6 partial; I-8, I-9, I-10 open. compose.yaml is 7,341 bytes (limit 8,192). Validation, all local: check-compose 68 PASS; ci-check.sh end to end on Docker Desktop, 203 PASS / 0 FAIL (section 5d was run separately in a Linux helper container, 12 PASS, because macOS lacks flock/gpg); API tests 793/793; public_api_url 12/12; actionlint and shellcheck clean. GitHub CI has not run (nothing pushed). No server contact, no commit. |
