# What changes for employees: screen lock, launch at login, reports

For the desktop release that contains PR #14. **Not released yet.** Tell employees before they get it: the first change affects recorded working time on Macs.

## 1. Locking a Mac yourself is now a break

| | Before | After |
|---|---|---|
| macOS: you lock the screen (Ctrl+Cmd+Q, Apple menu › Lock Screen, Lock Screen hot corner) | Idle time; still counted as worked time | **A break**, from the lock to the unlock. **Breaks are not worked time, so worked time goes down** |
| Windows: you lock the screen (Win+L) | A break | A break (unchanged) |
| The screen locks by itself after inactivity; display sleep | Idle | Idle (unchanged) |
| Lid close, sleep, wake | Not a break | Not a break (unchanged) |
| A break you started with the button | Yours to end | Yours to end (unchanged): unlocking never ends it |

Example: clocked in 09:00 to 18:00 with a Mac locked for 45 minutes over lunch and no break started by button. Before: 9 h worked. After: 8 h 15 min worked and a 45 min break.

- You stay clocked in while the screen is locked.
- It applies while you are clocked in and activity monitoring is on for you.
- It also works offline: the times come from your computer and are uploaded later.
- A very short lock (under about 2 seconds) is ignored.
- If you are both on a break started by button and lock the screen, nothing extra is recorded.
- Breaks recorded before the release do not change.

Managers and employees see these breaks marked "(screen lock)". A wrong one can be corrected with a normal correction request.

## 2. New installations open at login

On a computer where the app is installed for the first time, it opens when you sign in. It does not clock you in. Switch it off in Settings, System Settings (Mac) or Task Manager (Windows).

**If you already have the app, nothing changes:** updating never turns this on.

## 3. Timesheet files

Exports have one more column at the end, "Screen-lock break minutes". It is part of "Break minutes", not extra. File names now start with `workfolio-timesheet-draft2_` instead of `draft1`.
