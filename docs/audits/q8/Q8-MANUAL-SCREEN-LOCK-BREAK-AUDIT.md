> **Note added 2026-12-16. The audit below is the original of 2026-12-03, unchanged** (PR #5, commit `e714c94`), including its findings and its NO-GO.
> PR #5's implementation is superseded by **PR #14** (`feature/p0-startup-clockout-lockbreak`), which contains the same change plus improvements. Where the findings stand there:
>
> | Finding | In PR #14 |
> |---|---|
> | M-1 lid close with a slow suspend | Improved in code: display-off or a wake while a lock is being confirmed cancels it, and confirming needs the display on. Automated tests only; **hardware test still pending** (M-10, M-21, M-22, W-8, W-21, W-22) |
> | M-2 webview delivery while locked or hidden | Open: **hardware test pending** (M-1, M-25, W-20) |
> | L-1 break over-counted if the app was not running at the unlock | Unchanged, accepted |
> | L-2 hot corner "Start Screen Saver" counts as a break | Unchanged, owner awareness |
> | L-3 Touch ID, power key and remote locks | Open: hardware test pending (M-19, M-20, W-19) |
> | L-4 old branch base | Closed: PR #14 is based on current `main` |
> | L-5 red CI from an API test flake | Closed: fixed on `main` by PR #7 |
>
> "No backend, database or dashboard change" was true of PR #5 only: PR #14 also records why a break started (migration `0039_break_cause`) and shows it.
> The physical macOS and Windows tests of §9 are still **mandatory and not done**. On 2026-12-16 the owner moved them from before the merge to after deployment, before the desktop app reaches employees. They are tracked in [the post-deployment validation](../../releases/P0-POST-DEPLOYMENT-VALIDATION.md).

---

# Q8 — Manual Screen-lock BREAK: Audit Report

| Field | Value |
|---|---|
| Date | 2026-12-03 |
| Repository | `tffdigital/insight-workfolio` |
| Worktree | `insight-workfolio-q8` |
| Branch | `feature/q8-screen-lock-break` |
| Audited code commit | `2f5db57` (feat(desktop): treat manual screen lock as a break on macOS and Windows) |
| Branch base | `origin/main` `3be9c63`. `main` is now at `dd62da6`, 9 commits ahead. |
| PR | https://github.com/tffdigital/insight-workfolio/pull/5 (**DRAFT**, base `main`, not merged) |
| Production | Not touched. Phase 0 freeze (PC-1) respected: no VPS, deploy, migration or `/opt/workfolio` access. |

## 1. Executive summary

Q8 is a **desktop-only** change. A screen lock made by hand while the employee is clocked in and working is
recorded as an attendance **BREAK** on macOS and Windows. Inactivity stays **IDLE**. A lock that follows
inactivity (screen saver, display sleep) stays IDLE. Sleep, lid close and wake are never a break.

The Windows lock→break path already existed on `main`. Q8 removes its two platform gates, so macOS takes the
same path:

- `LOCK_BREAKS = cfg!(windows)` in `collector.rs`;
- `app.platform === "windows"` in `main.ts`.

Audit result:

- **Code: PASS. No Critical or High defects.** No code change was needed in this audit.
- **Automated tests: PASS** (details in §6).
- **Merge/release: NO-GO** until the mandatory physical macOS and Windows tests pass (§9). Two Medium items can
  only be settled on real hardware.
- No backend, API, database, migration, environment-variable or dashboard change.

## 2. Original implementation and architecture

```
OS lock event ──► session_events (macOS: com.apple.screenIsLocked/Unlocked;
                                  Windows: WM_WTSSESSION_CHANGE WTS_SESSION_LOCK/UNLOCK)
      │
      ▼
collector.rs on_transition (mode must be ACTIVE = clocked in, not on break)
  manual_lock(): all of these must hold →
    - displays on, not going to sleep, this user's session in front
    - not already IDLE
    - input in the last 30 s (MANUAL_LOCK_INPUT_MS)
    - not within 10 s of a wake (WAKE_LOCK_MS)
  yes → pending_lock + lock_break flag; activity interval closed at the lock time; nothing attributed while locked
  no  → existing rule: IDLE from the lock
      │  250 ms worker loop
      ▼
due_lock_break(): still locked, awake and ACTIVE after 2 s (LOCK_CONFIRM_MS) → emit `screen-lock {locked:true, atMs}` once
any Unlocked transition → emit `screen-lock {locked:false, atMs}`
      │
      ▼
main.ts onScreenLock (serialized by lockChain) → lock-break.ts lockBreakStep (pure)
  locked + CLOCKED_IN          → kv marker lock_break:<userId>, then BREAK_START at the lock time
  unlocked + ON_BREAK + marker → BREAK_END at max(unlock, lock+1 ms), marker cleared
  check (startup + every 15 s) → missed unlock or restart: ends the lock's break if the screen is unlocked
      │
      ▼
recordAttendance → existing attendance state machine → durable offline queue → API (existing BREAK_START/BREAK_END)
```

## 3. Audit findings

### Critical
None.

### High
None in code. The missing physical verification is a **merge blocker**, not a code defect (§9).

### Medium

| ID | Finding | Why it matters | Status |
|---|---|---|---|
| M-1 | **Lid close and sleep depend on timing.** A lid close counts as sleep only if macOS delivers `WillSleep` (or `SessionResigned`) within 2 s of `screenIsLocked`, or before it. If sleep is delayed more than 2 s (power assertions, audio, Power Nap), the hand-lock rule can start a BREAK. The unlock after wake then ends it, so the sleep would be counted as break time. | The owner rule is "lid/sleep/wake never a BREAK". Unit tests cover only the ≤2 s ordering. | Open. Needs the physical test (verify:native step 4, plus a lid-close-right-after-typing test). Do not tune LOCK_CONFIRM_MS blind. |
| M-2 | **Webview delivery while locked on macOS.** BREAK_START is queued by the webview (Tauri `emit` → JS). If WKWebView is throttled while the screen is locked or the window is hidden/minimised, the event may be queued only at unlock. | Totals stay correct either way, because `occurredAt` is the lock time and the existing chain orders BREAK_START before BREAK_END. The live "On break" state may show late. Windows already runs this path. | Open. The verify:native lock step requires "On break" **while locked**, so the physical test decides this. |

### Low

| ID | Finding | Status |
|---|---|---|
| L-1 | **Break may be over-counted if the app was not running at unlock.** If the app is quit or crashes while locked, the lock's break ends at the next app start's `check`, not at the real unlock. This is the existing design (Windows too). Under-counting is impossible. | Accepted / documented. |
| L-2 | **Hot corner "Start Screen Saver" counts as BREAK** when "require password immediately" is set: the lock follows recent mouse input, so it is a hand action. This is consistent with the rule. Lock by inactivity screen saver stays IDLE (min screen-saver delay 60 s > 30 s input window). | Owner awareness only. |
| L-3 | **Locks without HID input** (Touch ID/power-key lock, Apple Watch/MDM `pmset displaysleepnow`) are classified by the 30 s input window. After typing they are a BREAK; after a pause they are IDLE. Whether the power/Touch ID key counts as HID input for `CGEventSourceSecondsSinceLastEventType` is unverified. | Add to the physical macOS test list (§9). |
| L-4 | **Branch base is 9 commits behind `main`** (`3be9c63` vs `dd62da6`). `git merge-tree` merges cleanly, and `main` changed no `apps/desktop` file. `main`'s shared idle/active-time code excludes break time, which is consistent with Q8. PR #5's CI ran against the older `main`. | Rebase or re-run CI on the merge ref before merge. |
| L-5 | **One red CI check on the push run** (46602543052). The cause is the API screenshot-upload test flake (`apps/api`, fixed by PR #7), not Q8. The same SHA passed on the PR run (46602571896). | Unrelated to Q8. |

### Verified (no finding)

- **Trigger:** only a confirmed hand lock while ACTIVE (§2). A manual break, clocked out, not monitoring, sleep, wake, display sleep, a session switch, a screen saver after inactivity, or a lock/unlock flap under 2 s → no break (unit tests).
- **Duplicates:**
  - repeated lock notifications are a no-op (`lock_break` flag);
  - `due_lock_break` reports once;
  - the state machine allows one break;
  - the `lockChain` serializes steps.
- **Unlock resumes correctly:** only a lock-opened break (marker + ON_BREAK) is ended. A manual break is never ended by an unlock. Activity resumes from the first sample after the unlock.
- **Durations:** BREAK_START at the lock time, BREAK_END at the unlock time, never before the lock (`max(…, lock+1)`). Totals come from the existing `attendanceTotals`.
- **Work session not corrupted:** the ACTIVE interval closes at the lock. Nothing (ACTIVE or IDLE) is attributed while locked. Unlock is not recorded as an unobserved gap.
- **Restart while locked:** the marker persists in kv. The startup and 15 s check keep or end the break.
- **Offline:** existing durable queue with device timestamps; no new event types.
- **Timestamps:** epoch ms → ISO-8601 UTC; no local-time arithmetic in Q8.
- **Unsupported OS:** `screen_locked()` is `false` and no lock events exist (Linux stub) → nothing happens.
- **Security/privacy:**
  - no new permissions or entitlements (the lock notification was already observed);
  - no new network calls;
  - logging is `console.error("screen lock break failed", err)` only;
  - no app names, titles or PII added to logs;
  - no secrets in the diff.

## 4. Defects fixed in this audit

None. No confirmed Q8 code defect was found. The Medium items need physical evidence before any change.
This audit changes documentation only:

- it adds this report;
- it corrects the stale "uncommitted/not pushed" status in `docs/status/Q8-SCREEN-LOCK-IS-BREAK.md`.

## 5. Files changed

**Q8 code commit `2f5db57`** (vs `3be9c63`): 14 files, +366/−89.

- `apps/desktop/src-tauri/src/collector.rs`
- `apps/desktop/src/main.ts`
- `apps/desktop/src/activity-ui.ts`
- `apps/desktop/src/lock-break.ts`, `live-state.ts`, `monitoring.ts` (comments only)
- `apps/desktop/test/lock-break.test.ts`
- `apps/desktop/scripts/verify-native.mjs`
- docs:
  - `docs/windows.md`
  - `docs/master-checklist.md`
  - `docs/qa/MACOS-WINDOWS-FEATURE-PARITY.md`
  - `docs/audit/INSIGHT-WORKFOLIO-CURRENT-STATE.md`
  - `docs/status/Q8-SCREEN-LOCK-IS-BREAK.md`
  - `docs/status/Q8-SCREEN-LOCK-IS-IDLE.md` (SUPERSEDED)

**This audit commit:** documentation only.

- `docs/audits/q8/Q8-MANUAL-SCREEN-LOCK-BREAK-AUDIT.md`
- `docs/status/Q8-SCREEN-LOCK-IS-BREAK.md` (status row only)

## 6. Tests executed (2026-12-03, local macOS host, rustc 1.98.1, Node 26.7.0)

| Check | Result |
|---|---|
| `tsc` (apps/desktop typecheck) | **PASS** |
| `eslint src test` | **PASS** |
| `cargo clippy -D warnings` (macOS target) | **PASS** |
| `node --test` (apps/desktop) | **PASS: 114/114**; `lock-break.test.ts` 9/9 |
| `cargo test` (apps/desktop/src-tauri) | **PASS: 108 passed, 0 failed, 1 ignored** (benchmark) |
| `tsc && vite build` (desktop production web bundle) | **PASS** |
| GitHub CI on `2f5db57`, PR run 46602571896 | **PASS** (lint/typecheck/tests, macOS cargo + clippy + DMG, Windows cargo + clippy + NSIS, installers) |
| GitHub CI on `2f5db57`, push run 46602543052 | **FAIL**: API screenshot test flake, unrelated (L-5) |
| Windows tests on Windows | Only in GitHub CI (Windows job green); not run locally |
| Signed Tauri bundle (`tauri build`) | Not run locally (CI built unsigned DMG + NSIS) |
| Backend/API tests | Not applicable: Q8 touches no backend code |
| Tests on the merge with current `main` (`dd62da6`) | **Not run** (L-4) |
| **Physical macOS test** | **NOT PERFORMED** |
| **Physical Windows test** | **NOT PERFORMED** |

The Rust lock tests use **mocked** OS events: the real Windows `event_for` mapping, and macOS `Locked`/`Unlocked`.
They are not physical verification.

## 7. Regression review

- **Attendance:** same state machine and queue; no new event types. A manual break is unchanged, never ended by an unlock (test).
- **Shift auto clock-out (`main`):** independent. A lock never clocks out. A lock while clocked out does nothing.
- **Break/Idle KPI and Active Time (`main`, PR #4/#10/#11):** server-side calculations exclude break time from both active and idle. On macOS, a hand lock now lowers Idle Time and raises Break Time, as intended.
- **Screenshots:** `recordAttendance("BREAK_START")` halts capture before the break time, as for a manual break.
- **Diff scope:** only desktop files and Q8 docs. No unrelated files; no secrets.

## 8. Git

| Item | Value |
|---|---|
| Branch | `feature/q8-screen-lock-break` |
| Code commit | `2f5db57f782aed7b75ab284b15ba9e8f6ae31a5a` (pushed 2026-12-01) |
| Audit commit | the commit adding this file (SHA in the PR / `git log`) |
| PR | #5, DRAFT, not merged |
| Merge | **Not done; not authorized** |

## 9. Outstanding physical tests (mandatory before merge)

**macOS (real Mac, signed or ad-hoc build).** Run `pnpm --filter @workfolio/desktop verify:native` for the lock step and the sleep step.

1. Ctrl+Cmd+Q right after typing → **On break** within ~2 s **while locked**; **Clocked in** after unlock; no ACTIVE/IDLE while locked (M-2).
2. Apple menu › Lock Screen; hot corner Lock Screen → BREAK.
3. **Lid close right after typing → no break** (sleep handling). Repeat with audio playing and with a power adapter connected (M-1).
4. Screen saver / display sleep after the idle threshold → IDLE, no break.
5. Touch ID/power-key lock right after typing, and after 60 s with no input (L-3).
6. Quit or relaunch while locked → break kept; unlock → break ends.
7. Window minimised or hidden in the tray during steps 1–2.
8. Offline (Wi-Fi off) lock/unlock → events upload with the correct times after reconnect.

**Windows (real PC):** follow `docs/windows.md` step 4.

1. Win+L after typing → BREAK.
2. Screen saver / display-off lock after inactivity → IDLE.
3. Windows Hello unlock.
4. Modern Standby / lid close → no break.
5. Restart while locked.

**Admin dashboard:** after sync, the break shows with the lock and unlock times, and the Break/Idle KPIs agree.

## 10. VPS deployment readiness (no deployment performed)

| Item | Value |
|---|---|
| Q8 code SHA | `2f5db57` |
| Database migration | **No** |
| Environment variable changes | **No** |
| Backend / API / dashboard deploy | **Not needed.** Q8 is desktop-only; the VPS needs no change for Q8 |
| OS requirements | macOS (existing collector; no new entitlement); Windows 10/11 (existing WTS session notifications) |
| Delivery path | New desktop installer build (DMG/NSIS). Per the 2026-12-01 release audit, the updater is not enabled in shipped builds, so each device needs a manual installer upgrade. |
| Dependencies | Physical tests (§9); PR #5 out of draft; rebase/CI on current `main`; desktop release process (signing, `production` GitHub environment) |
| Rollback | Reinstall the previous desktop installer. No server or schema state to roll back. Breaks already recorded stay as normal BREAK events. |
| Phase 0 freeze | Q8 needs no VPS action, so PC-1 does not block Q8 itself. Any desktop download publishing to the VPS (`/opt/workfolio` downloads) **does** fall under the freeze and needs the owner to lift PC-1. |

## 11. Remaining blockers and next steps

1. **Blocker:** physical macOS tests (§9), especially M-1 (lid close) and M-2 (On break while locked).
2. **Blocker:** physical Windows tests (§9).
3. Rebase PR #5 on `main` `dd62da6` (or re-run CI on the merge ref) after PR #7 lands, so CI is green on the current base.
4. Owner: acknowledge L-2 (hot-corner screen saver = BREAK) and L-1 (break over-count when the app was not running at unlock).
5. Only after 1–4: take PR #5 out of draft for review. Merge and release need separate owner approval; desktop publishing to the VPS waits for PC-1 to be lifted.
