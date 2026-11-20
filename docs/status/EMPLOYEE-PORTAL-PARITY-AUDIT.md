# Employee portal parity audit: reference Workfolio vs Insight Workfolio (VPS)

Date: 2026-11-20 · Baseline: `744b01af1f0bdf0e99ff4b4588cf662fbe4e7ad5` (main = VPS, schema 0035)
Reference: `https://app.getworkfolio.com/my-work`, signed in as an employee (existing session, browser "Browser 2").
VPS: `https://189.72.144.117/my`, signed in as an employee (existing session).
Method: read-only navigation. Dialogs were opened and closed without submitting. No record was created, edited, deleted or approved on either system. The reference Export button was **not** clicked, because it downloads a file directly.

## 1. Executive summary

The reference employee portal is small: **7 screens** (My Work, Timesheet, Manual Time, Apply Leave, View Holiday, Account Settings › Info, Account Settings › Password), plus a global date-period selector and a team/organisation switcher.
The VPS employee portal is much larger: **10 screens** (Dashboard, Attendance, Leave, Activity, Websites, Screenshots, Projects, Tasks, Reports, Profile) and already exceeds the reference in monitoring transparency, screenshots, websites, projects/tasks, devices and sessions.

Confirmed gaps where the reference does something our employee portal cannot:

| # | Gap | Class | Priority |
|---|-----|-------|----------|
| 1 | Employees and admins cannot **change their own password** (only the admin-issued setup link exists) | MISSING | P1 |
| 2 | Employees cannot **see the holiday calendar** (`GET /holidays` is admin-only) | MISSING | P1 |
| 3 | No **period overview** ("My Work"): worked / active / productive % / idle % for a chosen period, clock-in/out for a day, per-day hours chart | PARTIAL | P1 |
| 4 | Period selector lacks the reference presets **Today, Yesterday, Last 7 days, This month, Last month** (we have This week / Last week / custom) | PARTIAL | P1 |
| 5 | Timesheet has no per-day **Active / Idle** time (reference cells show IN, OUT, WORK, ACTIVE, IDLE) | FUNCTIONAL GAP | P2 |
| 6 | Leave history has no **Upcoming / Past** split | VISUAL GAP | P2 |

Items deliberately **not** copied (section 6): the Manual Time ledger (our attendance corrections already cover it), profile photo upload, the organisation/team switcher, the live-chat widget, the timesheet column chooser, and editing leave in place.

No database migration is required for any recommended item.

## 2. Reference application inventory (verified)

| Screen | URL | What it does (observed) |
|---|---|---|
| Header (global) | all pages | "Download Desktop App Here" button; period selector (calendar + presets Today, Yesterday, This Week, Last Week, Last 7 Days, This Month, Last Month, Custom; Cancel / Apply); team selector ("Internal Team"); avatar menu (Organisation switcher "NA", Account Settings, Sign Out); tawk.to live-chat widget |
| My Work | `/my-work` | Avatar initial + name + email. KPI cards: **Total Worked Hours** ("Clocked-in hours (excludes breaks & screen lock)"), **Active Time**, **Productive Apps %** ("apps marked as productive by the Admin"), **Idle Time Spent %**. For a single day also **Clock-in Time** and **Clock-Out Time** ("-" while working); these two cards disappear for multi-day periods. "Manual Time Summary" (empty: "No data found"). "Activities": a per-day bar chart, y-axis in hours, stacked productive / neutral / unproductive / untracked |
| Timesheet | `/timesheet` | Help link. "Filter Columns" multi-select (Clock In, Clock Out, Worked Hours, Active Time, Break Time, Idle Time, Productive/Unproductive/Neutral Apps Time, Untracked Time, Manual Time; defaults: In, Out, Worked, Active, Idle). Export button (direct download, format not verified). One row per employee with a day card per date (IN / OUT / WORK / ACTIVE / IDLE). Days with no work have a pink dashed border and show 00:00. Period header with ‹ › arrows. "Total Work Summary": worked hours, idle time, active time, worked days |
| Manual Time | `/manual-time` | Count cards: Submitted / Approved / Rejected / Pending. Add form: description, start time, end time (rc-time-picker), date; "Add Task". Table: description, duration, worked time, date, review status ("Pending Review" / "Approved by <admin>"); Delete on pending rows; "Load more" |
| Apply Leave | `/apply-leave` | "Leave Balance as of <month>" cards per type (Planned PL, Unplanned UL: available / booked / period). Tabs: Upcoming / Past (n). Filters: type ("All Leaves"), month. Rows: date, length, type, status badge, reason, Edit, Delete. "Apply Leave" modal (type, dates, reason, live summary panel). "Apply Short Leave" modal (date, remark*, start/end time, duration) |
| View Holiday | `/view-holiday` | Read-only table: S.No, title, date, weekday, session (Full Day), type (Public Holiday), visibility (All Employees). "You have seen all the holidays" |
| Account Settings › Info | `/account-settings` | Full name and email (read-only), profile picture upload, "Save Personal Info" |
| Account Settings › Password | `/account-settings` (tab) | New password + confirm (show/hide toggles), "Save Password". **No current-password field** |

Typography: Inter on a white background, with a blue brand colour and a green CTA button. Navigation is a left sidebar with the groups "Proof of work" and "Leave Management".

## 3. VPS application inventory (verified)

| Screen | URL | Key content |
|---|---|---|
| Dashboard | `/my` | Live status (Active/Idle, since …); attendance now, current shift net of breaks, shifts today, breaks today; desktop app downloads (macOS, Windows, with install steps); today's application and website activity; projects and tasks; pending leave; recent screenshots |
| Attendance | `/my/attendance` | Right now; monthly calendar (P/L/A/LV/OFF/OPEN legend); timesheet for a range (worked, breaks, sessions, week totals); attendance history (clock-in/out, breaks); request a correction (missing shift, missing clock-out, wrong time, wrong break); correction history |
| Leave | `/my/leave` | Status counts; balances per type; period summary; new request (full day, first/second half, short leave); history with Cancel on pending requests |
| Activity | `/my/activity` | Status; monitoring notice; per-day totals (clocked in, active, idle, no record); productive split when labels exist; applications; day timeline; application timeline |
| Websites | `/my/websites` | Extension pairing, notice, recorded and never-recorded data, per-range domains |
| Screenshots | `/my/screenshots` | Permission status, retention, notice, per-range gallery (paginated) |
| Projects / Tasks | `/my/projects`, `/my/tasks` | Assignments, timer state, recorded task time |
| Reports | `/my/reports` | Range picker; attendance totals and per-day table; activity totals and per-app table; CSV/XLSX own-timesheet export |
| Profile | `/my/profile` | Account details (admin-managed), devices, monitoring notices, sign-in sessions (revoke, sign out others/everywhere) |

## 4. Feature comparison matrix

Legend: MATCH, PARTIAL, MISSING, VISUAL GAP, FUNCTIONAL GAP, NOT APPLICABLE, BLOCKED.

| # | Feature | Reference location / behaviour | VPS location | Status | Visual differences | Functional differences / missing interactions | API / backend | DB | Priority | Recommendation |
|---|---|---|---|---|---|---|---|---|---|---|
| A1 | Worked-hours KPI for a period | My Work card, any period | `/my` today only (current shift); `/my/reports` worked (net) for a range | PARTIAL | Reference uses big KPI cards on the landing page | No single "period overview" with presets | `GET /employees/:id/analytics` already computes it, but is admin/team-head only | none | P1 | Add own-scope `GET /employees/me/analytics` reusing `EmployeeAnalyticsService`; add a "My work" card on `/my` |
| A2 | Active time KPI | My Work | `/my/activity` (day), `/my/reports` (range) | PARTIAL | n/a | Not on the landing page for a period | analytics `kpis.activeMinutes` | none | P1 | Same card as A1 |
| A3 | Productive apps % | My Work (0% when unlabelled) | Category split on activity/reports when labels exist | PARTIAL | Reference shows a percentage | We show minutes, not a share | analytics `kpis.productiveShare` | none | P1 | Same card; "No application labels yet" when null |
| A4 | Idle time % | My Work | Idle minutes only | PARTIAL | n/a | No share | analytics `kpis.idleShare` | none | P1 | Same card |
| A5 | Clock-in / clock-out for the day | My Work (single day only) | `/my/attendance` history, `/my/reports` first in / last out | PARTIAL | n/a | Not on the landing page | analytics `clockLog` / `days` | none | P1 | Show first in / last out when the period is one day |
| A6 | Per-day activity chart | My Work "Activities", stacked by category | none (tables only) | MISSING | No chart in the employee portal | n/a | analytics `days[]` (worked, break, active, idle per day) | none | P1 | Reuse `BarChart`. Ours shows active / idle / worked per day (no per-day category split; see R1) |
| A7 | Manual time summary on My Work | "No data found" | Correction requests on `/my/attendance` | NOT APPLICABLE | n/a | See B4 | n/a | n/a | n/a | n/a |
| B1 | Period presets | Today, Yesterday, This/Last Week, Last 7 Days, This/Last Month, Custom | This week, Last week, From/To dates | PARTIAL | Reference uses a popover; ours uses inline buttons | Missing 5 presets | none | none | P1 | Extend the shared `RangePicker` with the presets (respecting each page's `maxDays`) |
| B2 | Timesheet day grid with IN / OUT / WORK / ACTIVE / IDLE | `/timesheet` | `/my/attendance` timesheet + `/my/reports` (no active/idle per day) | FUNCTIONAL GAP | Reference uses day cards; ours uses tables | No active/idle per day | analytics `days[]` has it | none | P2 | Per-day table in the "My work" card: date, first in, last out, worked, break, active, idle |
| B3 | Timesheet period arrows ‹ › | `/timesheet` | Calendar has ‹ ›; range picker has no arrows | VISUAL GAP | n/a | Presets cover the common moves | none | none | P3 | Covered by B1 |
| B4 | Manual time entry ledger | `/manual-time` add/delete/review | Correction request "Missing shift" (admin-approved, creates a real shift) | NOT APPLICABLE (covered) | Different screen | Our approach changes attendance only after approval and keeps one source of truth; a second time ledger would duplicate it | n/a | Would need a new table + review flow | n/a | Do not build. Revisit only if the business needs non-attendance "manual time" |
| B5 | Timesheet column chooser | Filter Columns | none | MISSING | n/a | Fixed columns | none | none | P3 (deferred) | Not worth the complexity for a single-employee view |
| B6 | Timesheet export | Export (direct download) | `/my/reports` CSV / XLSX | MATCH (format of reference BLOCKED) | n/a | n/a | exists | none | n/a | n/a |
| B7 | Clock-in/out, breaks | Desktop app (reference has no web clock) | Desktop app; web read-only by design | MATCH | n/a | n/a | n/a | n/a | n/a | n/a |
| C1 | Active / Idle status | KPIs only | Live status on `/my`, `/my/activity` | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| C2 | Application usage | Productive % only | Per-app tables, timelines | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| C3 | Website usage | not in employee portal | `/my/websites` | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| C4 | Screenshots / timelapse | not in employee portal | `/my/screenshots` | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| C5 | Monitoring notice / permissions | not shown | `/my/activity`, `/my/profile` | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| D1 | Leave balances | PL/UL cards (available, booked, period) | Balances table | VISUAL GAP | Cards vs table | Same data | exists | none | P3 | Keep |
| D2 | Leave Upcoming / Past tabs | Tabs with counts | One History table | VISUAL GAP | n/a | Harder to see what is coming up | none (client-side) | none | P2 | Add Upcoming / Past tabs to History |
| D3 | Leave filter by type / month | Dropdown + month | Period summary only | PARTIAL | n/a | n/a | none | none | P3 | Deferred; small lists |
| D4 | Apply leave / short leave | Two modals | One form, with short leave and half days | MATCH (VPS exceeds: half days) | Modal vs inline form | n/a | exists | none | n/a | n/a |
| D5 | Edit / delete leave | Edit + Delete on rows | Cancel pending | PARTIAL by design | n/a | Cancel and re-request keeps the audit trail | exists | none | n/a | Keep |
| D6 | Holiday calendar | `/view-holiday` | none for employees | MISSING | n/a | Employees cannot see holidays | `GET /holidays` needs `holidays:manage` | none (table `holidays` exists) | P1 | Add `GET /holidays/calendar` (any employee, read-only, no creator details) + `/my/holidays` page + nav item |
| E1 | Profile info | Name/email read-only | Account card (admin-managed) | MATCH | n/a | n/a | n/a | n/a | n/a | n/a |
| E2 | Profile photo upload | Upload png/jpg | none | NOT APPLICABLE | n/a | Personal images need storage, retention and privacy review | n/a | would need storage | n/a | Exclude |
| E3 | Change password | New + confirm | none (setup link only) | MISSING | n/a | No self-service password change | none | none (password_hash exists) | P1 | `POST /auth/change-password` (current + new; rate-limited; revokes other sessions; audited; owner notified) + form on `/my/profile` and admin `/account` |
| E4 | Sessions / devices | none | `/my/profile` | VPS exceeds | n/a | n/a | n/a | n/a | n/a | n/a |
| E5 | Desktop app download | Header button | `/my` desktop app card | MATCH | Header vs card | n/a | n/a | n/a | n/a | n/a |
| E6 | Notifications settings | none found | none | MATCH (neither) | n/a | n/a | n/a | n/a | n/a | n/a |
| F1 | Organisation / team switcher | Header | n/a (one organisation) | NOT APPLICABLE | n/a | n/a | n/a | n/a | n/a | n/a |
| F2 | Live chat widget | tawk.to | n/a | NOT APPLICABLE | n/a | Third-party script; not part of our product | n/a | n/a | n/a | n/a |
| F3 | Typography / colour | Inter, white, blue, green CTA | System UI with design tokens, light/dark toggle | VISUAL GAP (intentional) | Different brand | n/a | n/a | n/a | P3 | Keep our design system; do not copy their branding |
| F4 | Empty states | "No data found", "You have seen all the …" | `EmptyState` with hints | MATCH | n/a | n/a | n/a | n/a | n/a | n/a |
| F5 | Mobile layout | not verified | AppShell has a responsive drawer | BLOCKED (reference) | n/a | The browser window could not be resized (viewport stayed 1710 px) | n/a | n/a | n/a | Verify our new widgets at narrow widths with tests / CSS only |

## 5. Gaps by type

- **Missing:** E3 change password, D6 holiday calendar, A6 per-day chart, B5 column chooser (deferred).
- **Partial:** A1–A5 period overview, B1 presets, D3 leave filters (deferred).
- **Functional:** B2 per-day active/idle.
- **Visual:** D1, D2, B3, F3.
- **API/backend:** `GET /employees/me/analytics` (new route, reused service), `GET /holidays/calendar` (new read route), `POST /auth/change-password` (new).
- **Database:** none. `account_audit.action` is free text (CHECK on length only), so the new `PASSWORD_CHANGED` action needs only the shared enum.

## 6. Intentional exclusions

| Item | Reason |
|---|---|
| Manual Time ledger | Duplicates the correction flow ("Missing shift" / "Wrong time"), which needs admin approval and writes real shifts. A second time source would make totals disagree |
| Profile photo | Admins manage personal data. Images add storage, retention and privacy work for no tracking value |
| Organisation / team switcher | Single-organisation product |
| Live chat widget | Third-party support tool, outside the product |
| Edit leave in place | Cancel and re-request keeps a clean decision history |
| Column chooser, leave type/month filters | Low value for one person's data. Deferred (P3) |
| Reference branding (colours, logo, wording) | Not ours to copy. We recreate behaviour, not look |

## 7. Security implications

- **Change password:** must require the current password (the reference does not; we are stricter), use the same `passwordSchema` and hash as setup, rate-limit per user, revoke every other session in the same transaction, and write an `account_audit` row and a `PASSWORD_CHANGED` notification. Never log the password. Wrong current password → 400 with no hint.
- **Own analytics:** resolve the employee from the session (never from a parameter), and declare the route before `:id/analytics` so `me` is never parsed as an id. Own reads write no audit rows (same as the existing own endpoints).
- **Holiday calendar:** organisation-wide data with no personal content. The response omits `createdBy` (admin identity) and keeps the existing admin route unchanged.
- No change to admin/employee separation. Employee routes stay under the existing `*-own` / `leave:request` permissions.

## 8. Implementation roadmap

1. **PP-01** Change password (API + UI) — P1
2. **PP-02** Employee holiday calendar (API + page + nav) — P1
3. **PP-03** Range presets (shared `RangePicker`) — P1
4. **PP-04** "My work" period overview on `/my` (own analytics route + KPIs + chart) — P1
5. **PP-05** Per-day active/idle table (inside PP-04) — P2
6. **PP-06** Leave Upcoming / Past tabs — P2

Each item has a test and an admin regression check (see the tracker).

## 9. Remaining risks / unknowns

- **R1:** the reference splits daily hours by app category (productive/neutral/unproductive/untracked). Our analytics `days[]` has active/idle only, and per-day category split would need a service change. Deferred.
- The reference's export format and mobile layout are BLOCKED (not downloaded; window not resizable in this session).

## Evidence

Screenshots were taken during the session in the in-browser tool (reference My Work for Today and Last 7 Days, the period popover, Timesheet for Today and Last Week, the Filter Columns list, Manual Time, Apply Leave Upcoming/Past, the Apply Leave and Short Leave modals, View Holiday, Account Settings Info/Password, and the VPS Dashboard and Attendance). All quoted reference text above was read from those pages with page-text extraction.
