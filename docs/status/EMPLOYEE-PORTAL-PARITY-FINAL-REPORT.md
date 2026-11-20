# Employee portal reference parity: final report

Date: 2026-11-20
Branch: `feature/employee-portal-reference-parity` (worktree `insight-workfolio-portal-parity`), started from `744b01af1f0bdf0e99ff4b4588cf662fbe4e7ad5`
Implementation commit: `35edf10` (feat), audit commit `f25a6e3`. This report is in the commit that follows them; `git log` on the branch gives the final SHA.
Not pushed, not merged, not deployed. The live VPS and the reference app were only read.

## Reference features discovered

7 employee screens: My Work (KPIs + per-day chart), Timesheet (day cards, column chooser, export), Manual Time (entry + review status), Apply Leave (balances, upcoming/past, leave and short-leave modals), View Holiday, Account Settings › Info (photo upload), Account Settings › Password. The header holds the period selector (8 presets), the team/organisation switcher and live chat. Full detail is in EMPLOYEE-PORTAL-PARITY-AUDIT.md.

## Already present in Insight Workfolio

Desktop clock-in/out and breaks, attendance calendar and history, timesheet totals and CSV/XLSX export, leave requests (full, half, short) with balances and cancel, application activity, idle/active status, screenshots, websites, projects/tasks, devices, sessions, monitoring notices, desktop app downloads. In monitoring transparency and self-service records the VPS already went beyond the reference.

## Newly implemented

| ID | Feature | Where |
|---|---|---|
| PP-01 | Change own password (current password required; other sign-ins end, this one stays; rate-limited; audited `PASSWORD_CHANGED`; owner notified) | `POST /auth/change-password`; card on `/my/profile` and admin `/account` |
| PP-02 | Holiday calendar for employees (date and name only, year navigation, upcoming badge) | `GET /holidays/calendar`; `/my/holidays`; nav "Time › Holidays" |
| PP-03 | Period presets: Today, Yesterday, This week, Last week, Last 7 days, This month, Last month (employee time zone) | Shared `RangePicker`, so every page that uses it gets them (employee and admin) |
| PP-04 | "My work" on the dashboard: total worked (with time so far in an open shift), active time, productive %, idle %; clock-in / clock-out for a single day; per-day chart for longer periods | `GET /employees/me/analytics` (reuses `EmployeeAnalyticsService`; no new aggregation code); `/my` |
| PP-05 | Per-day table: clock-in, clock-out, worked, break, active, idle | Inside "My work" |
| PP-06 | Leave history: All / Upcoming / Past with counts | `/my/leave` |

No database migration. No new dependency. Admin routes and permissions are unchanged; the new routes use existing own-scope permissions (`sessions:own`, `leave:request`, `timesheet:read-own`).

## Intentionally excluded

Manual Time ledger (it would duplicate attendance corrections and create a second source of worked time), profile photo upload (privacy/storage), organisation/team switcher and live chat (outside scope), in-place leave edit (cancel and re-request keeps the decision history), and the reference branding.

## Remaining gaps (deferred, P3)

- PP-07 timesheet column chooser.
- PP-08 leave filter by type / month.
- PP-09 per-day productive/neutral/unproductive/untracked split in the chart. Ours shows worked/active/idle per day; the category split exists only as period totals.
- The reference shows open-shift time inside "Total worked"; ours counts completed shifts (as everywhere else in the product) and shows the open shift's time so far as a hint.
- BLOCKED: the reference mobile layout (browser window could not be resized) and its export file format (not downloaded).

## Test results

| Suite | Result |
|---|---|
| `@workfolio/shared` | 116/116 |
| `@workfolio/database` | 51/51 |
| `@workfolio/api` (incl. new `employee-portal-parity.e2e.test.ts`, 7 tests; route-permission audit; RBAC matrix) | 691/691 |
| `@workfolio/dashboard` unit (incl. new `range-presets`, `employee-portal-parity`) | 123/123 |
| Dashboard production build + smoke | PASS, 54 routes |
| `@workfolio/desktop` (JS 110/110, Rust 108 passed, 1 ignored) | PASS (desktop code unchanged) |
| Lint (all packages) and dashboard typecheck | clean |
| `verify-my-panel.mjs` (headless Chrome, local API, synthetic data) | 46/46: isolation (another employee's data never shown, 404 on id tampering), 390 px no horizontal scroll, drawer navigation, admin panel unchanged, no console errors |

Security checks covered by tests: wrong current password → 400 with nothing changed; 11th guess → 429; the password is never in the audit row; the desktop session is revoked after a change, while the changing session stays; own analytics take no id, write no audit row, and the admin `:id/analytics` route still returns 403 to employees; the admin holiday list (which includes creator identity) is still 403 to employees.

Two `verify-my-panel` checks were updated on purpose: the nav now has 11 links, and the profile page has exactly three inputs (the password form) instead of none.

## Evidence

- `docs/status/evidence/employee-portal-parity/my-dashboard.png`: `/my` with the new "My work" card, presets and Holidays nav item (synthetic data, local build). It was captured just before the "so far in the open shift" hint was added.
- `docs/status/evidence/employee-portal-parity/my-leave-mobile.png`: leave page at 390 px.
- Reference observations: see the audit (page text quoted from the live reference session).

## Deployment readiness

Ready for review. Deploying needs only an API + dashboard release, with no migration. Notes for the release:
1. After an employee changes their password, the desktop app is signed out and needs the new password. This is intended, and the UI says so.
2. The employee nav gains "Holidays". The live-site check script `verify-web-app.mjs` was updated to expect 11 links.
3. Before deploying: separate approval, a push of the branch, and the usual pre-deploy backup.
