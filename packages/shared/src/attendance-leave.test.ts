// IMPLEMENTATION-PLAN §4 (R8 / H-3): partial-day leave in daily status and monthly totals. Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceRow, dailyAttendanceStatus, leaveAdjustedStart, leaveFraction, monthlyExportHeader, monthlyExportRows, monthRange } from "../dist/index.js";

type Portion = "FULL_DAY" | "FIRST_HALF" | "SECOND_HALF" | "SHORT";
const L = (portion: Portion, startTime: string | null = null, endTime: string | null = null) => ({ portion, startTime, endTime });
const policy = { enabled: true, expectedStart: "09:00", graceMinutes: 15, workdays: "12345" };
const after = Date.parse("2030-01-01T00:00:00Z");

// Every row of the §4 table, in a positive (Asia/Kolkata, +05:30) and a negative (America/Bogota, −05:00) DST-free zone.
for (const [timeZone, offsetMin] of [["Asia/Kolkata", 330], ["America/Bogota", -300]] as const) {
  // 2026-11-02 is a Monday. Local HH:MM on that date → UTC ISO.
  const at = (hhmm: string) => new Date(Date.parse(`2026-11-02T${hhmm}:00Z`) - offsetMin * 60_000).toISOString();
  const base = { date: "2026-11-02", timeZone, policy, now: after };
  const st = (leave: ReturnType<typeof L>[], clockIn: string | null, now = after) => dailyAttendanceStatus({ ...base, leave, firstClockInAt: clockIn ? at(clockIn) : null, now });

  test(`§4 table (${timeZone})`, () => {
    // FULL_DAY, and both halves together, are a full day of leave whatever the clock-in.
    for (const leave of [[L("FULL_DAY")], [L("FIRST_HALF"), L("SECOND_HALF")], [L("SECOND_HALF"), L("FIRST_HALF")]]) {
      for (const clockIn of [null, "08:00", "13:00"]) assert.deepEqual([st(leave, clockIn).status, st(leave, clockIn).leaveFraction, st(leave, clockIn).lateMinutes], ["ON_LEAVE", 1, null]);
    }
    // FIRST_HALF + clock-in → PRESENT, late not evaluated; no clock-in → ABSENT (only after the local day ended), 0.5.
    const dayEnd = new Date(Date.parse("2026-11-03T00:00:00Z") - offsetMin * 60_000).toISOString();
    assert.deepEqual({ ...st([L("FIRST_HALF")], "13:30") }, { status: "PRESENT", scheduled: true, dueAt: dayEnd, lateMinutes: null, leaveFraction: 0.5 });
    assert.equal(st([L("FIRST_HALF")], "13:30").status, "PRESENT");
    assert.equal(st([L("FIRST_HALF")], "13:30").lateMinutes, null);
    assert.equal(st([L("FIRST_HALF")], "13:30").leaveFraction, 0.5);
    assert.equal(st([L("FIRST_HALF")], null).status, "ABSENT");
    assert.equal(st([L("FIRST_HALF")], null).leaveFraction, 0.5);
    assert.equal(st([L("FIRST_HALF")], null, Date.parse(at("23:59"))).status, "NOT_YET_DUE", "a first-half absence is due when the local day ends");
    // SECOND_HALF: normal PRESENT / LATE / ABSENT, 0.5.
    assert.equal(st([L("SECOND_HALF")], "09:10").status, "PRESENT");
    assert.deepEqual({ ...st([L("SECOND_HALF")], "09:40") }, { status: "LATE", scheduled: true, dueAt: at("09:15"), lateMinutes: 40, leaveFraction: 0.5 });
    assert.deepEqual([st([L("SECOND_HALF")], null).status, st([L("SECOND_HALF")], null).leaveFraction], ["ABSENT", 0.5]);
    // SHORT covering the expected start (start ≤ 09:00 < end): due = end + grace, late measured from the short end.
    assert.deepEqual({ ...st([L("SHORT", "09:00", "10:00")], "10:10") }, { status: "PRESENT", scheduled: true, dueAt: at("10:15"), lateMinutes: null, leaveFraction: 0 });
    assert.deepEqual({ ...st([L("SHORT", "08:30", "10:00")], "10:20") }, { status: "LATE", scheduled: true, dueAt: at("10:15"), lateMinutes: 20, leaveFraction: 0 });
    assert.equal(st([L("SHORT", "09:00", "10:00")], null, Date.parse(at("10:14"))).status, "NOT_YET_DUE");
    // SHORT at other times (incl. ending exactly at the start): normal rules.
    assert.deepEqual({ ...st([L("SHORT", "15:00", "16:00")], "15:00") }, { status: "LATE", scheduled: true, dueAt: at("09:15"), lateMinutes: 360, leaveFraction: 0 });
    assert.equal(st([L("SHORT", "08:00", "09:00")], "09:30").lateMinutes, 30, "a short leave ending at the expected start does not cover it");
    assert.equal(st([L("SHORT", "15:00", "16:00")], "09:05").status, "PRESENT");
    // SHORT, no clock-in after due → ABSENT, fraction 0.
    assert.deepEqual([st([L("SHORT", "09:00", "10:00")], null).status, st([L("SHORT", "09:00", "10:00")], null).leaveFraction], ["ABSENT", 0]);
    assert.deepEqual([st([L("SHORT", "15:00", "16:00")], null).status, st([L("SHORT", "15:00", "16:00")], null).leaveFraction], ["ABSENT", 0]);
  });
}

test("precedence unchanged: holiday, then no policy, then non-workday", () => {
  const base = { date: "2026-11-02", timeZone: "UTC", policy, firstClockInAt: null, now: after };
  assert.deepEqual([dailyAttendanceStatus({ ...base, leave: [L("FULL_DAY")], holiday: true }).status, dailyAttendanceStatus({ ...base, leave: [L("FULL_DAY")], holiday: true }).leaveFraction], ["HOLIDAY", 0]);
  assert.equal(dailyAttendanceStatus({ ...base, policy: null, leave: [L("FULL_DAY")] }).status, "ON_LEAVE");
  assert.deepEqual({ ...dailyAttendanceStatus({ ...base, policy: null, leave: [L("FIRST_HALF")] }) }, { status: "NO_POLICY", scheduled: null, dueAt: null, lateMinutes: null, leaveFraction: 0.5 });
  assert.equal(dailyAttendanceStatus({ ...base, date: "2026-11-07", leave: [L("FULL_DAY")] }).leaveFraction, 0, "Saturday: leave uses no day");
  assert.equal(dailyAttendanceStatus({ ...base, onLeave: true }).status, "ON_LEAVE", "deprecated boolean = full day");
});

test("helpers: leaveFraction and leaveAdjustedStart (back-to-back short leaves chain)", () => {
  assert.equal(leaveFraction([]), 0);
  assert.equal(leaveFraction([L("SHORT", "09:00", "10:00"), L("SHORT", "15:00", "16:00")]), 0);
  assert.equal(leaveFraction([L("SECOND_HALF")]), 0.5);
  assert.equal(leaveFraction([L("FIRST_HALF"), L("SECOND_HALF")]), 1);
  assert.equal(leaveAdjustedStart("09:00", [L("SHORT", "10:00", "11:00"), L("SHORT", "09:00", "10:00")]), "11:00");
  assert.equal(leaveAdjustedStart("09:00", [L("SHORT", "09:01", "10:00")]), "09:00");
  assert.equal(leaveAdjustedStart("09:00", [L("FIRST_HALF")]), "09:00");
});

test("monthly totals carry fractional leave and absence, short-leave minutes, and the export carries them", () => {
  const employee = { id: "e1", fullName: "Synthetic One", employeeCode: "S-1", timezone: "Asia/Kolkata" };
  const leaveOn: Record<string, ReturnType<typeof L>[]> = {
    "2026-03-02": [L("SHORT", "09:00", "10:00")], // clock-in 10:20 IST → LATE 20 from the short end
    "2026-03-03": [L("FIRST_HALF")], // clock-in 14:00 → PRESENT, 0.5 leave
    "2026-03-04": [L("SECOND_HALF")], // no clock-in → ABSENT 0.5 + leave 0.5
    "2026-03-05": [L("FIRST_HALF"), L("SECOND_HALF")], // full day
    "2026-03-06": [L("FULL_DAY")],
    "2026-03-07": [L("FULL_DAY")], // Saturday: 0
    "2026-03-09": [L("SHORT", "15:00", "16:30")], // clock-in 09:05 → PRESENT; 90 short minutes
  };
  const ist = (d: string, hhmm: string) => new Date(Date.parse(`${d}T${hhmm}:00Z`) - 330 * 60_000).toISOString();
  const sess = (d: string, hhmm: string) => ({ id: d, clockInAt: ist(d, hhmm), clockOutAt: ist(d, "18:00"), breaks: [] });
  const sessions = [sess("2026-03-02", "10:20"), sess("2026-03-03", "14:00"), sess("2026-03-09", "09:05")];
  const row = attendanceRow({
    employee, ...monthRange("2026-03"), sessions, now: after,
    scheduleFor: () => policy, leave: (d) => leaveOn[d] ?? [], holiday: () => false,
  });
  const day = (d: string) => row.days.find((x) => x.date === d)!;
  assert.deepEqual([day("2026-03-02").status, day("2026-03-02").lateMinutes, day("2026-03-02").dueLocal], ["LATE", 20, "10:15"]);
  assert.deepEqual([day("2026-03-03").status, day("2026-03-03").leaveFraction, day("2026-03-03").dueLocal], ["PRESENT", 0.5, null]);
  assert.deepEqual([day("2026-03-04").status, day("2026-03-04").leaveFraction], ["ABSENT", 0.5]);
  assert.equal(day("2026-03-05").status, "ON_LEAVE");
  assert.equal(day("2026-03-07").leaveFraction, 0);
  assert.equal(day("2026-03-09").status, "PRESENT");
  // 22 weekdays: 3 attended, 2 on full-day leave, 03-04 half absent, 16 other weekdays absent.
  assert.deepEqual(
    { ...row.totals, workedMinutes: undefined, overtimeMinutes: undefined },
    { workedDays: 3, presentDays: 3, lateDays: 1, absentDays: 16.5, leaveDays: 3, holidayDays: 0, shortLeaveMinutes: 150, workedMinutes: undefined, overtimeMinutes: undefined },
  );
  const header = monthlyExportHeader("2026-03");
  const [cells] = monthlyExportRows([row]);
  assert.equal(cells![header.indexOf("Leave days")], 3);
  assert.equal(cells![header.indexOf("Absent days")], 16.5);
  assert.equal(cells![header.indexOf("Short leave minutes")], 150);
});
