# P0 post-deployment validation: 66 physical tests (screen lock = break, launch at login)

For PR #14. Companion to the [pre-merge checklist](P0-PRE-MERGE-CHECKLIST.md), [what changes for employees](P0-EMPLOYEE-CHANGES.md), the [final report](../audits/priority-p0/SCREEN-LOCK-BREAK-FINAL-REPORT.md) §10, the [Q8 audit](../audits/q8/Q8-MANUAL-SCREEN-LOCK-BREAK-AUDIT.md) §9 and [`LAUNCH-AT-LOGIN.md`](../desktop/LAUNCH-AT-LOGIN.md).

**Status: 66 of 66 NOT RUN (34 macOS, 32 Windows). Nothing here has been run on real hardware.** Automated tests (last section) use simulated OS events and do not count.

> **Decision, 2026-12-16 (project owner):** these tests are **deferred, not waived**. They no longer block merging PR #14. They are **mandatory after deployment**. This replaces the earlier rule "mandatory before merge" (Q8). The risk accepted with it: the code is merged without proof on a real Mac or PC.

## When they run

Merging deploys nothing, and deploying the server changes nothing for employees: the new lock and login behaviour is in the **desktop app**, which is released separately. That gives a safe window:

| Step | What | Gate |
|---|---|---|
| 1 | Merge PR #14 | [Pre-merge checklist](P0-PRE-MERGE-CHECKLIST.md) |
| 2 | Deploy the server (API, dashboard, migration 0039) | Separate approval, verified backup |
| 3 | **Run the 66 tests** with the new desktop build on test computers only. The release stays unpublished (`DRAFT` or `TESTING`) | This document |
| 4 | Publish the desktop app to employees, 10 to 25% first | All of "Finish" below, plus the approved monitoring notice and employee communication in [`P0-EMPLOYEE-CHANGES.md`](P0-EMPLOYEE-CHANGES.md) |

**Do not publish the desktop release to employees before step 3 is finished.** From then on a defect changes real working time.

| Group | macOS | Windows | Total |
|---|---|---|---|
| No server needed (CI "Test" installers; may also run earlier) | AM-1, 2, 3, 7, 8 | AW-1, 2, 3, 4, 5, 7, 8 | 12 |
| Connected build needed, launch at login | AM-4, 5, 6 | AW-6 | 4 |
| Connected build needed, screen lock | M-1 to M-26 | W-1 to W-24 | 50 |

## Rules when testing against the production server

Use a staging server if there is one by then. If not:

- Only a dedicated test employee, in a team of its own. Never a real employee's account or computer.
- **Attendance cannot be deleted.** The test shifts and breaks stay in the database and show in organisation reports and exports. Name the employee clearly (for example `QA-TEST`) and deactivate the account afterwards.
- **Change no organisation-wide setting for a test** (monitoring, screenshots, notices, idle threshold): it would affect every employee.
  - M-16 and W-15: use the variant "notice not accepted", with a second test employee.
  - M-18 and W-17: only if screenshots are already on. Otherwise `BLOCKED`, with that reason.
  - M-17 and W-16: give the test employee a shift of their own.
- Install the signed package by hand on the test computers. `TESTING` offers it only to devices registered by administrators.

## If a test fails

1. Stop. Keep the release unpublished. Record the exact times and evidence.
2. If it was already published: **Disable** the release (Dashboard › Desktop app updates). New devices stop getting it; installed apps keep it.
3. Fix it in a new PR and release a higher version. Installed apps never move to a lower one.
4. Repeat the failed row and every row that the fix can affect.
5. Correct wrong breaks with a normal correction. **Do not restore the database for a desktop defect**: that loses everyone's later attendance.

These stop the rollout: launch at login turned on for an existing installation or coming back after a switch-off; opening at login clocks someone in; a lock break missing, doubled or ending before the unlock; idle, sleep or a closed lid recorded as a lock break; a break started by button ended by an unlock.

## Finish

- No row is `NOT RUN` or `FAIL`. Every `BLOCKED` row has a written decision from the owner.
- Both sign-off lines at the end are filled in.

## How to record

- **Actual result / status:** `NOT RUN`, `PASS`, `FAIL` or `BLOCKED`, with what was seen. Only the person who ran the row on the device fills it in.
- **Evidence:** file name or link of the screenshot, recording or log. `PASS` without evidence does not count.
- Preconditions: **C** = the common lock-test state, **N** and **U** = the launch-at-login states, all described in Setup.

## Setup

**C, every lock test:** clocked in, activity monitoring on, notice accepted, and input (typing or mouse) within 30 s before the lock unless the steps say otherwise.

- **Build:** a build that contains PR #14.
  - macOS: a signed `.app`, or the debug app via `verify:native`.
  - Windows: the CI QA NSIS artifact (`windows-desktop` job). **Lock tests need a server:** run the `CI` workflow by hand on the PR branch with `desktop_api_url` and `desktop_dashboard_url` set to the server's addresses. That build has the production identity and is unsigned, so use it only on a test computer. Repeat at least the launch-at-login rows on the signed release candidate. The installers of ordinary push runs point at a placeholder that can never be reached; they are enough for AM-1, 2, 3, 7, 8 and AW-1, 2, 3, 4, 5, 7, 8 (skip signing in; for AW-4 and AW-5 set the Run entry by hand). AM-4, 5, 6 and AW-6 use the switch in Settings, which needs a sign-in, so they need the connected build too.
- **Data:** a synthetic test employee only, no real employee data. On the production server, the rules above apply.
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

**macOS launch-at-login rows:** drag the app to Applications and open it there. A start from the disk image applies no default, on purpose.

**N, new installation:** a computer, or a new OS user account, where this app identity never ran. Uninstalling is not enough: the data folder must not exist.

**U, upgrade:** the current released version (0.2.1) installed and started at least once, signed in, then set up as the row says, and upgraded to the new build.
- **Same identity needed:** CI's placeholder builds are the separate app "Insight Workfolio Test". To test an upgrade, take the older and the newer build from the same identity (for example the `Test` installers of a `main` push run and of PR #14's latest push run).
- Never delete the data folder of a real employee's app: it holds attendance not uploaded yet.

## macOS: screen lock (Sonoma or later; record the OS version and Mac model)

| Test ID | Platform | Preconditions | Steps | Expected result | Actual result / status | Evidence |
|---|---|---|---|---|---|---|
| M-1 | macOS | C | Type, then Ctrl+Cmd+Q. Wait 1 min. Unlock. | App shows "On break" within about 3 s; the break starts at the lock time; after unlock, "Clocked in"; admin shows "HH:MM–HH:MM (screen lock)" | NOT RUN | |
| M-2 | macOS | C | Apple menu › Lock Screen. Wait 1 min. Unlock. | Same as M-1 | NOT RUN | |
| M-3 | macOS | C; hot corner set to Lock Screen | Hot corner set to **Lock Screen**: trigger it, wait 1 min, unlock | Same as M-1 | NOT RUN | |
| M-4 | macOS | C; hot corner set to Put Display to Sleep | Hot corner set to **Put Display to Sleep**: trigger it, wait 1 min, wake and unlock | **IDLE, not a break** (owner decision 2026-12-11); no "(screen lock)" break | NOT RUN | |
| M-5 | macOS | C | No input for longer than the idle threshold, let the screen saver or display sleep lock, then unlock | IDLE, no break | NOT RUN | |
| M-6 | macOS | C | Lock, then unlock within 1 s | No break | NOT RUN | |
| M-7 | macOS | C | Five lock/unlock cycles of 10 s or more each | Exactly 5 breaks, each "(screen lock)", none overlapping | NOT RUN | |
| M-8 | macOS | C | Lock for 2 h or more (long lock), then unlock | One break spanning the lock; still clocked in; no screenshots in that span | NOT RUN | |
| M-9 | macOS | C | Lock (break shown), close the lid, wait 5 min, open, unlock | One break from lock to unlock | NOT RUN | |
| M-10 | macOS | C; no external display | Type, then close the lid immediately (no external display) | **Not claimed:** record what happens. Expected: no break. Lid detection is out of scope | NOT RUN | |
| M-11 | macOS | C | Wake from sleep into the lock screen, unlock | No break | NOT RUN | |
| M-12 | macOS | C | Lock (break shown), quit the app from Activity Monitor, relaunch it while still locked, then unlock | Break kept; it ends at the unlock (or at the first check after it, within 15 s); never backdated | NOT RUN | |
| M-13 | macOS | C | Lock (break shown), log out from the lock screen, log back in | Break ends at the time the app first sees the unlocked screen after login | NOT RUN | |
| M-14 | macOS | C; a second macOS account | Lock (break shown), fast user switch to a second account, wait 1 min, switch back and unlock | Break not ended while the other user is in front; ends at this user's unlock | NOT RUN | |
| M-15 | macOS | C; on a manual break | Start a **manual** break with the button, lock, unlock | Manual break still running after the unlock; no "(screen lock)" label | NOT RUN | |
| M-16 | macOS | C, but org monitoring OFF or notice not accepted | Org monitoring OFF (or notice not accepted): clock in, lock, unlock | No break created (owner decision); the locked time shows as "No activity record", never active or productive | NOT RUN | |
| M-17 | macOS | C; shift ends within the hour | Lock shortly before shift end, stay locked past shift end + 1 h | Auto clock-out at exactly end + 60 min closes the lock break; no unlock is fabricated. After the unlock the app shows "Clocked out", without "attendance change(s) not recorded". Run it once with the computer asleep over the clock-out time | NOT RUN | |
| M-18 | macOS | C | Any of the rows above: check the screenshot queue and the admin screenshots page | No screenshot timestamped between lock and unlock | NOT RUN | |
| M-19 | macOS | C; Mac with Touch ID | Type, then press the Touch ID / power key once (it locks the Mac). Wait 1 min. Unlock. | **Record what happens.** If the display goes off within 2 s: IDLE, no break (display sleep = IDLE, owner decision). If the display stays on: a break, as M-1. Either way one consistent record, never both | NOT RUN | |
| M-20 | macOS | C; Mac with Touch ID | No input for 60 s, then press the Touch ID / power key. Wait 1 min. Unlock. | **Record what happens**, and whether the key counts as input. Expected: no break (no input in the last 30 s) | NOT RUN | |
| M-21 | macOS | C; on battery; music playing | Type, then close the lid at once. Wait 5 min. Open, unlock. | No break, also if audio delays the sleep | NOT RUN | |
| M-22 | macOS | C; power adapter connected, no external display | Type, then close the lid at once. Wait 30 min (the Mac may wake by itself). Open, unlock. | No break, also with Power Nap wakes | NOT RUN | |
| M-23 | macOS | C | Apple menu › Sleep, wake and unlock. Three times. | No break. Sleep is not recorded as activity | NOT RUN | |
| M-24 | macOS | C; Wi-Fi off | Lock 5 min, unlock, lock 5 min, unlock. Work 2 min. Wi-Fi on. | "On break" / "Clocked in" shown while offline; after reconnecting, 2 breaks with the real lock and unlock times, "(screen lock)", none doubled | NOT RUN | |
| M-25 | macOS | C; window closed to the menu bar for 10 min | Type in another app, Ctrl+Cmd+Q. Check admin `/attendance` while locked. Wait 5 min. Unlock. | As M-1. "On break" reaches the admin while the Mac is locked; if it arrives only after the unlock, record the delay (times must still be right) | NOT RUN | |
| M-26 | macOS | C; Touch ID set up | Ctrl+Cmd+Q, wait 1 min, unlock with Touch ID. Repeat with Apple Watch if set up. | As M-1: the unlock method makes no difference | NOT RUN | |

## Windows 10 and 11: screen lock (record the build, and whether the device uses Modern Standby: `powercfg /a`)

| Test ID | Platform | Preconditions | Steps | Expected result | Actual result / status | Evidence |
|---|---|---|---|---|---|---|
| W-1 | Windows | C | Type, then Win+L. Wait 1 min. Sign in. | Same as M-1 | NOT RUN | |
| W-2 | Windows | C | Ctrl+Alt+Del › Lock | Same as M-1 | NOT RUN | |
| W-3 | Windows | C; screen saver with "On resume, display logon screen" | Screen saver with "On resume, display logon screen" after inactivity; dismiss it and sign in | IDLE, no break | NOT RUN | |
| W-4 | Windows | C | Lock, then unlock within 1 s | No break | NOT RUN | |
| W-5 | Windows | C | Five Win+L cycles | 5 breaks, none overlapping | NOT RUN | |
| W-6 | Windows | C | Win+L for 2 h or more | One break; still clocked in; no screenshots | NOT RUN | |
| W-7 | Windows | C | Win+L (break shown), Start › Sleep (or close the lid), wake, sign in | One break from lock to unlock | NOT RUN | |
| W-8 | Windows | C; run on an S3 and on a Modern Standby device | Type, then press the power button or close the lid (sleep). **Run on both an S3 device and a Modern Standby device** | No break. This is the QA-2 fix: display-off cancels the pending lock | NOT RUN | |
| W-9 | Windows | C | Win+L (break shown), end the app in Task Manager, relaunch while locked (or let the sign-in screen stay), then unlock | Same as M-12 | NOT RUN | |
| W-10 | Windows | C | Win+L (break shown), sign out, sign in | Same as M-13 | NOT RUN | |
| W-11 | Windows | C; a second Windows account | Win+L (break shown), "Switch user" to a second account, return | Same as M-14 (QA-4 fix) | NOT RUN | |
| W-12 | Windows | C; inside a Remote Desktop session | RDP session: Win+L inside the session, then disconnect RDP, reconnect | Break not ended while disconnected; ends at unlock | NOT RUN | |
| W-13 | Windows | C | A UAC prompt (secure desktop) while working | No break, no lock event | NOT RUN | |
| W-14 | Windows | C; on a manual break | Manual break, Win+L, unlock | Same as M-15 | NOT RUN | |
| W-15 | Windows | C, but org monitoring OFF or notice not accepted | Org monitoring OFF or notice not accepted | Same as M-16 | NOT RUN | |
| W-16 | Windows | C; shift ends within the hour | Lock past shift end + 1 h | Same as M-17 | NOT RUN | |
| W-17 | Windows | C | Screenshots | Same as M-18 | NOT RUN | |
| W-18 | Windows | C; Windows Hello face, fingerprint or PIN | Win+L, wait 1 min, sign in with Windows Hello. Once per method available. | As W-1: the sign-in method makes no difference | NOT RUN | |
| W-19 | Windows | C; power button set to Sleep, then to "Turn off the display" | Type, press the power button. Wait 1 min. Wake, sign in. Once per setting. | No break in either case | NOT RUN | |
| W-20 | Windows | C; window closed to the tray for 10 min | Type in another app, Win+L. Check admin `/attendance` while locked. Wait 5 min. Sign in. | As W-1. "On break" reaches the admin while the PC is locked; if it arrives only after the unlock, record the delay (times must still be right) | NOT RUN | |
| W-21 | Windows | C; laptop on battery; music playing | Type, then close the lid at once. Wait 5 min. Open, sign in. | No break, also if audio delays the suspend | NOT RUN | |
| W-22 | Windows | C; laptop on AC power | Type, then close the lid at once. Wait 30 min. Open, sign in. | No break, also if the PC wakes by itself in between | NOT RUN | |
| W-23 | Windows | C; network off | As M-24, with Win+L. | Same as M-24 | NOT RUN | |
| W-24 | Windows | C | Start › Sleep, wake and sign in. Three times, on an S3 and a Modern Standby device. | No break. Sleep is not recorded as activity | NOT RUN | |

## macOS: launch at login

Record the state in System Settings › General › Login Items, and the content of `autostart-default.json`.

| Test ID | Platform | Preconditions | Steps | Expected result | Actual result / status | Evidence |
|---|---|---|---|---|---|---|
| AM-1 | macOS | N | Install the new build, start it, sign in. Check System Settings › Login Items. Restart the computer and sign in. | Turned on once; the app opens at sign-in; the employee is **not** clocked in. `autostart-default.json` says `DONE` | NOT RUN | |
| AM-2 | macOS | U; no `prefs.json` (never changed a preference); launch at login off | Upgrade, start twice, restart the computer. | **Still off.** Nothing registered; the app does not open by itself; record says `EXISTING`. This is the audited bug | NOT RUN | |
| AM-3 | macOS | U; `prefs.json` present (one preference changed); launch at login off | As above. | Still off; preferences kept | NOT RUN | |
| AM-4 | macOS | U; launch at login on | Upgrade, start, restart the computer. | Still on, registered once, the app opens once | NOT RUN | |
| AM-5 | macOS | U; launch at login switched off in System Settings › Login Items | Upgrade, start, restart the computer. | Still off; the switch there is unchanged | NOT RUN | |
| AM-6 | macOS | After AM-1 | Switch it off in the app, restart the computer. Switch it on, then off in System Settings › Login Items, start the app twice, install the same build again. | Stays off each time | NOT RUN | |
| AM-7 | macOS | N | Start the new build and force-quit it (Activity Monitor) as soon as it appears. Start again. | Turned on once; one entry only; record says `DONE` | NOT RUN | |
| AM-8 | macOS | N; make macOS refuse the registration (for example a management profile that blocks login items) | Start. Allow it again (remove the profile). Start again. | First start: the app works normally, launch at login off, log says `[autostart] … attempt 1`, record `PENDING`. Second start: on. **Record what happens** if the OS cannot be made to refuse | NOT RUN | |

## Windows: launch at login

Record Task Manager › Startup apps, `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, and the content of `autostart-default.json`.

| Test ID | Platform | Preconditions | Steps | Expected result | Actual result / status | Evidence |
|---|---|---|---|---|---|---|
| AW-1 | Windows | N | Install the new build, start it, sign in. Check Task Manager › Startup apps. Restart the computer and sign in. | Turned on once; the app opens at sign-in; the employee is **not** clocked in. `autostart-default.json` says `DONE` | NOT RUN | |
| AW-2 | Windows | U; no `prefs.json` (never changed a preference); launch at login off | Upgrade, start twice, restart the computer. | **Still off.** Nothing registered; the app does not open by itself; record says `EXISTING`. This is the audited bug | NOT RUN | |
| AW-3 | Windows | U; `prefs.json` present (one preference changed); launch at login off | As above. | Still off; preferences kept | NOT RUN | |
| AW-4 | Windows | U; launch at login on | Upgrade, start, restart the computer. | Still on, registered once, the app opens once | NOT RUN | |
| AW-5 | Windows | U; launch at login switched off in Task Manager › Startup apps | Upgrade, start, restart the computer. | Still off; the switch there is unchanged | NOT RUN | |
| AW-6 | Windows | After AW-1 | Switch it off in the app, restart the computer. Switch it on, then off in Task Manager › Startup apps, start the app twice, install the same build again. | Stays off each time | NOT RUN | |
| AW-7 | Windows | N | Start the new build and force-quit it (Task Manager) as soon as it appears. Start again. | Turned on once; one entry only; record says `DONE` | NOT RUN | |
| AW-8 | Windows | N; deny your user "Set Value" on `HKCU\…\CurrentVersion\Run` in Registry Editor | Start. Allow it again (remove the deny entry). Start again. | First start: the app works normally, launch at login off, log says `[autostart] … attempt 1`, record `PENDING`. Second start: on. **Record what happens** if the OS cannot be made to refuse | NOT RUN | |

## Automated coverage (simulated events, not physical)

| Scenario | Automated test | Physical rows |
|---|---|---|
| Hand lock and unlock, duplicates | `collector.rs` `hand_lock_is_a_break…`; `lock-break.test.ts` "repeated lock…"; API P0 "duplicate lock events" | M-1 to M-3, M-7, W-1, W-2, W-5 |
| Inactivity, screen saver, display sleep | `collector.rs` `inactivity_is_idle…`, `suspend_resume…` | M-4, M-5, W-3 |
| Lid close with audio or on power, repeated sleep/wake | `collector.rs` `a_delayed_suspend_and_repeated_sleep_wake…` (event order only: nothing simulates audio or power) | M-10, M-21 to M-23, W-8, W-21, W-22, W-24 |
| Session switching, Remote Desktop | `collector.rs` `session_switching…`; `lock-break.test.ts` "session switch or sleep…" | M-14, W-11, W-12 |
| App restart while locked | `lock-break.test.ts` "restart while locked…", "attendance not loaded…" | M-12, M-13, W-9, W-10 |
| Offline lock and unlock | `lock-break.test.ts` "offline lock and unlock…"; API P0 "offline lock and unlock…" | M-24, W-23 |
| Windows Hello, Touch ID unlock | None possible: the OS sends the same unlock event for every method | M-26, W-18 |
| Touch ID / power key lock | None: which events and input the key produces is known only on hardware | M-19, M-20, W-19 |
| App hidden in the tray or menu bar | None: webview throttling exists only in the real app | M-25, W-20 |
| Launch at login: new, upgrade, on, off, failure, interruption | `autostart.rs`, 11 tests with a simulated OS registration | AM-1 to AM-8, AW-1 to AW-8 |

## Windows build verification (CI)

- The `windows-desktop` job in `.github/workflows/ci.yml` (windows-latest, MSVC) compiles the `cfg(windows)` code, runs clippy, `cargo test` with the Windows-only tests, and on pushes builds the unsigned NSIS installer for the rows above. It ran on PR #14: see the PR's checks.
- It is not a physical test: nobody locks, sleeps or signs in on that machine.

## Sign-off

| | Name | Date | OS / build | Verdict |
|---|---|---|---|---|
| macOS tester | | | | |
| Windows tester | | | | |
