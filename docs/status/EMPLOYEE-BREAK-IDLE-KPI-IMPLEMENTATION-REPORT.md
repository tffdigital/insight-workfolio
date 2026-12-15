# Employee Break time + Idle Time KPI — implementation report (2026-12-01)

**Status: OWNER VISUAL APPROVAL RECEIVED (local demo, 2026-12-01) — final pre-PR review passed; awaiting explicit
commit/push authorization.** Not committed, not pushed, not merged, not deployed.

| | |
|---|---|
| Repository | `tffdigital/insight-workfolio` |
| Branch | `feature/employee-break-idle-kpi` (tracks `origin/main`) |
| Worktree | `workfolio/insight-workfolio-break-idle` (new, isolated) |
| Base commit | `f5fdfcd` — Merge PR #4 (Active Time); equals `origin/main` after `git fetch` on 2026-12-01 |
| Commits | none (not authorized) |

Safety: the main checkout (`insight-workfolio`, branch `integration/product-parity`, dirty) and every other
worktree (PR #4–#8 branches, P2-11.08 `insight-workfolio-health`, Q8) were not touched. No stash, reset or rebase.
No production DB, VPS, env, email or migration change. R4.2 untouched.

## 1. Original bug and root cause

Symptom: "Current shift (net of breaks) 5h 46m · Breaks 0h 50m" did not update (a break starting or running did
not move the Breaks figure).

Root cause (verified by two independent audits + code): **frontend data staleness, not the calculation.**
`apps/dashboard/src/app/my/page.tsx` loaded `GET /attendance/current` with one-shot `useApi` (never polled) and
computed totals at `Date.parse(c.serverTime)` — a fixed instant. So net shift and Breaks were frozen at page load;
a break started afterwards never appeared and a running break's duration never grew until a full reload.
The server side was already correct: `break_sessions` is the single break source (manual and Windows lock breaks
alike), returned fresh on every request with `endedAt: null` for an ongoing break, and the shared
`attendanceTotals` measures an open break to "now" (covered by existing `attendance.test.ts`).

## 2. Implementation

- **Break fix (dashboard):** new `_components/current-shift.tsx` `CurrentShiftCards`. `/attendance/current` and
  today's timesheet now use the existing `usePolledApi` (30 s, visible tab only, refresh on focus/online, keeps last
  good data on error). Totals are computed at `serverTime + (Date.now() − receivedAt)` every second while a shift is
  open — server clock, each poll replaces the snapshot (no accumulation/drift). Same pattern as Active Time.
- **Idle Time (API):** `ActivityService.status()` (`GET /activity/me`) adds `idleTime` via `idleTimeOf()`: one extra
  batched SELECT of the caller's IDLE intervals overlapping their local day, plus `clockedInSegments` for that day.
- **Idle Time (shared):** `kindTimeMs(kind, intervals, segments)` (merge overlaps, clip to segments);
  `activeTimeMs` now delegates to it (same algorithm). `IdleTimeSnapshot` type, `liveIdleMs()` for the live part.
- **Idle Time (dashboard):** new `_components/idle-time.tsx` `IdleTimeCard` (pause icon, `0h 00m` zero state,
  "Idle now" while idling, 1 s tick only while IDLE). Against an API without `idleTime` (deploy-order window) it
  shows "—" / "Not available yet" instead of failing.
- **Shifts today removed** from `page.tsx`; `verify-my-panel.mjs` label-order assertion updated accordingly.

## 3. KPI layout

Before: Attendance now · Current shift (net of breaks) · Active Time · **Shifts today** · Breaks today (completed shifts)
After: Attendance now · Current shift (net of breaks) · Active Time · **Idle Time** · Breaks today (completed shifts)

Grid unchanged (`1 / 2 @400px / 3 @md / 5 @xl`); browser check confirms one row of five at 1280 px.

## 4. Break time logic

`elapsed = now − clockIn`; `breaks = Σ (end ?? now) − start` over the open session's breaks, capped at elapsed;
`net = elapsed − breaks`. DB triggers already guarantee breaks are inside the session, non-overlapping and at most
one open, so no double counting. Clock-out: next poll → no open session → "No open shift"; completed breaks move to
"Breaks today (completed shifts)" (timesheet, now also polled).

## 5. Idle time logic

`idleMs = merge(IDLE intervals of caller) ∩ [local midnight, next midnight) ∩ clocked-in non-break segments`.
Day bounds via DST-aware `zonedToUtc` in the employee's profile time zone; open session segment ends at
`min(dayEnd, now)`; an open break ends all segments after it. ACTIVE and BREAK never count; overnight intervals
count only today's part; duplicates/overlaps count once.
Live: only while `liveStatus === "IDLE"` (fresh device report), add `min(serverTime + min(elapsed, 3 min), dayEnd)
− max(liveSince, observedUntil, dayStart)`. Idle is never inferred from missing activity.

## 6. API changes

Additive only: `ActivityStatusResponse.idleTime: IdleTimeSnapshot`
`{ date, dayStart, dayEnd, idleMs, observedUntil, serverTime }`. All existing fields (`today`, `currentSession`,
`activeTime`, `liveStatus`, …) unchanged. No new endpoint. Desktop (`activity-ui.ts`) consumes the same type;
it typechecks and builds unchanged.

## 7. Database changes

None. No migration. New query uses existing `activity_intervals (employee_id, …)` indexes.

## 8. Files

Modified: `apps/api/src/activity/activity.service.ts`, `apps/api/test/activity.e2e.test.ts`,
`apps/dashboard/scripts/verify-my-panel.mjs`, `apps/dashboard/src/app/my/page.tsx`, `packages/shared/src/activity.ts`,
`packages/shared/src/api.ts`, `docs/employee-panel.md`, `docs/IMPLEMENTATION-MASTER-TRACKER.md` (one new row).
Added: `apps/dashboard/src/app/my/_components/current-shift.tsx`, `apps/dashboard/src/app/my/_components/idle-time.tsx`,
`apps/dashboard/test/current-shift.test.tsx`, `apps/dashboard/test/idle-time.test.tsx`,
`packages/shared/src/idle-time.test.ts`, `docs/features/EMPLOYEE-BREAK-IDLE-KPI.md`, this report.
Diff vs `f5fdfcd` (all files incl. docs, pre-PR review): 15 files, +775 / −31 (before this report's final update).

## 9. Subagent work and review findings

- Agent 1 (backend audit) and frontend audit: independently confirmed the root cause above; mapped `break_sessions`,
  `activity_intervals` (ACTIVE/IDLE only, closed intervals, non-overlap trigger), live state on `devices`, isolation.
- Agent 4 (QA): wrote 35 new tests (below); found no source bugs.
- Independent review: **no blockers**. Should-fix #1 (live idle capped at +3 min, then jumping ~10 min because the
  desktop backdates idle 5 min and uploads ≤15-min chunks) — **fixed**: the cap now applies only to local elapsed
  time. Should-fix #2 (lower "Application activity today · Idle" is a different, unpolled aggregate and can differ)
  — **not changed, documented** (out of scope; unrelated section). Nits accepted/documented: 3 polled requests per
  30 s per visible tab (was 1); `clockedInSegments` scans the employee's session history (pre-existing pattern);
  Idle shows minutes (matches requested `0h 32m` format); header "Updated" now advances every poll.

## 10. Test results (executed 2026-12-01, worktree)

| Suite | Command | Result |
|---|---|---|
| Shared | `pnpm --filter @workfolio/shared test` | **154/154** pass (15 new in `idle-time.test.ts`; existing `active-time.test.ts` unchanged and passing) |
| Database | `pnpm --filter @workfolio/database test` | 50/51 in full gate run (perf budget "inserts took 13866 ms" at load avg ≈ 80); **51/51** on re-run. Package not touched by this diff |
| API (e2e, in-memory libSQL) | `pnpm --filter @workfolio/api test` | 720/724 in gate run under load (timing/race tests: `activity-policy` 12k-interval budget, `project-time-multi-instance` ECONNRESET cascade); those files **13/13** on re-run; full suite re-run **724/724**; QA run **724/724** |
| — new API tests | `activity.e2e.test.ts` | 8 new (7 idleTime + 1 `/attendance/current` open break); file 21/21 |
| Dashboard unit | `pnpm --filter @workfolio/dashboard test:unit` | **132/132** (12 new: 8 current-shift, 4 idle-time) |
| Dashboard full | `pnpm --filter @workfolio/dashboard test` (unit + `next build` + smoke) | pass; build compiled; **smoke 53 routes PASS** |
| Desktop TS | `apps/desktop: node --test` | **112/112** |
| Browser e2e | `pnpm --filter @workfolio/dashboard verify:my-panel` (headless Chrome, throwaway API, synthetic data) | **50/50** — incl. new card order in one row @1280 px, Active Time counting/paused regressions |

Covered cases: break begins/grows/ends/retained, multiple breaks, poll replacement (refresh) without double count,
clock-out, net+breaks=elapsed, clock never runs backwards; idle zero/one/multiple/overlap/duplicate, ACTIVE excluded,
break excluded (late-synced break over stored IDLE), midnight + overnight clipping (Asia/Kolkata), live IDLE,
non-IDLE paused, staleness/day-end caps, employee isolation incl. ignored `?employeeId=`, Active Time values asserted
unchanged in every idle scenario. Manual vs lock breaks: both are `break_sessions` rows via the same
`/attendance/sync` `BREAK_START/END` path, so the same tests cover both; no separate lock-break test at UI level.

### Final pre-PR re-run (2026-12-01, after owner visual approval; all first-try, no flakes)

`pnpm build:packages`, `pnpm -r lint`, `pnpm -r typecheck`: pass. Shared **154/154**, database **51/51**,
dashboard unit **132/132**, desktop TS **112/112**, API **724/724**; dashboard `next build` + smoke **53 routes PASS**;
desktop build pass; `pnpm audit --prod`: no known vulnerabilities.
`verify:my-panel` was not re-run here: it needs port 4000, which the owner asked to keep for the running local demo.
Its 50/50 run predates only the Idle card's missing-`idleTime` guard (one early return), which is covered by
typecheck/unit tests and by the local demo browser checks below.

### Local demo (owner-inspected), headless Chrome against `pnpm dev:api` + `pnpm dev:dashboard`

Isolated scratch SQLite DB, synthetic employees, simulated desktop via the real sync endpoints. Passed: card order and
one row @1280 px; 768/390 px without overflow; Breaks under Current shift; Current shift ticks without reload; a new
break picked up by the 30 s poll; ongoing break grows while net holds; ended break retained and two breaks aggregated
(API cross-check); Idle 22 m stored (other employee's 90 m excluded, spoofed `?employeeId=` ignored); idle grows live
and Active pauses; back to ACTIVE idle stops (= API) and Active counts; full reload preserves values; Idle unchanged
across a break; zero and loading states; only the three KPI endpoints repeat (~30 s). Browser console/network: no errors
from the KPI cards or their endpoints. Pre-existing, unrelated: 401 `/auth/me` session probe on the login page only;
404 `/desktop-downloads/desktop-releases.json` (VPS-hosted manifest, absent locally); Next.js dev-only "instant
navigation" validation message on every `/my/*` route, including unchanged ones.

## 11. Build, lint, typecheck

- `pnpm -r typecheck`: pass (database, shared, api, dashboard, desktop).
- `pnpm -r lint`: pass (incl. desktop `cargo clippy -D warnings`).
- Builds: shared/database `tsc` pass; API `nest build` pass; desktop `tsc && vite build` pass; dashboard `next build`
  pass with `NEXT_PUBLIC_API_URL=http://localhost:4000`. A bare `pnpm -r build` stops at the dashboard's own guard
  ("NEXT_PUBLIC_API_URL is required for `next build`") — expected configuration behaviour, not a regression.
- Rust tests: not run; no desktop Rust code changed.

## 12. Security and regression review

- Isolation: new SQL filters `employee_id = ?` with the id resolved from the session (`attendanceTarget(user)`);
  client `employeeId` ignored (tested). `/attendance/current` unchanged (`employeeIdFor(user)`). No permission,
  admin or audit change. No new dependency. No secrets. Synthetic test data only.
- Test-only change: `activity.e2e.test.ts` `before()` disables per-IP setup/login rate limits (same pattern as
  `account-lifecycle`, `invitations`, `notifications` e2e) because the added tests exceed 20 setups from 127.0.0.1.
- Regressions: Active Time algorithm unchanged (`activeTimeMs` ≡ `kindTimeMs("ACTIVE")`, tested); all previous tests
  pass without modified expectations; admin pages untouched.

## 13. Deployment considerations

Deploy API and dashboard together (against an older API without `idleTime` the card shows "—" / "Not available yet").
Deploy API first, then dashboard; desktop needs no release. No migration, no env change. Load: each visible `/my`
tab makes 3 light GETs per 30 s instead of 1. Rollback: redeploy previous API + dashboard; no data to revert.

## 14. Remaining tasks

1. Owner review of the diff in the worktree; authorize commit (none made).
2. After authorization: commit, push, open PR, CI — not done.
3. Optional follow-ups (not required for acceptance): add a live-break browser check to `verify-my-panel.mjs`;
   decide whether "Application activity today · Idle" should use the same idle source; consider applying the same
   cap fix to `liveActiveMs` (pre-existing PR #4 behaviour, deliberately not changed here).
4. Known limitation: macOS lock counts as IDLE until PR #5 (lock → BREAK) merges; Windows lock breaks appear after
   the desktop's next sync.
5. Deployment to the VPS via a separately approved procedure (prod currently not on `f5fdfcd`).
6. Merge note: `feature/shift-email-notifications` (commit `4e90b04`, another session) also appends a row after
   `P8-02` in `docs/IMPLEMENTATION-MASTER-TRACKER.md`; whichever PR merges second gets a trivial conflict (keep both
   rows). No code overlap.
