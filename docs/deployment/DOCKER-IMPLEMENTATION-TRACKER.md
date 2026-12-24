# Docker implementation tracker

- **Created:** 2026-12-21 (Phase D0).
- **Baseline:** `main` at `bee6046`.
- **Readiness:** **60 %** (66/110) at D0. The method is in `DOCKER-COMPOSE-AUDIT.md` §1. The score is not re-measured until host work (D5–D8) produces evidence.
- **Rule:** every task needs its own owner approval.
- **Status, 2026-12-24 (I-18 closure):** PR #30 is merged into `main` (merge commit `c96be89f4`). CI `51581818685` and Security `51581818667` are both green on `main` at `c96be89f4`, every job on its first attempt (§1.6). **I-18 is DONE and K-1 is FIXED** (§5). Task count: **15 of 29 done (52 %)** (§1.5); this is not the readiness score above. `c96be89f4` meets the "Main CI" condition (fully green CI and Security on the exact `main` commit) while its Security run is younger than 24 hours, that is until 2026-12-25 12:08 UTC. That is a condition, not a permission: **publishing is not approved and not enabled**, and the publishing gate (PR #24, which adds this line) is not merged. Any later merge to `main`, PR #24 included, makes a new commit that needs its own green CI and Security. Nothing is published, deployed or changed on the VPS.
- **Earlier status, 2026-12-24 (superseded by the line above) (K-1 root cause and fix, I-18):** PR #25 is merged into `main` (merge commit `cb39106`). CI `51512712990` on `cb39106` failed in the docker-stack job's browser check (K-1); every other job passed, and Security `51512713055` is green. K-1 is **root-caused**: a race in the test `deploy/docker/browser-check.mjs`, not a defect of the application (§5). The fix is I-18, in the pull request that adds this line (branch `fix/k1-browser-check-readiness`); it changes test files only and is **not merged**. `cb39106` has no fully green CI run, so it is **not publishable**: the "Main CI" gate is open for it. Task count: **14 of 29 done (48 %)** (§1.5). Nothing is published, deployed or changed on the VPS.
- **Earlier status, 2026-12-23 (superseded by the line above) (I-1 closure):** PR #23 is merged into `main` (merge commit `e7a492a`), so the corrected Caddy blocks are on `main`. **I-1 is DONE**, closed under an owner exception for its CI evidence (§1.4). Task count: **14 of 28 done (50 %)** (§1.5); this is not the readiness score above. The exception covers I-1 only: `e7a492a` has no fully green CI run, so it is **not publishable**. Publishing still needs fully green CI and Security on the exact `main` commit. D5 has started: the S1 inventory is partial (§3.1 P-c, P-d). Nothing is deployed, backed up or changed on the VPS. K-1 stays unresolved.
- **Earlier status, 2026-12-23 (superseded by the line above) (D4 closure):** PR #21 is merged into `main` (merge commit `e295163`), and so is PR #22, the dependency fix that Security required (merge commit `651625c`). CI and Security are both green on `main` at `651625c` (§1.3), so **D4 is REPOSITORY COMPLETE**. Nothing is deployed. D5–D8 are NOT STARTED: no VPS backup, timer, off-server storage, volume adoption or live recovery exists. I-1 is partial until the corrected Caddy blocks are on `main` (§2 Stage B). K-1 stays unresolved.
- **Earlier status, 2026-12-22 (superseded by the line above) (D4 completion):** the two mount and volume safeguards of `bootstrap-backup` (K-4, K-5) and three further backup defects (K-6, K-7, K-8) are fixed in the repository on PR #21. D4: repository implementation done, local regression green, independent QA **PASS**; it is **REPOSITORY COMPLETE once CI and Security are green on this commit** (recorded in PR #21), details in §1.2. The PR is **awaiting explicit merge approval**. D5–D8 are NOT STARTED: no VPS backup, timer, off-server storage, volume adoption or live recovery exists. K-1 stays unresolved.
- **Earlier status, 2026-12-22 (superseded by the line above) (K-3 fix, after the OD-7 and K-2 remediation):** the D1–D4 **repository** implementation is on branch `docs/docker-compose-d0` (PR #21: implementation `dd1b138`, documentation corrections `4fb3b20`, then the OD-7/K-2 remediation `049ac64` and the K-3 fix). OD-7 is resolved in the repository by `volume-backup.sh bootstrap-backup`. K-2 (flaky damaged-backup test) and K-3 (production bind mount not refused) are fixed. The PR is **awaiting approval and merge; do not merge without explicit approval**. Nothing is deployed. VPS, Hostinger, image publishing, deploys, migrations, volume adoption, backups on real volumes, Caddy and production are NOT approved.

## 1. Phase tracker

| Phase | Scope | Status | Evidence |
|---|---|---|---|
| **D0** | Full read-only Docker audit | **DONE** | `DOCKER-COMPOSE-AUDIT.md` (historical record, unchanged findings) |
| **D1** | Docker architecture implementation: one parameterised compose file, per-environment names, volumes and tags, Blue/Green quarantined | **REPO DONE, CI-validated** | `compose.yaml`, `DOCKER-ARCHITECTURE.md`; PR #21 |
| **D2** | Environment and deployment reliability: in-image preflight, volume marker, SSH pre-check, CPU limits | **REPO DONE, CI-validated** | `apps/api/docker/preflight.sh`, `deploy/docker/predeploy-check.sh`; ci-check §5 |
| **D3** | CI/CD and GHCR: per-environment dashboard publishing, CI coverage of every deploy script, read-only GHCR token requirement | **REPO DONE, CI-validated** | `.github/workflows/docker-publish.yml` (named `docker-images.yml` until PR #24), `ci.yml`, guide §4–§5 |
| **D4** | Database and backup: encrypted backup, verify, restore, retention, systemd timer; one-time pre-adoption baseline `bootstrap-backup` (OD-7) | **REPOSITORY COMPLETE, 2026-12-23**: local regression and independent QA passed (PR #21); CI and Security green on `main` at `651625c`. Install, first backup and off-server target are host/owner steps (D5–D8). | §1.2, §1.3; `deploy/docker/volume-backup.sh`, `deploy/systemd/workfolio-docker-backup@.*`; ci-check §5d, §5e; `docker-stack-config.test.ts` |
| PR #21 | Review, approval, merge into `main` | **MERGED**, 2026-12-23 06:55 UTC, by `tffdigital-admin` (approved at `1bf42f3`) | Merge commit `e2951635e67f2e3573dfd1d648814d739c6932ad` |
| PR #22 | Dependency fix: `@nestjs/config` 12.1.1 (GHSA-mc5p-3gj7-h877). Security failed on `e295163` without it. | **MERGED**, 2026-12-23 11:38 UTC, by `tffdigital-admin` (approved at `95a4d93`) | Merge commit `651625cdecc8fa2132ac7dda5f13e98d1d65c3ea`; §1.3 |
| **D5** | Inventory, prerequisites and encrypted baseline backup (runbook §6.0 **S1–S3**; A-0, A-3, P-c…P-h) | **STARTED, S1 PARTIAL** (2026-12-23). The read-only inventory ran as the non-root user; the volume, database, image tag and mount checks need root. S2 and S3 not started. Blocked on: the owner's root run of the read-only inventory, then the S2 and S3 approvals. | §3.1 P-c, P-d |
| **D6** | Image publishing, volume adoption and the mandatory pre-check (**S4–S6**) | NOT STARTED | — |
| **D7** | The approved staging deployment (**S7**; A-2; A-1 if ready), plus the mandatory follow-up deploy if it migrated (§6.3) | NOT STARTED | — |
| **D8** | Post-deployment verification (S8), backup timer (H-2), Caddy/HTTPS (A-4), first staging admin (A-5) and final handover (score re-measured) | NOT STARTED | — |

**D5–D8 is the canonical host-phase structure** (owner, 2026-12-21). It replaces the earlier assumption of the Admin partial-features plan (D5 = Stage A, D6 = Stage B, D7 = Stage C, D8 = staging verified). Each phase starts only when the previous one is signed off, and each [STATE] step inside it keeps its own approval.

| Phase | Tasks it contains | Depends on |
|---|---|---|
| D5 | H-1 S1 (= A-0, R-0 inventory and positive volume identification), S2 (prerequisites P-c…P-h, script and passphrase install), S3 (= A-3, `bootstrap-backup` + verify) | PR #21 merged (P-a, P-b); owner approval to SSH; OD-5 accepted or deferred for the baseline (P-h) |
| D6 | H-1 S4 (publish `<NEW>`), S5 (`adopt-volume staging`), S6 (pre-check, exit 0 or 3) | D5 signed off (baseline sha256 in this tracker); publish approval; OD-4 (soft) |
| D7 | H-1 S7 (= A-2), complete variable set (P-i); A-1 credential rotation if OD-1 is ready, else a later pre-checked deploy | D6 signed off; deploy approval |
| D8 | H-1 S8; H-2 timer (local-only until OD-5); A-4 Caddy; A-5 staging admin; handover: re-score, close K-/U- items that the host answers | D7 signed off; separate approvals for timer, Caddy, admin |
| after D8 | Admin Panel partial-features plan (waves W1–W4); H-3/I-10 monitoring; Stage D (production on Docker) | **D8 signed off by the owner**; each wave approved separately |

### 1.1 CI evidence for PR #21 at `dd1b138`

| Run | Event | Result |
|---|---|---|
| CI `50751889232` | push | **success**, first attempt. All jobs green, including "Docker images build and compose stack runs (no push)". |
| CI `50751929800` | pull_request | **success on attempt 2.** Attempt 1 failed in the docker-stack job's browser check (see §5, K-1). The rerun passed with no change. |
| Security `50751889443` / `50751929705` | push / pull_request | **success** (gitleaks, pnpm audit, cargo audit, actionlint) |
| Browser suites (manual) | both | skipped by design (manual job) |

The local validation of the implementation is in the change log (§6). CI for the documentation-correction commit (`4fb3b20`) was green after one rerun (K-2). CI for the OD-7/K-2 commit and every later commit is recorded in the PR.

### 1.2 D4 tasks

| Task | Status | Evidence |
|---|---|---|
| Encrypted backup, verify, restore, retention (I-5) | repo done | ci-check §5d; retention test in `docker-stack-config.test.ts` |
| systemd service and timer files (I-5) | repo done, **not installed** | `deploy/systemd/workfolio-docker-backup@.*`; static test: the timer runs `backup` only |
| One-time pre-adoption baseline `bootstrap-backup` (I-11, OD-7) | repo done, **not run on a host** | ci-check §5e |
| Deterministic damaged-backup test (I-12, K-2) | repo done | ci-check §5d |
| Mount parsing (I-13, K-3) | repo done | ci-check §5e |
| Safeguard A: no bind mount exposes production (I-14, K-4) | repo done | ci-check §5e (nine real binds); stand-in docker test |
| Safeguard B: only plain Docker volumes (I-15, K-5) | repo done | ci-check §5e (host-backed and tmpfs volumes); stand-in docker test |
| Plaintext handling, retention input, unreadable settings (I-16, K-6 to K-9) | repo done | ci-check §5d; retention test. Unreadable settings: stand-in docker test. |
| Interruption and concurrent-write tests (I-16) | repo done | ci-check §5d (SIGTERM, SIGKILL), §5e (writer during a backup) |
| Secret scan false positives (I-17, K-10) | repo done | `.gitleaksignore` (two fingerprints) |
| Documents | repo done | this tracker, runbook, guide §14, architecture, environment matrix |
| Independent QA | **PASS**, 2026-12-22, no blocker | 18 mutations of the script: 12 fail `docker-stack-config.test.ts`; 5 are covered by ci-check §5d (by effect or reasoning, not run there); 1 has no test (the `-ef` alias check, checked by hand with real mounts) |
| Final CI | **green**, 2026-12-23, on `main` at `651625c` | CI `51322870896` and Security `51322870895`, both first attempt (§1.3) |

**Validated in the repository only** (throwaway volumes and a stand-in docker):
- backup while the api runs and during concurrent writes, encryption, verify, restore, retention;
- refusals: damaged or incomplete copy, wrong environment, running users of the volume, malformed retention, exposing binds, non-plain volumes, unreadable metadata;
- cleanup after SIGTERM and SIGKILL;
- baseline, adoption and recovery, in that order, on a fake staging api.

**Must still be validated on the VPS** (D5–D8, each step separately approved):
- the live volume's driver, options, scope and mountpoint, and the Docker root (S1, U-6);
- the live api's mounts, image and labels, as `bootstrap-backup` reads them (S1, S3);
- the host tools, the passphrase file and its copy (P-d, P-e);
- the first real baseline, its verification and its sha256 (S3);
- volume adoption (S5), the timer's first run (H-2), off-server storage (OD-5), and a recovery from a real backup.

### 1.3 CI evidence on `main` at `651625c` (D4 closure)

Both runs: event push, branch `main`, commit `651625cdecc8fa2132ac7dda5f13e98d1d65c3ea` (the merge commit of PR #22, parents `e295163` and `95a4d93`), first attempt, 2026-12-23.

| Run | Job | Job ID | Result |
|---|---|---|---|
| CI `51322870896` | Lint, typecheck, tests, dashboard smoke | `158550247744` | success |
| | Docker images build and compose stack runs (no push) | `158550247115` | success |
| | macOS desktop (cargo test + clippy, unsigned universal DMG) | `158550247605` | success |
| | Windows desktop (cargo test + clippy, unsigned NSIS installer) | `158550247631` | success |
| | Installers (Windows + macOS present and verified) | `158557920961` | success |
| | Browser suites (manual) | `158550249732` | skipped by design (manual job) |
| Security `51322870895` | npm dependency audit (pnpm) | `158550246654` | success |
| | Rust dependency audit (cargo audit) | `158550245985` | success |
| | Secret scan (gitleaks, full history) | `158550246741` | success |
| | Workflow lint (actionlint, all workflows) | `158550246666` | success |

On PR #21's own merge commit `e295163`, CI was green (`51270574849`) and Security failed in the npm audit only (`51270575276`). That is why D4 closes on `651625c` and not on `e295163`. CI on PR #21's head `1bf42f3` did not pass (macOS job cancelled before it ran, runs `51097862198` and `51097881402`; Security passed there), so the rule is applied to `main`, which contains that commit.

### 1.4 I-1 closure: owner exception for the CI evidence (2026-12-23)

I-1's own condition is that the corrected Caddy blocks are on `main`. That is met: PR #23 was approved by `tffdigital-admin` at `b8ab2e3` (12:46 UTC) and merged by `tffdigital-admin` at 12:50 UTC as merge commit `e7a492a21a355fcf7093a58e38b2d24b9433a04b` (parents `651625c` and `b8ab2e3`).

This tracker's practice is to close a repository task on a `main` commit with green CI and Security (§1.3). On `e7a492a` the CI run is not green, for a reason unrelated to the change: the macOS job never got a runner. **The owner authorized closing I-1 on the evidence below (2026-12-23). The exception applies to I-1 only.**

| Evidence | Commit | Result |
|---|---|---|
| Identical content | `e7a492a` and `b8ab2e3` | Same git tree, `ac2f49de6345ff21c2b0e784380f29876058733a`. PR #23's base was `651625c`, the first parent, so the merge added nothing to `b8ab2e3`. |
| CI `51332156186` (push, branch) | `b8ab2e3` | **success**, first attempt, every job: lint/test `158581865223`, Docker stack `158581865208`, macOS `158581865016`, Windows `158581864804`, installers `158586901965`; browser suites skipped by design |
| CI `51332200977` (pull_request) | `b8ab2e3` | **success**, first attempt (the installers job is skipped on pull requests by design) |
| Security `51332156207` (push), `51332201102` (pull_request) | `b8ab2e3` | **success**, all four jobs, first attempt |
| Security `51336445667` (push, `main`) | `e7a492a` | **success**, first attempt: npm audit `158596470657`, cargo audit `158596470076`, gitleaks `158596470666`, actionlint `158596471139` |
| CI `51336445880` (push, `main`), required checks | `e7a492a` | **success**: lint/test `158596471547`, Docker stack `158596471596` (the two checks that `main`'s branch protection requires). Windows `158596472054` also passed. |
| CI `51336445880`, whole run | `e7a492a` | **failure**, attempts 1 and 2. The macOS job was cancelled after 15 minutes with no runner and zero steps on both attempts (`158596471017`, `158626162801`). The installers job failed only because the macOS job produced no artifact (`158606299890`, `158636502376`). No test ran and failed. **Added 2026-12-24:** a third attempt, started after this row was written, failed the same way (§1.6). |

**What the exception does not change:**
- **Publishing.** The rule stays: fully green CI **and** Security on the exact `main` commit. A run on a branch does not count, and identical content does not count. `e7a492a` is therefore not `<NEW>` and must not be published, unless its own CI run `51336445880` is re-run to fully green (a re-run needs approval) or a later `main` commit is fully green.
- **The "Main CI" gate before S4.** It is open for `e7a492a` (Security met, CI not met).
- **Any other task.** No other closure may cite this exception.

### 1.5 Task count (2026-12-24)

Counted tasks: the 16 repository tasks of Stage B that are in the D1–D4 scope (I-1, I-1b, I-2 to I-7, I-11 to I-18), and the 13 host tasks of D5–D8 (S1 to S8, A-1, H-2, A-4, A-5, final handover). Not counted: I-8 and I-9 (optional), I-10 and H-3 (after D8), Stage D.

| Set | Total | Done | Partial | Open |
|---|---:|---:|---:|---:|
| Repository tasks (D1–D4) | 16 | 15 | 1 (I-6) | 0 |
| Host tasks (D5–D8) | 13 | 0 | 1 (S1) | 12 |
| **In scope** | **29** | **15 (52 %)** | **2** | **12** |

The 52 % is a count of tasks. The readiness score stays 60 % (66/110), measured at D0 and re-measured only at the D8 handover. I-18 was added on 2026-12-24 (K-1) and closed the same day; before it was added the count was 14 of 28 (50 %).

### 1.6 CI attempts and merge history: `e7a492a` (third attempt), PR #25 and PR #30 (2026-12-24)

Recorded from the GitHub API on 2026-12-24. Apart from the first row, no run below was re-run: each has exactly one attempt.

| Commit | What | Run | Event | Result |
|---|---|---|---|---|
| `e7a492a` | PR #23 merged into `main` (§1.4) | CI `51336445880` | push, `main` | **failure on all three attempts**, each started by `tffdigital-admin`. Attempts 1 (12:50 UTC) and 2 (13:34 UTC) are in §1.4. **Attempt 3 (2026-12-23 15:12 UTC) was not recorded until now:** the macOS job `158697018541` was again cancelled after 15 minutes with no runner, and the installers job `158708346308` failed only because of that. The jobs that had passed on attempt 1 were not run again. No test ran and failed. `e7a492a` stays without a green CI run and stays not publishable. |
| `cb39106` | PR #25 merged into `main` (parents `e7a492a`, `cc388c3`) | CI `51512712990` | push, `main` | **failure**, attempt 1, never re-run. Docker stack job `159197711317` failed in the browser check (K-1). Every other job passed: lint/test `159197711252`, Windows `159197710952`, macOS `159197711569`, installers `159204066183`. |
| `cb39106` | | Security `51512713055` | push, `main` | **success**, attempt 1 |
| `643b009` | PR #30 head (branch `fix/k1-browser-check-readiness`) | CI `51577092955` | push | **failure**, attempt 1, never re-run. The macOS job `159409682132` was cancelled with no runner; the installers job `159417607467` failed only because of that. Passed: Docker stack `159409682514` (self-test 5/5, browser check 9/9), lint/test `159409682602`, Windows `159409682563`. No test ran and failed. |
| `643b009` | | CI `51577102461` | pull_request | **failure**, attempt 1, never re-run. The macOS job `159409713313` was cancelled with no runner. Passed: Docker stack `159409713737` (self-test 5/5, browser check 9/9), lint/test `159409713824`, Windows `159409713740`. Installers skipped on pull requests by design. |
| `643b009` | | Security `51577092956`, `51577102569` | push, pull_request | **success**, attempt 1, all four jobs |
| `c96be89f4` | PR #30 merged into `main` (parents `cb39106`, `643b009`) | CI `51581818685` | push, `main` | **success**, attempt 1, every job: Docker stack `159425473828`, lint/test `159425474449`, Windows `159425474130`, macOS `159425474350`, installers `159432891554`; browser suites skipped by design |
| `c96be89f4` | | Security `51581818667` | push, `main` | **success**, attempt 1: cargo audit `159425473569`, npm audit `159425474062`, gitleaks `159425474102`, actionlint `159425474223` |

**Merge history.** PR #25 was approved by `tffdigital-admin` at `cc388c3` (2026-12-24 02:53 UTC) and merged by `tffdigital-admin` at 04:52 UTC as merge commit `cb3910656802b10aee3f8a8430128048cd7cf507`. PR #30 was approved by `tffdigital-admin` at `643b009` (12:05 UTC) and merged by `tffdigital-admin` at 12:08 UTC as merge commit `c96be89f4782f641e0585e2f268edf9b8e856c7d`. At the merge, the two checks that `main`'s branch protection requires (lint/test and Docker stack) had passed on `643b009`, and both CI runs on `643b009` were red because the macOS job got no runner. I-18 is not closed on those runs: it is closed on `main`, where CI and Security are fully green on `c96be89f4` at the first attempt. No exception was needed.

**`cb39106` stays without a green CI run.** Its only CI run failed by K-1 and was not re-run, so `cb39106` is not publishable. `c96be89f4` contains it and supersedes it.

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
| A-1 | OD-1: a dedicated staging M365 account and Entra app. **Rotate** `JWT_SECRET`, `ONEDRIVE_TOKEN_KEY` and `ONEDRIVE_CLIENT_SECRET` (F-06, F-07). New values go in a deployment's complete variable set (H-1 S7 if ready by then, otherwise a later pre-checked deployment), never saved on their own. | owner + host | A-0 | Secret lengths printed (never the values). migrate passes. | "approve staging OneDrive credential change" + "approve Entra staging app change" |
| A-2 | D3: `WORKFOLIO_MIGRATE_COMMIT` is left out of the variable set of H-1's one deployment (runbook §6.0 S7). Saving variables deploys, so it is never removed on its own. | host | H-1 S6 | migrate log shows `pending: 0`. health 200, commit `<NEW>`. | part of "approve H-1 deployment" |
| A-3 | First staging backup = H-1 S3 (D5): the one-time encrypted pre-adoption baseline, `volume-backup.sh bootstrap-backup`, verified, manifest and sha256 recorded (F-10). Off-VPS copy only after OD-5. | host | A-0, PR #21 merged (OD-7 resolved) | `BACKUP OK …staging-bootstrap-…`, `PRE-ADOPTION BASELINE`, `VERIFIED`, schema as expected | "approve staging baseline backup" |
| A-4 | Caddy `.tech` sites, using the corrected blocks (architecture §10): back up, validate, restart in a quiet hour (F-08) | host | A-3 | HTTPS health and login return 200. Production health returns 200. | "approve Caddy staging change" |
| A-5 | First staging admin (`-p insight-workfolio`) | host | A-4 | Setup link received. Login works over HTTPS. | "approve staging admin" |

### Stage B: repository changes (PRs; no server change)

| # | Task | Files | Kind | Depends on | Validation |
|---|---|---|---|---|---|
| I-1 ✅ repo | **Docs reconciliation:** project name `insight-workfolio` (5 places in the guide), a host-path warning box, the corrected Caddy block, a link to this runbook (F-01, F-02, P3-29). **Partial (2026-12-23):** the Caddy blocks on `main` were not correct. The guide's block lacked the API limits, and the one in architecture §10 did not parse. Both are corrected, with one identical block, by the change that adds this line; I-1 is done once that change is on `main`. **Done (2026-12-23):** that change is PR #23, on `main` at `e7a492a`; closed under the owner's exception in §1.4. | `docs/deployment-hostinger-docker.md`, `deploy/docker/README.md`, `docs/deployment/DOCKER-ARCHITECTURE.md` | repo | — | `grep -c insight-workfolio-staging docs/deployment-hostinger-docker.md` = 0 (now 2: both are the container name `insight-workfolio-staging-api`, added by I-3, and are correct). Both Caddy blocks pass `caddy adapt --adapter caddyfile` (Caddy 2.11.9) and are identical. Markdown review. |
| I-1b ✅ repo | **Rehearse the pre-check in CI** (now `predeploy-check.sh`, ci-check §5): run `docker compose run --rm --no-deps migrate` with a new commit next to a live stack, and assert that the live api stays up (F-13) | `deploy/docker/ci-check.sh` | repo | I-1 | `ci-check.sh` green in CI |
| I-2 ✅ repo | **Move the migrate preflight into the API image**, with no change in behaviour (F-03) | `apps/api/docker/preflight.sh` (new), `apps/api/Dockerfile`, `compose.yaml`, `deploy/docker/check-compose.sh`, `deploy/docker/ci-check.sh`, `apps/api/test/docker-stack-config.test.ts` | repo | — | check-compose PASS. `wc -c compose.yaml` ≤ about 6.5 KB. shellcheck. ci-check green. Every guide §13 error string still produced. |
| I-3 ✅ repo | **Environment marker and per-environment volume** (+ `adopt-volume`, fixed container names): required `WORKFOLIO_ENVIRONMENT` and `WORKFOLIO_DATA_VOLUME` (no defaults). preflight writes or checks `/var/lib/workfolio/ENVIRONMENT` (F-05) | `apps/api/docker/preflight.sh`, `compose.yaml`, `docs/deployment/hostinger-environment-template.txt`, guide, tests | repo | I-2 | CI cases: matching marker passes; mismatch refuses; missing marker on a non-empty DB refuses; fresh volume writes it. |
| I-4 ✅ repo | **Environment-specific dashboard tag:** `environment` input, `DOCKER_PUBLIC_API_URL_PRODUCTION`, `sha-<c>-<environment>` for every environment (no `DASHBOARD_TAG_SUFFIX` variable needed) (F-04) | `.github/workflows/docker-publish.yml` (named `docker-images.yml` until PR #24), `compose.yaml`, `deploy/docker/public_api_url.py` (+ test), guide | repo + owner (OD-3) | I-2 | actionlint. public_api_url tests. A dispatch dry run refuses without the variable. |
| I-5 ✅ repo | **Scheduled Docker-volume backup** (implemented as `deploy/docker/volume-backup.sh`, `deploy/env/docker-backup.env.example`; retention 30/12/6): a script that wraps the guide's blocks, adds gpg and an upload hook, and has a systemd timer (F-12) | `deploy/docker/volume-backup.sh`, `deploy/systemd/workfolio-docker-backup@.service` and `.timer`, `deploy/env/docker-backup.env.example` (all new) | repo | — | shellcheck. A CI run against a throwaway volume restores and verifies. |
| I-6 ◐ repo | **Resource limits from evidence** (provisional CPU limits added: api 1.0, dashboard 0.5, migrate 0.5; the evidence review is still open): CPU limits; revisit the memory limits (F-14) | `compose.yaml`, guide §1 | repo | A-0 (+1 week of stats) | check-compose limit assertions updated |
| I-7 ✅ repo | **Quarantine Blue/Green** (moved to `deploy/docker/legacy/`, fails closed; local subnet 172.31.248.0/24): delete `deploy/docker/compose.yml`, `blue.env` and `green.env`, or move them to `legacy/` with no default data directory. Give `local.env` its own subnet (F-17, F-18). | those files, `deploy/docker/README.md`, guide §1 | repo | — | `grep -rn 'compose.yml\b' docs deploy` gives no live references. Local stack starts. |
| I-11 ✅ repo | **OD-7: one-time pre-adoption baseline** `volume-backup.sh bootstrap-backup`: staging only, explicit opt-in (`WORKFOLIO_BOOTSTRAP_VOLUME`), identifies the volume and its single running api from Docker (project, service, mount, image + BUILD_COMMIT, the api's own non-production settings), refuses production-like names, labelled volumes, a host bind of `/var/lib/workfolio`, a marked volume, a missing database and a second baseline; writes nothing to the volume; manifest records the pre-adoption state; never pruned; not reachable from the timer. Shared code path with `backup` (`take()`); stale plaintext work folders are removed under the lock; a backup with no applied migration is refused. | `deploy/docker/volume-backup.sh`, `deploy/env/docker-backup.env.example`, `deploy/docker/ci-check.sh` §5e, `apps/api/test/docker-stack-config.test.ts`, runbook §6.0/§7/§7b, guide §14 | repo | I-5 | ci-check §5e (34 checks); 4 static refusal tests; retention test |
| I-12 ✅ repo | **K-2: deterministic damaged-backup test.** Byte 200 is XOR-flipped (`^0xff`) instead of overwritten with `x`, so the copy always differs. The test asserts that the copy verifies before damage, differs in exactly one byte, always fails verify, and that the original is unchanged and still verifies. No retry, no weaker assertion. | `deploy/docker/ci-check.sh` §5d | repo | — | ci-check §5d |
| I-13 ✅ repo | **K-3: mount parsing in `bootstrap-backup`**, plus negative tests for three safeguards, each tested alone: missing database, build identity, production's host path (five source and destination combinations) and unreadable mount information. Each test also checks that the volume, database, marker and existing backups are unchanged. | `deploy/docker/volume-backup.sh`, `deploy/docker/ci-check.sh` §5e, runbook §6.0 | repo | I-11 | ci-check §5e |
| I-14 ✅ repo | **Safeguard A (K-4): no bind mount of the api exposes production.** `exposes()`: the host path must not equal, contain or be inside `/var/lib/workfolio`, as written and with symlinks resolved; the same folder mounted under another name is recognised (`-ef`); a path that cannot be resolved is refused. Look-alike names are accepted. Mount types other than volume, bind and tmpfs are refused. | `deploy/docker/volume-backup.sh`, `deploy/docker/ci-check.sh` §5e, `apps/api/test/docker-stack-config.test.ts`, runbook §6.0 | repo | I-13 | ci-check §5e: binds of `/`, `/var`, `/var/lib`, the folder, its `db/` and a symlink to it, all refused; two look-alike folders accepted. Stand-in docker test: 18 refused and 9 accepted paths. The `-ef` case has no automated test; it was checked by hand with real mounts in a container (`/`, `/var/lib`, production's folder and its `db/` mounted under other names: all refused). |
| I-15 ✅ repo | **Safeguard B (K-5): every volume of the api is plain Docker storage.** `plain_volume()`: driver `local`, no options, scope `local`, stored in `<DockerRootDir>/volumes/<name>/_data`, the same place its mount shows, not overlapping production's folder. Compatible with the documented `docker volume create insight-workfolio-data`. | same files, runbook R-0 and §6.0 | repo | I-13 | ci-check §5e: a volume on a host folder, on production's path and on tmpfs, as the target (first two) and as a second volume. Stand-in docker test: drivers, options, scopes, locations, unreadable metadata. |
| I-16 ✅ repo | **Three further backup defects** (owner approval 2026-12-22) (K-6, K-7, K-8), and a refusal when the api's settings cannot be read (K-9). New tests for interruption and concurrent writes. | `deploy/docker/volume-backup.sh`, `deploy/docker/ci-check.sh` §5d/§5e, `apps/api/test/docker-stack-config.test.ts`, runbook §7/§8, guide §14 | repo | I-5 | ci-check §5d: no container without `--log-driver none`; malformed retention; damaged and cut-short restores leave every file unchanged; no extra plaintext after a restore, database 0600; SIGTERM and SIGKILL. §5e: a snapshot taken between concurrent transactions is complete. |
| I-17 ✅ repo | **Gitleaks false positives (K-10).** Exactly two fingerprints in `.gitleaksignore`, no rule or path exclusion. The test's image tag is now built from a variable. | `.gitleaksignore`, `deploy/docker/ci-check.sh` | repo | — | Detection proven: two random fake secrets planted in a throwaway clone were both reported. |
| I-18 ✅ repo | **K-1 fix: the browser check waits for a form it can submit.** `browser-check.mjs`: ready means hydrated **and** not disabled, for the setup and the login form; `fill()` throws at once if the submit button is missing or disabled, or if the click produced no submit event (it names invalid fields); `--self-test` runs the same helpers against five built-in fixture pages, with no stack. `ci-check.sh` §4b runs the self-test before `admin:create`. No timeout, poll period or assertion of the stack check changed; no application file changed. **Done (2026-12-24):** PR #30, on `main` at `c96be89f4`, CI and Security green at the first attempt (§1.6). | `deploy/docker/browser-check.mjs`, `deploy/docker/ci-check.sh` | repo | — | Local, 2026-12-24. Self-test: 5/5, 20 runs of 20; the original helpers fail 4 of 5 fixtures; seven mutants of the helpers each fail at least one fixture. Real stack (isolated, built from this branch; helper code byte-identical, three fixtures at the time): full flow 9/9; unthrottled 25/25; 4x, 10x, 20x CPU 25/25 each; scheduler delayed 300 ms 20/20 (original: 0/12); always exactly one `POST /auth/setup-password`, 204. A link without its token now fails as `timed out waiting for setup form`, with the warning in the page text. Independent QA: pass with findings, all closed (two fixtures added, refusal timed, one-line messages). Not run locally: the complete `ci-check.sh` (it runs in CI), Linux Chrome, Node 24. |
| I-8 ⏸ | Optional: digest pinning (F-11), not done | `compose.yaml`, template | repo | I-2 | check-compose |
| I-9 ⏸ | Optional: an exclusive lock file per volume in the API (the single-writer guard is now container names + marker + pre-check) (one writer, API-13). **This is an app change and needs separate approval.** | `apps/api/src/…` | repo | — | A unit test: a second API refuses |
| I-10 ⏸ | **Monitoring** (not in the D1–D4 scope): staging URLs and a TLS-expiry check in the monitor (F-20, P3-22) | `deploy/scripts/monitor.sh`, `deploy/env/monitor.env.example` | repo | A-4 | Selftest |

### Stage C: host roll-out of Stage B (each one approved separately)

| # | Task | Depends on |
|---|---|---|
| H-1 | Runbook §6.0, in this order: S1 inventory and positive volume identification; S2 backup prerequisites and the approved backup image; S3 encrypted baseline backup and verify; S4 publish `<NEW>` for staging (separate approval); S5 `adopt-volume staging` with the **published** `api:sha-<NEW>`; S6 mandatory pre-check; S7 one approved deployment (URL, all variables including `WORKFOLIO_ENVIRONMENT` and `WORKFOLIO_DATA_VOLUME`, `WORKFOLIO_BUILD_COMMIT`, without `WORKFOLIO_MIGRATE_COMMIT`); S8 verification. | PR #21 merged (includes OD-7), H-1 prerequisites (§3.1). Spans D5–D8 (§1). |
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
| OD-7 | ~~How to take staging's encrypted baseline before adoption~~ **Resolved (a), 2026-12-21:** the owner approved a repository-only remediation on PR #21's branch. Implemented as I-11 (`bootstrap-backup`). Running it on the VPS is H-1 S3 (D5) and needs its own approval. Reordering (adopt first) stays not allowed. | — (PR #21 is merged; H-1 S3 now waits only for its own approval and S1, S2) |
| D5–D8 | ~~Confirm the phase mapping~~ **Confirmed (owner, 2026-12-21)**: §1 | — |

### 3.1 H-1 prerequisites (P-a and P-b met; P-c partial; no host prerequisite met yet)

| # | Prerequisite | Who | Status |
|---|---|---|---|
| P-a | PR #21 approved and merged; `<NEW>` = the merge commit on `main`, with green CI | owner | **met**, 2026-12-23. PR #21's own merge commit `e295163` failed Security, so `<NEW>` is `651625c` or a later `main` commit with green CI and Security (§1.3). `e7a492a` does not qualify today (§1.4). It is fixed at S4. **2026-12-24:** the Security run of `651625c` is now older than 24 hours, so `651625c` would need its Security run re-run first; `cb39106` does not qualify (CI failed); `c96be89f4` qualifies until 2026-12-25 12:08 UTC (§1.6). |
| P-b | OD-7 resolved (option (a) is in PR #21, so it is met when P-a is met) | owner | **met** (with P-a) |
| P-c | R-0 inventory and positive volume identification pasted here | host [RO], approval to SSH | **partial**, 2026-12-23: the non-root half ran (read-only SSH approved by the owner). The six volume checks of R-0 need root and are not done. |
| P-d | `gpg`, `gzip`, `sha256sum`, `flock`, `jq`, GNU `realpath` present on the VPS | host [RO] | **not met**, 2026-12-23: five are present, `jq` is missing. Installing it changes the host and needs approval (S2). |
| P-e | Passphrase file `/etc/workfolio/docker-backup-staging.pass` created, with a copy in the owner's password manager | owner | not done |
| P-f | Approved backup image = the running staging api's image (`api:sha-bee6046…` today), present on the host | host [RO] | **unverified** |
| P-g | GHCR pull works for root on the VPS (today root's shared token, F-15; dedicated `read:packages` PAT = OD-4) | owner | **unverified** |
| P-h | Off-VPS backup target | owner (OD-5) | open: the baseline stays on the VPS only, unless the owner waits for OD-5 |
| P-i | The complete S7 variable set prepared in a root-only file for the pre-check (no `WORKFOLIO_MIGRATE_COMMIT`) | owner | not done |

## 4. Score after each stage (projection, same method)

| After | Score | Main contributors |
|---|---|---|
| Today | 60 % | — |
| Stage A | about 72 % | Secrets, backup exists, Caddy and TLS, docs partly fixed |
| Stage B and Stage C | about 88 % | Volume guard, environment tags, scheduled backups, monitoring, pre-check |
| Stage D up to P-5 | about 97 % | A production environment exists and has been rehearsed |
| P-6 | 100 % | Every environment on Compose |

## 5. Known issues and unverified items

| ID | Item | Evidence | Effect |
|---|---|---|---|
| K-1 | **FIXED (I-18), on `main` at `c96be89f4`.** The browser check treated "the submit button has a React fiber key" as ready. `/setup-password` is prerendered with that button `disabled`, and enables it only after an effect has read the token from the URL fragment. A poll that landed in between clicked a disabled button, which does nothing, and the check then waited 60 s for a success that could not come. Seen 3 times in 51 executions of the check (5.9 %): CI `49870810579`, `50751929800` (both green on rerun, no change) and `51512712990` (`main` at `cb39106`, not rerun). | GitHub Actions logs: in all three, no `POST /auth/setup-password` and no preflight reached the proxy, and the final page shows no warning and no error. Local, isolated stack built from `cb39106`: original check 0/40 unthrottled, 11/75 under 4x to 20x CPU throttling, 20/20 with React's scheduler delayed 300 ms; every failure had the button disabled at the click and the same page text as CI. Forced alternatives (API blocked, API hanging, used token, link without token) all look different. Not measured: the browser's main thread on the GitHub runner. | A test defect: the API, CORS, the proxy, the token and readiness are correct. The fix does not raise a timeout, retry, or skip an assertion. The rule "rerun once" is withdrawn: from `c96be89f4` on, a failure of the browser check is a real failure. Commits before `c96be89f4` still carry the old check. Not in I-18, each needs its own approval: the page shows "Open the full setup link…" until its effect has run, also for a valid link (13 ms typical, about 1.2 s under 20x throttling); `apps/dashboard/scripts/verify-setup-password.mjs` line 132 uses the same readiness test (manual suite only). |
| K-2 | **FIXED (I-12).** The damaged-backup test wrote `x` at byte 200; when that byte already was `x` (about 1 in 256), the "damaged" copy was identical, verify passed and CI failed. Seen on the `4fb3b20` push run, green on rerun. | GitHub Actions logs; ci-check §5d | Now deterministic: XOR flip, four assertions. |
| K-3 | **FIXED (I-13).** `bootstrap-backup` never refused an api that bind-mounts production's `/var/lib/workfolio`. **Root cause:** the mounts were printed space-separated and read with awk's default splitting. A bind mount has an empty name, so the two spaces collapsed and the source and destination moved one field to the left: the check compared the container's destination with the host path. Found by a new negative test on 2026-12-21, before any use on a host. | ci-check §5e | **Resolution:** `\|`-separated fields for both the bind-mount check and the named-volume check; a line without exactly four fields, or without the fields its type needs, is refused, and so is a failed `docker inspect`. **Not complete:** the parsing was fixed, but the comparison still missed folders above production's (K-4). |
| K-4 | **FIXED (I-14).** An api that bind-mounts `/`, `/var` or `/var/lib` passed `bootstrap-backup`, although each exposes production's database. **Root cause:** the check only matched `/var/lib/workfolio` and folders in it. | code review, 2026-12-22; ci-check §5e | Equal, above or inside is refused, also through symlinks. |
| K-5 | **FIXED (I-15).** A named volume created with `-o type=none -o o=bind -o device=<host folder>` was accepted. **Root cause:** a volume's name was trusted as proof of Docker's own storage. | ci-check §5e | Every volume of the api must be plain local storage. |
| K-6 | **FIXED (I-16).** The plaintext database passed through the helper container's stdout while a Docker log driver was active. With `json-file` or `local`, the log is deleted with the container. With journald, syslog or a remote driver, it would be kept. | architecture review, 2026-12-22 | `--log-driver none` on every helper container. Never run on a host before the fix. |
| K-7 | **FIXED (I-16).** Every restore left an unencrypted `backups/restore-<ts>.db` (0644) in the volume. | architecture review, 2026-12-22 | One 0600 `db/workfolio.db.restoring` that becomes the database, removed on failure (a SIGKILL leaves it until the next restore). A sha256 check proves that the copy arrived complete. |
| K-8 | **FIXED (I-16).** A `BACKUP_KEEP_*` value that is not a number (such as `30d`) made retention delete backups it must keep, while the run reported success. | architecture review; reproduced: 9 of 13 recent backups listed for deletion | Refused before anything is backed up or deleted. |
| K-9 | **FIXED (I-16).** In `bootstrap-backup`, a failed `docker inspect` of the api's settings read as "no settings", so the production checks passed. | review, 2026-12-22 | Refused: `cannot read the settings of …`. |
| K-10 | **FIXED (I-17).** Gitleaks reported two findings in commit `3638624` (`deploy/docker/ci-check.sh` lines 48 and 505). Both are the same synthetic counting-pattern image tag: not a credential, not a commit, not a published image. | Security workflow, PR #21 | Two fingerprints ignored. **Limit:** gitleaks does not see content that is added only in a merge resolution. |
| K-11 | **OPEN, not blocking.** A restore killed between moving the old database aside and putting the new one in place leaves a marked volume with **no database**. A deploy **with** `WORKFOLIO_MIGRATE_COMMIT` would then create an empty one. Without it, the deploy stops with exit 3. | `volume-backup.sh` `restore`, `preflight.sh` | The old data is in `backups/pre-restore-<ts>/`. Runbook §7 warning: run restore again before any deploy, never set the approval. |
| K-12 | **OPEN, not blocking.** A failed nightly backup alerts nobody: the unit has no `OnFailure`, and the monitor does not watch it. | `deploy/systemd/`, `deploy/scripts/monitor.sh` | Part of H-3/I-10. Until then, check by hand (runbook §7a). |
| K-13 | **OPEN, not blocking.** A `WORKFOLIO_ENVIRONMENT` line in the timer's `EnvironmentFile` overrides the unit's instance name (`%i`). | systemd precedence of `EnvironmentFile` over `Environment` | Never put it there (runbook §7a). The volume's marker still refuses a wrong environment. |
| K-14 | **Known limit.** After a SIGKILL or power loss, a plaintext copy stays in the 0700 `.work-*` folder until the next run. | ci-check §5d | Run any mode of the script again: it removes the folder. |
| K-15 | **Known limits of the mount checks.** (a) A subfolder of production's other than `db/`, mounted elsewhere on the host itself, is not detected; nor is a host folder that merely has production mounted somewhere below it (`/mnt` when production is also mounted at `/mnt/wf`). Both need an unusual mount made by the host's root; R-0 check 2 expects no bind mount on the api at all. (b) A Docker root whose `volumes` folder is a symlink is refused. (c) K-4 and K-5 are checked by `bootstrap-backup` only; `backup` and `restore` rely on the volume's marker. | `exposes()`, `plain_volume()` | (b) is a refusal, not a risk. |
| K-16 | **Known limit.** gpg reads only the first line of the passphrase file. If that line is blank, gpg refuses (`Invalid passphrase`, checked 2026-12-22) and the backup fails; nothing is written unencrypted. | `setup()` | The file must not start with a blank line (runbook §6.0 S2). |
| U-1 | VPS timers: which `workfolio-*` timers exist and run (production backup 02:30 UTC and monitor as documented in `deploy/systemd/`; no Docker backup timer yet) | not inspected | R-0 lists them (`systemctl list-timers`) |
| U-2 | OAuth and PAT integrations: staging OneDrive connection and Entra redirect (P3-07, OD-1); the GHCR pull token on the VPS (F-15, OD-4) | not inspected | `/ready` stays 503 until OneDrive is connected. Pulls may fail if the token expired. |
| U-3 | Hostinger "Compose from URL" with the commit-pinned `github.com/…/blob/<sha>/compose.yaml` form | Hostinger docs only; never deployed with this repository's URL | Guide §6 gives the `raw.githubusercontent.com` fallback. Confirmed only by S7. |
| U-4 | Docker Manager behaviour: that saving variables or the URL always redeploys, and how it stores variables | owner observation, Hostinger undocumented | Every save is treated as a deploy (runbook §0) |
| U-5 | The live staging network's subnet (compose default 172.31.252.0/24) and clashes with zoho-workflow and n8n | not inspected | R-0 subnet list |
| U-6 | The live staging volume's driver, options, scope and mountpoint, and the Docker root | not inspected | R-0 check 6. `bootstrap-backup` (S3) refuses a volume that is not plain local storage. |

## 6. Change log

| Date | Change |
|---|---|
| 2026-12-21 | D0 audit and D1–D4 documents created in worktree `insight-workfolio-docker-d0` (branch `docs/docker-compose-d0`, uncommitted). No server contact. |
| 2026-12-21 | **D1–D4 repository implementation** (approved for the repository only): I-1, I-1b, I-2, I-3, I-4, I-5, I-7 done; I-6 partial; I-8, I-9, I-10 open. compose.yaml is 7,341 bytes (limit 8,192). Validation, all local: check-compose 68 PASS; ci-check.sh end to end on Docker Desktop, 203 PASS / 0 FAIL (section 5d was run separately in a Linux helper container, 12 PASS, because macOS lacks flock/gpg); API tests 793/793; public_api_url 12/12; actionlint and shellcheck clean. GitHub CI has not run (nothing pushed). No server contact, no commit. |
| 2026-12-21 | Implementation committed as `dd1b138` and pushed to PR #21. GitHub CI green (push run first time; PR run green on rerun, K-1). |
| 2026-12-21 | **Documentation-only corrections** after the final read-only audit: one deployment order (runbook §6.0 S1–S8; publish before adoption); every Docker Manager save is a deploy; encrypted `volume-backup.sh` is the only backup procedure (guide §14 plaintext blocks kept only as CI fixtures); pre-check mandatory for staging; removing `WORKFOLIO_MIGRATE_COMMIT` after a migration mandatory; stale "uncommitted", CI-status, dashboard-tag, retention and subnet statements fixed; new OD-7 (baseline backup of the unmarked volume), §3.1 H-1 prerequisites, §5 known issues. No code, script, workflow or test changed. |
| 2026-12-21 | **OD-7 and K-2 remediation** (owner-approved, repository only, on PR #21's branch): I-11 `bootstrap-backup` and I-12 deterministic damage test; runbook §6.0 S2/S3 + new §7b recovery, guide §14, architecture, environment matrix (new separation rule), env example; D5–D8 made canonical with dependencies, Admin plan gated on D8 sign-off; K-1 recorded as unresolved. Local validation: shellcheck clean; API docker-stack-config tests 14/14 (4 new refusal checks + bootstrap retention case); check-compose PASS; public_api_url 12/12; ci-check §5e run for real in a Linux helper container against a locally built api image, 34 PASS / 0 FAIL; XOR flip checked for all 256 byte values, and gpg refused 301/301 one-byte flips. The full ci-check (§5d with K-2) runs on GitHub CI only. No server contact. |
| 2026-12-22 | **K-3 mount-parsing fix** (owner-approved, repository only, on PR #21's branch): I-13. Local validation: shellcheck clean; check-compose PASS; API docker-stack-config tests 14/14; public_api_url 12/12; the three awk checks run against 20 synthetic mount lists, 20 PASS / 0 FAIL. The full local ci-check.sh run was cut short when Docker Desktop was quit (102 PASS / 0 FAIL up to that point, before §5e), so the complete suite, including the new §5e tests, runs on GitHub CI. GitHub CI for this commit is recorded in the PR. K-1 stays unresolved and untouched. No server contact. |
| 2026-12-22 | **Baseline of `3638624`:** the full ci-check.sh ran locally in an isolated Docker daemon, 274 PASS / 0 FAIL. This completes the run that the row above records as cut short. |
| 2026-12-22 | **D4 completion** (owner-approved, repository only, on PR #21's branch): I-14 (parent-folder binds, K-4), I-15 (host-backed volumes, K-5), I-16 (container log, restore copy, retention input, unreadable settings; K-6 to K-9), I-17 (two gitleaks false positives, K-10). New tests: ci-check §5d (log driver, malformed retention, damaged and cut-short restore, no extra plaintext, SIGTERM and SIGKILL) and §5e (binds of parent folders and a symlink, host-backed and tmpfs volumes, look-alike folders accepted, a backup during concurrent writes, a refused restore changes nothing); `docker-stack-config.test.ts` (malformed retention; mounts and volumes with a stand-in docker). Documents: §1.2, K-11 to K-16 and U-6 recorded; runbook R-0 check 6, refusal meanings, interrupted-restore warning, corrected undo of a restore. Local validation of the new code: ci-check.sh end to end in an isolated Docker daemon, 311 PASS / 0 FAIL (the baseline `3638624` gave 274 / 0 there); API suite 795/795, docker-stack-config 15/15 (rerun after its last two cases were added); public_api_url 12/12; check-compose, shellcheck, actionlint and eslint clean. A first run of the new code failed at the restore step (a wrong working folder in the new restore, database untouched); fixed before the commit. GitHub CI is recorded in the PR. Score unchanged (60 %). K-1 stays unresolved and untouched. D5–D8 not started. No server contact. |
| 2026-12-23 | **D4 closure** (documentation only). PR #21 merged as `e295163` and PR #22 (`@nestjs/config` 12.1.1, GHSA-mc5p-3gj7-h877) as `651625c`, both by `tffdigital-admin`. CI `51322870896` and Security `51322870895` are green on `main` at `651625c`, every job on its first attempt (§1.3): the "Final CI" row is closed and D4 is REPOSITORY COMPLETE. P-a and P-b met. I-1 reopened as partial: the two Caddy blocks (guide §10, architecture §10) are replaced by one identical block that passes `caddy adapt` and carries the API limits of `deploy/caddy/Caddyfile.ip`; I-1 is done once this change is on `main`. Stale lines corrected: merge status in the architecture document, the environment matrix and the runbook; CPU limits already set (architecture §7). Score unchanged (60 %). K-1 stays unresolved. D5–D8 not started. No server contact. |
| 2026-12-23 | **I-1 closure** (documentation only). PR #23 merged as `e7a492a` by `tffdigital-admin`. I-1 is done under an owner exception for its CI evidence (§1.4): the merge commit has the same tree as `b8ab2e3`, where CI and Security were fully green; on `e7a492a` Security and the two required checks passed, and the macOS job got no runner. The exception does not apply to publishing: `e7a492a` is not `<NEW>`. Task count added: 14 of 28 done, 50 % (§1.5). D5 row, P-c and P-d updated from the non-root half of the S1 inventory (`jq` missing). The guide's Caddy procedure now backs up the live Caddyfile before the blocks are appended, gives the undo, and warns that `install-vps.sh` removes the blocks; "did not finish" corrected to "did not pass" in §1.3. Score unchanged (60 %). K-1 stays unresolved. No change on the VPS. |
| 2026-12-24 | **K-1 investigation and fix, I-18** (owner-approved, repository only, test files only; branch `fix/k1-browser-check-readiness`). Investigation: 51 CI executions compared; the failure reproduced in an isolated local stack; root cause in §5. Fix: `browser-check.mjs` readiness and submit checks, a five-fixture `--self-test`, wired into `ci-check.sh` §4b. Local validation and independent QA are in the I-18 row. PR #25 recorded as merged (`cb39106`); its CI run `51512712990` is red by K-1 only, Security green. Task count 14 of 29. Not merged, not published, nothing deployed, no VPS access. |
| 2026-12-24 | **I-18 closure** (documentation only, on PR #24's branch after it was updated with `main`). PR #30 merged as `c96be89f4` by `tffdigital-admin`. CI `51581818685` and Security `51581818667` are green on `main` at `c96be89f4`, every job at the first attempt. K-1 fixed, I-18 done, task count 15 of 29 (52 %). CI attempts and merge history of PR #25 and PR #30 recorded, and the third attempt of CI `51336445880` on `e7a492a`, which was missing (§1.6). PR #24 not merged; nothing published or deployed; no settings changed; no VPS access. |
| 2026-12-24 | **Publishing gate hardening** (repository only, on PR #24's branch; not a counted task). `publish-gate.sh`: any argument but `approved` refuses (a misspelt one used to skip the approver check); a run started or re-run by an app or a workflow (`…[bot]`) refuses, as does an approval by an app. `docker-publish.yml`: job `resolve` also requires the environment to prevent self-review and to give administrators no bypass; one publish at a time (a single concurrency group). Tests: the gate cases for all of these, and a test of the workflow's shape (one trigger, exact permissions and keys, pinned actions, the gated commit, step order). The 15 workflow mutants that an independent review had found surviving now fail a test, and so do that review's later ones. Documents: `docker-images.yml` is `docker-publish.yml`. Independent QA: pass with conditions, the condition (test evasions) closed. Open, each needing its own approval and none done: the containment settings before and after the merge, and a separate publishing credential, because a workflow on any branch that asks for `packages: write` can publish without this gate. No setting changed, no credential created, nothing merged, published or deployed. |
| 2026-12-24 | **Publishing credential, pagination, partial publishes** (repository only, on PR #24's branch; not a counted task). `docker-publish.yml`: no job holds `packages: write` any more; the push logs in with `GHCR_PUBLISH_USER` (variable) and `GHCR_PUBLISH_TOKEN` (secret) of the environment `docker-publish` and refuses without them; job `resolve` also refuses unless the branch `main` is the only ref that may use the environment (no entry is the locked state). `publish-gate.sh` refuses a list of runs or jobs that is longer than the one page it reads. New `version-tag.sh`: a version names one commit on every image, so a half-failed run cannot leave one version on two commits. A test pins the sha256 of the workflow and its scripts: any change to them must change the test, visibly. **Consequences, by design:** this workflow cannot publish until the owner has set the credential on the environment, and not while the environment still allows the tag `v*` (it does today). **Not done, each needing its own approval:** lowering this repository's Actions access to Read on both packages (until then a workflow on any branch can still publish with the repository token), the credential itself, the environment's refs, and the probe that shows the repository token can no longer write. No setting changed, no credential created, nothing merged, published or deployed. |
