# Screen Lock = Break: physical hardware test checklist

Companion to [`SCREEN-LOCK-BREAK-FINAL-REPORT.md`](SCREEN-LOCK-BREAK-FINAL-REPORT.md) §10. **Status: NOT RUN.** Nothing here has been run on real hardware yet. A row counts as PASS only when its evidence column is filled in by the person who ran it.

## Setup

- **Build:** a build of branch `feature/p0-startup-clockout-lockbreak` that contains these changes.
  - macOS: a signed `.app`, or the debug app via `verify:native`.
  - Windows: the CI QA NSIS artifact (`windows-desktop` job). This needs the PR/CI run, which the owner must approve.
- **Data:** a staging or throwaway API with a synthetic test employee only. No production database, no real employee data.
- **Org settings:** activity monitoring ON. The employee has accepted the monitoring notice, unless the row says otherwise.
- **macOS:** System Settings › Lock Screen › "Require password after screen saver begins or display is turned off" = **Immediately**.
- **Windows:** Settings › Accounts › Sign-in options › "If you've been away, when should Windows require you to sign in again?" = **When PC wakes up from sleep**.
- **Before each row:** clock in, and type or move the mouse within 30 s before the lock.
- **What to collect for each row:**
  1. the desktop app status before, during and after the lock;
  2. the admin `/attendance` and `/timesheets/<id>` break line (should show "(screen lock)" or not, as the row expects);
  3. the local time of lock and unlock;
  4. a screenshot or screen recording.
- **Automated harness (macOS):** `pnpm --filter @workfolio/api build && pnpm --filter @workfolio/desktop verify:native` covers rows M-1, M-5 and the sleep step. Attach its full output.

## macOS (Sonoma or later; record the OS version and Mac model)

| ID | Steps | Expected | Result | Evidence |
|---|---|---|---|---|
| M-1 | Type, then Ctrl+Cmd+Q. Wait 1 min. Unlock. | App shows "On break" within about 3 s; the break starts at the lock time; after unlock, "Clocked in"; admin shows "HH:MM–HH:MM (screen lock)" | ☐ | |
| M-2 | Apple menu › Lock Screen. Wait 1 min. Unlock. | Same as M-1 | ☐ | |
| M-3 | Hot corner set to **Lock Screen**: trigger it, wait 1 min, unlock | Same as M-1 | ☐ | |
| M-4 | Hot corner set to **Put Display to Sleep**: trigger it, wait 1 min, wake and unlock | **IDLE, not a break** (owner decision 2026-12-11); no "(screen lock)" break | ☐ | |
| M-5 | No input for longer than the idle threshold, let the screen saver or display sleep lock, then unlock | IDLE, no break | ☐ | |
| M-6 | Lock, then unlock within 1 s | No break | ☐ | |
| M-7 | Five lock/unlock cycles of 10 s or more each | Exactly 5 breaks, each "(screen lock)", none overlapping | ☐ | |
| M-8 | Lock for 2 h or more (long lock), then unlock | One break spanning the lock; still clocked in; no screenshots in that span | ☐ | |
| M-9 | Lock (break shown), close the lid, wait 5 min, open, unlock | One break from lock to unlock | ☐ | |
| M-10 | Type, then close the lid immediately (no external display) | **Not claimed:** record what happens. Expected: no break. Lid detection is out of scope | ☐ | |
| M-11 | Wake from sleep into the lock screen, unlock | No break | ☐ | |
| M-12 | Lock (break shown), quit the app from Activity Monitor, relaunch it while still locked, then unlock | Break kept; it ends at the unlock (or at the first check after it, within 15 s); never backdated | ☐ | |
| M-13 | Lock (break shown), log out from the lock screen, log back in | Break ends at the time the app first sees the unlocked screen after login | ☐ | |
| M-14 | Lock (break shown), fast user switch to a second account, wait 1 min, switch back and unlock | Break not ended while the other user is in front; ends at this user's unlock | ☐ | |
| M-15 | Start a **manual** break with the button, lock, unlock | Manual break still running after the unlock; no "(screen lock)" label | ☐ | |
| M-16 | Org monitoring OFF (or notice not accepted): clock in, lock, unlock | No break created (owner decision); the locked time shows as "No activity record", never active or productive | ☐ | |
| M-17 | Lock shortly before shift end, stay locked past shift end + 1 h | Auto clock-out at exactly end + 60 min closes the lock break; no unlock is fabricated | ☐ | |
| M-18 | Any of the rows above: check the screenshot queue and the admin screenshots page | No screenshot timestamped between lock and unlock | ☐ | |

## Windows 10 and 11 (record the build, and whether the device uses Modern Standby: `powercfg /a`)

| ID | Steps | Expected | Result | Evidence |
|---|---|---|---|---|
| W-1 | Type, then Win+L. Wait 1 min. Sign in. | Same as M-1 | ☐ | |
| W-2 | Ctrl+Alt+Del › Lock | Same as M-1 | ☐ | |
| W-3 | Screen saver with "On resume, display logon screen" after inactivity; dismiss it and sign in | IDLE, no break | ☐ | |
| W-4 | Lock, then unlock within 1 s | No break | ☐ | |
| W-5 | Five Win+L cycles | 5 breaks, none overlapping | ☐ | |
| W-6 | Win+L for 2 h or more | One break; still clocked in; no screenshots | ☐ | |
| W-7 | Win+L (break shown), Start › Sleep (or close the lid), wake, sign in | One break from lock to unlock | ☐ | |
| W-8 | Type, then press the power button or close the lid (sleep). **Run on both an S3 device and a Modern Standby device** | No break. This is the QA-2 fix: display-off cancels the pending lock | ☐ | |
| W-9 | Win+L (break shown), end the app in Task Manager, relaunch while locked (or let the sign-in screen stay), then unlock | Same as M-12 | ☐ | |
| W-10 | Win+L (break shown), sign out, sign in | Same as M-13 | ☐ | |
| W-11 | Win+L (break shown), "Switch user" to a second account, return | Same as M-14 (QA-4 fix) | ☐ | |
| W-12 | RDP session: Win+L inside the session, then disconnect RDP, reconnect | Break not ended while disconnected; ends at unlock | ☐ | |
| W-13 | A UAC prompt (secure desktop) while working | No break, no lock event | ☐ | |
| W-14 | Manual break, Win+L, unlock | Same as M-15 | ☐ | |
| W-15 | Org monitoring OFF or notice not accepted | Same as M-16 | ☐ | |
| W-16 | Lock past shift end + 1 h | Same as M-17 | ☐ | |
| W-17 | Screenshots | Same as M-18 | ☐ | |

## Windows build verification (CI)

- **Local evidence (2026-12-11):** `cargo clippy --target x86_64-pc-windows-gnu --all-targets -- -D warnings` passes on this Mac (MinGW cross-check). It type-checks all `cfg(windows)` code, but it is **not** the shipping MSVC toolchain and does not run the Windows-only tests.
- **Required:** the `windows-desktop` job in `.github/workflows/ci.yml` (windows-latest, MSVC). It runs the Windows native smoke tests and builds the NSIS QA artifact used for W-1…W-17. This needs a pushed branch or PR, which the owner must approve. **Not run.**

## Sign-off

| | Name | Date | OS / build | Verdict |
|---|---|---|---|---|
| macOS tester | | | | |
| Windows tester | | | | |
