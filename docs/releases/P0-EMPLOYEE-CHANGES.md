# What changes for employees: screen lock, launch at login, reports

For the desktop release that contains PR #14. **Not released yet.** Tell employees before they get it: the first change affects recorded working time.

> **Release gate. No employee may get this version until all of these are done.** They do not block merging PR #14 or deploying the server.
>
> | Required | Who | Name | Date |
> |---|---|---|---|
> | New monitoring notice wording approved (last section) | HR/Legal | **pending** | |
> | Notice published and set as required in Settings › Monitoring | Administrator | **pending** | |
> | Employees and managers told about sections 1 to 3 | HR / management | **pending** | |
> | 66 physical tests finished: [`P0-POST-DEPLOYMENT-VALIDATION.md`](P0-POST-DEPLOYMENT-VALIDATION.md) | Testers, owner | **pending** | |

## 1. Locking your screen yourself is now a break

| | Before | After |
|---|---|---|
| macOS: you lock the screen (Ctrl+Cmd+Q, Apple menu › Lock Screen, Lock Screen hot corner) | Idle time; still counted as worked time | **A break**, from the lock to the unlock. **Breaks are not worked time, so worked time goes down** |
| Windows: you lock the screen (Win+L) | Idle time in the released app 0.2.1; still counted as worked time | **A break**, the same as on a Mac. **Worked time goes down here too** |
| The screen locks by itself after inactivity; display sleep | Idle | Idle (unchanged) |
| Lid close, sleep, wake | Not a break | Not a break (unchanged) |
| A break you started with the button | Yours to end | Yours to end (unchanged): unlocking never ends it |

Example: clocked in 09:00 to 18:00 with the computer locked for 45 minutes over lunch and no break started by button. Before: 9 h worked. After: 8 h 15 min worked and a 45 min break.

- You stay clocked in while the screen is locked. If your shift has an automatic clock-out, it still happens at its usual time, and the break ends there.
- It applies while you are clocked in and activity monitoring is on for you.
- It also works offline: the times come from your computer and are uploaded later.
- A very short lock (under about 2 seconds) is ignored.
- If you are both on a break started by button and lock the screen, nothing extra is recorded.
- **A running task timer stops at the lock**, as at any break, and does not start again by itself: start it again after the unlock.
- A lock longer than 2 hours appears to managers as a long break under "Missing clock-outs", as any long break does.
- Breaks recorded before the release do not change.

Managers and employees see these breaks marked "(screen lock)". A wrong one can be corrected with a normal correction request.

## 2. New installations open at login

On a computer where the app is installed for the first time, it opens when you sign in. It does not clock you in. Switch it off in Settings, System Settings (Mac) or Task Manager (Windows).

**If you already have the app, nothing changes:** updating never turns this on.

## 3. Timesheet files

This one starts earlier, with the **server** deployment. Tell whoever imports the files before that.

Exports have one more column at the end, "Screen-lock break minutes". It is part of "Break minutes", not extra. File names now start with `workfolio-timesheet-draft2_` instead of `draft1`.

## Before the release: the monitoring notice (administrators, HR/Legal)

The seeded activity notice that employees acknowledge (`2026-10-draft-1`) says the app records as idle when "the screen is locked". That is no longer right for a lock by hand, on either platform. Published notices cannot be edited, by design, and this release does not change them.

1. Check which notice is required now: Settings › Monitoring.
2. If it has that sentence, have HR/Legal approve new wording and publish it as a new version. Suggested: "It records when you are idle: no keyboard or mouse input for the configured time, or the screen locked by itself. If you lock the screen yourself while clocked in, that is recorded as a break until you unlock it. It never records what you type or click."
3. Make it the required version when the release goes out. **Monitoring, and with it lock detection, stays off for each employee until they acknowledge it.**

The app's own "what is recorded" list and the admin Activity page are already corrected in this release.
