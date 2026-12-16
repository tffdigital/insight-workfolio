# Q8 — Hand screen lock is BREAK, inactivity is IDLE, on macOS and Windows

## Owner decision record (corrected 2026-12-01)

| Field | Value |
|---|---|
| ID | Q8 |
| Date | 2026-12-01 (correction of the same-day record `Q8-SCREEN-LOCK-IS-IDLE.md`, now SUPERSEDED) |
| Requirement | Active input = WORKING. Inactivity past the configured threshold = IDLE. macOS screen lock = BREAK. Windows screen lock (Win+L) = BREAK. Manual break = BREAK. Screen lock and inactivity are separate events, never equivalent. |
| Previous (wrong) interpretation | "A lock is IDLE, never BREAK, on both OSes." It deleted the Windows lock→break from `main` (`06bb9ed`) and kept macOS locks IDLE. Reverted before any commit/push; the patch is kept outside the repo as evidence. |
| What `main` had | Windows only: `collector.rs` `LOCK_BREAKS = cfg!(windows)`; macOS kept every lock as IDLE. |
| Status | **Implemented in draft PR #14** (`feature/p0-startup-clockout-lockbreak`), which supersedes the first version, `2f5db57` on `feature/q8-screen-lock-break` (PR #5, closed unmerged on 2026-12-16; its branch is kept). Committed and pushed; not merged, released or deployed (as of 2026-12-16). Audit of the first version, 2026-12-03: `docs/audits/q8/Q8-MANUAL-SCREEN-LOCK-BREAK-AUDIT.md`. |

## Behaviour now implemented

> PR #14 adds to the points below: display-off or a wake within the 2 s confirmation cancels the lock; a lock break is not ended while another user's session is in front or the computer sleeps; the marker survives until attendance is loaded and is dropped when the employee presses a break button; the break is stored with its cause (`SCREEN_LOCK`, migration `0039_break_cause`) and shown in the dashboard and reports. So point 8's "no API, database, schema or dashboard change" describes PR #5 only.

One code path for both platforms (no platform gate anywhere):

1. **Hand lock → BREAK.** While monitoring (clocked in, not on a break), a lock with keyboard/mouse input in the
   last 30 s, displays on, not going to sleep, not within 10 s of a wake, still locked 2 s later
   (`collector.rs` `manual_lock` + `due_lock_break`) emits `screen-lock {locked:true, atMs}`. The webview
   (`main.ts` → `lock-break.ts`) queues `BREAK_START` at the **lock time** through the normal attendance
   state machine and durable offline queue, and stores a kv marker `lock_break:<userId>`.
   - macOS: Ctrl+Cmd+Q, Apple menu › Lock Screen, hot corner (`com.apple.screenIsLocked`).
   - Windows: Win+L (`WTS_SESSION_LOCK`).
   - Nothing (neither ACTIVE nor IDLE) is recorded while locked.
2. **Unlock → BREAK_END** at the unlock time, only for a break the lock opened (marker present and state
   `ON_BREAK`); never earlier than the lock (`max(unlock, lock+1 ms)`). Activity resumes from the first sample
   after the unlock (existing resume policy; never assumed before it).
3. **Inactivity → IDLE** (unchanged): idle backdated to the last input once the threshold passes. A lock that
   comes *after* inactivity (screen saver, display sleep) or at wake stays IDLE — it is not a hand lock.
4. **Manual break** (buttons) unchanged. A lock during a manual break does nothing; the unlock never ends a
   break the employee started.
5. **Duplicates:** repeated lock notifications → one `BREAK_START` (collector `lock_break` flag + state machine
   allows one break at a time); repeated / stray unlocks with no marker → nothing; lock/unlock steps are
   serialized in the webview (`lockChain`).
6. **Restart while locked:** the marker survives on disk; at sign-in and every 15 s `screen_locked` is checked:
   still locked → break continues; unlocked (missed notification) → `BREAK_END` at the check time.
7. **Offline:** events go through the existing durable queue with device times; the projection shows ON_BREAK
   before upload. No new event types.
8. **Not changed:** no automatic clock-out; no API, database, schema or dashboard change (BREAK is only ever the
   existing `BREAK_START`/`BREAK_END` attendance events). Sleep, lid close, user switching keep their own
   handling (unobserved, not a break).

## Files changed (vs `main` 3be9c63)

| File | Change |
|---|---|
| `apps/desktop/src-tauri/src/collector.rs` | Removed `LOCK_BREAKS = cfg!(windows)` and the `lock_breaks` field: the hand-lock rule now applies on macOS too. Tests rewritten to run against both platforms' lock events. |
| `apps/desktop/src/main.ts` | Removed the `app.platform !== "windows"` / `=== "windows"` gates on the lock listener and the `screen_locked` check. |
| `apps/desktop/src/activity-ui.ts` | Notice text: inactivity = idle; locking yourself (Ctrl+Cmd+Q / Win+L) starts a break. |
| `apps/desktop/src/lock-break.ts`, `live-state.ts`, `monitoring.ts` | Comments only (no longer "Windows only"). |
| `apps/desktop/test/lock-break.test.ts` | +2 tests: unlock/check without a lock; manual break around a lock; no platform gate in `main.ts`. |
| `apps/desktop/scripts/verify-native.mjs` | macOS physical harness lock step now also requires attendance **On break** while locked and **Clocked in** after unlock. |
| Docs | `docs/windows.md`, `docs/master-checklist.md`, `docs/qa/MACOS-WINDOWS-FEATURE-PARITY.md` (A8 + Windows lock row), `docs/audit/INSIGHT-WORKFOLIO-CURRENT-STATE.md`, this record; `Q8-SCREEN-LOCK-IS-IDLE.md` marked SUPERSEDED (content kept). |

## Automated (simulated) tests — 2026-12-01, macOS host

Native OS events are **mocked**: Windows via the real `WM_WTSSESSION_CHANGE` → `Event` mapping
(`win/session.rs event_for`), macOS as the `Locked`/`Unlocked` events `session_events` maps
`com.apple.screenIsLocked/Unlocked` to. No real lock was performed.

| Requirement | Test |
|---|---|
| macOS lock → BREAK; Windows lock → BREAK; repeated lock; unlock → resume; no IDLE while locked | `collector::hand_lock_is_a_break_never_idle_on_windows_and_macos_and_activity_resumes_only_after_the_unlock` |
| macOS inactivity → IDLE; Windows inactivity → IDLE; lock after inactivity stays IDLE; durations | `collector::inactivity_is_idle_on_windows_and_macos_and_a_later_lock_stays_idle` |
| Sleep/lid, wake lock screen, display-off, screen saver, quick flap, not monitoring → no break | `collector::suspend_resume_display_off_and_screen_saver_locks_are_not_breaks`, `hand_lock_classification` |
| Lock → BREAK_START at lock time, unlock → BREAK_END, break/net durations | `lock-break.test.ts` "lock → break from the lock time…" |
| Repeated lock/unlock → one break | `lock-break.test.ts` "repeated lock and unlock notifications…" |
| Lock while on manual break; manual break keeps its own times | `lock-break.test.ts` "a break the employee started…", "unlock or check without a previous lock…" |
| Restart while locked / missed unlock | `lock-break.test.ts` "restart while locked keeps the break…" |
| Offline queue | `lock-break.test.ts` "offline: the break stays a break…" |
| Unlock stamped before lock | `lock-break.test.ts` "an unlock stamped before the lock…" |
| No platform gate | `lock-break.test.ts` "Q8: lock → break is wired on macOS and Windows alike" |

### Test evidence (2026-12-01, local macOS host)

- `cargo test` (apps/desktop/src-tauri): **108 passed, 0 failed, 1 ignored** (benchmark); `cargo test --lib lock`: 26/26.
- `node --test` (apps/desktop): **114 passed, 0 failed** (lock-break 9/9 incl. the 2 new tests).
- `tsc`: clean. `eslint src test`: clean. `cargo clippy -D warnings`: clean on macOS and on `x86_64-pc-windows-gnu`
  (compile/lint only; Windows tests were not run on Windows).
- The Rust lock tests use mocked OS events; nothing above is physical verification.

## Physical verification — PENDING (not done)

- **macOS (real Mac):** `pnpm --filter @workfolio/desktop verify:native` lock step — Ctrl+Cmd+Q right after
  typing → On break within ~2 s, Clocked in after unlock, no ACTIVE/IDLE while locked. Also: Apple menu lock,
  hot corner, lid close (must be sleep, not a break), screen-saver lock after the idle threshold (must be IDLE),
  Touch ID unlock, quit and relaunch while locked.
- **Windows (real PC):** `docs/windows.md` step 4 — Win+L after typing → break; screen saver/display-off lock
  after inactivity → IDLE; Windows Hello unlock; Modern Standby; restart while locked.
- Admin dashboard: the break appears with the lock/unlock times after sync.

## Owner confirmation (2026-12-01) — final rule

The owner confirmed the implementation matches the intended requirement and asked that it be preserved:

| Situation | Result |
|---|---|
| Active user locks the screen by hand | **BREAK** |
| Inactivity threshold crossed | **IDLE** |
| Screen saver / display-sleep lock after inactivity | **stays IDLE** |
| Lid close / sleep / wake | **never a BREAK** |
| Manual break | independent; **never ended by an unlock** |

The earlier open question (should a lock after inactivity be a break?) is closed: **no**, it stays IDLE.
Physical macOS and Windows testing was mandatory before merge. **Since 2026-12-16 (owner) it is mandatory after deployment, before the desktop app reaches employees:** `docs/releases/P0-POST-DEPLOYMENT-VALIDATION.md`. First pushed as draft PR #5, now in draft PR #14; not merged or released.
