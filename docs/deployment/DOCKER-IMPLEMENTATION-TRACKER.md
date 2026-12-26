# Docker implementation tracker

- **Created:** 2026-12-21 (Phase D0).
- **Baseline:** `main` at `bee6046`.
- **Readiness:** **60 %** (66/110) at D0. The method is in `DOCKER-COMPOSE-AUDIT.md` §1. The score is not re-measured until host work (D5–D8) produces evidence.
- **Rule:** every task needs its own owner approval.
- **Status, 2026-12-25, corrected 2026-12-26 after the review of pull request #31 (D2 re-audit and hardening, I-19 to I-26):** D2 was audited again, area by area, against the code on `main` at `c96be89f4` (§1.6). The tasks already recorded as done (I-1b, I-2, I-3) hold. The audit found repository-level gaps that the earlier D2 scope did not cover: settings that passed the deploy gate and failed only when the api started, production's own ports and a host path accepted for a Docker stack, publicly known `JWT_SECRET` values accepted, swap not bounded, and limits and the client address checked only on paper. They are fixed on branch `deploy/docker-d2-env-reliability` as I-19 to I-26, in pull request #31 (opened 2026-12-25): **not approved by the owner, not merged, not on `main`**. An independent review of that pull request returned CHANGES REQUESTED; its findings and their corrections are in §1.6. D2 is therefore **REPOSITORY WORK IN REVIEW**, and it is **not complete**: I-19 to I-26 are not on `main`, I-6 (limits confirmed from a week of VPS measurements) is partial, and none of the host checks V-1 to V-9 (§1.6) has been run. Those checks are verification items of tasks already counted; they are not tasks and are not part of the count. I-18 is done: PR #30 is on `main` as `c96be89f4`, with CI `51581818685` and Security `51581818667` green. Task count: **15 of 37 done (41 %)** (§1.5); the percentage fell because eight tasks were added, not because anything regressed. Nothing is published, deployed or changed on the VPS; no VPS access was made.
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
| **D2** | Environment and configuration reliability: in-image preflight, volume marker, SSH pre-check, memory and CPU limits; since 2026-12-25 also the gate refusals, isolation checks, secret rules, runtime limit checks and client-address test of I-19 to I-26 | **I-1b, I-2, I-3: REPO DONE, CI-validated on `main`. I-19 to I-26: IN REVIEW in pull request #31 (2026-12-25), not approved, not merged. I-6: PARTIAL (needs VPS evidence). Not complete.** | §1.6; `apps/api/docker/preflight.sh`, `deploy/docker/predeploy-check.sh`, `apps/api/src/config/env.ts`; ci-check §3, §4a, §5 |
| **D3** | CI/CD and GHCR: per-environment dashboard publishing, CI coverage of every deploy script, read-only GHCR token requirement | **REPO DONE, CI-validated** | `.github/workflows/docker-images.yml`, `ci.yml`, guide §4–§5 |
| **D4** | Database and backup: encrypted backup, verify, restore, retention, systemd timer; one-time pre-adoption baseline `bootstrap-backup` (OD-7) | **REPOSITORY COMPLETE, 2026-12-23**: local regression and independent QA passed (PR #21); CI and Security green on `main` at `651625c`. Install, first backup and off-server target are host/owner steps (D5–D8). | §1.2, §1.3; `deploy/docker/volume-backup.sh`, `deploy/systemd/workfolio-docker-backup@.*`; ci-check §5d, §5e; `docker-stack-config.test.ts` |
| PR #21 | Review, approval, merge into `main` | **MERGED**, 2026-12-23 06:55 UTC, by `tffdigital-admin` (approved at `1bf42f3`) | Merge commit `e2951635e67f2e3573dfd1d648814d739c6932ad` |
| PR #22 | Dependency fix: `@nestjs/config` 12.1.1 (GHSA-mc5p-3gj7-h877). Security failed on `e295163` without it. | **MERGED**, 2026-12-23 11:38 UTC, by `tffdigital-admin` (approved at `95a4d93`) | Merge commit `651625cdecc8fa2132ac7dda5f13e98d1d65c3ea`; §1.3 |
| **D5** | Inventory, prerequisites and encrypted baseline backup (runbook §6.0 **S1–S3**; A-0, A-3, P-c…P-h) | **STARTED, S1 PARTIAL** (2026-12-23). The read-only inventory ran as the non-root user; the volume, database, image tag and mount checks need root. S2 and S3 not started. Blocked on: the owner's root run of the read-only inventory, then the S2 and S3 approvals. | §3.1 P-c, P-d |
| **D6** | Image publishing, volume adoption and the mandatory pre-check (**S4–S6**) | NOT STARTED | — |
| **D7** | The approved staging deployment (**S7**; A-2; A-1 if ready), plus the mandatory follow-up deploy if it migrated (§6.3) | NOT STARTED | — |
| **D8** | Post-deployment verification (S8), backup timer (H-2), Caddy/HTTPS (SA-4), first staging admin (SA-5) and final handover (score re-measured) | NOT STARTED | — |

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
| CI `51336445880`, whole run | `e7a492a` | **failure**, attempts 1 and 2. The macOS job was cancelled after 15 minutes with no runner and zero steps on both attempts (`158596471017`, `158626162801`). The installers job failed only because the macOS job produced no artifact (`158606299890`, `158636502376`). No test ran and failed. |

**What the exception does not change:**
- **Publishing.** The rule stays: fully green CI **and** Security on the exact `main` commit. A run on a branch does not count, and identical content does not count. `e7a492a` is therefore not `<NEW>` and must not be published, unless its own CI run `51336445880` is re-run to fully green (a re-run needs approval) or a later `main` commit is fully green.
- **The "Main CI" gate before S4.** It is open for `e7a492a` (Security met, CI not met).
- **Any other task.** No other closure may cite this exception.

### 1.5 Task count (2026-12-25)

Counted tasks: the 24 repository tasks of Stage B that are in the D1–D4 scope (I-1, I-1b, I-2 to I-7, I-11 to I-26), and the 13 host tasks of D5–D8 (S1 to S8, A-1, H-2, A-4, A-5, final handover). Not counted: I-8 and I-9 (optional), I-10 and H-3 (after D8), Stage D, and the host checks V-1 to V-9 (§1.6), which are verification items of counted tasks and not tasks.

| Set | Total | Done | Partial or in review | Open |
|---|---:|---:|---:|---:|
| Repository tasks (D1–D4) | 24 | 15 | 9 (I-6 partial; I-19 to I-26 in review) | 0 |
| Host tasks (D5–D8) | 13 | 0 | 1 (S1) | 12 |
| **In scope** | **37** | **15 (41 %)** | **10** | **12** |

| Phase | Tasks | Done | Status |
|---|---:|---:|---|
| D0 | audit | — | done |
| D1 | 3 (I-1, I-4, I-7) | 3 | repository done |
| D2 | 12 (I-1b, I-2, I-3, I-6, I-19 to I-26) | 3 | 8 in review, 1 partial (§1.6) |
| D3 | 1 (I-18; the publishing gate is PR #24, tracked there) | 1 | repository done; publishing gate open in PR #24 |
| D4 | 8 (I-5, I-11 to I-17) | 8 | repository complete |
| D5 | 3 (S1 to S3) | 0 | S1 partial |
| D6 | 3 (S4 to S6) | 0 | not started |
| D7 | 2 (S7, A-1) | 0 | not started |
| D8 | 5 (S8, H-2, A-4, A-5, handover) | 0 | not started |

The 41 % is a count of tasks. The readiness score stays 60 % (66/110), measured at D0 and re-measured only at the D8 handover. History of the count: 14 of 28 (50 %) on 2026-12-23; 14 of 29 (48 %) when I-18 was added on 2026-12-24; 15 of 29 (52 %) when I-18 reached `main`; 15 of 37 (41 %) when I-19 to I-26 were added on 2026-12-25. When I-19 to I-26 are on `main` with green CI and Security, the count is 23 of 37 (62 %).

### 1.6 D2 tasks (2026-12-25)

A task of this section is **done** only on a `main` commit with green CI and Security (§1.3). "In review" means: implemented on branch `deploy/docker-d2-env-reliability`, in pull request #31 (opened 2026-12-25), validated locally and run through the pull request's CI and Security workflows (results in the change log), not approved and not merged.

| Task | Area | Status | Evidence |
|---|---|---|---|
| I-1b Pre-check rehearsed in CI | deploy reliability | **done** | ci-check §5 |
| I-2 Preflight inside the api image | architecture | **done** | `apps/api/docker/preflight.sh` |
| I-3 Environment marker and per-environment volume | isolation | **done** | ci-check §4a |
| I-6 Resource limits from evidence | CPU and memory | **partial**: provisional limits set; the week of measurements is not taken | runbook R-1 (procedure, not run) |
| I-19 Gate refuses what the api would only fail on at start | environment variables, failure handling | in review | ci-check §3 |
| I-20 Host ports, volume name, other projects' ports and subnet | network, port and volume isolation | in review | check-compose; ci-check §3, §5 |
| I-21 No swap on top of the memory limit; limits checked on the running containers | CPU and memory | in review | check-compose; ci-check §4a |
| I-22 Secrets: known or trivial `JWT_SECRET`, `<...>` placeholders | secrets and security | in review | `env.test.ts`; ci-check §3 |
| I-23 Configuration schema: exact CORS origins; empty is never "off" | environment variables, validation | in review | `env.test.ts`; ci-check §3 |
| I-24 Health, restart and stop behaviour asserted | health checks, restart, readiness | in review | check-compose; ci-check §5 |
| I-25 Rate limit and `TRUST_PROXY`: client address measured through the published port | rate limiting, `TRUST_PROXY` | in review | check-compose; ci-check §4a |
| I-26 Documents: I-6 evidence procedure, corrections | documentation | in review | runbook R-1; guide §1, §7, §10, §17 |

**Pending until verified on the VPS** (none of this was done; each needs its own approval). V-1 to V-9 are verification items of the tasks and unknowns named in the last column. They are not tasks: they are not among the 37 of §1.5 and are never counted as done or open tasks.

| # | What only the host can show | Closes |
|---|---|---|
| V-1 | One week of `docker stats` samples, `OOMKilled`, restart counts, host memory and swap (runbook R-1) | I-6 |
| V-2 | The limits as the live containers have them (`docker inspect`), after the first deploy of a commit with `memswap_limit` | I-21 on the host |
| V-3 | The address the live api sees for host Caddy is the network's gateway: two client addresses get two rate-limit buckets through `https://workfolio.tffdigital.tech` | I-25 on the host; U-5 |
| V-4 | The live network's subnet and gateway, and no clash with n8n's and zoho-workflow's networks (read-only; neither is touched) | U-5 |
| V-5 | The live `/etc/caddy/Caddyfile` sets no `trusted_proxies`, and nothing sits in front of Caddy | I-25 on the host |
| V-6 | Ports 4100, 3100, 4200 and 3200 are free or held by the right project | I-20 on the host |
| V-7 | `docker.service` is enabled, and what Docker Manager's Start and Restart buttons run | I-24 on the host |
| V-8 | Production's systemd `api.env` passes the stricter schema (I-22, I-23, I-25): `CORS_ORIGINS` holds exact origins only (lower case, no trailing slash, no `:443`), `JWT_SECRET` has no space and is not a placeholder, `API_RATE_LIMIT_PER_MINUTE`, `TIMELAPSE_MIN_FREE_MB` and `REPORT_SCHEDULER_SECONDS` are digits only. Nobody has read that file for this change. `deploy/scripts/deploy.sh` has one check before it switches releases: the new build's `migrate.js --dry-run`, which validates the whole schema in production mode but reads the file with `node --env-file`. The service reads the same file through systemd's `EnvironmentFile=`. For a value that both read identically, a refused value stops the deploy before the switch and the running release keeps serving. Where the two differ, the check passes and the new API does not start after the switch: an outage until `deploy.sh --rollback` is run by hand or the file is corrected (K-33). The known difference is text after ` #` on a value's line, which Node drops and systemd keeps: `CORS_ORIGINS=https://host # note`, `JWT_SECRET=<random> # note`. The production env compatibility checklist (prepared 2026-12-25, not run) must therefore be run on the VPS **before** the first production deploy of a commit that contains these tasks. | a safe production deploy |
| V-9 | The live staging variables pass the new gate: run `predeploy-check.sh` with them (it changes nothing) | S6 |

**Independent review of pull request #31 (2026-12-25).** Verdict: **CHANGES REQUESTED**, at head `1cbe2bb`. The pull request is not approved and not merged.

- **R-1.** `deploy/scripts/selftest.sh` generated a `JWT_SECRET` beginning `selftest-only-`, which the new denylist (`test-only`) refuses, so the self-test aborted at step 1 (57 passed / 0 failed on `main`; CI does not run it). Fixed 2026-12-26 by removing the prefix; the self-test is at 57 passed / 0 failed again.
- **R-2.** V-8 said that a value the new schema refuses is a blocked deploy and not an outage. That was not supported: the check before the switch and the service read `api.env` with different parsers. V-8 is corrected and K-33 records the difference as open on the host.
- **R-3.** Stale text. The branch is pushed and is pull request #31; I-18 and K-1 still read "in review" although PR #30 is on `main`; the evidence counts in the I-20 and I-22 rows were too low. Corrected in this file.
- **R-4.** PR #24 and pull request #31 both add a section 1.6 to this tracker and conflict in this file only. Whichever merges second renumbers its section.
- **Second audit (2026-12-26), after R-1 to R-3:** no further must-fix defect. Fixed: digits only for `TIMELAPSE_MIN_FREE_MB` and `REPORT_SCHEDULER_SECONDS` (SA-2); the pre-check's port-4000 test no longer depends on nothing listening on that port (SA-6); a comment in `ci-check.sh` that claimed kernel values for what is read from Docker (SA-5); the schema message for `google-drive` (SA-3, K-34). Recorded in the runbook §6.2: the pre-check reads its file as a `.env` file, so a trailing space or an inline note can pass it and be refused in the deploy (SA-1); the `compose.yaml` must be of the same commit as the image (SA-4).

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
| I-4 ✅ repo | **Environment-specific dashboard tag:** `environment` input, `DOCKER_PUBLIC_API_URL_PRODUCTION`, `sha-<c>-<environment>` for every environment (no `DASHBOARD_TAG_SUFFIX` variable needed) (F-04) | `.github/workflows/docker-images.yml`, `compose.yaml`, `deploy/docker/public_api_url.py` (+ test), guide | repo + owner (OD-3) | I-2 | actionlint. public_api_url tests. A dispatch dry run refuses without the variable. |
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
| I-18 ✅ repo | **K-1 fix: the browser check waits for a form it can submit.** `browser-check.mjs`: ready means hydrated **and** not disabled, for the setup and the login form; `fill()` throws at once if the submit button is missing or disabled, or if the click produced no submit event (it names invalid fields); `--self-test` runs the same helpers against five built-in fixture pages, with no stack. `ci-check.sh` §4b runs the self-test before `admin:create`. No timeout, poll period or assertion of the stack check changed; no application file changed. **Done (2026-12-24):** PR #30, on `main` at `c96be89f4`, with CI `51581818685` and Security `51581818667` green. | `deploy/docker/browser-check.mjs`, `deploy/docker/ci-check.sh` | repo | — | Local, 2026-12-24. Self-test: 5/5, 20 runs of 20; the original helpers fail 4 of 5 fixtures; seven mutants of the helpers each fail at least one fixture. Real stack (isolated, built from this branch; helper code byte-identical, three fixtures at the time): full flow 9/9; unthrottled 25/25; 4x, 10x, 20x CPU 25/25 each; scheduler delayed 300 ms 20/20 (original: 0/12); always exactly one `POST /auth/setup-password`, 204. A link without its token now fails as `timed out waiting for setup form`, with the warning in the page text. Independent QA: pass with findings, all closed (two fixtures added, refusal timed, one-line messages). Not run locally: the complete `ci-check.sh` (it runs in CI), Linux Chrome, Node 24. |
| I-19 🟡 in review | **Gate refuses what the api would only fail on at start**, when the previous api is already removed. `SCREENSHOT_STORAGE=google-drive` (K-17); a `GRAPH_CERT_KEY_PATH` that names no readable file (K-18); development mode for any environment but `local`, which is what `compose.local.yaml` applied on a server would give, with every migration self-approved (K-19). The pre-check prints a reason when the variables do not render for another cause than a missing one. | `apps/api/docker/preflight.sh`, `deploy/docker/predeploy-check.sh`, `compose.yaml` (message), guide §7 and §17, template | repo | — | ci-check §3: each refused with its message; a readable key file passes; nothing written to the volume. §5: an approved migration with an incomplete configuration is refused too. |
| I-20 🟡 in review | **Ports, volume name, other projects.** `migrate` now receives the two host ports and refuses anything but one number from 1024 to 65535, refuses 4000 and 3000 (systemd production) and equal ports (K-20). `WORKFOLIO_DATA_VOLUME` must be a volume name, not a path (K-21). The pre-check refuses host ports that a container of another project holds, and a subnet another Docker network has. | `compose.yaml` (+2 lines), `apps/api/docker/preflight.sh`, `deploy/docker/predeploy-check.sh`, `deploy/docker/check-compose.sh` | repo | — | ci-check §3: 4 checks (13 refused port values for each of the two services, equal ports, the two bounds accepted, 8 refused volume values). ci-check §5: 5 pre-check checks (production's port, ports held by a running and by a stopped container of another project, a port a host process listens on, another network's subnet). check-compose: 2 checks (`migrate` receives the published ports, also when they are overridden). `compose.yaml` is 7,498 bytes (limit 8,192). |
| I-21 🟡 in review | **Memory without swap; limits on the running containers.** `memswap_limit` equals `mem_limit` on the three services (K-22). CI reads memory, memory plus swap, CPU, PID limit and restart policy from the running containers, and checks that every tmpfs has a size. The limit values did not change (I-6). | `compose.yaml`, `deploy/docker/check-compose.sh`, `deploy/docker/ci-check.sh` | repo | — | check-compose; ci-check §4a |
| I-22 🟡 in review | **Secrets.** In production mode a `JWT_SECRET` that is a placeholder, an example from this repository, contains a space or has fewer than 8 distinct characters is refused (K-23). A value still in the template's `<...>` is refused, naming only the variable. | `apps/api/src/config/env.ts`, `apps/api/docker/preflight.sh` | repo | — | `env.test.ts`: one test, 14 values refused without printing them, 3 accepted (two generated ones and one with exactly 8 distinct characters), development unaffected. ci-check §3: 2 checks (a `JWT_SECRET` published in this repository is refused and not printed; 6 `<...>` placeholder forms refused, 2 values with angle brackets inside accepted) |
| I-23 🟡 in review | **Configuration schema.** In production mode every `CORS_ORIGINS` entry must be exactly an origin, and one https origin must exist (K-24). An empty `TIMELAPSE_MIN_FREE_MB` or `REPORT_SCHEDULER_SECONDS` is the default, never 0 (K-25). Since 2026-12-26 both also accept digits only, as the rate limit does: `0x0`, `0e0`, `+0` or ` 0` no longer turn the disk guard or the scheduler off (second audit, SA-2). | `apps/api/src/config/env.ts` | repo | — | `env.test.ts`; ci-check §3. **The schema is shared with the systemd API: V-8 before a production deploy.** |
| I-24 🟡 in review | **Health, restart, stop.** Asserted now: grace periods, the dashboard's tini entrypoint and `exec`; the dashboard is healthy again after a restart; api and dashboard exit on SIGTERM inside their grace period; log rotation and the PID limit by exact value. No behaviour changed. | `deploy/docker/check-compose.sh`, `deploy/docker/ci-check.sh`, architecture §6 (wording) | repo | — | check-compose; ci-check §5 |
| I-25 🟡 in review | **Rate limit and `TRUST_PROXY`.** CI measures the client address through the published port, the path host Caddy uses: the 21st pairing attempt of one address is limited, a second address is not, and an address put in front of the header by the client is ignored (K-26). `TRUST_PROXY` equals the network's gateway in the file and in the running api. `API_RATE_LIMIT_PER_MINUTE=0` prints a warning at the gate. | `deploy/docker/ci-check.sh`, `deploy/docker/check-compose.sh`, `apps/api/docker/preflight.sh`, guide §7 and §10 | repo | — | ci-check §3, §4a; check-compose |
| I-26 🟡 in review | **Documents.** Runbook R-1: the evidence procedure and proposed decision rules for I-6. Guide: swap, `google-drive` not available, port rules, rate limit 0, the new refusals (§7, §17), who can name a client address (§10). Environment matrix: memory row. Architecture: an unhealthy container is not restarted by Docker. `deploy/docker/README.md`: the two local commands that lacked their flags. | the documents named | repo | — | Markdown review; check-compose's template checks |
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
| P-a | PR #21 approved and merged; `<NEW>` = the merge commit on `main`, with green CI | owner | **met**, 2026-12-23. PR #21's own merge commit `e295163` failed Security, so `<NEW>` is `651625c` or a later `main` commit with green CI and Security (§1.3). `e7a492a` does not qualify today (§1.4). It is fixed at S4. |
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
| K-1 | **FIXED (I-18)**, on `main` at `c96be89f4` (PR #30). The browser check treated "the submit button has a React fiber key" as ready. `/setup-password` is prerendered with that button `disabled`, and enables it only after an effect has read the token from the URL fragment. A poll that landed in between clicked a disabled button, which does nothing, and the check then waited 60 s for a success that could not come. Seen 3 times in 51 executions of the check (5.9 %): CI `49870810579`, `50751929800` (both green on rerun, no change) and `51512712990` (`main` at `cb39106`, not rerun). | GitHub Actions logs: in all three, no `POST /auth/setup-password` and no preflight reached the proxy, and the final page shows no warning and no error. Local, isolated stack built from `cb39106`: original check 0/40 unthrottled, 11/75 under 4x to 20x CPU throttling, 20/20 with React's scheduler delayed 300 ms; every failure had the button disabled at the click and the same page text as CI. Forced alternatives (API blocked, API hanging, used token, link without token) all look different. Not measured: the browser's main thread on the GitHub runner. | A test defect: the API, CORS, the proxy, the token and readiness are correct. Before I-18 was on `main`, a docker-stack job whose only failure was this line could be rerun once with approval; that allowance has ended. The fix does not raise a timeout, retry, or skip an assertion. Not in I-18, each needs its own approval: the page shows "Open the full setup link…" until its effect has run, also for a valid link (13 ms typical, about 1.2 s under 20x throttling); `apps/dashboard/scripts/verify-setup-password.mjs` line 132 uses the same readiness test (manual suite only). |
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
| K-17 | **FIXED on the D2 branch (I-19), in review.** `SCREENSHOT_STORAGE=google-drive` was offered by `compose.yaml`, the guide and the template, passed the gate, and then stopped the api at every start: no migration lets the `screenshots` table record that provider. | `apps/api/src/screenshots/storage.ts` (the start-up check); `packages/database/src/migrations.ts` (the only CHECK) | Refused by the gate before the api is replaced. Remove the refusal in the change that adds the migration. |
| K-18 | **FIXED on the D2 branch (I-19), in review.** A `GRAPH_CERT_KEY_PATH` that names no readable file passed the gate; the api then failed at start (`readFileSync`). | `storage.ts` `graphConfigFrom` | Refused by the gate. |
| K-19 | **FIXED on the D2 branch (I-19), in review.** `compose.local.yaml` applied with a server's variables rendered: development mode, every migration approved by itself, and the real volume no longer external. Nothing refused it. | render, 2026-12-25 | The gate refuses development mode unless the environment is `local`; a volume marked for another environment still refuses `local`. |
| K-20 | **FIXED on the D2 branch (I-20), in review.** `API_HOST_PORT=4000` and `DASHBOARD_HOST_PORT=3000` (systemd production's ports), ranges, 0 and equal ports rendered and were refused by nothing in the repository. With production's service restarting, a staging stack could have taken its port. | render, 2026-12-25 | Refused by the gate; the pre-check also refuses ports another project holds. |
| K-21 | **FIXED on the D2 branch (I-20), in review.** `WORKFOLIO_DATA_VOLUME=/var/lib/workfolio` rendered as a volume name, and the gate's own hint then printed an adoption command that would bind-mount production's folder. | render, 2026-12-25 | Refused by the gate before any hint is printed. |
| K-22 | **FIXED on the D2 branch (I-21), in review.** With `mem_limit` alone a container may use as much swap again. On a host with swap, a leaking api would have slowed production instead of being stopped. | Docker's documented default; render showed `memswap_limit: null` | `memswap_limit` = `mem_limit`. Whether the VPS has swap is V-1. |
| K-23 | **FIXED on the D2 branch (I-22), in review.** Production mode accepted `JWT_SECRET` values that are printed in this repository (`deploy/docker/local.env`, `deploy/env/api.env.example`) and values such as 32 equal characters: only the length was checked. | `validateEnv`, run 2026-12-25 | Refused in production mode. |
| K-24 | **FIXED on the D2 branch (I-23), in review.** A `CORS_ORIGINS` entry with a trailing slash, a path, upper case or `*` passed. It matches no browser, so the stack looked healthy while the dashboard was blocked. It did not open CORS. | `validateEnv`, run 2026-12-25 | Refused in production mode. |
| K-25 | **FIXED on the D2 branch (I-23), in review.** An empty `TIMELAPSE_MIN_FREE_MB` or `REPORT_SCHEDULER_SECONDS` became 0: disk guard off, report scheduler off. | `validateEnv`, run 2026-12-25 | Empty is the default. |
| K-26 | **CLOSED for the repository on the D2 branch (I-25), in review; open on the host (V-3).** No test measured which client address the api sees behind the published port. CI's proxy is a container in the stack's network, which is not the path host Caddy uses. | grep of `ci-check.sh` before the change: no `X-Forwarded-For` | Measured in CI through the published port. |
| K-27 | **FIXED on the D2 branch (I-25), in review.** Found by both reviews: `0x0`, `0e0`, `+0`, `0.0` and ` 0` were read as zero by the schema (limits off) and did not trigger the gate's warning; the pre-check dropped the warning line altogether. | review, 2026-12-25 | The schema accepts digits only; the pre-check prints `WARNING:` lines. |
| K-30 | **Known limit.** The `JWT_SECRET` rule is a list of this repository's known placeholders and example secrets plus a variety check. It cannot recognise every guessable value (`0123456789abcdef0123456789abcdef` passes). | `env.ts` `weakSecret` | The template tells the operator to generate the secret. |
| K-31 | **Known limit.** The stop test proves that api and dashboard end on the SIGTERM and are not killed after the grace period. It does not prove that the api's shutdown hooks ran to their end. | ci-check §5; `app.setup.ts` | A cut-short stop is safe for the database (WAL). |
| K-32 | **Known limit.** The gate cannot test a key file that exists but is unreadable (it runs as the same user as the api and cannot create one); only missing files, folders and paths outside the volume are tested. | ci-check §3 | The check itself uses `-r`. |
| K-28 | **Known limit.** A process on the VPS that connects to `127.0.0.1:4100` directly arrives from the trusted gateway and can name any client address. | guide §10 | Accepted: loopback only, as for the systemd API. |
| K-29 | **Known limits of the pre-check's port and subnet tests.** (a) Subnets are compared as text: an overlapping range of another size is left to the Docker daemon. (b) A port that another container publishes as a range is not matched. (c) The test for a process on the host needs bash's `/dev/tcp` (present in Debian's and Ubuntu's bash) and has no timeout. (d) Three older `docker` calls of the script stop it with an error but without the line `DO NOT DEPLOY` when the daemon fails for a moment. | `predeploy-check.sh`; second review, 2026-12-25 | For (a) and (b) the daemon's refusal comes after the api is removed. For (d): a pre-check that does not end with `PRE-CHECK` is a failed pre-check. |
| K-33 | **OPEN on the host (V-8); not fixed in the repository.** systemd production's `deploy.sh` checks the configuration once before it switches releases (`migrate.js --dry-run`), and that check reads `/etc/workfolio/api.env` with `node --env-file`. The service reads the same file with systemd's `EnvironmentFile=`. The two parsers differ: Node drops text after ` #` on a value's line, systemd keeps it as part of the value (the reviewer's check against systemd 252). Node 26.7.0 also cuts an unquoted value at a `#` that has no space before it (checked 2026-12-26); the systemd side of that form was not checked. | `deploy/scripts/lib.sh` `migrate_cli`; `deploy/systemd/workfolio-api.service`; `deploy/scripts/deploy.sh` (no automatic rollback); review of pull request #31 | A line that works today, such as `JWT_SECRET=<random> # note`, passes the check, and the API with the stricter schema (I-22, I-23, I-25) refuses to start after the switch: an outage until a manual `deploy.sh --rollback` or a corrected file. Whether production's file has such a line is not known. The production env compatibility checklist (prepared 2026-12-25, not run) answers it and must be run before the first production deploy of a commit with these tasks. |
| K-34 | **OPEN, older than D2; systemd production only.** `SCREENSHOT_STORAGE=google-drive` is refused by the Docker gate (I-19) but not by the schema, so on the systemd path `deploy.sh` passes it and the api then stops at start, after the switch. Production does not use this value today as far as the repository shows; `api.env` was not read. The schema's message no longer offers it "for testing" (2026-12-26). | `apps/api/src/config/env.ts` (the `SCREENSHOT_STORAGE` rule); `apps/api/src/screenshots/storage.ts`; second audit SA-3 | Do not set it on systemd production. A refusal in the schema needs the e2e test of that provider reworked first: a separate task. |
| K-35 | **OPEN; external (GitHub), reduced in the repository, not removed.** Since 2026-12-15 GitHub cancels about one macOS CI job in three after 15 minutes without a runner ("The job was not acquired by Runner of type hosted even after multiple attempts"); the run is red although nothing was tested. A red CI run on `main` blocks the Docker publishing gate for that commit. Cause, repository measures and the options that need an owner decision: §7. Not one of the 37 tasks. |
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
| 2026-12-24 | **K-1 investigation and fix, I-18** (owner-approved, repository only, test files only; branch `fix/k1-browser-check-readiness`). Investigation: 51 CI executions compared; the failure reproduced in an isolated local stack; root cause in §5. Fix: `browser-check.mjs` readiness and submit checks, a five-fixture `--self-test`, wired into `ci-check.sh` §4b. Local validation and independent QA are in the I-18 row. PR #25 recorded as merged (`cb39106`); its CI run `51512712990` is red by K-1 only, Security green. Task count 14 of 29. Not merged when this row was written (merged later that day as PR #30, `c96be89f4`; 15 of 29), not published, nothing deployed, no VPS access. |
| 2026-12-25 | **D2 re-audit and hardening, I-19 to I-26** (repository only, branch `deploy/docker-d2-env-reliability` from `main` at `c96be89f4`; not merged). Seven read-only audits, one per area (compose architecture, environment variables, CPU and memory, network/port/volume isolation, secrets, health and restart, rate limit and `TRUST_PROXY`), then the implementation, then two independent reviews (implementation with mutation testing, and security): both **pass with findings**, no blocker; their findings were fixed (K-27) or recorded (K-30 to K-32), and the suites were run again. A second-round review by a third reviewer: **pass with findings**, nine of ten findings closed and one partly; the remainder (more fixed test secrets accepted, a `..` in the Graph key path) was fixed, the rest recorded (K-29). New known issues K-17 to K-32; host checks V-1 to V-9 (§1.6; verification items of existing tasks, not tasks). Local validation of the final code: API suite 799/799 (795 before; 4 new tests); eslint, tsc, shellcheck and actionlint clean; check-compose 76 PASS (68 before); public_api_url 12/12; `ci-check.sh` end to end in an isolated Linux Docker daemon, 361 PASS / 0 FAIL. GitHub CI had not run when this row was written: nothing was pushed. Later the same day the branch was pushed and opened as pull request #31 (head `1cbe2bb`): not approved, not merged. Closure report: `workfolio/evidence/docker-d2-20261225/D2-CLOSURE-REPORT.md`. `compose.yaml` is 7,498 bytes. Score unchanged (60 %). No VPS access, nothing published or deployed, PR #24 untouched. |
| 2026-12-26 | **Remediation of the review of pull request #31** (repository only, same branch). The independent review of 2026-12-25 at `1cbe2bb` returned CHANGES REQUESTED (§1.6: R-1 to R-4). CI on `1cbe2bb` was not fully green: Security passed on both runs, and lint and tests, the Docker stack and Windows passed, but the macOS job got no runner within 15 minutes on both runs and the installers job therefore failed on the push run. Fixed: the self-test (R-1); V-8 and K-33 (R-2); stale text (R-3). A second audit found no further must-fix defect; its findings SA-1 to SA-6 are fixed or recorded (§1.6, K-34, runbook §6.2). Independent QA: **pass with findings**, documentation only, all applied. Local validation: API suite 799/799, typecheck and lint clean; `shellcheck` clean on the Docker scripts; `check-compose.sh` 76 PASS; `ci-check.sh` in an isolated Docker daemon 361 PASS / 0 FAIL; `selftest.sh` 57 passed / 0 failed; gitleaks over the history clean. Task count unchanged: 15 of 37 (41 %); D2 is not complete (I-6, and V-1 to V-9, which are not tasks). Not merged, not published, nothing deployed, no VPS access; PR #24 not touched. |
| 2026-12-26 | **CI runner reliability** (branch `ci/runner-reliability`, from `main` at `2c3a22f`; not merged). Root-cause investigation of the recurring red CI runs: GitHub gives the macOS job no runner (41 of 192 macOS jobs ever, all since 2026-12-15; 0 of 175 Windows and 0 of 723 Ubuntu jobs). Repository changes: one macOS job per commit instead of two (issue #26); `macos-latest` kept, with the reasons (#27); Rust pinned to 1.101.0 in `rust-toolchain.toml` (#28); `--all-targets` on macOS Clippy and `--locked` on every Cargo command in CI (#29); a capped automatic re-run for jobs that never got a runner; Security runs on `main` no longer cancel each other. No job was removed, renamed or allowed to fail; the two required checks are unchanged. New known issue K-35; details and options with prices in §7. This change does not alter the task count (§1.5). |

## 7. CI runner reliability (2026-12-26)

Not one of the 37 tasks. It is recorded here because a red CI run on `main` blocks the Docker publishing gate (D3) for that commit, and because every pull request since 2026-12-15 has needed manual re-runs.

### 7.1 Root cause

GitHub's hosted macOS (arm64) pool is short of machines. A job that gets no machine is tried three times, five minutes apart, and then cancelled by GitHub at 900 seconds with no runner, no steps and the annotation "The job was not acquired by Runner of type hosted even after multiple attempts". GitHub staff confirm a capacity problem with no date for a fix (`actions/runner-images` issue 15291, open since 2026-11-10); a community answer of 2026-12-13 speaks of more capacity in January to February 2027, as a plan, not a commitment.

Measured on this repository (all 271 runs, 2026-11-03 to 2026-12-26, every attempt):

| Measure | Result |
|---|---|
| macOS jobs that never got a runner | 41 of 192 (194 read; 2 cancelled by a newer commit while queued are left out); 0 of 74 before 2026-12-15, 41 of 118 (35 %) since, 26 of 45 (58 %) since 2026-12-22 |
| Windows and Ubuntu jobs with the same pattern | 0 of 175 and 0 of 723 |
| By time of day (job created, UTC) | 03:00 to 08:59: 2 of 34 (6 %); 09:00 to 18:59: 39 of 84 (46 %) |
| Two macOS jobs for one commit (push and pull request) | at least one failed in 24 of 44 pairs (55 %), against 35 % for one job |
| Manual re-runs | 18 runs re-run; 10 of 22 re-run attempts failed the same way; 12 runs went green (median 42 minutes), 6 never did |
| macOS jobs of this repository queued or running at once | at most 4 (the Free plan allows 5), so not an account limit |

What this does not prove: that duplication causes failures (it doubles the exposure; anything more is only suggestive, p = 0.10), and what happens inside GitHub's queue. The organisation's second, private repository was not examined. No label other than `macos-latest` has been used here, so there is no own data on another label.

### 7.2 What the repository now does (branch `ci/runner-reliability`)

| Change | Effect | Issue |
|---|---|---|
| The macOS job is skipped on a pull request from a branch of this repository; the push run of the same commit runs it in full (with the DMG) and shows on the pull request. Fork pull requests, every push and `main` are unchanged. | One macOS job per commit instead of two. `main` requires an up-to-date branch, so the push run tests the tree that is merged. macOS is not a required check; the two required checks are untouched. | #26 |
| `runs-on: macos-latest` kept. | `macos-latest` is the macOS 26 arm64 image, so pinning `macos-26` changes nothing; no source shows a better-supplied pool behind `macos-15` or the Intel labels (both end 2027-11-29), and a fallback job on a second label cannot pass the publishing gate (one of the two would always be skipped or failed on `main`). | #27 (evaluation done: keep) |
| `rust-toolchain.toml` at the repository root pins Rust 1.101.0, Clippy and both macOS targets for CI, the signed build and local builds. | Two runs of one commit use the same compiler. A new stable release no longer empties the build cache on every branch (cold macOS push job 891 to 1061 s against 342 to 552 s warm). | #28 |
| `--all-targets` on macOS Clippy; `--locked` on every Cargo command in CI, including the installer builds. | macOS and Windows lint the same targets; a stale `Cargo.lock` fails the build. No new warning appeared. | #29 |
| `.github/workflows/ci-rerun-unacquired.yml` and `deploy/scripts/ci-rerun-unacquired.sh`: when a CI run fails and every job that did not pass was never started (proved by GitHub's annotation) or is the installers gate that waited for it, the failed jobs are re-run, at most three attempts per run. | Replaces the manual re-runs. A job that ran and failed is never re-run; every attempt stays in the history. Starts to work only once it is on `main`. Cannot be exercised before the merge; its decision was checked against the real runs (read only) and by an offline test that runs in CI. | – |
| `security.yml`: each run on `main` has its own concurrency group. | A scheduled, manual or second merge run can no longer cancel the Security run of a `main` commit, which the publishing gate would then refuse. | – |

Not changed, on purpose: no job removed or renamed, no `continue-on-error`, no path filter, no lighter build profile, no cancelling of superseded branch pushes (2 cases ever; it would reverse the rule that nothing cancels an installer build).

**Independent review of pull request #32 (2026-12-26, at `6c0d64a`).** Three separate reviews (security of the re-run workflow, CI changes, compatibility with PR #24 and D2): no must-fix finding, no way found for an outsider to trigger, steer or publish through the re-run. Corrected in the same pull request:

- The re-run job pins `actions/checkout` to a commit: the action receives a token with `actions: write`. The comment that this permission allows "nothing else" than a re-run was wrong and is corrected; it also allows enabling, dispatching, cancelling and deleting workflows and runs.
- The script fails closed in more cases: a job list without a length, an unreadable annotation, an empty field that shifted a job's "started" flag. The cap of three attempts cannot be overridden. Only runs of `ci.yml` count, one decision at a time. Seven test cases added (20).
- `cargo-audit` is installed with the pinned toolchain; a change of `rust-toolchain.toml` also runs the desktop publishing tests.

Open, not part of this change: five old refs (tag `v0.1.0`; branches `release/docker-v0.1.0`, `deploy/hostinger-compose`, `deploy/hostinger-docker-manager`, `feature/p0-startup-clockout-lockbreak`) hold a `docker-images.yml` that writes packages **without** the `docker-publish` approval. Only its disabled state stops them. The lasting fix is the owner step of PR #24: this repository's Actions access to both packages lowered to Read. Not known before the merge: whether GitHub starts the re-run workflow again after a re-run that a workflow asked for; if not, there is one automatic re-run, not two, and more runs stay red than estimated below.

Expected effect, from the measured rates and not yet observed: with a miss rate of 35 to 46 % per attempt, three attempts leave about 4 to 10 % of runs red at the average rates and up to about 20 % at the rate since 2026-12-22 (58 %), against 35 to 55 % today. Attempts are not independent (the re-run follows within minutes, in the same hours; one `main` run failed three attempts in one afternoon), so the real figure is likely nearer the upper end. It stays above zero until GitHub's capacity returns or the macOS job moves off the shared pool.

### 7.3 What needs an account or infrastructure decision (owner)

Prices in US dollars for about 2,450 macOS minutes a month, read on 2026-12-26; sources and what could not be verified are in the evidence file `02-runner-availability-and-options.md`.

| Option | Monthly cost | Needs | Note |
|---|---|---|---|
| Keep GitHub's free macOS runners with the changes of 7.2 | 0 | nothing | Depends on GitHub restoring capacity. |
| Managed macOS runners from another provider, for pushes to this repository only | about 100 to 216 (one provider shows free minutes that may cover this workload; not verified) | organisation owner installs the provider's GitHub App; one `runs-on` line | Removes the dependency. A third party then runs the build. |
| Own Mac mini as a self-hosted runner, for pushes to this repository only | about 25 (899 once, over 36 months) plus upkeep | hardware, a fresh VM per job, someone to maintain it | Most reliable in the long run. GitHub advises against self-hosted runners on public repositories, so never for fork pull requests. |
| Rented Mac mini | 85 to 149 | as above, without the hardware | |
| GitHub larger macOS runners | 189 to 250, plus the Team plan per seat | paid plan | Not recommended: same 5-job macOS limit and no evidence of better availability. |

Recommended: merge the changes of 7.2 and watch the miss rate through January and February 2027. If runs are still red after three attempts more than occasionally, move the macOS job to a managed provider for pushes to this repository (fork pull requests stay on GitHub's runners).

Evidence (outside the repository): `evidence/ci-reliability-20261226/` (`01-macos-runner-history.md` with `macos-jobs.csv`, `02-runner-availability-and-options.md`, `03-duplication-concurrency-and-gate-constraints.md`, `04-desktop-build-dependencies.md`).
