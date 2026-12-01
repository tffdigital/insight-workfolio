# Insight Workfolio CI/CD: Phase 1 implementation report

Date: 2026-12-01. Scope: Phase 1 only, as approved (security checks, actionlint, permission audit).
Plan: `docs/status/WORKFOLIO-CICD-UPDATER-AUDIT-AND-PLAN-2026-12-01.md` (in the main checkout).

**State: committed on `ci/phase1-security-checks` and opened as a PR to `main` with owner approval (not merged). Local evidence below; the first GitHub Actions run is reviewed separately.** No repository setting, secret, environment,
VPS, production system, SSH key, signing key, Rev 4.2, Q8 or Active Time work, or existing worktree was touched.

## 1. Where the work is

A **new** worktree created from `origin/main` (3be9c63), so no existing worktree or uncommitted change is involved:

- Path: `insight-workfolio-cicd-phase1` (sibling of the main checkout)
- Branch: `ci/phase1-security-checks`

| File | Change |
|---|---|
| `.github/workflows/security.yml` | **new**: 4 jobs, see §2 |
| `.gitleaksignore` | **new**: 2 reviewed false positives, by exact fingerprint |
| `docs/status/WORKFOLIO-CICD-PHASE-1-IMPLEMENTATION-REPORT.md` | **new**: this report |

No existing workflow was modified. `ci.yml`, `desktop-*.yml` and `deploy-staging.yml` are byte-identical to main.

## 2. Security checks implemented (`security.yml`)

- **Triggers:** `pull_request`, `push` to any branch, weekly `schedule` (Mon 03:17 UTC; new advisories appear without code changes), and `workflow_dispatch`.
- **Permissions:** `contents: read` only. No secrets, no environments, no write scopes. Safe for fork PRs.

| Job | What | Blocking? | Notes |
|---|---|---|---|
| `dependencies` | `pnpm audit --prod --audit-level high` | **yes**, on high/critical in production deps | The full tree, including dev tooling, is written to the job summary and never blocks. Reads `pnpm-lock.yaml`, no install. |
| `rust` | `cargo audit --file apps/desktop/src-tauri/Cargo.lock` | **yes**, on any RustSec vulnerability | Unmaintained, unsound or yanked = warnings only (cargo-audit default). `cargo-audit 0.23.0 --locked`, with the runner's own `rustup` (no third-party toolchain action). |
| `secrets` | gitleaks 8.30.1 over the **full git history** (`fetch-depth: 0`), `--redact` | **yes** | Binary downloaded from the gitleaks release and **SHA-256 verified** before use. `gitleaks-action` was not used: it needs a paid license on organization repositories, and `tffdigital` is an organization. |
| `workflows` | actionlint (+ shellcheck) over **every** workflow | **yes** | Docker image `rhysd/actionlint:1.7.12` pinned by digest `sha256:9d3608…25e7`. |

Hardening in the new file:
- every checkout uses `persist-credentials: false`;
- the third-party action `pnpm/action-setup` is pinned to commit `b906aff…` (its v4 tag);
- first-party `actions/*` stay on their major tags, like the rest of the repo;
- `cancel-in-progress` per ref.

## 3. actionlint results

| Run | Version | Files | Result |
|---|---|---|---|
| Baseline (main as is) | 1.7.12 + shellcheck | 6 workflows | **0 findings**, exit 0 |
| With `security.yml` (final) | 1.7.12 + shellcheck | 7 workflows | **0 findings**, exit 0 |
| Negative test N3 (planted bad workflow) | 1.7.12 | 8 | **exit 1** (unknown context + bad input detected) |

Before this change, CI linted only the 4 `desktop-*` workflows (actionlint 1.7.7 in `desktop-publish-test.yml`). `ci.yml`
and `deploy-staging.yml` were never linted in CI. They now are.

## 4. Findings from the scans (baseline on main 3be9c63)

### 4a. npm (pnpm audit)
- **Production dependencies: 0 advisories** (info 0, low 0, moderate 0, high 0, critical 0).
- Full tree, dev only: 1 critical, 3 moderate, 2 low. All of it is build and lint tooling, none ships:

| Sev | Package | Path | Fix |
|---|---|---|---|
| critical | cross-spawn 7.0.x (GHSA-ghv9-86vm-4v8m, Windows batch-file injection) | `eslint` / `typescript-eslint` | ≥ 7.1.0 |
| moderate | minimatch (GHSA-g3hv-75wg-m249, ReDoS) | `typescript-eslint` | ≥ 11.0.1 |
| moderate ×2, low ×2 | fast-uri < 3.1.9 | `apps/api` → `@nestjs/cli` → `ajv` | ≥ 3.1.9 |

Lint runs on Linux in CI, so the Windows-only cross-spawn issue does not apply to CI. It does apply to Windows developer machines.

### 4b. Rust (cargo audit, 534 crates). **3 vulnerabilities in crates that ship in the desktop app**

| Advisory | Crate | Pulled in by | Fix path |
|---|---|---|---|
| RUSTSEC-2026-0594 | cookie 0.18.2 | tauri 2.12.3 | lockfile only: `cargo update -p cookie` → 0.18.3 (dry run OK) |
| RUSTSEC-2026-0592 | url 2.5.8 | many | lockfile only: `cargo update -p url` → 2.5.9 (dry run OK, also form_urlencoded 1.2.3) |
| RUSTSEC-2026-0459 | libsqlite3-sys 0.38.2 (bundled SQLite CVE) | rusqlite 0.40.2 (direct dep) | needs a **`Cargo.toml` bump of rusqlite** (latest 0.43.0), i.e. a desktop code change |

Warnings (non-blocking): unmaintained chrono, proc-macro-error, zbus_names, zvariant, zvariant_derive; unsound glib 0.18.5
and tokio 1.53.2 (`AsyncFd`); yanked async-executor 1.14.0.

**Consequence:** the `rust` job **will be red on its first GitHub run**, and that is correct. Fixing it changes the shipped
desktop app, which is outside Phase 1. It needs its own approval, PR and desktop tests.

### 4c. Secrets (gitleaks, 155 commits + working tree)
- 2 findings, both **false positives**: `apps/api/test/qa-round2-security.e2e.test.ts:19` and
  `qa-round3-fixes.e2e.test.ts:16`. These are hard-coded JWT secrets for in-memory e2e tests (`DATABASE_URL=:memory:`) and are not used by any service.
  They are suppressed by exact fingerprint (`commit:file:rule:line`), not by rule or path, so a new secret in the same files is still caught.
- With `.gitleaksignore`: **0 findings**, exit 0.

## 5. Workflow permission audit (all 7 workflows)

| Workflow | Triggers | Top-level | Job-level writes | Environments | Secrets |
|---|---|---|---|---|---|
| ci.yml | PR, push `**`, dispatch | contents: read | none | none | none |
| security.yml (new) | PR, push `**`, schedule, dispatch | contents: read | none | none | none |
| desktop-publish-test.yml | PR/push (paths), dispatch | contents: read | none | none | none |
| desktop-build.yml | workflow_call | contents: read | none | `${{ inputs.environment }}` | Tauri updater key + password, Apple ×6, Azure ×6 |
| desktop-release.yml | dispatch | contents: read | `prerelease`: **contents: write** (needed for `gh release create`) | staging \| production | via `secrets: inherit` |
| desktop-publish.yml | tag `desktop-v*` | contents: read | none | production (build), desktop-downloads (publish) | SSH key + known_hosts |
| deploy-staging.yml | workflow_run (CI on main) | contents: read | none | staging | 4 Render/Turso/Vercel (**disabled_manually**; PR #2 deletes it) |

Least privilege holds: every workflow defaults to read-only, and the single write scope is justified. No
`pull_request_target`. No `id-token`, `packages`, `actions` or `pull-requests` write anywhere.

Findings (report only; none fixed, because they touch files or settings outside Phase 1's approval):

| ID | Sev | Finding | Recommended fix (phase) |
|---|---|---|---|
| W1 | high | `production` environment does not exist. The first `desktop-v*` tag or `desktop-release` dispatch with `production` would **auto-create it with no reviewers**. Today the build still fails, because the updater keys are missing (`desktop-build.yml` checks), and VPS upload still needs the `desktop-downloads` reviewers. | Create `production` with reviewers + tag policy before any key is added (Phase 4, owner) |
| W2 | high | No tag ruleset: anyone with write access can push `desktop-v*`. The guard trusts unprotected `deploy/hostinger-vps`. | Tag ruleset + guard on `main` (Phase 3/5, owner) |
| W3 | medium | `desktop-downloads-test` (prod-host SSH key) and `staging` environments: no reviewers, admin bypass on. Not used by any workflow on main. | Lock down or delete `desktop-downloads-test` (owner) |
| W4 | medium | Third-party actions on moving refs: `dtolnay/rust-toolchain@stable` (5×), `Swatinem/rust-cache@v2` (4×), `pnpm/action-setup@v4` (8×), `docker://rhysd/actionlint:1.7.7` | Pin to commit SHAs in `ci.yml`/`desktop-*` (follow-up; `desktop-publish.yml` needs approval) |
| W5 | low | `desktop-release.yml:66,69` interpolates `${{ inputs.version }}` inside `run:`. Mitigated: only write-access users can dispatch, and the `build` job (a prerequisite) rejects anything not `X.Y.Z`. | Pass through `env:` (Phase 3) |
| W6 | low | `secrets: inherit` into `desktop-build.yml` passes every secret, not just the listed ones. There are no repo-level secrets today. | Explicit `secrets:` map (Phase 3) |
| W7 | low | Existing checkouts keep the default `persist-credentials: true`. The token is read-only, and `ci.yml` uploads only `qa/`. | `persist-credentials: false` (follow-up) |
| W8 | info | Repo-level GitHub secret scanning, push protection and Dependabot alerts are **off**. gitleaks covers CI, but not pushes that bypass CI. | Enable in settings (owner; not touched) |

zizmor (a workflow security linter) was **not run**: the auto-mode safety check blocked downloading and executing it through `uvx`. The audit
above is manual (structured YAML dump + grep) and actionlint.

## 6. Tests and execution evidence (local, macOS)

Evidence files (full output) are in the local session scratchpad
(local, temporary; not in the repository):
`phase1-local-run.txt`, `phase1-negative-tests.txt`, `actionlint-baseline.txt`, `pnpm-audit-prod.json`,
`pnpm-audit-all.json`, `cargo-audit.json`, `gitleaks-history.json`, `gitleaks-dir.json`.

**Positive runs** (each job's own command, run in the worktree):

| # | Command | Exit | Expected |
|---|---|---|---|
| P1 | `actionlint -no-color .github/workflows/*.yml` (7 files) | 0 | 0 ✔ |
| P2 | `gitleaks git --redact --no-banner --exit-code 1 .` | 0 | 0 ✔ |
| P3 | `pnpm audit --prod --audit-level high` | 0 | 0 ✔ |
| P4 | `cargo audit --file apps/desktop/src-tauri/Cargo.lock` | **1** (3 vulns) | 1 ✔ (real findings, §4b) |
| P5 | download `gitleaks_8.30.1_linux_x64.tar.gz` + `shasum -a 256 -c` + `tar -t` | 0, "OK" | 0 ✔ |

**Negative runs**, in a disposable clone in the scratchpad (`neg/`), never in the repo:

| # | Planted fault | Exit | Expected |
|---|---|---|---|
| N1 | commit with a random `ghp_…` token (not a real credential) | 1 | 1 ✔. Token appears **0 times** in output, even with `--verbose` (shown as `REDACTED`) |
| N2 | `.gitleaksignore` removed | 1 | 1 ✔ (the fingerprint suppression is what makes it pass) |
| N3 | workflow with an unknown context and an unknown action input | 1 | 1 ✔ |
| N4 | wrong SHA-256 for the gitleaks tarball | 1 | 1 ✔ (install step aborts) |
| N5 | `lodash 4.17.20` as a **production** dependency | 1 | 1 ✔ |
| N6 | same package as a **dev** dependency only | 0 | 0 ✔ (dev tooling does not block) |

**Not tested (needs a GitHub run, i.e. a push, which is not approved):**
- the workflow on real `ubuntu-latest` runners;
- `rustup update` plus `cargo install` time (estimated 3–5 min);
- pulling the actionlint image by digest;
- `sha256sum` (Linux) where the local test used `shasum`;
- that the pinned pnpm action commit installs pnpm 11.9.0;
- the `schedule` trigger;
- the job-summary rendering.

Local equivalents of every command passed, but that is **not** proof that the workflow works on GitHub.

## 7. Remaining gaps

1. **First GitHub run not done** (needs approval to push the branch and open a PR). The `rust` job will be red until the 3 Rust advisories are fixed.
2. **Rust advisories**: `cargo update -p cookie -p url` (lockfile only) plus a rusqlite bump (Cargo.toml). Each is a desktop change that needs its own approval and tests.
3. **Dev-tooling npm advisories** (cross-spawn critical, minimatch, fast-uri): update eslint, typescript-eslint and @nestjs/cli (separate PR).
4. **Required status checks / branch protection on `main`**: not enabled (repo setting, owner).
5. **GitHub native secret scanning, push protection and Dependabot alerts**: off (repo setting, owner).
6. W1–W7 from §5.
7. zizmor not run (blocked by the auto-mode check). It could be run by the owner or added to CI later as a pinned binary.
8. `desktop-publish-test.yml` still runs its own older actionlint (1.7.7, desktop files only). It is now redundant but harmless. Remove it when that workflow is next touched.
9. Public repo: GitHub disables scheduled workflows after 60 days without repository activity.

## 8. Phase 1 GO / NO-GO

| Decision | Verdict | Why |
|---|---|---|
| Commit `security.yml` + `.gitleaksignore` on `ci/phase1-security-checks`, push, open a PR | **GO**, on owner approval | Lints clean; every gate proven to pass and fail correctly locally; read-only, no secrets |
| Merge that PR | **GO after** its first GitHub run is reviewed | `dependencies`, `secrets` and `workflows` are expected green; `rust` expected red for real reasons |
| Make `Security` jobs **required checks** on main | **NO-GO** for `rust` until the 3 advisories are fixed (otherwise every PR is blocked). `dependencies`, `secrets` and `workflows` are **GO** once green on GitHub | — |
| Start Phase 2 | **NO-GO**: P2-11.08 is blocked (§9), there is no VPS authorization, and Phase 2 is not approved | — |

---

## 9. P2-11.08 deploy controller: status and exact blockers (inspected read-only)

Inspected without modifying anything:
- `git -C insight-workfolio-health status / diff --stat / log`;
- the local session reports (scratchpad of the P2-11.08 session, not in the repository) (`P2-11.08-deploy-controller-implementation-report.md`, `P2-11.07-P2-11.08-OWNER-DECISION-REQUESTS.md`).

**Current state (verified today):**
- Worktree `insight-workfolio-health`, branch `feature/p2-11-07-health-checks`, HEAD 3be9c63 = origin/main, **0 commits ahead**. Nothing committed or pushed. No stash entries.
- Uncommitted: 7 modified files (`deploy.sh`, `healthcheck.sh`, `install-vps.sh`, `lib.sh`, `monitor.sh`, `restore-db.sh`, `selftest.sh`; +915/−185) plus 1 new file (`alert.sh`). All are under `deploy/scripts/`, and there are no application changes.
- The session report states it implements Rev 4.2 §13c (it records the frozen spec's checksum as unchanged). It covers:
  - the deploy lock (also taken by `restore-db.sh`);
  - the state machine;
  - exactly one automatic rollback;
  - migration failure → CRITICAL;
  - recovery commands;
  - retention;
  - `monitor.sh` integration.
- Reported local evidence:
  - controller harness: 98 cases, 97 PASS + 1 characterization;
  - integration: 13/13;
  - regression baselines identical;
  - `selftest.sh`: 55/0;
  - independent code review: findings C1–C4 and S1–S5 fixed.
- Self-assessed status: **PARTIAL**.

**Exact blockers:**

| # | Blocker | Kind | Blocks |
|---|---|---|---|
| Q1 | Which `deploy.sh` path operators actually run on the VPS | VPS evidence | **merge and activation (D11)** |
| Q6 | sudoers must allow `systemctl reset-failed` for both units. The line is prepared in `install-vps.sh` but **not applied**, and preflight exits 10 without it. | VPS change, owner | **production activation (D14)** |
| Q3 | Deployed scripts vs `origin/main` checksums | VPS evidence | first supervised deploy |
| Q5 | GNU `mv -T` available on the VPS (`atomic_link` uses `mv -Tf`) | VPS evidence | activation |
| Q7 | Alert channels configured in `monitor.env` (key names only) | VPS evidence | alerting |
| CL-1 | Default-mode applicability of OD-27 (IR-5) | owner decision, **OPEN** | acceptance criteria |
| CL-3 / Q4 | Timeout values and timing semantics (provisional) | owner decision | 10 Open ACs |
| SC-2 | Per-step health flags | owner decision | same |
| SC-3 | Deadline / in-flight semantics of `wait_until` (provisional) | owner decision | same |
| I-3 | Failed `--migrate-only` → CRITICAL `MIGRATION_FAILED` (explicit owner confirmation requested); I-1…I-17 implementation choices for review | owner review | merge |
| Linux | T1, T11 (bash 5), T12 (systemd), T16 rehearsal **not run**. Everything ran on macOS bash 3.2 with `flock` / `mv -T` stand-ins. | P2-11.10 | merge confidence |
| P2-11.09 | Matrix row 18 (migration `backwardCompatible` flag) uses a stand-in verdict | next phase | rollback across migrations |
| Runbook | `deploy/README.md` runbook not started (R4.2 §14 assigns it to P2-11.10) | P2-11.10 | operations |

Acceptance criteria as reported: **67 Defined / 10 Open / 6 Blocked / 0 Passed** (of 83).

**Relevance to this plan:** Phase 2 (automatic VPS deploy) needs this controller's lock and automatic rollback.
Phase 2 therefore cannot begin until at least Q1 is resolved and the controller is merged, and production use also needs Q6.
