# Employee Dashboard Active Time: Production Readiness (B-1, O-1)

- **Date:** 2026-12-01
- **Feature:** Active Time card on `/my` (PR #4, production release `f5fdfcdaf5567ca199c55fdc34dbe277c9d4828f`)
- **Branch / worktree:** `fix/active-time-live-counter` in `workfolio/insight-workfolio-active-time-fix` (no upstream set)
- **Base commit:** `7a3d8ce898c7172223dfdd4f2a5154f278a458d6` (`origin/main`, PR #9 merge; includes PR #4 `f5fdfcd`)
- **State:** written before commit. Committed and pushed for PR review on owner authorization (2026-12-01); see `docs/audits/EMPLOYEE-ACTIVE-TIME-FINAL-PR-REVIEW.md` for the commit, PR and CI. Not merged or deployed. No production data, settings, migrations or services were touched.
- **Previous audit:** `docs/audits/EMPLOYEE-ACTIVE-TIME-END-TO-END-AUDIT.md`. It is untracked in the main checkout and was **not modified**. This report is a new file in the fix worktree.

## 1. Verdict

**READY FOR OWNER REVIEW**

- Both issues are fixed, and every local gate passes (§6).
- It is not marked production-ready, for three reasons:
  - The owner must review and answer the decision in §9 (overnight-shift rule).
  - Commit and PR need separate approval.
  - Production behaviour can only be confirmed after deployment, with a real desktop (§10).

## 2. Root causes

### B-1: the live counter stalls at +3 min, then jumps (Medium)

**How the pieces work:**

- **Desktop** (`apps/desktop/src-tauri/src/activity.rs`): an ACTIVE interval is closed and uploaded only on these events:
  - an app switch
  - an idle transition
  - after `max_interval_ms = 15 min` in one app

  Separately, the desktop sends `current: { state, since }` to `POST /activity/sync` **every 60 s** (`KEEPALIVE_MS`, `apps/desktop/src/live-state.ts`). The server stores it on the device row (`devices.activity_state_at`).
- **Shared** `liveActiveMs` (PR #4): shows the stored total plus `now − max(liveSince, observedUntil)`. That extra is capped at `LIVE_STATUS_STALE_MS = 3 min`.

**The defect:**

- The cap measured the age of the **last uploaded interval**. It did not measure how fresh the device's report was.
- During 3–15 min in one app, the extra hit 3 min and froze. It then jumped when the 15-minute interval arrived.
- The data needed to bound the extra correctly (the keepalive time) was already in the database. It was just not returned to the dashboard.

### O-1: yesterday's total before today's clock-in (Low)

`ActivityService.status` built `activeTime` from the employee's **latest** session, whatever its date. Before today's first clock-in, that session is yesterday's, so the card showed yesterday's final total with "Stopped at clock-out".

## 3. Architecture and decisions

### B-1: use the one-minute heartbeat that already exists

**Option investigated: a new one-minute heartbeat (the brief's preferred approach).**

- The desktop **already sends one**: the `current` keepalive, every 60 s, and immediately on any state change. It costs one `UPDATE devices` per minute and creates no activity row.
- Adding a second heartbeat (for example, splitting or re-uploading the open interval every minute) was rejected. It would cost:
  - 15× more `activity_intervals` rows per hour (one row per minute instead of one per 15 min), or
  - new upsert/overwrite semantics on an append-only table (the database refuses updates: `SQLITE_CONSTRAINT: append_only`, observed in §7), and
  - a desktop release.

**Chosen design: bound the extrapolation by what the device has vouched for.**

Data flow:

```
desktop ──(every 60 s, unchanged)── POST /activity/sync {current: ACTIVE, since}
                                         │  UPDATE devices SET activity_state_at = received (server clock)
dashboard ──(every 30 s, unchanged)── GET /activity/me
                                         │  activeTime = { activeMs, observedUntil, serverTime,
                                         │                 deviceReportedAt = devices.activity_state_at }  ← new field
card (every 1 s, unchanged) ── liveActiveMs:
   base  = max(liveSince, observedUntil)
   extra = serverTime − base + elapsed
   cap   = (deviceReportedAt − base) + 3 min      (old API without the field: cap = 3 min, as PR #4)
   shown = activeMs + clamp(extra, 0, cap)
```

**What the design guarantees:**

- **No stall.** The report is never more than about 60 s old, so the cap is always ahead of real time.
- **Never invents time.** The count stops at most 3 min after the device's last report: the same allowance PR #4 used for live status. The next poll then returns `UNKNOWN`, and the card drops to the stored total.
- **Stored totals stay the source of truth.**
  - `activeMs` is unchanged.
  - The keepalive is never counted as activity.
  - Every poll replaces the snapshot.
- **Unchanged:**
  - desktop code
  - upload semantics
  - request rate
  - write rate
  - database schema (no migration)
- **Mixed deploys are safe both ways:**
  - An old dashboard ignores the new field.
  - A new dashboard talking to an old API falls back to the PR #4 cap (tested).
- The report is returned only when liveStatus already uses it (monitoring on and the current notice acknowledged). It is the caller's own device only.

### O-1: today's session only

- New shared helper `isTodaysSession(session, today, timeZone)`. A session counts as today's when any of these holds:
  - it is **open**: a shift running past midnight stays current, and so does a forgotten clock-out, which the missing-clock-out banner already flags
  - it was **clocked in** on the employee's local today
  - it was **clocked out** on the employee's local today
- The API returns `activeTime: null` otherwise. The card's existing null state renders "No shift yet".
- It is computed in the API, so every client agrees.
- **History is untouched.** These are unchanged (tested):
  - `currentSession` totals
  - the timesheet
  - `/activity/timeline`
- Day boundaries use the employee's time zone (`localDate`), never UTC.
- **Owner decision OD-1 (§9):** an overnight shift that *ended* today (for example 22:00–06:00) is shown after 06:00 until the next clock-in. **Owner chose Option A (this behaviour), 2026-12-01.**

## 4. Files changed (uncommitted, `git diff --stat` plus 1 new file)

| File | Change |
|---|---|
| `packages/shared/src/activity.ts` | `ActiveTimeSnapshot.deviceReportedAt?`; `liveActiveMs` cap bounded by the report; new `isTodaysSession` (+27/−3) |
| `apps/api/src/activity/activity.service.ts` | Pass the device report time into the snapshot; `activeTime` only for today's session (+8/−4) |
| `packages/shared/src/active-time-live.test.ts` | **New**, 12 tests: end-to-end simulation (desktop keepalive and uploads, server snapshot, 30 s poll, 1 s tick) plus O-1 date rules |
| `apps/api/test/activity.e2e.test.ts` | The time-of-day-dependent midnight test is replaced by deterministic ones; adds O-1, B-1, write-frequency and isolation tests (+108/−4) |
| `apps/dashboard/test/active-time.test.tsx` | 2 tests: counting past +3 min with the keepalive; old-API fallback |
| `apps/dashboard/scripts/verify-my-panel.mjs` | 5 browser checks (third employee "Cara"); screenshots at 1280, 820 and 390 px |
| `docs/employee-panel.md` | Active Time card semantics (today rule, keepalive bound) |
| `docs/audits/EMPLOYEE-ACTIVE-TIME-PRODUCTION-READINESS.md` | This report |

Not changed:

- desktop (TypeScript and Rust)
- database and migrations
- settings
- the P2-11.08 deploy controller and R4.2
- other features

## 5. Before and after

| Situation | PR #4 (`f5fdfcd`) | This branch |
|---|---|---|
| 12 min in one app since the last upload, device reporting | Card shows stored + **3m 00s**, frozen for about 9 min, then jumps | Card shows stored + 12m, ticking every second (browser: **25m 00s → 25m 02s**, server 13m) |
| 25 min of continuous work, 15-min split upload | Freezes from 3 to 15 min, jumps at 15 | Never freezes (longest stall 0 s); error ≤ 1 s against the truth at every second |
| Device stops reporting (offline, sleep, quit) | +3 min max, then UNKNOWN | Stops at last report + 3 min, then UNKNOWN at the stored total; catches up exactly on reconnect |
| Idle detected (retroactive to the last input) | Drops back by ≤ 3 min | Drops back by ≤ idle threshold (5 min) + one poll. See L-1 |
| Before today's first clock-in | Yesterday's total, "Stopped at clock-out" | "**No shift yet**" (`activeTime: null`) |
| First clock-in today | Today's session | Today's session, from 0; yesterday excluded (browser: 13m, not 3h 13m) |
| Open shift across midnight | Shown | Shown (unchanged) |

## 6. Tests: actual execution evidence (2026-12-01, macOS, Node v26.7.0, load average about 5–8)

Logs are in the session scratchpad `atfix/` (`typecheck.log`, `lint.log`, `test-*.log`, `build-*.log`, `rc.txt`). Browser logs and screenshots are in `~/Desktop/Projects/workfolio/screenshots/employee-active-time-fix-2026-12-01/`.

| Gate | Command | Result | Baseline at `7a3d8ce` (derived) |
|---|---|---|---|
| Typecheck | `pnpm typecheck` | rc 0 (shared, database, api, dashboard, desktop) | — |
| Lint plus clippy | `pnpm lint` (includes `cargo clippy -D warnings`) | rc 0. The first run failed on 2 `prefer-const` errors in the new test. Fixed and re-run: rc 0. Dashboard re-linted after the harness edits: rc 0 | — |
| Shared | `packages/shared: pnpm test` | **160/160** (161/161 after the OD-1 test added at PR time) | 148 (+12) |
| Database | `packages/database: pnpm test` | **52/52** | 52 |
| API | `apps/api: pnpm test` | **755/755**, 0 fail, 0 cancelled, 0 skipped | 751 (+4 net: 1 replaced by 3, plus 2 new) |
| Dashboard unit | `pnpm test:unit` | **122/122** | 120 (+2) |
| API build | `nest build` | rc 0 | — |
| Dashboard build | `NEXT_PUBLIC_API_URL=http://localhost:4000 next build` | rc 0, 62/62 pages | — |
| Browser harness | `verify-my-panel.mjs` (headless Chrome, throwaway API and DB, synthetic users) | **55/55 PASS** (original 50 plus 5 new) | 50/50 |
| Rust tests | — | Not run: no desktop code changed. Clippy ran as part of lint. | — |

**Harness iterations (recorded honestly):**

1. Aborted on the first try. My B-1 check tried to shorten a stored interval, and the database rejected it (append-only trigger).
2. The check was rewritten to use only API calls. The O-1 check then failed once, for three reasons in turn:
   - the seeded "yesterday" activity was refused, because the synthetic consent was too recent
   - a duplicate-consent constraint
   - the seeded interval spanned yesterday's break, which the API correctly rejects
3. Seeding fixed: final run **55/55**.

### Regression matrix (the brief's items 1–15)

| # | Scenario | Where | Result |
|---|---|---|---|
| 1 | Continuous work > 15 min | shared sim "25 min…"; browser B-1 | PASS |
| 2 | Beyond the +3-min allowance | shared sim before/after (PR #4 frozen > 8 of 12 min; fix keeps counting); dashboard unit; API B-1 (+19 min shown from a 20-min un-uploaded stretch); browser (+12 min) | PASS |
| 3 | App switching | shared sim #3 (5 switches, error ≤ 1 s, no stall) | PASS |
| 4 | Idle and recovery | shared sim #4 (pause at the stored total; resumes from the first input; correction bounded) | PASS |
| 5 | Manual break | shared sim #5; API e2e break test (existing) | PASS |
| 6 | Automatic clock-out | shared sim #6/#7 (freeze at the stored total) | PASS (model). The server-side auto clock-out path is the existing attendance code, unchanged. |
| 7 | Manual clock-out | shared sim #6/#7; API "clock-out stops it" | PASS |
| 8 | Offline and reconnect | shared sim #8/#10 (never past last report + 3 min; UNKNOWN; exact catch-up) | PASS |
| 9 | Desktop restart | shared sim #9 (gap not counted) | PASS (model) |
| 10 | Sleep and wake | shared sim #8/#10 (no reports while asleep: same bound) | PASS (model) |
| 11 | Midnight and overnight | shared O-1 #11 (open overnight; ended today; 23:59:59 against 00:00); API: shift across midnight ending today, open shift begun yesterday | PASS |
| 12 | No shift today, first clock-in | API O-1; browser O-1 ("No shift yet", then 13m today) | PASS |
| 13 | Previous-day history | API O-1: `currentSession` 3h, timeline 1 interval, timesheet 1 shift with 4h net, all unchanged | PASS |
| 14 | Multiple employees, isolation | API: b's `activeTime` never carries a's report or intervals (`deviceReportedAt` null, 0 ms, different session); browser: Ben markers absent, 404 on manipulated URLs | PASS |
| 15 | API load and write frequency | API #15: 10 keepalives → 0 new activity rows and 1 device row; 20 polls of `/activity/me` → **row count of every table unchanged** | PASS |

The rows marked "(model)" exercise the real shared functions with a modelled desktop. Physical sleep, restart and auto clock-out on a real machine are covered in the post-deploy checklist (§10).

## 7. Performance, request and write frequency

| Per employee, per hour, while working | PR #4 | This branch |
|---|---|---|
| Desktop `POST /activity/sync` | about 60 (keepalive) plus interval uploads | **same** |
| `devices` UPDATEs | about 60 | **same** |
| `activity_intervals` INSERTs | 4 or more (15-min split, plus switches and idle) | **same** |
| Dashboard `GET /activity/me` | 120 (30 s poll while visible) | **same** |
| Extra SQL per `/activity/me` | — | **none**. The device row was already read; `isTodaysSession` is in-memory. |
| Response size | — | +about 45 bytes (`deviceReportedAt`) |

## 8. Security and data isolation

- `deviceReportedAt` comes from the caller's own non-revoked device row. That row is already read by `employee_id = caller`, through `attendanceTarget(user)`, which takes no employee parameter.
- It is returned only when monitoring is on and the current notice is acknowledged: the same gate as `liveStatus`.
- It reveals nothing new. `liveStatus` and `liveSince` already depend on the same report.
- No new route or permission. No new input is parsed.
- Isolation tests: API #14 and the browser checks (§6).
- Append-only activity storage was confirmed: the database refused an `UPDATE` in the harness. A heartbeat therefore cannot create duplicate or overwritten activity records.

## 9. Known limitations and owner decisions

| ID | Item |
|---|---|
| **OD-1** | Overnight shift that **ended** today is shown on today's card (until the next clock-in). Strict alternative: only sessions clocked in today. **Owner decision: Option A (keep this behaviour), 2026-12-01.** |
| L-1 | Idle is retroactive to the last input (5-min threshold). The card counts provisionally until the desktop reports IDLE, then drops back to the stored total. The drop can now be up to about the idle threshold plus one poll (5.5 min), where PR #4 capped it at ≤ 3 min. This is inherent: those minutes become ACTIVE if input resumes before the threshold. |
| L-2 | When the card pauses (IDLE), the stored total may lack the just-closed interval for up to the desktop's 60 s upload kick, then catches up. This is pre-existing. |
| L-3 | Other "Today" cards (Attendance now, Current shift) load once per page view. If clock-in happens with the page already open, they stay stale until reload, while Active Time updates (visible in `active-time-b1-*.png`). This is pre-existing. The Feature 02 branch (`feature/employee-break-idle-kpi`) addresses part of it. |
| L-4 | The card uses `Date.now()` for elapsed time (audit O-3). The effect is still bounded by the report + 3 min cap and the 30 s refresh. |
| L-5 | **Merge conflict with Feature 02** (uncommitted in `insight-workfolio-break-idle`): adjacent-line textual conflicts in the import block and next to the `activeTime:` line of `activity.service.ts` (a three-way merge at PR time showed `verify-my-panel.mjs` merges cleanly). Resolve by keeping both sides. |
| L-6 | A ±1 s backward step is possible at a poll boundary (sample-boundary rounding). The tests assert monotonic counting in the simulation, but real network jitter may produce a 1-s step. |

## 10. GitHub PR preparation status (superseded: PR created, see the final PR review report)

- **Branch:** `fix/active-time-live-counter` (local only). **Base:** `main` @ `7a3d8ce`.
- **Proposed title:** `fix(active-time): live counter bounded by device keepalive (B-1); today-only card (O-1)`
- **Proposed body:**
  > Fixes the two Active Time issues from docs/audits/EMPLOYEE-ACTIVE-TIME-END-TO-END-AUDIT.md.
  > **B-1:** `liveActiveMs` capped the extrapolation at 3 min from the last *uploaded* interval, but the desktop uploads only on switch/idle/15 min, so the card froze at +3m during single-app work. The desktop already reports "ACTIVE now" every 60 s; `/activity/me` now returns that report's server time (`activeTime.deviceReportedAt`) and the card counts up to it + 3 min. No desktop change, no new requests or writes, no migration; old API ⇄ new dashboard falls back to the old cap.
  > **O-1:** `activeTime` is `null` unless the latest session is open or was clocked in/out on the employee's local today, so the card shows "No shift yet" before today's first clock-in. History unchanged.
  > Tests: shared 160, DB 52, API 755, dashboard 122, browser 55/55; typecheck, lint+clippy, builds green. Report: docs/audits/EMPLOYEE-ACTIVE-TIME-PRODUCTION-READINESS.md.
- **Needs owner approval for:** commit, push, PR creation, merge, deploy (each separately).

## 11. Production deployment checklist (for later; nothing done)

1. Owner approves OD-1, then commit, push and PR. CI green. Review. Merge.
2. Check what else the deploy brings. `main` at `7a3d8ce` includes **PR #9 (shift email notifications, migration 0037)**, which is not yet in production (`f5fdfcd`). Either:
   - deploy with its migration under its own approval, or
   - cherry-pick this fix onto `f5fdfcd` for a migration-free release.

   This fix alone needs **no migration**.
3. Deploy: api and dashboard only (shared is bundled). The desktop is unchanged, so there is no installer release.
4. Verify:
   - `/health` and `/ready` return 200
   - `/activity/me` contains `activeTime.deviceReportedAt`
   - the dashboard bundle contains the new `liveActiveMs`
5. Acceptance on a real shift (owner or a test employee, with approval):
   - work more than 5 min in one app: the counter never freezes
   - stay idle for 6 min: it pauses
   - take a break: it pauses
   - turn Wi-Fi off for 5 min: it stops within 3 min and shows "no recent report", then catches up
   - sleep the laptop: same as Wi-Fi off
   - clock out: it freezes
   - the next morning, before clock-in: "No shift yet"
   - after clock-in: it counts from 0

**Rollback:** `current.previous` symlink switch to the prior release (no schema change, so this is instant and safe). Clients degrade gracefully: the old dashboard ignores the new field, and the old API makes the new dashboard fall back to the old cap.

## 12. Preservation

- Inspected all 18 worktrees before changing anything.
- Main checkout: same 17 status entries as before (3 modified desktop files plus untracked docs), untouched.
- Feature 02 (`insight-workfolio-break-idle`): 15 uncommitted entries, untouched (read-only diff only).
- P2-11.08 (`insight-workfolio-health`): untouched.
- New worktree created from `origin/main`. Upstream was unset to prevent an accidental push to `main`.
