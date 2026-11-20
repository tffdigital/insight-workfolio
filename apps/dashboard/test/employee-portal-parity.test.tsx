// Employee portal reference parity (PP-01, PP-04, PP-05): server-rendered checks of the new widgets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { EmployeeAnalyticsResponse } from "@workfolio/shared";
import { MyWorkFigures, dayBounds } from "@/app/my/_components/my-work";
import { checkPasswordForm } from "@/components/change-password-card";

const base = (over: Partial<EmployeeAnalyticsResponse>): EmployeeAnalyticsResponse => ({
  employee: { id: "e1", fullName: "A", employeeCode: "A1", timezone: "UTC" },
  teams: [],
  from: "2026-11-20",
  to: "2026-11-20",
  generatedAt: "2026-11-20T12:00:00Z",
  kpis: { workedMinutes: 430, daysWorked: 1, activeMinutes: 425, idleMinutes: 5, idleShare: 0.01, productiveShare: null, typicalFirstInLocal: "10:00", typicalLastOutLocal: null },
  days: [{ date: "2026-11-20", workedMinutes: 430, breakMinutes: 0, activeMinutes: 425, idleMinutes: 5 }],
  clockLog: [
    { sessionId: "s2", date: "2026-11-20", clockInAt: "", clockOutAt: null, startLocal: "14:00", endLocal: null, workedMinutes: 100, breakMinutes: 0, open: true, source: "ONLINE", corrected: false },
    { sessionId: "s1", date: "2026-11-20", clockInAt: "", clockOutAt: "", startLocal: "10:00", endLocal: "13:00", workedMinutes: 180, breakMinutes: 0, open: false, source: "ONLINE", corrected: false },
  ],
  topApps: [],
  corrections: { PENDING: 0, APPROVED: 0, REJECTED: 0 } as EmployeeAnalyticsResponse["corrections"],
  leave: null,
  ...over,
});

test("one day: worked, active, idle %, first clock-in and 'Working' for an open shift; no chart", () => {
  const html = renderToStaticMarkup(<MyWorkFigures a={base({})} />);
  for (const s of ["Total worked", "7h 10m", "Active time", "Idle time", "1%", "Clock-in", "10:00", "Clock-out", "Working", "A shift is still open", "plus 1h 40m so far in the open shift"]) assert.ok(html.includes(s), s);
  assert.match(html, /not labelled any applications yet/, "productive % explains why it is missing");
  assert.ok(!html.includes("Hours per day"), "no chart for a single day");
});

test("several days: chart and per-day table with active and idle; no clock-in/out cards", () => {
  const html = renderToStaticMarkup(
    <MyWorkFigures
      a={base({
        from: "2026-11-19",
        days: [
          { date: "2026-11-19", workedMinutes: 0, breakMinutes: 0, activeMinutes: 0, idleMinutes: 0 },
          { date: "2026-11-20", workedMinutes: 430, breakMinutes: 15, activeMinutes: 425, idleMinutes: 5 },
        ],
      })}
    />,
  );
  assert.match(html, /Hours per day/);
  assert.match(html, /aria-label="My work per day"/);
  assert.ok(!html.includes("First clock-in of the day"), "no single-day cards");
  assert.ok(!html.includes("Thu, 19 Nov 2026"), "days without any record are left out of the table");
});

test("nothing recorded: an empty state, not an empty table", () => {
  const html = renderToStaticMarkup(<MyWorkFigures a={base({ clockLog: [], days: [{ date: "2026-11-20", workedMinutes: 0, breakMinutes: 0, activeMinutes: null, idleMinutes: null }], kpis: { ...base({}).kpis, workedMinutes: 0, activeMinutes: null, idleShare: null } })} />);
  assert.match(html, /No work recorded in this period/);
});

test("dayBounds: first clock-in of the day and last clock-out from a newest-first log", () => {
  assert.deepEqual(dayBounds(base({})).get("2026-11-20"), { firstIn: "10:00", lastOut: "Working" });
});

test("change password form: mismatch, same password and short password are refused before the API", () => {
  assert.deepEqual(checkPasswordForm("old password 1", "new password 22", "new password 23"), { error: "The new passwords do not match." });
  assert.ok("error" in checkPasswordForm("same password 1", "same password 1", "same password 1"));
  assert.ok("error" in checkPasswordForm("old password 1", "short", "short"));
  assert.deepEqual(checkPasswordForm("old password 1", "new password 22", "new password 22"), { body: { currentPassword: "old password 1", newPassword: "new password 22" } });
});
