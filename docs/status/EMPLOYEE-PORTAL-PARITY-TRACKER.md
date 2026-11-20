# Employee portal parity tracker

Branch: `feature/employee-portal-reference-parity` (from `744b01af1f0bdf0e99ff4b4588cf662fbe4e7ad5`). See EMPLOYEE-PORTAL-PARITY-AUDIT.md for the evidence behind each item.

Status values: TODO · IN PROGRESS · DONE (implemented and verified by tests) · DEFERRED · EXCLUDED

| ID | Description | Priority | Depends on | Affected files | Acceptance criteria | Tests | Status |
|---|---|---|---|---|---|---|---|
| PP-01 | Self-service password change | P1 | none | `packages/shared/src/schemas.ts`, `packages/shared/src/audit.ts`, `apps/api/src/auth/auth.controller.ts`, `apps/api/src/auth/auth.service.ts`, `apps/dashboard/src/components/change-password-card.tsx`, `apps/dashboard/src/app/my/profile/page.tsx`, `apps/dashboard/src/app/(admin)/account/page.tsx` | Signed-in user enters current + new + confirm; wrong current → 400, nothing changes; success → hash replaced, other sessions revoked, current session kept, `PASSWORD_CHANGED` audit row and notification; per-user rate limit; new password must differ | API test: wrong current, success (can log in with new and not old), other sessions revoked, audit row, 429 after 10 guesses; dashboard form check (mismatch / same / short) | DONE |
| PP-02 | Employee holiday calendar | P1 | none | `apps/api/src/holidays/*`, `packages/shared/src/holidays.ts`, `apps/dashboard/src/app/my/holidays/page.tsx`, `apps/dashboard/src/components/my-nav.tsx`, `apps/dashboard/scripts/{smoke,verify-my-panel,verify-web-app}.mjs` | Any employee can list holidays for a year (date, name, weekday); no creator identity; admin routes unchanged; nav item "Holidays" under Time | API test: employee 200 without `createdBy`, admin route still 403 for employees | DONE |
| PP-03 | Period presets in `RangePicker` | P1 | none | `apps/dashboard/src/components/range-picker.tsx` | Buttons: Today, Yesterday, This week, Last week, Last 7 days, This month, Last month; ranges computed in the employee's zone; clipped to `maxDays` | Unit test of the preset ranges (month ends, year boundary) | DONE |
| PP-04 | "My work" period overview on `/my` | P1 | PP-03 | `apps/api/src/employees/analytics.controller.ts`, `apps/api/src/employees/analytics.service.ts`, `apps/dashboard/src/app/my/_components/my-work.tsx`, `apps/dashboard/src/app/my/page.tsx` | `GET /employees/me/analytics` returns only the caller's data (no id parameter); KPI cards: total worked, active, productive %, idle %; for one day also clock-in / clock-out; per-day bar chart; default period Today | API test: employee gets own analytics, no audit row; `:id/analytics` still 403 for employees | DONE |
| PP-05 | Per-day active / idle in timesheet view | P2 | PP-04 | `apps/dashboard/src/app/my/_components/my-work.tsx` | Day table: date, first in, last out, worked, break, active, idle | Covered by PP-04 API test (days carry active/idle) + typecheck | DONE |
| PP-06 | Leave history Upcoming / Past | P2 | none | `apps/dashboard/src/app/my/leave/page.tsx` | Tabs with counts; upcoming = end date ≥ today in the employee's zone | Typecheck + lint | DONE |
| PP-07 | Timesheet column chooser | P3 | none | n/a | n/a | n/a | DEFERRED |
| PP-08 | Leave filters (type / month) | P3 | none | n/a | n/a | n/a | DEFERRED |
| PP-09 | Per-day category split in chart (productive/neutral/unproductive/untracked) | P3 | PP-04 | `packages/shared/src/employee-analytics.ts`, activity service | Daily category minutes | n/a | DEFERRED |
| PP-X1 | Manual Time ledger | n/a | n/a | n/a | Covered by attendance corrections | n/a | EXCLUDED |
| PP-X2 | Profile photo upload | n/a | n/a | n/a | Privacy / storage scope | n/a | EXCLUDED |
| PP-X3 | Organisation / team switcher, live chat | n/a | n/a | n/a | Outside product scope | n/a | EXCLUDED |

## Verification (2026-11-20)

- API: `apps/api/test/employee-portal-parity.e2e.test.ts` (7 tests: PP-01, PP-02, PP-04); full API suite 691/691.
- Dashboard: `test/range-presets.test.ts` (PP-03), `test/employee-portal-parity.test.tsx` (PP-01 form, PP-04/05 widgets); full unit suite 123/123, production build + smoke 54 routes.
- Browser (local, synthetic data): `verify-my-panel.mjs` 46/46, including isolation, 390 px responsive check and the admin panel regression.
- PP-06 has no dedicated test (client-side filter only); it is covered by typecheck, lint and the leave flow in `verify-my-panel.mjs`.
