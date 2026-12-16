// P0 screen lock = break: the separate screen-lock figure is a subset of the break total and never changes
// existing break, worked or overtime figures (payroll safety).
import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceRow, buildTimesheet, monthlyExportHeader, monthlyExportRows, summaryReportCells, summaryReportRow, timesheetRows, timesheetSummary, TIMESHEET_CSV_COLUMNS } from "../dist/index.js";

const emp = { id: "e1", fullName: "Synthetic Lock", employeeCode: "S-L", timezone: "UTC" };
type Cause = "SCREEN_LOCK" | null;
const brk = (startedAt: string, endedAt: string | null, cause: Cause) => ({ id: startedAt, startedAt, endedAt, cause });
// 09:00–17:00 with a 30 min manual break and 20 + 10 min screen-lock breaks; an open shift on the 3rd with an open lock break.
const sessions = [
  { id: "a", clockInAt: "2026-12-01T09:00:00Z", clockOutAt: "2026-12-01T17:00:00Z", status: "CLOSED", corrected: false, clockInSource: "ONLINE",
    breaks: [brk("2026-12-01T10:00:00Z", "2026-12-01T10:20:00Z", "SCREEN_LOCK"), brk("2026-12-01T12:00:00Z", "2026-12-01T12:30:00Z", null), brk("2026-12-01T15:00:00Z", "2026-12-01T15:10:00Z", "SCREEN_LOCK")] },
  { id: "b", clockInAt: "2026-12-03T09:00:00Z", clockOutAt: null, status: "OPEN", corrected: false, clockInSource: "ONLINE",
    breaks: [brk("2026-12-03T10:00:00Z", null, "SCREEN_LOCK")] },
] as const;
const noCause = sessions.map((s) => ({ ...s, breaks: s.breaks.map((b) => ({ ...b, cause: null })) }));
const NOW = Date.parse("2026-12-03T12:00:00Z");
const opts = { from: "2026-12-01", to: "2026-12-31", timeZone: "UTC", now: NOW };

test("timesheet totals are identical with or without break causes (payroll unchanged)", () => {
  assert.deepEqual(buildTimesheet(sessions as never, opts), buildTimesheet(noCause as never, opts));
});

test("per-shift export: screen-lock minutes appended last, part of break minutes; blank for open shifts", () => {
  const col = (h: string) => TIMESHEET_CSV_COLUMNS.findIndex((c) => c.header === h);
  assert.equal(col("Screen-lock break minutes"), TIMESHEET_CSV_COLUMNS.length - 1, "appended: existing positions unchanged");
  const rows = timesheetRows(emp, sessions as never, new Map());
  assert.equal(rows[0]![col("Break minutes")], 60);
  assert.equal(rows[0]![col("Screen-lock break minutes")], 30);
  assert.equal(rows[0]![col("Worked minutes")], 420);
  assert.equal(rows[1]![col("Screen-lock break minutes")], null, "open shift: no figure, like break minutes");
  const before = timesheetRows(emp, noCause as never, new Map());
  assert.deepEqual(rows.map((r) => r.slice(0, -1)), before.map((r) => r.slice(0, -1)), "every other column unchanged");
  assert.equal(before[0]!.at(-1), 0);
  assert.equal(timesheetSummary(rows).find((t) => t.label.startsWith("Screen-lock"))!.value, 30);
});

test("monthly report: screen-lock total appended, other totals unchanged", () => {
  const input = (s: unknown) => ({ employee: emp, from: "2026-12-01", to: "2026-12-31", sessions: s as never, scheduleFor: () => null, onLeave: () => false, holiday: () => false, now: NOW });
  const row = attendanceRow(input(sessions));
  const plain = attendanceRow(input(noCause));
  assert.equal(row.totals.screenLockBreakMinutes, 30);
  assert.equal(plain.totals.screenLockBreakMinutes, 0);
  assert.deepEqual({ ...row.totals, screenLockBreakMinutes: 0 }, plain.totals);
  assert.deepEqual(row.days, plain.days, "per-day break and worked minutes unchanged");
  assert.equal(monthlyExportHeader("2026-12").at(-1), "Screen-lock break minutes");
  assert.equal(monthlyExportRows([row])[0]!.at(-1), 30);
});

test("summary report: screen-lock figure ≤ break minutes, totals row sums it", () => {
  const r = summaryReportRow(emp, sessions as never, new Map(), { from: "2026-12-01", to: "2026-12-31", now: NOW });
  assert.equal(r.breakMinutes, 60);
  assert.equal(r.screenLockBreakMinutes, 30);
  assert.equal(summaryReportRow(emp, noCause as never, new Map(), { from: "2026-12-01", to: "2026-12-31", now: NOW }).workedMinutes, r.workedMinutes);
  assert.equal(summaryReportCells([r, r]).at(-1)!.at(-1), 60);
});
