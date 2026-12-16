# Screen Lock = Break — final report (P0)

- **Date:** 2026-12-11 (pass 1: remediation; pass 2: owner decisions, migration renumber, reporting; see §13)
- **Worktree / branch:** `insight-workfolio-p0` / `feature/p0-startup-clockout-lockbreak` (base `origin/main` 1e3def5)
- **State:** uncommitted. No commit, push, PR, merge, VPS access, deploy or production DB change. No other worktree touched. Synthetic data only (temp-file / in-memory SQLite, deleted after use).
- **Update 2026-12-16 (PR #14):** this report describes 2026-12-11. The work is now committed and pushed, Windows MSVC CI has run, and review fixes were made: [`PR-14-REVIEW-FIXES.md`](PR-14-REVIEW-FIXES.md). Physical tests are still **NOT RUN**.
- **Builds on:** 2026-12-10 work recorded in [`P0-FEATURE-AUDIT.md`](P0-FEATURE-AUDIT.md) and [`P0-IMPLEMENTATION-REPORT.md`](P0-IMPLEMENTATION-REPORT.md). Auto Startup, Automatic Clock-Out and Leave Management were not modified in this pass.

## Final verdict

| Area | Verdict |
|---|---|
| Code (macOS + Windows logic, backend, DB, reporting) | **PASS**: all automated suites green; independent QA defects 2–4 fixed, defect 5 partly addressed |
| Windows compile | **Local MinGW cross-check PASS** (`clippy --target x86_64-pc-windows-gnu --all-targets -D warnings`). **MSVC / Windows CI NOT RUN**: it needs a push or PR, which the owner has not approved |
| Physical hardware (macOS + Windows) | **NOT RUN** (mandatory owner rule from Q8) |
| **Overall** | **NOT COMPLETE**. Code-complete and ready for owner review. Not production-ready until the Windows CI job and the physical tests below pass. |

## 1. Initial audit findings (this pass)

I audited the existing implementation again from scratch, then ran an independent QA reviewer (read-only, no access to my conclusions).

| # | Finding | Source | Severity | Outcome |
|---|---|---|---|---|
| A-1 | Admin **Activity** page breaks overlay listed breaks without "(screen lock)" | own audit | Low | **Fixed** |
| A-2 | Manager live team card ("On break since …") had no cause | own audit | Low | **Fixed** |
| A-3 | Migration `0038_break_cause` collides with `0038_leave_management` (both leave worktrees, uncommitted) | own audit + QA-7 | Process | **Resolved in pass 2:** P0 renumbered to `0039_break_cause` (§7) |
| QA-1 | A lock is a break only while activity monitoring is ACTIVE. Org monitoring off, no consent yet, or a collector error means no break, and the time counts as worked | QA | Medium | **Owner decision 2026-12-11: intended.** Kept as is; the locked time stays unobserved and is never productive (§6) |
| QA-2 | Display going off while a lock was being confirmed (lid close or power button with a suspend slower than 2 s, Modern Standby) could still confirm a break | QA | Medium | **Fixed**: `ScreensSlept` cancels a pending lock; confirmation also requires displays on |
| QA-3 | A wake's lock screen delivered ahead of `DidWake` in the same 250 ms batch bypassed the "lock at wake" rule | QA | Medium | **Fixed**: `DidWake` cancels a pending lock |
| QA-4 | The periodic `screen_locked` check ignored "another session in front / asleep / RDP disconnected", so a switched-out session reading "unlocked" could end the break while the user was away | QA | Low-Med | **Fixed**: the check returns `locked \|\| away` |
| QA-5 | Day timeline and monthly queries don't carry `cause` | QA | Low | **Pass 2:** the monthly report, summary report and per-shift timesheet export now carry a separate "Screen-lock break minutes" figure (§14). The day timeline API still omits `cause`; nothing displays it |
| QA-6 | Offline on a lock break past the auto clock-out deadline: the later unlock's BREAK_END is REJECTED and stays visible in the employee's queue | QA | Low | Left as is. Data stays correct; existing behaviour for any late event |

Verified correct with no change needed:
- Lock interrupts activity at the lock instant (not at the next sample).
- Nothing is attributed while locked.
- Screenshots are refused natively whenever the screen is locked or unobservable, and a capture is discarded if the screen locks mid-capture (`screenshot.rs`).
- Repeated OS lock/unlock notifications are ignored.
- A manual break is never ended by an unlock (the persisted marker is required).
- A missed unlock ends the break when the unlocked screen is next observed (no backdating).
- One open break per session: unique index `break_sessions_one_open` plus an overlap trigger.
- Lock events never touch `attendance_sessions` clock-in.
- Auto clock-out closes an open lock break at the deadline.
- Event IDs are de-duplicated server-side.
- Employees can only read their own breaks.

## 2. Files changed in this pass

| File | Change |
|---|---|
| `apps/desktop/src-tauri/src/collector.rs` | QA-2/QA-3: `ScreensSlept` and `DidWake` cancel a pending (unconfirmed) hand lock; `due_lock_break` also requires displays on. Two new test cases |
| `apps/desktop/src-tauri/src/lib.rs` | QA-4: `screen_locked` command returns `locked \|\| away` |
| `apps/dashboard/src/components/breaks-overlay.tsx` | A-1: "(screen lock)" in the overlay list and tooltip |
| `apps/dashboard/src/lib/live-team.ts` (+ `.test.ts`) | A-2: "On break since HH:MM (screen lock)"; new unit test |
| `apps/dashboard/scripts/verify-p0-breaks.mjs` | New browser check for the admin Activity overlay |
| `docs/audits/priority-p0/SCREEN-LOCK-BREAK-FINAL-REPORT.md` | This report |

All files changed on 2026-12-10 are still in place, unchanged, and listed in `P0-IMPLEMENTATION-REPORT.md`. They cover the desktop queue `cause` column, sync payload, shared schema, API ingest, `sessions.ts`, migration 0038, and the admin attendance, timesheet and my-attendance labels.

## 3. macOS implementation

**Detection** (`session_events.rs`):
- `com.apple.screenIsLocked` / `screenIsUnlocked` distributed notifications, with `DeliverImmediately` so they arrive while the app is in the background.
- NSWorkspace will-sleep, did-wake, screens-slept, screens-woke and session resign/active notifications.
- The `CGSSessionScreenIsLocked` flag as the level check and fallback.

**Hand lock rule** (`collector.rs::manual_lock`): a lock counts as a hand lock only when all of these hold:
- monitoring is ACTIVE;
- there was input within the last 30 s;
- the session is not asleep, the display is not asleep, and the lock is not within 10 s of a wake;
- it then stays locked for 2 s with no sleep, display-off, wake or session switch (this pass adds display-off and wake).

When a hand lock is confirmed, the app emits `screen-lock`. The webview (`lock-break.ts`) then queues BREAK_START at the lock time with `cause: SCREEN_LOCK` and persists a marker. On unlock, only a marked break is ended.

**Restart while locked:**
- Marker present: the break is kept, and it ends at the first observation of the unlocked screen.
- Marker absent: no break; the time is IDLE.

**Logout/login:** the app exits with the session. On the next sign-in the check ends a marked break at the time it is observed.

**Lid close:** there is no dedicated clamshell detection. A lid close is handled indirectly: the will-sleep or display-off notification within 2 s of the lock cancels it. I deliberately did not add an IOKit `AppleClamshellState` check, because it would misclassify hand locks by users working in clamshell mode with an external display, and it cannot be verified here. **Lid-close behaviour is NOT claimed as verified.**

App Nap and webview throttling: `backgroundThrottling: "disabled"`. Event timestamps come from the notification itself, so late JavaScript delivery does not shift the break times.

## 4. Windows implementation

**Detection:**
- `WM_WTSSESSION_CHANGE`: `WTS_SESSION_LOCK`/`UNLOCK`; console/remote connect and disconnect and logon/logoff map to session active/resigned.
- `WM_POWERBROADCAST`: suspend/resume and the display power setting.
- The level check is `OpenInputDesktop` ("Default" means unlocked).

The hand-lock rule and the webview flow are identical to macOS (shared code). UAC/secure desktop sends no lock event, so it never creates a break. A screen saver set to "show logon screen" fires after inactivity, so it stays IDLE.

## 5. Database and API

- Migration **`0039_break_cause`** (renumbered from 0038 in pass 2): `ALTER TABLE break_sessions ADD COLUMN cause TEXT CHECK (cause IS NULL OR cause = 'SCREEN_LOCK')`. It is additive and nullable, and NULL means manual.
- Sync API: optional `cause` (zod enum). It is stored on BREAK_START only and ignored on other event types; an unknown value returns 400.
- `withBreaks` returns `cause` on every session endpoint (admin and own-data scope unchanged).
- Compatibility:
  - an old desktop sends no cause, so its breaks are recorded as manual;
  - a new desktop talking to an old API has the key stripped;
  - deploy order: API first.

## 6. Owner decisions (recorded 2026-12-11)

1. **Monitoring disabled / notice not accepted: no lock detection.** Native lock detection runs only while monitoring is ACTIVE; consent and privacy controls are unchanged.
   - Locked time in that state is never productive. Productive time comes only from recorded ACTIVE intervals (`activity.service.ts`).
   - Clocked-in time without records is reported as `unobservedMs` / "No activity record minutes", which is the Unverified / Not Tracked classification. This is existing behaviour, pinned by `self-service.e2e` (unobserved = clocked in when nothing is recorded).
   - Regression test: collector.rs "not monitoring", now labelled with this decision.
   - Attendance worked minutes still include the locked time, because the employee is clocked in. That is attendance, not productivity.
2. **Display sleep stays IDLE.** A hot corner "Put Display to Sleep" is IDLE, not a screen-lock break.
   - Regression tests: collector.rs "display sleep lock" covers display off, then lock; the QA-2 case covers lock, then display off within 2 s. Both are labelled with this decision.
   - Physical check: M-4 in the checklist.
3. **Lid-close detection stays out of scope** until it can be tested safely on hardware.
4. **Migration collision:** resolved by renumbering P0 (§7).
5. **Reporting:** a separate screen-lock total, implemented without changing any existing figure (§14).

## 7. Migration dependencies and numbering plan (pass 2)

**Audit (2026-12-11):**

| Branch / worktree | Head | Migrations after 0036 | Committed? |
|---|---|---|---|
| `origin/main` | 1e3def5 | `0037_shift_notifications` | yes (on main; per earlier audit, not yet in prod) |
| P0 `feature/p0-startup-clockout-lockbreak` | 1e3def5 + uncommitted | `0037`, **`0039_break_cause`** (was 0038) | no |
| `insight-workfolio-leave` `feature/leave-management-v2` | 1e3def5 + uncommitted | `0037`, `0038_leave_management` | no |
| `insight-workfolio-leave-management` `feature/leave-management-system` | 1e3def5 + uncommitted | `0037`, `0038_leave_management` | no |

**Applied histories:**
- No SQLite database file in any of the three worktrees has either migration applied.
- Neither 0038 has been deployed, so the production history ends at or before `0037`. I did not access the VPS; this rests on the deploy records in memory and the docs.
- Every test database is in memory or a temp file.

**Dependencies:**
- `0039_break_cause` only touches `break_sessions` (`ADD COLUMN cause`).
- Neither leave `0038` references `break_sessions` or `attendance_sessions`, so the two are independent.
- The two leave branches' `0038_leave_management` bodies **differ** (249 vs 257 lines after the id). They are competing implementations. Only one should ever merge with that id, because the checksum check refuses a changed body under the same id.

**Plan, applied in P0 only:**
1. P0 takes `0039_break_cause`; Leave keeps `0038_leave_management`. No leave worktree was touched.
2. Either merge order works. The runner matches ids exactly and gap-fills: a lower id that appears after a higher one is applied once. This is covered by `migration-order.test.ts`, which now includes a P0/Leave case: 0039 applied first, then a 0038 probe gap-filled exactly once.
3. If P0 merges first, main is temporarily `0037, 0039`, which is valid.
4. When Leave merges, its own migration-list tests must list `0038_leave_management` before `0039_break_cause` (ordinary merge-conflict resolution in four test files).
5. Rollback: older API builds refuse unknown migrations, so rolling the API back after 0039 (or 0038) is applied needs a DB restore. Back up before deploy, as usual.

**References updated:**
- `migrations.ts`;
- the four migration-list tests (`auto-timelapse`, `desktop-updates`, `migration-status`, `shift-notifications`);
- `P0-IMPLEMENTATION-REPORT.md`;
- `P0-FEATURE-AUDIT.md`.

## 8. Tests and actual results (final run 2026-12-11, after pass 2, sequential)

| Command | Result |
|---|---|
| `pnpm --filter @workfolio/shared test` | **180/180** (new `screen-lock-reports.test.ts`: 4 tests) |
| `pnpm --filter @workfolio/database test` | **53/53** (new P0/Leave gap-fill test) |
| `pnpm --filter @workfolio/api test` (full) | **772/772** (P0 e2e now 8/8, incl. reports) |
| `apps/desktop`: `node --test` | 114/114 |
| `apps/desktop/src-tauri`: `cargo test` | 109 pass, 1 ignored (pre-existing). The QA-2/3 assertions fail when the fix is reverted and pass once it is restored |
| `cargo clippy --all-targets -D warnings` (macOS) | clean |
| `cargo clippy --target x86_64-pc-windows-gnu --all-targets -D warnings` | **clean**. Local MinGW cross-check only, not MSVC and not CI |
| `pnpm --filter @workfolio/dashboard test` (unit + `next build` + smoke) | 156/156; smoke PASS (53 routes) |
| `pnpm -r typecheck` / `pnpm -r lint` | clean / clean |
| `node apps/dashboard/scripts/verify-p0-breaks.mjs` (headless Chrome) | **12/12 PASS**, no console errors |
| Windows CI `windows-desktop` (MSVC, windows-latest) | **NOT RUN**: needs a push or PR (owner approval) |

In the intermediate pass 2 run, 7 API tests, the dashboard build, typecheck and lint failed. All of these were tests or fixtures that pin the exact export columns and totals keys: the autoFilter `A1:P` became `A1:Q`, the column count went from 16 to 17, the format string moved to `draft-2`, monthly gained a total column, and summary totals gained a key. One lint error was a literal BOM character in the new e2e test. All were updated, and the final run above is green.

QA scenario coverage, automated:

| QA scenario | Covered by |
|---|---|
| 1 normal lock/unlock | Rust `hand_lock_is_a_break…`, `lock-break.test.ts`, P0 e2e |
| 2 multiple cycles | `lock-break.test.ts`, P0 e2e |
| 3 long lock | Logic only: no time limit in the code |
| 4 lock while running | Rust + desktop tests |
| 5 restart while locked | `lock-break.test.ts` "restart while locked…" |
| 6 sleep/wake | Rust `suspend_resume_…` (incl. new display-off and wake-order cases) |
| 7 logout/login | Logic only (marker + check) |
| 8 lock near shift end | P0 e2e 4/5 |
| 9 lock during approved leave | P0 e2e 6; clocked out means nothing happens |
| 10 missing or delayed unlock | `lock-break.test.ts` |
| 11 duplicate OS events | Rust + desktop + e2e 3 |
| 12 data isolation | e2e 7 |
| 13 admin reporting | Browser 12/12 |
| 14 no capture while locked | Rust `screenshot.rs` tests + collector |

## 9. Browser and desktop evidence

- Browser screenshots: `~/Desktop/Projects/workfolio/screenshots/p0-lockbreak-2026-12-11/`
  - `p0-admin-attendance-live.png`: "On break since … (screen lock)"
  - `p0-admin-timesheet-lock-breaks.png`: two lock breaks marked, the manual one unmarked
  - `p0-admin-activity-lock-breaks.png`: **new**, Activity overlay marks the lock breaks
  - `p0-admin-timesheet-auto-clockout.png`
  - `p0-my-attendance-lock-breaks.png`
- Desktop: **no physical evidence**. The native app was not exercised on real lock/unlock in this pass.

## 10. Physical hardware tests still required (mandatory before merge)

> **Changed 2026-12-16 (owner):** no longer a merge condition. Mandatory after deployment, before the desktop app reaches employees.

The exact step-by-step checklist with evidence columns is in [`P0-POST-DEPLOYMENT-VALIDATION.md`](../../releases/P0-POST-DEPLOYMENT-VALIDATION.md): 18 macOS rows (M-1…M-18) and 17 Windows rows (W-1…W-17), each covering both S3 and Modern Standby devices where relevant.

**Status: NOT RUN.** No hardware verification is claimed. Lid close (M-10) is recorded for information only; detecting it is out of scope.

## 11. Known limitations

- **QA-1:** a lock is not a break while monitoring is not ACTIVE. This is intended (§6).
- **QA-6:** after an offline auto clock-out, the later unlock leaves a visible REJECTED BREAK_END in the employee's queue.
- No dedicated lid detection (§3).
- The day timeline API omits `cause`.
- The dashboard Monthly and Summary pages do not show the new column on screen; it appears in their JSON and file exports only.
- Admin corrections of a lock break keep `cause`.
- An older desktop reading a newer queue uploads lock breaks as manual.
- ~~Timesheet export file names still say `draft1`; only the in-file `Format` value moved to `timesheet-csv-draft-2`.~~ Changed 2026-12-16: file names say `draft2` too.
- Draft PR #5 (Q8) is superseded by this branch for code.

## 12. Independent QA verdict

The independent reviewer (read-only code trace) passed every core scenario and raised 7 items. Status after this pass:
- QA-2, QA-3 and QA-4 are fixed and tested.
- QA-5 is partly addressed.
- QA-1 is an owner decision.
- QA-6 is accepted as a limitation.
- QA-7 (migrations) is documented.

**Code-level approval: yes, subject to the owner decisions in §6. Hardware approval: pending §10.**

## 13. Pass 2 summary (owner decisions applied, 2026-12-11)

| Item | Outcome |
|---|---|
| 1 Monitoring off / no consent | Kept as is (no detection); unobserved time is never productive; tests labelled |
| 2 Display sleep = IDLE | Kept; regression tests labelled |
| 3 Migration collision | Audited all three branches; P0 renumbered to `0039_break_cause`; gap-fill coordination test added; references updated |
| 4 Screen-lock reporting | Implemented (§14); existing break, worked and overtime figures unchanged, verified by tests |
| 5 Physical testing | Checklist prepared; NOT RUN. Windows: local MinGW cross-check passes; MSVC CI needs owner approval to push |

Files changed in pass 2:
- `packages/database/src/migrations.ts`
- the four migration-list tests
- `migration-order.test.ts`
- `packages/shared/src/{timesheet,export,attendance-reports,summary-report}.ts`
- `screen-lock-reports.test.ts` (new)
- the `export`, `attendance-reports` and `summary-report` tests
- `apps/api/src/attendance/{monthly,summary-report}.service.ts`
- API tests: `p0-lock-break-clockout`, `self-service`, `admin-attendance-org`, `attendance-monthly`, `summary-report`
- `apps/dashboard/src/lib/reports.test.ts`
- `collector.rs` (test comments only)
- the P0 docs, and the physical test checklist (new; now `docs/releases/P0-POST-DEPLOYMENT-VALIDATION.md`)

## 14. Screen-lock break reporting (pass 2)

**Effort and impact.** About 30 lines of production code. Three outputs gain one figure each, and nothing existing is recalculated:

| Output | Added |
|---|---|
| Per-shift timesheet export, CSV + XLSX (`/attendance/export`, `/attendance/timesheets/export`) | Column **"Screen-lock break minutes"** appended **last**, so existing column positions never move; plus a Summary-sheet sum. Format string bumped to `timesheet-csv-draft-2` |
| Monthly attendance report (`/attendance/monthly`, CSV + XLSX export) | `totals.screenLockBreakMinutes`; export total column **"Screen-lock break minutes"** appended last |
| Summary report (`/attendance/summary-report`, JSON + XLSX) | `screenLockBreakMinutes` per employee and in the totals; column "Screen-lock break minutes (part of break minutes)" |

**How it is computed.** `screenLockOnly()` keeps only a session's `SCREEN_LOCK` breaks, then the same `attendanceTotals` / `buildTimesheet` run over it. That gives:
- the same shifts, days and completeness rules;
- open shifts are blank;
- floored like every other figure;
- always ≤ the break total.

It is a **part of** "Break minutes", never added to it, and it is never deducted again.

**Payroll safety (tests):**
- `buildTimesheet` output is deep-equal with or without causes.
- Every pre-existing export column is identical cell for cell.
- Monthly per-day figures and totals are unchanged apart from the new key.
- API e2e: worked 210 min and breaks 30 min (20 of them screen-lock) agree across the monthly report, its CSV and the summary report.

**Consumer impact:** anything reading the CSV by position sees one extra trailing column; anything checking the header list or the `Format` value needs updating. The draft format note in `export.ts` already says the format is not approved for payroll.
