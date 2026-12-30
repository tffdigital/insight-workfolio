# Automated Shift Email Notifications

Status: implemented locally on branch `feature/shift-email-notifications` (worktree `insight-workfolio-shift-emails`, base `main` @ `f5fdfcd`).
Not committed, not pushed, not deployed. Migration `0037_shift_notifications` has not been run against any hosted database.

## 1. What it does

Timing is the owner-approved temporary policy of 2026-12-01: clock-in 10 min before start, clock-out 10 min before end,
missed clock-out 10 min after end. Migration 0037 ships every switch **off**: the three employee reminders are switched on in Settings (audited)
only after the production mail provider and a controlled delivery are verified. The admin/HR notice stays off.

| ID | Email to the employee | When | Sent only if |
|---|---|---|---|
| SEN-01 | Clock-in reminder | 10 min before shift start | no session open, and no clock-in from 2 h before the start on |
| SEN-02 | Clock-out reminder | 10 min before shift end | clocked in to this shift and still open |
| SEN-03 | Missed clock-out reminder | 10 min after shift end | still clocked in to this shift |

All three are skipped on non-working days of the shift, organisation holidays, approved leave that covers them (full-day leave: all three; first-half leave: the clock-in reminder; second-half leave: the clock-out and missed clock-out reminders; short leave: none), inactive accounts / employment, and invalid email addresses.
Optional admin/HR missed clock-out notice: **off by default** (see §7).

## 2. Architecture and reuse

Nothing duplicates existing infrastructure:

| Need | Reused |
|---|---|
| Email delivery | `EmailService` (`apps/api/src/notifications/email.service.ts`): the configured `INVITATION_MAIL_PROVIDER` transport (Microsoft Graph / graph-delegated / mock / none), sender `MAIL_SENDER`, recipient and subject validation. No new provider, no new credentials. |
| Email layout/branding | `layout()` in `apps/api/src/notifications/templates.ts` (same header, colours, plain-text twin, HTML escaping). New: `renderShiftReminder()`. |
| Retry policy | `NOTIFICATION_MAX_ATTEMPTS` (4) and `NOTIFICATION_RETRY.backoffMs` (1 min, 5 min, 30 min), `sanitize()`, `MailError.permanent`. |
| Shift maths | `occurrenceOn` / `shiftOccurrence` / `autoClockOutPlan` / `wallToUtc` (`packages/shared/src/shifts.ts`): IANA zone, overnight, DST. `occurrenceOn` is now exported. |
| Scheduler | Same pattern as `AutoClockOutService` / `NotificationsService`: in-process `setInterval` (60 s, `unref`), catch-up run at start, reentrancy flag, off under `NODE_ENV=test`. |
| Admin/HR recipients | The existing `MISSING_CLOCK_OUT` notification rule (`NotificationRulesService.recordMissingClockOut`): its recipient list, mode (Off / Immediate / Daily digest) and dedupe. |
| RBAC / audit | `@RequirePermission("settings:manage")` (as the notification settings), `accountAudit()` with the new action `SHIFT_NOTIFICATION_SETTINGS_UPDATED`. |

Why a new table instead of `notification_events`/`notification_deliveries`: the spec needs a SKIPPED state with a reason, a full
eligibility re-check immediately before every send attempt, and an expiry window. The existing queue has none of these and is
used by every other notification; changing it would risk existing behaviour.

New code:

- `packages/shared/src/shift-notifications.ts`: types, timing table, `reminderPlan`, `shiftReminderKey`, `dueShiftReminders` (pure).
- `apps/api/src/shifts/shift-reminders.service.ts`: `ShiftRemindersService`, the engine (`tick` → `plan` + `process`, `revalidate`).
- `apps/api/src/shifts/shift-notifications.service.ts` / `.controller.ts`: settings and history API.
- `apps/dashboard/src/components/shift-reminders-card.tsx`: shown on Settings → Email & notifications.

## 3. Notification lifecycle

```
plan (every tick)                       process (same tick)
  due now and in window? ── no ──> nothing
        │ yes
  INSERT … ON CONFLICT(idempotency_key) DO UPDATE … WHERE SKIPPED as SHIFT_CHANGED/NO_SHIFT (re-arm), else no-op  ──>  PENDING
                                                           │ claim: UPDATE … SET PROCESSING WHERE status='PENDING' (rowsAffected = 1)
                                                           ▼
                                                      PROCESSING ── revalidate (fresh state) ── ineligible ──> SKIPPED (+ reason)
                                                           │ eligible
                                                           ├─ sent ─────────────────────────────> SENT (sent_at, provider_message_id)
                                                           ├─ transient error, attempts < 4 ──> PENDING (next_attempt_at = now + backoff, last_error)
                                                           └─ permanent error / attempts used ─> FAILED (last_error)
  retry reaches its expiry ─────────────────────────────────────────────────────────────────────> FAILED (skip_reason EXPIRED, last_error kept)
  PROCESSING for > 10 min (API died mid-send) ─────────────────────────────────────────────────> FAILED ("Interrupted…", never re-sent)
```

## 4. Database schema (migration `0037_shift_notifications`, additive)

`shift_notification_settings`: single row (`id = 1`), created by the migration.

| Column | Default |
|---|---|
| `clock_in_reminder`, `clock_out_reminder`, `missed_clock_out_reminder` | 0 (off until enabled in Settings) |
| `admin_missed_clock_out` | 0 (off) |
| `updated_by`, `updated_at` | null, migration time |

`shift_notifications`: one row per reminder.

| Column | Meaning |
|---|---|
| `id` | UUID |
| `idempotency_key` UNIQUE | `TYPE:employeeId:anchorInstant` (anchor = shift start for SEN-01, shift end otherwise) |
| `employee_id`, `type`, `occurrence_date` | employee, reminder type, local date (shift zone) the shift starts on |
| `shift_start_at`, `shift_end_at`, `shift_timezone` | the occurrence as queued (UTC ISO) |
| `scheduled_at`, `expires_at` | when due, and when no longer worth sending |
| `status` | PENDING / PROCESSING / SENT / SKIPPED / FAILED |
| `skip_reason` | DISABLED, NO_SHIFT, SHIFT_CHANGED, HOLIDAY, ON_LEAVE, EMPLOYEE_INACTIVE, INVALID_EMAIL, ALREADY_CLOCKED_IN, NOT_CLOCKED_IN, ALREADY_CLOCKED_OUT, EXPIRED |
| `attempts`, `next_attempt_at` | send attempts (skips do not count), next try |
| `sent_at`, `provider_message_id` | provider acceptance |
| `last_error` | sanitized provider error, ≤ 300 chars, never credentials |
| `created_at`, `updated_at` | ISO-8601 UTC TEXT, the repository convention |

CHECKs: `expires_at > scheduled_at`, SENT ⇒ `sent_at`, SKIPPED ⇒ `skip_reason`, enumerated type/status.

Indexes: `(status, next_attempt_at)` (queue), `(employee_id, scheduled_at)`, `(scheduled_at)` (history).

Retention: rows older than 365 days are deleted, the same period as the notification log.

**Reversibility.** The repository's migrations are append-only, with no down migrations, and an older build refuses a database that has unknown migrations applied.
To roll back, restore the pre-deploy backup (the standard path in `docs/database-operations.md`).
In an emergency, the manual inverse is below; it also needs the `schema_migrations` row removed, and only the owner should run it:

```sql
DROP TABLE shift_notifications;
DROP TABLE shift_notification_settings;
```

## 5. Scheduler behaviour

- One 60 s tick per API process, plus a catch-up tick at start. Each tick runs `plan(now)` then `process(now)`, at most 50 sends per tick. Errors are logged and never thrown.
- **Polling cost:**
  - `plan` makes one read of `employee_shifts` (one row per employee), joined to profile and user, and one write batch of new rows.
  - `process` reads the `(status, next_attempt_at)` index.
  - Nothing runs per employee when nothing is due.
- **Restart and downtime:** PENDING rows persist and are sent on the next tick. A reminder whose window passed during downtime is not queued afterwards, or a queued one is SKIPPED/EXPIRED. An outage never produces a burst of late reminders.

Windows:

| Reminder | Due | Window |
|---|---|---|
| SEN-01 | start − 10 min | 25 min (until 15 min into the shift) |
| SEN-02 | end − 10 min | 10 min (until the shift end) |
| SEN-03 | end + 10 min | 60 min |

## 6. Timezone, eligibility and shift-change rules

- **Timezone:** times come from the shift's own IANA zone (`employee_shifts.timezone`, which defaults from the employee profile), never the server's.
  - Overnight shifts (end < start) end on the next local day.
  - A time skipped by spring-forward resolves forward; a repeated fall-back time resolves to its first occurrence (`wallToUtc`).
  - Emails show local times with the zone name.
- **Working days:** the shift's `workdays` are the days a shift starts on. Non-working days are never queued.
- **Holiday:** a `holidays` row on the occurrence date (the organisation-wide date, read in the shift's zone).
- **Leave:** an APPROVED leave request covering the occurrence date with portion `FULL_DAY`, or `FIRST_HALF` for SEN-01, or `SECOND_HALF` for SEN-02 and SEN-03 (`shift-reminders.service.ts`; changed by the leave management work, M-7).
- **Attendance attribution:** the app's existing rule. A session belongs to the first shift occurrence whose scheduled end is after its clock-in (`shiftOccurrence`).
  - SEN-01 is an exception. It is skipped if any session is open, or if a clock-in exists from 2 h before the shift start on.
    It does not use occurrence attribution, so a short overtime session after yesterday's end does not suppress today's reminder.
  - SEN-02 and SEN-03 need an open session belonging to this occurrence.
  - Manual corrections are just session rows, so a correction approved before the send is honoured.
- **Shift changed or removed:** before every attempt, the current shift is recomputed for the occurrence date.
  - If the anchor instant moved (start/end/zone change) or the day stopped being a workday, the row is SKIPPED/SHIFT_CHANGED.
  - The next `plan` queues a new key for the new time, if it is still in its window.
  - A removed shift gives NO_SHIFT.
- **Auto clock-out interplay:** SEN-02 and SEN-03 mention the automatic clock-out time when it is still ahead.
  - If the automatic clock-out time (end + grace, or the latest break if later, the same time `AutoClockOutService` uses) has passed, SEN-03 is skipped as ALREADY_CLOCKED_OUT, even if the worker has not closed the session yet (grace of 10 min or less).

## 7. Configuration

- **Settings → Email & notifications**, card "Shift email reminders": four switches plus the latest 20 records and a 7-day summary.
- **API** (all `settings:manage`):

| Method and path | Purpose |
|---|---|
| `GET /api/v1/shift-notifications/settings` | read the switches |
| `PUT /api/v1/shift-notifications/settings` | body `{clockInReminder, clockOutReminder, missedClockOutReminder, adminMissedClockOut}`; audited as `SHIFT_NOTIFICATION_SETTINGS_UPDATED` |
| `GET /api/v1/shift-notifications?status=&type=&employeeId=&page=&pageSize=` | history: newest first, with attempts, next try, skip reason and last error, plus a 7-day status summary |

- **Admin/HR missed clock-out:** emails to admins/HR are governed by the **existing** *Missing clock-out* notification rule.
  - That rule is Off by default. Its recipients are active Admins / team heads, validated by the server.
  - The rule already fires on its own, from the attendance anomaly check (8 h + 2 h grace); that behaviour is unchanged.
  - The new switch "Flag missed clock-outs to admins at shift end" (off by default) adds a shift-based trigger at end + 10 min into the same rule.
  - Both triggers share the dedupe key `MISSING_CLOCK_OUT:employee:date`, so admins get at most one notice per employee per day.
  - No admin is emailed unless an admin turns that rule on and names recipients.
- **Environment:** nothing new. Email needs the existing `INVITATION_MAIL_PROVIDER`, `MAIL_SENDER`, `MAIL_GRAPH_*` (or the OneDrive connection for `graph-delegated`) and `DASHBOARD_URL`.
  - With provider `none`, rows are recorded as FAILED ("No email provider is configured") and nothing is emailed.

## 8. Security

- No credentials are read or stored by this feature. `last_error` is sanitized (`sanitize()` redacts token-like strings).
- Logs carry ids, type, attempt count and status: no addresses or names. Provider errors go only to `last_error` (sanitized). Unexpected database errors are logged with their message, as elsewhere in the API.
- The recipient is always the employee's own account email, from the database. It is validated (`emailSchema`, no whitespace or separators), and no API input can choose a recipient.
- Settings and history need `settings:manage`. Employees cannot read other employees' reminder records.
- **Spam bounds:**
  - at most one email per type, employee and shift time (UNIQUE key on the anchor instant); a changed shift time is a new reminder;
  - at most 4 attempts, with backoff;
  - an expiry window;
  - at-most-once on interrupted sends.

## 9. Deployment requirements (owner approval required; not done)

1. Review and merge the branch (not done).
2. Deploy with `deploy/scripts/deploy.sh <sha> --migrate`. It backs up the database and applies pending migrations (`0037_shift_notifications` is additive), then activates. The production API never migrates at startup, and it refuses to start while a migration is pending. After 0037, an older build refuses this database, so rollback means restoring the pre-deploy backup.
3. Confirm the production mail provider is configured. Otherwise every reminder is recorded as FAILED.
4. After the deploy, all switches are off. Verify the mail provider and a controlled delivery, then switch the three employee reminders on in Settings. The admin switch stays off.

## 10. Test results

Final local run, 2026-12-01 (macOS, Node 26, in-memory/temp-file SQLite, mock mail provider; no real email sent):

| Check | Result |
|---|---|
| `pnpm lint` | pass |
| `pnpm typecheck` | pass |
| `pnpm --filter @workfolio/shared test` | 148 / 148 (includes 9 new) |
| `pnpm --filter @workfolio/database test` | 52 / 52 (includes 1 new; 3 migration-list tests updated) |
| `pnpm --filter @workfolio/api test` (full) | 751 / 751 (includes 35 new in `test/shift-notifications.e2e.test.ts`) |
| `pnpm --filter @workfolio/dashboard test:unit` | 120 / 120 |
| `NEXT_PUBLIC_API_URL=http://localhost:4000 pnpm build` | pass |
| Dependencies | none added |

**Timing-sensitive tests not touched by this feature.**
- `activity-policy.e2e.test.ts` asserts wall-clock limits.
  - In the first full run it failed 1 test ("summary took 4231 ms").
  - In one standalone run it failed 2 ("summary took 18012 ms", "batched writes"). The load average was 138 at that time.
  - It passed 8 / 8 in every other standalone run and in the final full run.
- `database.test.ts` "monitoring policy history" (10 s limit) failed once under parallel load and passed on rerun.

These are reported, not skipped. CI on the PR is the clean-machine reference.

## 11. Known limitations and open owner decisions

- **Partial-day leave** (changed 2026-12-09 by the leave management work, M-7): FIRST_HALF suppresses the clock-in reminder, SECOND_HALF the clock-out and missed clock-out reminders (and with them the shift-based admin notice), SHORT nothing. An employee on second-half leave who forgets to clock out gets no reminder (audit F-14, docs/leave-management/FINAL-INDEPENDENT-AUDIT.md §7).
- **Holidays and leave apply to the reminders only.** Automatic clock-out (existing) still ignores them; that behaviour is unchanged.
- **Interrupted sends are at-most-once.** A send interrupted by a crash is marked FAILED, never re-sent, so that reminder may be lost rather than duplicated.
  - If the provider accepted the email but recording SENT failed, the row is also marked FAILED ("Interrupted…").
  - The API log keeps "Shift reminder sent but not recorded" for that row's id.
- **Non-mail errors are retried.** Errors before the send (for example a busy database) are retried within the same 4 attempts.
- **2-hour clock-in cut-off.** A session that started more than 2 h before the shift and closed before it does not suppress the clock-in reminder (for example 06:30–08:00 for a 09:00 shift).
- **Resolved: changed-and-restored shift.** A reminder SKIPPED only as SHIFT_CHANGED or NO_SHIFT is re-armed (same row, same key) when the same occurrence is due again inside its window.
  - It never sent (the skip happens before any send), and `attempts` is kept, so the 4-attempt cap still holds.
  - SENT, FAILED and other SKIPPED rows are never re-armed.
- **Resolved: missing settings row.** A trigger refuses deleting the single settings row.
  - If it were missing anyway, the engine queues nothing and records queued rows as SKIPPED/DISABLED.
  - GET settings reports every switch off, and PUT recreates the row.
- **Repeated planning writes.** `plan` re-attempts the insert of each due reminder once a minute for its window; these are no-op `ON CONFLICT` writes. Fine at this organisation's size; filter known keys first if it grows.
- **Admin notice depends on the employee reminder.** The shift-based admin trigger runs only when the missed clock-out reminder is on. It is not raised when the employee is skipped (holiday, leave, inactive, invalid email, already clocked out). The existing anomaly-based MISSING_CLOCK_OUT producer still applies.
- **Network timeouts are at-least-once.** A provider timeout after the email was actually accepted is retried, as in the existing notification queue, so a rare duplicate is possible. Crash recovery stays at-most-once.
- **Throughput.** At most 50 sends per tick (one per minute). A very large shared shift could let a 10-min clock-out window expire before every email goes out. Not a concern at the current size.
- **Fixed timings.** Offsets (10 / 10 / 10 min) and windows are constants (`SHIFT_REMINDER_TIMING`), not settings.
- **No employee opt-out.** There is no per-employee opt-out, and no per-team switch.
- **Delivery depends on the provider.** With `graph-delegated`, an expired OneDrive authorisation stops these emails, as it does all others.
- **Deferred policy decisions** (owner, 2026-12-01: keep the current behaviour for now; each is a future, configurable decision):
  - Partial-day leave: only approved FULL_DAY leave suppresses reminders. *Superseded 2026-12-09 by the leave management change (docs/leave-management/IMPLEMENTATION-PLAN.md §4, M-7): reminders now follow the leave portion (see the first point of this section).*
  - Admin/HR recipients: the admin missed clock-out switch stays off.
  - Clock-in cut-off: a clock-in from 2 h before the start counts as clocked in.
  - Timings and windows: constants today, could become settings.
