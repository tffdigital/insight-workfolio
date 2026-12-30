# Leave and short-leave requests (F10)

> **Updated 2026-12-09 (leave management, migration 0038):** this page describes the original F10
> workflow of 2026-10-30. The owner has since set a leave policy, and the workflow now has accrual,
> paid/unpaid splits, Super Admin-only decisions, revoke and edit, notifications, an audit trail and an
> effect on attendance. The table below shows the current behaviour; the full rules (B1–B20) are in
> [leave-management/IMPLEMENTATION-PLAN.md](leave-management/IMPLEMENTATION-PLAN.md).

The employee asks for time off in the desktop app or on `/my/leave`, a **Super Admin** approves or
rejects it in the dashboard, and both see the result and its history. F10 itself was policy-neutral: no
leave types, balances, accrual, paid/unpaid treatment or attendance effect.

## Audit before this feature (2026-10-30)

| Question | Finding |
| --- | --- |
| Leave tables, routes or UI | None (migrations 0001–0009; no leave, holiday or absence code in the API, dashboard or desktop) |
| Related existing data | `employee_profiles.employment_status` allows `ON_LEAVE`: a manual admin flag on the employee form with no workflow. Left unchanged and never set automatically |
| Closest pattern | Attendance corrections (0003): employee request, review by a *different* admin, decided once, immutable, never deleted. Reused here |

## Business decisions (F10 open list, now answered)

| Decision | Current behaviour (2026-12-09) |
| --- | --- |
| Leave types (annual, sick, unpaid, …) | Leave types exist as categories (name and active). Their old per-type allowances and `paid` flag are no longer enforced (B16). Admins and Super Admins can create and change them (`leave:manage`; whether this should be Super Admin only is an open owner decision, audit F-06) |
| Paid or unpaid treatment | Days beyond the available balance are recorded as unpaid. The paid/unpaid split is stored at approval (`paid_days`, `unpaid_days`) and shown in the apps and the audit log (B5, B6). Nothing is sent to payroll |
| Annual allowance, accrual, balances | 1 day accrues each calendar month; no borrowing from future months (B1, B3). Balances are shown to the employee and, read-only, to admins and team heads |
| Carry-forward | Unused days carry forward within the calendar year and reset on 1 January (B2). Super Admins can add signed balance adjustments (B18) |
| Half-day definition (which hours, how long) | Recorded as "first half" or "second half" only. Because the hours are undefined, a half day and a short leave on the same date count as overlapping |
| Short-leave rules (minimum, maximum, how many per month) | One date, at most 2 hours, end after start, no overnight; at most 2 short leaves per month (pending and approved count). Short leave never uses days (B8) |
| Holidays and weekly offs | Holidays and non-workdays under the enabled work schedule count 0 days (B4) |
| Retroactive requests | Allowed within 366 days of today (sanity limit, not policy) |
| Cancellation and modification | The employee can cancel only while pending. A Super Admin can **revoke** approved leave (reason required) or **edit** a pending or approved request, which supersedes it with a new row (B12, B13) |
| Approval roles and delegation | **Super Admin only** (`leave:decide`): approve, reject, revoke, edit, record leave for an employee, history imports and balance adjustments. Nobody decides leave on their own profile (service and database trigger), so a Super Admin's own leave needs another Super Admin. Admins and team heads (their teams) read only. No delegation or escalation (B10, B11; [roles.md](roles.md)) |
| Notifications | `LEAVE_REQUESTED` to every Super Admin; `LEAVE_DECIDED` (approved, rejected, revoked, edited) to the employee. Never the reason (B19; [notifications.md](notifications.md)) |
| Effect on attendance and timesheets | Approved leave sets the daily status by portion: full day ON_LEAVE; half days and short leave are partial days, with lateness and absence judged around the leave (plan §4). Monthly totals carry fractional leave and absent days. Clock-in is not blocked and clock records are never changed |
| Reason field | Optional, at most 500 characters, visible to the employee, all admins and the employee's team heads. The form asks for no medical or other sensitive details. Never in emails or the audit view. Retention of reasons is not defined |

## Design

- **Data:** `leave_requests` (migration `0010_leave_requests`, additive). Dates are local dates in
  the employee's time zone; `portion` is `FULL_DAY` (start to end date), `FIRST_HALF`,
  `SECOND_HALF` (one date) or `SHORT` (one date with `HH:MM` start and end times).
- **Statuses (F10):** `PENDING` → `APPROVED` or `REJECTED` (an admin who is not the requester) or
  `CANCELLED` (the requester only). Since 0038 only a Super Admin decides, and `REVOKED` and
  `SUPERSEDED` were added (plan §3). CHECK constraints enforce who may decide; a trigger allows
  exactly one decision and no change to the request; deletes are refused.
- **History:** the row is the audit record: who asked and when, who decided, when and the
  optional note. The API returns it as `history` (`SUBMITTED`, then the decision). Logs carry ids
  and the status only, never the reason or note.
- **Overlap:** a new request is refused (409) if it overlaps the employee's own pending or approved
  request: two halves of one date and short leaves at different times do not overlap. Checked under
  the per-process employee lock and, since 0038, by the `leave_requests_overlap` database trigger.
- **Validation (server, shared schema):** real dates, end not before start, at most 366 dates, one
  date for halves and short leave, times only for short leave, end time after start, no unknown
  fields (so no `employeeId`; an optional `leaveTypeId` is accepted), dates within 366 days of today in the employee's zone.
  The desktop form checks the same schema first.

### API (`/api/v1/leave`)

| Route | Permission | Who |
| --- | --- | --- |
| `POST /leave` | `leave:request` | Employees and admins with an employee profile; always for themselves (admin without a profile: 403) |
| `GET /leave`, `GET /leave/:id` | `leave:request` | Employees: own only (another id 404). Admins: all; team heads: their team's members; filter by `status`, `employeeId`, or `mine=true` for the caller's own (resolved from the session) |
| `POST /leave/:id/approve`, `/reject` | `leave:decide` (Super Admin only since 0038; was `leave:review`) | Not on the decider's own profile (403); once (409); optional `note`. Revoke, edit, record-on-behalf, imports and adjustments: see plan §5 |
| `POST /leave/:id/cancel` | `leave:request` | The requester only (others 403 or 404); pending only (409) |

### Interfaces

- **Desktop "Leave" tab:** form (full days, first or second half, part of a day), time-zone hint,
  sensitive-details hint, loading, empty, success, invalid, overlap, offline and error states;
  "My leave requests" with status, reason, decision and note; two-step cancel (no blocking dialog).
- **Dashboard "Leave" page:** Pending / Approved / Rejected / Cancelled / Revoked / Superseded / All, each request with the
  reason and its history, approve or reject with an optional note; own requests cannot be decided.
  Since 0038 only Super Admins see the decision buttons; the page also has Calendar, Balances, Summary
  and History import tabs (see the test report in `leave-management/`). An approved request keeps the
  paid/unpaid split stored at approval, month by month: adding a holiday or changing the work schedule
  later never refunds or re-splits it (audit F-01); a correction is a Super Admin edit or revoke.

## Verification (2026-10-30, this Mac, synthetic data)

| Layer | Kind | Result |
| --- | --- | --- |
| Shared schema, overlap rule, wording | Unit | 3 tests (in shared 40/40) |
| Database constraints and triggers | Unit (in-memory libSQL) | 1 test (in database 11/11) |
| API | In-process API, in-memory DB (`leave.e2e.test.ts`) | 7/7: full, half and short; 15 invalid inputs; UTC+14 vs UTC−11 date window; overlaps; approve, reject, cancel, double and concurrent decisions; isolation and authorization; attendance unchanged |
| Desktop form rule | Unit | 1 test |
| Desktop Leave tab + dashboard Leave page | Headless Chrome (Vite front end, dashboard production build, real API) `verify:leave` | 24/24 |

**Not verified:** the Leave tab inside the packaged Tauri window; Windows; a production host or
Turso; several API instances at once.

## Holiday import from CSV or Excel (W39)

Admins import holidays on **Holidays → Import from a CSV or Excel file**. The API takes one format,
`POST /api/v1/holidays/import` with `{ csv }` (`date,name` per line, all-or-nothing, dates that
already have a holiday are skipped); the server validates every import.

An Excel `.xlsx` file is converted to that CSV in the browser
(`apps/dashboard/src/lib/xlsx-holidays.ts`, no library): the ZIP central directory is read, entries
are inflated with the native `DecompressionStream("deflate-raw")`, and the first sheet of
`xl/workbook.xml` (via `xl/_rels/workbook.xml.rels`) is read together with `xl/sharedStrings.xml`.

- Column A is the date, column B the name. The first row is skipped when column A is not a date (a header).
- Dates: Excel date cells (serial numbers; 1900 system including its non-existent 1900-02-29, which is
  rejected, and the 1904 system when `workbookPr date1904` is set), `YYYY-MM-DD` text, or
  day/month/year text. Day/month text where both parts are 12 or less and differ (e.g. `3/4/2026`) is
  rejected as ambiguous; write it as `YYYY-MM-DD` or use a date cell.
- Any bad row (not a date, ambiguous, impossible date, missing name, error cell such as `#VALUE!`,
  duplicate date) is listed as `Row N: …` with the spreadsheet row number, and nothing is uploaded.
- Old `.xls` (Excel 97–2003) files are refused: save them as `.xlsx` or CSV. Not supported: ZIP64,
  password-protected workbooks, sheets other than the first.

Checks: `node --test apps/dashboard/src/lib/xlsx-holidays.test.mjs` (fixtures generated in the test)
and `node apps/dashboard/scripts/verify-xlsx.mjs` (real API on :4214, `next dev` on :3214, headless
Chrome on :9514; uploads a generated `.xlsx` through the file input). Run after
`pnpm build:packages && pnpm --filter @workfolio/api build`.
