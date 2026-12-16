# PR #14: review findings and fixes (2026-12-16)

Follow-up to the read-only audit of `ae5e1b7`. Two kinds of evidence are kept apart here: **automated** (simulated OS events, run by developers and CI) and **physical** (a person on a real Mac or PC). **No physical test has been run.**

## Findings

| # | Severity | Finding | State |
|---|---|---|---|
| 1 | High | Launch at login would be switched on for existing employees at upgrade: a missing `prefs.json` was taken as a new installation | **Fixed**, 10 automated tests. [`LAUNCH-AT-LOGIN.md`](../../desktop/LAUNCH-AT-LOGIN.md) |
| 2 | High | Physical macOS and Windows tests not run | **Open, deferred by the owner on 2026-12-16** to after deployment, before the desktop app reaches employees. [66 rows, all NOT RUN](../../releases/P0-POST-DEPLOYMENT-VALIDATION.md) |
| 3 | Medium | A check before attendance was loaded after a restart deleted the lock marker, so that break never ended at the unlock (found during this review) | **Fixed**, tested |
| 4 | Medium | After a missed unlock, a break the employee ended and restarted by button within 15 s was ended by the next check (found during this review) | **Fixed**, tested |
| 5 | Medium | Checklist without launch-at-login, offline, Windows Hello, Touch ID, power key, tray and powered or audio lid-close rows | **Fixed**: rows and automated coverage table added |
| 6 | Medium | CI had run against an old `main` | **Fixed**: current `main` merged in (no conflicts, no history rewritten) |
| 7 | Medium | Employees' worked time goes down for manual locks (on Windows compared with the released 0.2.1) | Intended (owner, Q8). Documented for employees: [`P0-EMPLOYEE-CHANGES.md`](../../releases/P0-EMPLOYEE-CHANGES.md). **They must be told before the release** |
| 8 | Medium | After 0039 an older API build refuses the database | By design. Documented: `docs/deployment-hostinger-docker.md` §9 |
| 9 | Low | A failed launch-at-login registration was never retried | **Fixed**: three starts |
| 10 | Low | The launch-at-login default could open System Settings unasked on macOS | **Fixed** |
| 11 | Low | Export file names said `draft1` | **Fixed** |
| 12 | Low | Q8 decision record called the work uncommitted; PR #5's audit was missing here | **Fixed**: audit commit `e714c94` carried over with its author, then a dated note added above the unchanged text |

### Second full review against `main` `14db369` (2026-12-16)

| # | Severity | Finding | State |
|---|---|---|---|
| 13 | Medium | The app's "what is recorded" list and the admin Activity page still said a locked screen is idle time. Wrong for a lock by hand | **Fixed**, tested |
| 14 | Medium | The seeded monitoring notice in the database says the same. Published notices are append-only and re-acknowledging pauses monitoring, so code must not change it | **Open, before the release** (owner, HR/Legal): steps and wording in [`P0-EMPLOYEE-CHANGES.md`](../../releases/P0-EMPLOYEE-CHANGES.md) |
| 15 | Low | Not documented: a lock break also stops a running task timer, and one over 2 hours is listed as a long break | **Documented**. Existing rules for every break, unchanged |
| 16 | Low | A new Mac installation first opened from the disk image would register that temporary place at login | **Fixed**: the default waits for the installed app. Automated test only |
| 17 | Low | QA checklists still expected IDLE for a hand lock, so a correct build would have been marked as failing | **Fixed** |

### Third review: same-account self-review of `930ed44` (2026-12-16)

Not an independent review.

| # | Severity | Finding | State |
|---|---|---|---|
| 18 | Medium | Locked in the evening, asleep, unlocked after the automatic clock-out: the app sent a BREAK_END that the server must reject. The employee got "attendance change(s) not recorded" the next morning, every time | **Fixed**: nothing is sent at or after the clock-out time. Desktop and API tests |
| 19 | Medium | `P0-EMPLOYEE-CHANGES.md` said nothing changes on Windows. The released 0.2.1 has no lock break (it came to `main` on 2026-11-19), so worked time goes down there too | **Fixed** |
| 20 | Medium | The pre-merge checklist did not say that the backup `deploy.sh` takes is unencrypted and local unless `backup.env` is loaded, nor that `--rollback` is refused after a second release | **Fixed**, after a rehearsal with the real scripts |
| 21 | Low | A lock marker left from before a switch to another device could end a break started there by hand | **Fixed**, tested |
| 22 | Low | A computer suspended within the 2 s confirmation, before its sleep notification arrives, could record the whole sleep as a break | **Fixed**, tested |
| 23 | Low | With attendance not loaded yet after a restart, the lock break ended when it loaded, not at the unlock | **Fixed**, tested |
| 24 | Low | The collector test for cancelled locks was still "idle" from an earlier step, so its last cases passed without testing anything | **Fixed**: each case proves a break was pending; removing the protection makes it fail |

### Fourth review: same-account final review of `24fdb4a` (2026-12-16)

Not an independent review. Findings 18 and 21 to 24 were checked again by putting the old behaviour back: a test fails each time. Findings 19 and 20 were checked against the 0.2.1 release branch and the deploy scripts.

| # | Severity | Finding | State |
|---|---|---|---|
| 25 | Medium | Caused by the fix for finding 18. Offline, an employee clocks out and clocks in again for a second shift: the app still used the first shift's automatic clock-out time. After that time, a hand lock started no break until the app was back online, so the locked time counted as worked | **Fixed**: the time is used only for the shift it belongs to (`lockContext`). Tested; the test fails without the fix |

Attendance, break and overtime formulas are the same as on `main`. The recorded inputs change: a hand lock is now a break on macOS, and for Windows employees on 0.2.1 (findings 7 and 19).

## Screen lock, reviewed

One code path serves both platforms (`collector.rs` → `lock-break.ts` → offline queue → API). Windows behaviour on `main` is kept, and stricter: display-off or a wake during the 2 s confirmation now cancels it. Known and unchanged: no lock detection while monitoring is off; no dedicated lid sensor; an app that is not running at the unlock ends the break at its next start.

## Migration 0039, reviewed

- One nullable column with a CHECK. On a populated 0037 database: existing breaks, indexes and triggers unchanged, cause empty, an open break still ends, old INSERTs still work, a second run does nothing (`break-cause.test.ts`).
- 0038 stays reserved: applied later, it is filled in once (`migration-order.test.ts`). No migration was edited or renumbered.
- Old desktop with new API: breaks are stored without a cause. New desktop with old API: the unknown field is dropped. Existing desktop queues get the column when opened (`queue.rs` tests). Deploy the API first.
- There is no down-migration. Going back means restoring the backup taken before, and losing what was written since.
- Never run against production or any live database in this work.

## Automated results (local, 2026-12-16, Node 24)

| Suite | Before (`ae5e1b7` + current `main`) | After |
|---|---|---|
| API | 775 / 775 | 776 / 776 |
| Shared | 180 / 180 | 180 / 180 |
| Database | 54 / 54 | 55 / 55 |
| Dashboard unit; build; smoke | 158 / 158; not run | 158 / 158; OK; 53 routes |
| Desktop TypeScript | 114 / 114 | 118 / 118 |
| Rust, on Linux | 98 passed, 11 failed, 1 ignored | 110 passed, the same 11 failed, 1 ignored |

The 11 Rust failures are screenshot tests that need macOS or Windows; nothing captures a screen on Linux, which the app does not support. The macOS and Windows jobs on the PR are the real result for Rust. For findings 1 and 3 the old behaviour was put back once: the new tests fail with it.
