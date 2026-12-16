# P0 implementation report — startup, automatic clock-out, screen lock = break

- **Date:** 2026-12-10
- **Worktree / branch:** `insight-workfolio-p0` / `feature/p0-startup-clockout-lockbreak`, from `origin/main` @ `1e3def5`
- **State:** all changes **uncommitted**. No commit, push, PR, merge, deploy or production migration was made. No other worktree was touched. One temporary baseline worktree was created to compare test results and then removed.
- **Data:** synthetic accounts only, on in-memory or temp-file SQLite databases that were deleted after use. No production or employee data was accessed.
- **Update 2026-12-16 (PR #14):** this report describes 2026-12-10. Since then the work was committed (`ae5e1b7`), reviewed and corrected; see [`PR-14-REVIEW-FIXES.md`](PR-14-REVIEW-FIXES.md). The auto-start section and limitation 2 below are **superseded**.
- **Pre-implementation audit:** [`P0-FEATURE-AUDIT.md`](P0-FEATURE-AUDIT.md)

## Final verdicts

| Feature | Verdict | Why |
|---|---|---|
| 1. Desktop auto-start | **PARTIALLY COMPLETE** | Code done and unit-tested. Real OS registration, reboot/login, upgrade and uninstall were **not tested on macOS or Windows hardware**, and the Windows build was not compiled locally (see Limitations). |
| 2. Automatic clock-out at shift end + 1 h | **COMPLETE** | Already in production (`3be9c63`); verified again here. Approved-leave behaviour is now defined and tested. All required server scenarios pass. |
| 3. Screen lock = break | **PARTIALLY COMPLETE** | macOS gate removed and break cause recorded end to end; server, desktop logic and admin UI are verified. **Physical lock/unlock, sleep/wake and logout on real macOS and Windows machines are untested**, and they are mandatory before merge (owner rule from Q8). |
| **Overall** | **NOT COMPLETE** | Critical physical OS scenarios are still untested. |

## What changed

### 1. Auto-start — default ON once, respects opt-outs

> **Superseded 2026-12-16.** A missing `prefs.json` does not mean a new installation, so the rule below would have turned launch at login on for existing employees. Current behaviour: `docs/desktop/LAUNCH-AT-LOGIN.md`.

- `apps/desktop/src-tauri/src/lib.rs` (setup): on the first run, release builds turn launch at login on once. A first run means two things: there is no `prefs.json` yet, **and** the OS shows the item was never registered. The prefs file is then written so it never happens again.
  - The OS check matters because a switch-off in System Settings or Task Manager does not write the prefs file. Without it, an upgrade would re-enable a launch at login the employee had turned off. The independent review found this; it is fixed.
  - Failures are logged and never block startup.
- `apps/desktop/src-tauri/src/prefs.rs`: `first_run()`, plus `login_item::never_set()` on each OS:
  - macOS: `SMAppServiceStatus::NotRegistered`.
  - Windows: no Run value and no `StartupApproved` entry.
  - Linux: false.
- Unchanged and verified by reading the code:
  - Native mechanisms: SMAppService on macOS, the HKCU Run key on Windows.
  - In-app toggle (Settings › "Launch at login").
  - No duplicate registrations.
  - Single instance: Windows plugin; macOS `flock` on `instance.lock`.
  - **Auto-start never clocks in**: the only CLOCK_IN path is the button.
- Not added (by design): starting hidden in the tray when launched at login. Employees need the window to clock in anyway; add an `--autostart` flag if the owner wants it hidden.

### 2. Automatic clock-out — verified, leave behaviour defined
- No code change was needed: shift end + `grace_minutes` (default **60**) in the shift's IANA timezone, idempotent, safe under concurrency, append-only audit, catch-up on restart. See the audit for evidence.
- **Defined behaviour:**
  - **Approved leave does not exempt an open attendance session.** If the employee is still clocked in, they are clocked out at shift end + 1 h like any other day. Leave days create no attendance or absence records on their own.
  - **Modified shift:** the plan is recalculated and is never placed in the past.
  - **Missing shift, or auto clock-out turned off:** the session is never auto-closed (existing documented rule).
- Admin visibility: the admin timesheet now tags such sessions **"automatic clock-out"** (`apps/dashboard/src/app/(admin)/timesheets/[id]/page.tsx`). Before this change they were only visible in the Shifts tab history.

### 3. Screen lock = break
- **Both OSes:** applied commit `2f5db57` (draft PR #5, Q8) onto current main with `git cherry-pick -n`, with no conflicts.
  - It removes `LOCK_BREAKS = cfg!(windows)` in `collector.rs` and the `app.platform` gates in `main.ts`, so a confirmed hand lock is a BREAK on macOS too.
  - It includes the Q8 docs and test updates (`lock-break.test.ts`, `verify-native.mjs`, `docs/windows.md`, …).
- **Break cause (new, so admins can tell the kinds apart):**
  - Desktop queue: `apps/desktop/src-tauri/src/queue.rs`.
    - New `cause` column (`CHECK cause IN ('SCREEN_LOCK')`), added with `ALTER` to existing queues.
    - `add` rejects any other value instead of letting `INSERT OR IGNORE` drop the event silently (review finding).
  - `apps/desktop/src/main.ts`, `sync.ts`: a lock-originated `BREAK_START` is queued with `cause: "SCREEN_LOCK"` and sent in the sync payload. Button breaks carry no cause.
  - `packages/shared/src/attendance.ts`: `BREAK_CAUSES`; optional `cause` on `syncEventSchema`.
  - `packages/shared/src/api.ts`: optional `AttendanceBreak.cause`.
  - `apps/api/src/attendance/attendance.service.ts`: stores the cause on `BREAK_START` only and ignores it on other event types. `sessions.ts` returns it.
  - **DB migration `0039_break_cause` (renumbered from 0038 on 2026-12-11):** `ALTER TABLE break_sessions ADD COLUMN cause TEXT CHECK (cause IS NULL OR cause = 'SCREEN_LOCK')`. It is additive and nullable; existing rows stay NULL, meaning manual. The four migration-list tests were updated.
- **Dashboard:**
  - Admin `/attendance` shows "On break since HH:MM **(screen lock)**".
  - Admin timesheet lists breaks with "(screen lock)".
  - Employee `/my/attendance` labels their own screen-lock breaks.
- Rules kept (from Q8 and main):
  - Lock never clocks out and never ends the attendance session.
  - Inactivity, screen saver and display sleep give IDLE; lid close, sleep and wake never give BREAK.
  - A manual break is never ended by an unlock.
  - A missed unlock ends the break when it is observed, never backdated.
  - No screenshots while locked or on break, and the server discards any captured after `BREAK_START`.
  - A lock break open at the shift deadline is closed by the automatic clock-out at the deadline. The lock does not move the deadline.

## Tests and actual results

| Command (from worktree root) | Result |
|---|---|
| Baseline, unmodified main: `apps/api` shifts, shifts-restart, activity, attendance e2e | 68/68 pass |
| `node --test test/p0-lock-break-clockout.e2e.test.ts` (apps/api, **new**) | **7/7 pass** |
| `pnpm --filter @workfolio/database test` | 52/52 pass |
| `pnpm --filter @workfolio/api test` (full) | **771/771 pass** |
| `pnpm --filter @workfolio/shared test` | 176/176 pass |
| `apps/desktop`: `node --test` / `cargo test` | 114/114 pass / 109 pass (1 ignored, existing) |
| `apps/dashboard` test (unit + `next build` + smoke) | 155/155 pass; smoke PASS (53 routes) |
| `apps/browser-extension` test | 7/7 pass |
| `pnpm -r lint` (eslint + `cargo clippy -D warnings`) | clean |
| `pnpm -r typecheck` | clean |
| `node apps/dashboard/scripts/verify-p0-breaks.mjs` (**new**, headless Chrome) | **10/10 pass**, no console errors |
| `cargo check --target x86_64-pc-windows-msvc` | **could not run**: `ring` needs Windows SDK headers (`assert.h`), which this Mac lacks. Toolchain limit, not a code error |

Note on the first parallel run: 17 tests failed while cargo builds ran at the same time. These were timing tests (`inserts took 10172 ms`, the performance test) plus timelapse and screenshot suites. Each failing file passed when re-run alone, the timelapse file passed 14/14 on unmodified main, and the full sequential run above is all green.

**New P0 server tests** (`apps/api/test/p0-lock-break-clockout.e2e.test.ts`):
1. Lock/unlock, multiple cycles: cause recorded, session stays OPEN, unlock gives CLOCKED_IN, break time excluded.
2. A button break has no cause; a cause on CLOCK_IN is ignored; an unknown cause returns 400.
3. Duplicate prevention: a replayed lock event gives DUPLICATE, a second BREAK_START gives REJECTED, and there is one break row.
4. Locked before shift end and never unlocked: clock-out at **exactly end + 60 min**, the lock break closed at the deadline, no fabricated unlock.
5. Locked 30 min after shift end: **not** clocked out (never before end + 1 h).
6. Approved full-day leave plus an open session: auto clocked out at end + 1 h.
7. Isolation: an employee cannot read another employee's breaks (404).

Scenarios already covered by existing tests: normal shift, already clocked out, overnight, DST, changed shift, missing shift, concurrent workers, manual-vs-auto race, API restart, offline queue after deadline (`shifts*.e2e`). Desktop lock logic: restart while locked, missed or reordered unlock, offline, manual break untouched (`lock-break.test.ts`). Rust: Win+L and macOS hand lock become a break; sleep, lid close, screen saver and display sleep are not breaks (`collector.rs`). New: break-cause queue round trip and migration of old queues (`queue.rs`).

**Browser evidence:** `~/Desktop/Projects/workfolio/screenshots/p0-2026-12-10/`
- `p0-admin-attendance-live.png`: "On break since … (screen lock)".
- `p0-admin-timesheet-lock-breaks.png`: `05:16–05:36 (screen lock), 06:16–06:26, 07:06–open (screen lock)`.
- `p0-admin-timesheet-auto-clockout.png`: "automatic clock-out" tag.
- `p0-my-attendance-lock-breaks.png`: the employee's own view.

## Not tested in this environment (critical)

| Scenario | Status | How to close |
|---|---|---|
| macOS: real Ctrl+Cmd+Q / Apple-menu lock gives "On break", unlock gives "Clocked in" | NOT VERIFIED | `pnpm --filter @workfolio/desktop verify:native` on a signed build (its lock step expects "On break"); M-2 webview check |
| Windows: Win+L lock/unlock, switch user | NOT VERIFIED | QA NSIS build on Windows 10/11 |
| Sleep/wake, lid close, hibernate, logout/login while locked | NOT VERIFIED physically | Q8 M-1: lid close with a display-sleep delay > 2 s could become a BREAK; test on a MacBook |
| Long lock (hours), app killed while locked then restarted | Logic unit-tested; physical NOT VERIFIED | |
| Auto-start: first install, enable/disable, reboot/login, upgrade, uninstall | NOT VERIFIED | macOS: signed `.app` in /Applications, check System Settings › Login Items, reboot. Windows: NSIS install, Task Manager › Startup apps, reboot, upgrade, uninstall (confirm the Run value is removed) |
| Duplicate launch at login + manual launch | Code-reviewed only | |
| Windows compile of the changed Rust | NOT VERIFIED locally | Windows CI job on the PR |

## Remaining limitations / owner decisions
1. **Migration number collision: RESOLVED 2026-12-11.** P0 now uses `0039_break_cause`; the leave branches keep `0038_leave_management`. See SCREEN-LOCK-BREAK-FINAL-REPORT §7. Old API builds refuse unknown migrations, so an API rollback after 0039 needs a DB restore.
2. **Auto-start default on upgrade: FIXED 2026-12-16** (existing installations are never changed). Original text: existing employees who never changed an in-app setting and never registered the login item get launch at login turned on at their first launch after upgrading. On macOS 13+ the OS shows a "Login item added" notification. Under some management policies macOS may ask for approval and open System Settings once.
3. **Leave semantics** (defined above): if the owner wants leave days exempt from auto clock-out, that is a product change in the worker.
4. Known items left as-is:
   - Admin corrections keep `clockOutReason`/`cause` labels on a re-timed session or break.
   - An older desktop app reading a newer queue uploads lock breaks as manual. The data stays valid.
   - The per-process `EmployeeLocks` (DB constraints still guarantee one clock-out).
   - Auto-start opens the window instead of the tray.
5. Draft PR #5 (`feature/q8-screen-lock-break`) is superseded by this branch for code. Close it or rebase it when this lands.

## Production rollout requirements
1. Owner approval to commit, push and open the PR. CI must be green, **including the Windows build and the NSIS/DMG QA artifacts**.
2. Complete the physical macOS and Windows test table above, with evidence.
3. Migration collision resolved (P0 = 0039; see SCREEN-LOCK-BREAK-FINAL-REPORT §7).
4. API deploy (migration 0039 is additive): back up the DB first, as in the usual `deploy.sh` flow.
5. Release a desktop build: needs the updater/signing prerequisites (see the Q8 release audit). Until then employees keep the current behaviour.
6. Deploy order: API first. Old desktops keep working (no cause means manual), and new desktops against an old API also work, because the unknown key is stripped.
