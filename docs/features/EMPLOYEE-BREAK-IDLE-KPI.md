# Employee dashboard: live Break time + Idle Time KPI

Branch `feature/employee-break-idle-kpi` (base `main` @ `f5fdfcd`). Employee dashboard `/my`, "Today" KPI row.

## KPI row

| # | Before | After |
|---|---|---|
| 1 | Attendance now | Attendance now |
| 2 | Current shift (net of breaks) · "Breaks Xh YYm" (frozen at page load) | Current shift (net of breaks) · "Breaks Xh YYm" (live) |
| 3 | Active Time | Active Time (unchanged) |
| 4 | Shifts today | **Idle Time** |
| 5 | Breaks today (completed shifts) | Breaks today (completed shifts) |

## Current shift and Breaks

- Source of truth: `GET /attendance/current` → the open `attendance_sessions` row and its `break_sessions` (manual
  breaks and Windows lock breaks are the same rows; there is no other break source). Unchanged API.
- `Current shift = elapsed since clock-in − breaks`, `Breaks = Σ breaks of the open shift` (an ongoing break is
  measured to now), via the existing shared `attendanceTotals` (break total capped at elapsed, so never counted
  twice; the DB already forbids overlapping breaks and more than one open break per session).
- "Now" is the server's clock: `serverTime` of the latest response + time elapsed since it arrived. The dashboard
  polls `/attendance/current` every 30 s (while the tab is visible, immediately on return/reconnect) and recomputes
  every second while a shift is open. Each poll replaces the snapshot, so nothing accumulates or drifts.
- Clock-out: the next poll returns no open session → "No open shift"; the completed shift's breaks appear in
  "Breaks today (completed shifts)", whose timesheet is now polled on the same 30 s cadence.

## Idle Time

- `GET /activity/me` gains an additive field `idleTime: IdleTimeSnapshot`
  `{ date, dayStart, dayEnd, idleMs, observedUntil, serverTime }` (existing fields unchanged).
- `idleMs` = stored `activity_intervals` of kind `IDLE` for the caller only, overlapping the employee's local day
  (profile time zone; DST-aware `zonedToUtc` midnight bounds), **merged** (overlaps/duplicates count once) and
  **clipped** to the day window and to clocked-in, non-break segments (`clockedInSegments`). So:
  ACTIVE never counts; break time never counts (even IDLE stored before a late-synced break); an overnight
  interval counts only its part inside today.
- Live part (client, shared `liveIdleMs`): only while the server says the employee is IDLE now (fresh device
  report, `deriveLiveStatus`), add the stretch since `max(liveSince, observedUntil, dayStart)` measured to
  `serverTime`, plus local seconds since the response (capped at `LIVE_STATUS_STALE_MS`), never past `dayEnd`.
- Only authoritative records are used: stored IDLE intervals and the device's reported current state. Idle is
  never inferred from missing activity. Unobserved time is not idle.

## Isolation

Both endpoints resolve the employee from the session (`attendanceTarget(user)` / `employeeIdFor(user)`);
`?employeeId=` is ignored on `/activity/me`. New SQL filters `employee_id = ?` on that id. No permission change.

## Compatibility

Additive API field; existing `/activity/me` consumers (dashboard, desktop) are unaffected. A dashboard deployed
before the API shows "—" / "Not available yet" on the Idle Time card instead of failing.

## Database

No migration. Uses existing indexes on `activity_intervals (employee_id, started_at|ended_at)`.

## Known limitations

- macOS screen lock is IDLE on current `main` (lock → BREAK is PR #5, unmerged), so a macOS lock counts as idle
  until that ships. Windows lock breaks only appear after the desktop syncs its queue (≤ ~1 min online).
- Ongoing idle shown live only while the desktop reports IDLE; if the device is offline/stale (UNKNOWN) the card
  shows stored idle only until intervals upload.
- "Application activity today → Idle" lower on the page is a different, unpolled aggregate (day-clipped, not
  break-clipped) and may differ from the Idle Time card.
- Pre-existing (PR #4, not changed here): `liveActiveMs` caps the whole unsynced active stretch at 3 min, so
  Active Time can pause at +3m until the next 15-min chunk uploads during long uninterrupted work.
