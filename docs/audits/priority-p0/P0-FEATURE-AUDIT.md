# P0 feature audit — startup, automatic clock-out, screen lock = break

- **Date:** 2026-12-10
- **Baseline audited:** `origin/main` @ `1e3def5` (worktree `insight-workfolio-p0`, branch `feature/p0-startup-clockout-lockbreak`, uncommitted)
- **Method:** three independent read-only audits run in parallel (SA1/SA5 startup + platform, SA2/SA4 auto clock-out + backend, SA3/SA6 lock-break + reporting), consolidated below. Baseline tests on unmodified main: shifts/shifts-restart/activity/attendance e2e **68/68 pass**.
- **Correction to the brief:** the database is **SQLite/libSQL**, not Postgres (STRICT tables, `RAISE(ABORT)` triggers). Advisory locks and `SELECT … FOR UPDATE` do not apply. Concurrency safety comes from conditional writes in one batch plus UNIQUE constraints.

Status key: EXISTS / PARTIAL / MISSING / GATED (works on one platform only).

## 1. Desktop auto-start (SA1, SA5)

| # | Requirement | Status on main | Evidence |
|---|---|---|---|
| 1 | Launch at OS login | EXISTS (opt-in only) | macOS `SMAppService.mainAppService()` (`apps/desktop/src-tauri/src/prefs.rs` login_item, macOS 13+); Windows `HKCU\…\CurrentVersion\Run` value "Insight Workfolio" (`prefs.rs`); no plugin |
| 2 | macOS + Windows | EXISTS | per-OS `login_item` modules; Linux is a stub |
| 3 | Native mechanism, user permissions | EXISTS | SMAppService (approval in System Settings › Login Items when required; opens it); per-user Run key, no admin rights; honours Task Manager › Startup apps switch (`StartupApproved\Run`) |
| 4 | Default on | **MISSING** | nothing registers it on install/launch; `docs/setup.md` says "off by default" |
| 5 | Enable/disable setting | EXISTS | checkbox `#pref-launchAtLogin` (`apps/desktop/index.html`), `prefs-ui.ts` → `prefs_get`/`prefs_set` (`lib.rs`); state read live from the OS, not cached |
| 6 | No duplicate registrations | EXISTS | macOS early-returns when Enabled; Windows overwrites one named value |
| 7 | Upgrade / uninstall | PARTIAL | NSIS `installMode: currentUser` keeps the exe path stable, so the Run value survives upgrades. Uninstall relies on Tauri's default NSIS uninstaller (no custom hook, no test). An MSI (per-machine) uninstall does not remove a per-user Run value. macOS registration is tied to the bundle |
| 8 | No duplicate processes | EXISTS | Windows `tauri-plugin-single-instance` (focuses the existing window); macOS `flock` on `instance.lock` with a 5 s retry for update restarts (second copy exits silently; Finder re-open → `RunEvent::Reopen` shows the window) |
| 9 | Reboot/login verified | NOT VERIFIED | no physical test evidence in repo |
| 10 | Auto-start does not clock in | EXISTS | the only CLOCK_IN path is the button (`main.ts` `recordAttendance`); startup only reads `GET /attendance/current`; UI text: "It does not clock you in" |

Other gap (not P0-blocking): an auto-start opens the window instead of starting hidden in the tray. There is no `--autostart` flag.

## 2. Automatic clock-out at shift end + 1 h (SA2, SA4)

Implemented by PR #1 (`3be9c63`, in production since 2026-11-23). Core: `apps/api/src/shifts/auto-clock-out.service.ts`, `packages/shared/src/shifts.ts`, migration `0036_employee_shifts`.

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Reads the assigned shift | EXISTS | `employee_shifts` (one per employee: start/end, IANA tz, `grace_minutes`, `auto_clock_out`, `workdays`); joined in the sweep |
| 2 | Exactly shift end + 1 h | EXISTS | `DEFAULT_SHIFT_GRACE_MINUTES = 60` (`packages/shared/src/schemas.ts`); per-employee override 0–480 min by admins |
| 3 | Employee timezone | EXISTS | shift tz, defaulting to the employee's; `wallToUtc` via `Intl` |
| 4 | Already clocked out → no-op | EXISTS | `status = 'OPEN'` guards |
| 5 | Clocks out at the deadline | EXISTS | recorded time = deadline (not worker run time); later only if a shift edit or break boundary came after it |
| 6 | Idempotent / concurrent-safe | EXISTS | `INSERT … WHERE EXISTS(open)` + `UPDATE … WHERE status='OPEN' AND EXISTS(auto row)` in one batch; `auto_clock_outs.attendance_session_id UNIQUE`; tests for concurrent workers and the manual-vs-auto race |
| 7 | Overnight + DST | EXISTS + tested | end < start rolls to the next day; skipped time resolves forward, repeated time takes the first occurrence |
| 8 | Changed / missing shift | EXISTS (by design) | edits re-plan, never into the past; no shift (or auto off) = session never auto-closed |
| 9 | Recorded as automatic | EXISTS | append-only `auto_clock_outs` (reason `AUTOMATIC_SHIFT_END`, scheduled end, deadline, processed_at, break_ended); audit `AUTO_CLOCK_OUT`; `clockOutReason` on sessions |
| 10 | No silent overwrite | EXISTS | only OPEN sessions are touched |
| 11 | Never before end + 1 h | EXISTS + tested | session matched to the first shift occurrence ending after clock-in |
| 12 | Approved leave / modified shift | **PARTIAL** | leave is ignored by the worker (behaviour undefined and untested); modified shift handled |
| 13 | Survives API / desktop restart | EXISTS | 30 s sweep + immediate catch-up on boot (`shifts-restart.e2e`); events past the deadline are judged after an on-demand `processDue` |
| — | Lock interaction | EXISTS | an open break is closed at the deadline in the same transaction |

Known limitations (not changed here): a later admin correction of `clock_out_at` keeps `clockOutReason = AUTOMATIC_SHIFT_END`; `EmployeeLocks` is per process (DB constraints still give exactly one clock-out across instances); the sweep re-plans all open sessions each tick (fine at current scale).

## 3. Screen lock = break (SA3, SA5, SA6)

| # | Requirement | Status on main | Evidence |
|---|---|---|---|
| 1 | Detect lock | EXISTS, event-driven + fallback poll | macOS `NSDistributedNotificationCenter` `com.apple.screenIsLocked/Unlocked` + NSWorkspace sleep/wake/session (`session_events.rs`), poll `CGSessionCopyCurrentDictionary`; Windows `WTSRegisterSessionNotification` / `WM_WTSSESSION_CHANGE` (`win/session.rs`), poll `OpenInputDesktop` |
| 2 | Lock = break on both OSes | **GATED (Windows only)** | `collector.rs` `const LOCK_BREAKS: bool = cfg!(windows)`; `main.ts` `if (app.platform !== "windows" …) return`. On macOS a hand lock was recorded as **IDLE**, against the owner's rule |
| 3–4 | BREAK_START on lock / BREAK_END on unlock | EXISTS (Windows) | 2 s confirmation, then `lockBreakStep` (`lock-break.ts`) → queued `BREAK_START`/`BREAK_END` → `/attendance/sync` |
| 5 | Resume after unlock | EXISTS | BREAK_END → CLOCKED_IN |
| 6 | Not active, not idle | EXISTS (Win) / **IDLE on macOS** | tracker interrupted on a hand lock; server rejects activity inside a break |
| 7 | No duplicate breaks | EXISTS | serialized `lockChain`; idempotency key UNIQUE; `break_sessions_one_open` partial unique index; overlap trigger; 409 on race |
| 8–9 | Crash / restart / sleep / logout recovery | EXISTS | kv marker `lock_break:<user>` written before BREAK_START; periodic `screen_locked` check; sleep/lid/display-sleep/session-resign/inactivity locks excluded by `manual_lock` |
| 10 | No fabricated unlock time | EXISTS | a missed unlock ends the break at the time it is observed (`max(now, lockedAt+1)`), never backdated |
| 11 | Delayed/missing OS events | EXISTS | poll fallback; reordered unlock clamped |
| 12 | Lock ≠ clock-out / no absence | EXISTS | only BREAK_* events are emitted |
| 13 | Event source visible to admins | **MISSING** | `break_sessions` has no source/cause; admins cannot tell a lock break from a manual one. Auto clock-out is visible only in the Shifts tab, not on the timesheet |
| 14 | Privacy: no capture while locked | EXISTS | `screenshot.rs` capture requires `!screen_locked()`; ON_BREAK → `PAUSED_BREAK`; server discards screenshots captured after BREAK_START |
| — | Manual break never ended by unlock | EXISTS | only a break carrying the lock marker is ended |

**Existing unmerged fix:** `feature/q8-screen-lock-break` (`2f5db57`, draft PR #5) removes both gates and has no code defects per its 2026-12-03 audit. It forks from older main (`3be9c63`), so it must be cherry-picked onto current main, not merged. `feature/windows-screen-lock-break` (`c02f4e2`) is already on main as `06bb9ed`.

## Requirement → change plan

| Gap | Change | Owner area |
|---|---|---|
| Autostart off by default | Turn on once on first run (no prefs file), release builds only; a later opt-out is never overridden. **Corrected 2026-12-16:** "no prefs file" also matched existing installations; now new installations only (`docs/desktop/LAUNCH-AT-LOGIN.md`) | desktop Rust (`lib.rs`, `prefs.rs`, `autostart.rs`) |
| macOS lock = IDLE | Cherry-pick `2f5db57` (no commit) | desktop Rust + TS |
| No break cause | `cause` on queued events → sync payload → `break_sessions.cause` (migration `0039_break_cause` (renumbered from 0038 on 2026-12-11)) → API → dashboard labels | desktop queue, shared, API, DB, dashboard |
| Auto clock-out invisible on timesheet | "automatic clock-out" tag on admin timesheet | dashboard |
| Leave behaviour undefined | Define: approved leave does **not** exempt an open session from the shift-end + 1 h clock-out; test it | API test |
