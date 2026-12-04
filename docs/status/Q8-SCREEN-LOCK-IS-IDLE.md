> **SUPERSEDED 2026-12-01 — do not implement.** This record was based on an incorrect interpretation of the
> owner requirement. The corrected requirement is **hand screen lock = BREAK on macOS and Windows; inactivity = IDLE**.
> See `docs/status/Q8-SCREEN-LOCK-IS-BREAK.md`. The code described below was reverted before any commit or push;
> this file is kept unchanged below as evidence of the earlier interpretation.

# Q8 — Screen Lock is IDLE, not BREAK, on both macOS and Windows

## Owner decision record

| Field | Value |
|---|---|
| ID | Q8 |
| Date | 2026-12-01 |
| Decision | **A workstation lock is recorded as IDLE, never as BREAK, on macOS and Windows.** |
| Replaces | The intentional platform difference of `06bb9ed` on `main` (≡ `c02f4e2` on `feature/windows-screen-lock-break`): "Screen Lock → Break on Windows" (Win+L with recent input queued `BREAK_START`/`BREAK_END`). |
| Semantics | IDLE = inactive because the workstation is locked (activity data). BREAK = the employee pressed Break (attendance data). A lock never starts, ends or changes a break. |
| Contract | `WORKING → LOCKED → IDLE → UNLOCKED → existing resume policy` (activity resumes at the first unlocked sample, never earlier). |
| Status | Implemented locally, uncommitted, branch `feature/q8-screen-lock-idle` (worktree `insight-workfolio-q8`, from `origin/main` `3be9c63`). Not pushed, not deployed. |

## Root cause of the Windows behaviour

`06bb9ed` added, Windows only:

- `collector.rs`: `const LOCK_BREAKS = cfg!(windows)` and `manual_lock()`. A lock with input in the last 30 s
  (displays on, not sleeping, not just woken, still locked 2 s later) was **not** recorded as IDLE (the tracker
  was `interrupt`ed: unobserved) and emitted a `screen-lock` Tauri event; plus a `screen_locked` command (`lib.rs`).
- `src/lock-break.ts` + `main.ts`: on `screen-lock` the webview queued attendance `BREAK_START` at the lock time
  and `BREAK_END` at unlock through the normal offline queue, with a kv marker `lock_break:<userId>` and a 15 s
  `screen_locked` poll for missed unlocks/restarts.
- `live-state.ts` / `monitoring.ts`: `lockBreak` made the live state `UNOBSERVED` and the text "Starting a break".

The server and dashboard derive nothing from locks: BREAK exists only as attendance `BREAK_START`/`BREAK_END`
events, so the break came entirely from the desktop webview queuing those events. No API, schema or dashboard change was needed.

## Implementation

The lock→break path is removed; the shared, already-tested lock = IDLE path (used by every non-Win+L lock on
Windows and by every lock on macOS) now applies to all locks on both platforms.

- **Shared state machine (Rust, `collector.rs`)**: `on_transition` → `Locked` → `Tracker::lock(at)`: the open
  ACTIVE interval ends at the lock, an IDLE interval opens there; repeated `Locked` only extends that one IDLE
  interval; locked samples extend it (input at the lock screen ignored); `Unlocked` requests an immediate sample
  and ACTIVE resumes from the first unlocked sample. A lock first seen by the poll (no event, e.g. app restarted
  while locked) opens IDLE at that sample (`Tracker::locked_sample`). Removed: `LOCK_BREAKS`, `manual_lock`,
  `due_lock_break`, `pending_lock`, `last_wake_ms`, `CollectorStatus.lock_break`, the `screen-lock` event.
- **macOS**: unchanged native source: `com.apple.screenIsLocked` / `screenIsUnlocked` distributed notifications
  → `Event::Locked/Unlocked` (`session_events.rs`), plus the polled `CGSessionCopyCurrentDictionary` level.
- **Windows**: unchanged native source: `WM_WTSSESSION_CHANGE` `WTS_SESSION_LOCK/UNLOCK` → `Event::Locked/Unlocked`
  (`win/session.rs` `event_for`), plus the polled `OpenInputDesktop` level (secure desktop = locked). Only the
  break interpretation was removed.
- **Webview**: `lock-break.ts` deleted; `main.ts` lock listener, marker and `screen_locked` poll removed;
  `lockBreak` removed from `activity-ui.ts`, `live-state.ts` (locked → `IDLE`), `monitoring.ts`.
  `recordAttendance()` and the `[data-action]` buttons are **byte-identical to `main`** (only its doc comment
  changed), so manual break start/end is untouched.
- **Sleep/wake** keeps its own handling (unobserved gap), separate from lock/unlock.
- **No migration**, no API payload change, no automatic clock-out.

## Files modified (worktree `insight-workfolio-q8`)

| File | Change |
|---|---|
| `apps/desktop/src-tauri/src/collector.rs` | lock→break logic removed; Q8 test added |
| `apps/desktop/src-tauri/src/lib.rs` | `screen_locked` command removed |
| `apps/desktop/src/lock-break.ts` | deleted |
| `apps/desktop/src/main.ts` | lock listener/marker/poll removed |
| `apps/desktop/src/activity-ui.ts`, `live-state.ts`, `monitoring.ts` | `lockBreak` removed |
| `apps/desktop/test/lock-break.test.ts` | deleted (tested the removed behaviour) |
| `apps/desktop/test/live-state.test.ts`, `monitoring.test.ts` | `lockBreak` assertions removed |
| `apps/desktop/test/q8-lock-idle.test.ts` | new |
| `apps/desktop/scripts/verify-native.mjs` | physical macOS "Screen lock" check now expects IDLE, no ACTIVE (it expected "unobserved", stale since the lock-as-idle change) |
| `docs/windows.md`, `docs/qa/MACOS-WINDOWS-FEATURE-PARITY.md` (row A8 + Windows table), `docs/master-checklist.md`, `docs/status/INSIGHT-WORKFOLIO-MASTER-PENDING-TASKS.md` + `-REMAINING-TASKS.md` (W20 note), `docs/audit/INSIGHT-WORKFOLIO-CURRENT-STATE.md` | Q8 wording |
| `docs/status/Q8-SCREEN-LOCK-IS-IDLE.md` | this record |

`WORKFOLIO-PLATFORM-PARITY.md` does not exist in any worktree; the project's parity document is
`docs/qa/MACOS-WINDOWS-FEATURE-PARITY.md`, updated instead.

## Tests (all simulated: native events mocked; no physical lock was performed)

`collector::tests::q8_screen_lock_is_idle_not_a_break_on_windows_and_macos` runs the same scenario twice: with
Windows events produced by the real `event_for(WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK/UNLOCK)` mapping, and with
the macOS `Event::Locked/Unlocked` that the `com.apple.screenIsLocked` observer publishes.

| # | Scenario | Covered by |
|---|---|---|
| 1 | Working → Lock → Idle | Q8 Rust test (hand lock 0.x s after input → IDLE from the lock) |
| 2 | Working → Manual Break → Break | unchanged button path; `sync.ts` projection tests; `held_intervals…`/`transitions_while_not_monitoring…` (PAUSED_BREAK records nothing) |
| 3 | Lock → Idle → Unlock → Resume | Q8 Rust test; `lock_is_idle_while_sleep…` |
| 4 | Repeated lock notification | Q8 Rust test (3 `Locked` → one IDLE row) |
| 5 | Unlock without prior lock | Q8 Rust test (no rows) |
| 6 | Lock while on manual break | `transitions_while_not_monitoring_record_nothing…` (collector paused: nothing); no lock code touches attendance (`q8-lock-idle.test.ts`) |
| 7 | Restart while locked | Q8 Rust test (fresh collector, locked first sample → IDLE; ACTIVE only after unlock) |
| 8 | Offline queue | activity rows land in the local SQLite queue as PENDING (Q8 test); `queue persistence…`, `held_intervals_survive_a_crash…` |
| 9 | Duplicate prevention | Q8 Rust test (exact row list) |
| 10 | Durations | Q8 Rust test (ACTIVE 0–20, IDLE 20–95, ACTIVE 95–110, IDLE 110–111 rapid lock/unlock, …) |
| 11 | Windows lock never creates BREAK | Q8 Rust test (Windows mapping) + `q8-lock-idle.test.ts` (no `screen-lock`/`lockBreak` wiring; one attendance producer) |
| 12 | macOS lock never creates BREAK | same, macOS event |

### Results (2026-12-01, macOS arm64 host)

| Check | Result |
|---|---|
| Desktop TS (`node --test`) | 107/107 pass (incl. `q8-lock-idle.test.ts`) |
| Desktop Rust (`cargo test`) | 105 pass, 0 fail, 1 ignored (pre-existing) — incl. `q8_screen_lock_is_idle_not_a_break_on_windows_and_macos` |
| Clippy `-D warnings`, macOS host | clean |
| Clippy `-D warnings`, `--target x86_64-pc-windows-gnu` | clean (compile/lint only; not run on Windows) |
| `tsc`, ESLint (desktop src + test) | clean |
| Desktop webview build (`tsc && vite build`) | OK |
| Workspace `pnpm test` | shared 126/126, database 51/51, browser-extension 7/7, dashboard 115/115 + build + smoke PASS (53 routes), desktop as above; API 711/712 in the parallel run: the one failure was the timing budget of the 12 000-interval reporting test (`summary took 3382 ms`) while two cargo builds loaded the CPU; **API rerun alone: 712/712** |
| Native Tauri app bundle | not built (no installer needed for this change) |

## Verification status

| Platform | Status |
|---|---|
| macOS | **Simulated only** (unit tests on a macOS host). Physical check not run: `pnpm --filter @workfolio/desktop verify:native` (lock step, now expecting IDLE) needs a person to press Ctrl+Cmd+Q. |
| Windows | **Simulated only**: logic tests on macOS + `clippy --target x86_64-pc-windows-gnu`. No Windows build was run and no physical Win+L test was done (no Windows hardware). Checklist: `docs/qa/WINDOWS-RUNTIME-TEST-CHECKLIST.md` #39. |

## Remaining limitations

- No physical OS verification on either platform (above).
- Windows CI/QA builds that contained lock→break (unsigned installers from `feature/windows-screen-lock-break`
  and builds of `main` after `06bb9ed`): an employee on a lock-opened break while upgrading keeps that break open
  until they press **End break** (the new build never ends it automatically); a leftover kv entry
  `lock_break:<userId>` is inert. The published 0.2.1 installer (`cebfb5c`, 2026-11-17) predates `06bb9ed`.
- Breaks already recorded by Win+L stay in attendance history (immutable); no data migration.
- `feature/windows-screen-lock-break` still contains the old behaviour; it is untouched (see repository consolidation plan).

## Manual breaks

Unaffected: `recordAttendance()` and the Break buttons are byte-identical to `origin/main`; the
attendance state machine, queue and sync code are unchanged.
