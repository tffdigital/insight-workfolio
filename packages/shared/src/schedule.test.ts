import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applicationCategorySchema, categorizeApplication, dailyAttendanceStatus, leaveAdjustedDay, leaveCover, effectiveIdleThreshold, employeeTrackingOverrideSchema, idleExcludedAppsSchema, isoWeekday,
  withScheduleOverride, workScheduleSchema,
} from "../dist/index.js";

const policy = { enabled: true, expectedStart: "09:30", graceMinutes: 10, workdays: "12345" };
// 2026-11-02 is a Monday. 09:30 in Asia/Kolkata = 04:00Z; due (plus grace) = 04:10Z.
const base = { date: "2026-11-02", timeZone: "Asia/Kolkata", policy, firstClockInAt: null, now: Date.parse("2026-11-03T00:00:00Z") };

test("daily status: precedence, grace boundary, absence only with an enabled policy and once due", () => {
  assert.equal(isoWeekday("2026-11-02"), 1);
  assert.equal(isoWeekday("2026-11-08"), 7);
  assert.deepEqual(dailyAttendanceStatus({ ...base, policy: null }), { status: "NO_POLICY", scheduled: null, dueAt: null, lateMinutes: null });
  assert.equal(dailyAttendanceStatus({ ...base, policy: { ...policy, enabled: false } }).status, "NO_POLICY", "disabled never labels absence");
  assert.equal(dailyAttendanceStatus({ ...base, policy: null, leave: [{ kind: "FULL" }] }).status, "ON_LEAVE");
  assert.equal(dailyAttendanceStatus({ ...base, date: "2026-11-07" }).status, "NOT_SCHEDULED", "Saturday");
  assert.equal(dailyAttendanceStatus({ ...base, leave: [{ kind: "FULL" }], firstClockInAt: "2026-11-02T06:00:00Z" }).status, "ON_LEAVE");
  assert.deepEqual(dailyAttendanceStatus({ ...base, firstClockInAt: "2026-11-02T04:10:00.000Z" }), { status: "PRESENT", scheduled: true, dueAt: "2026-11-02T04:10:00.000Z", lateMinutes: null });
  assert.deepEqual(dailyAttendanceStatus({ ...base, firstClockInAt: "2026-11-02T04:10:01.000Z" }), { status: "LATE", scheduled: true, dueAt: "2026-11-02T04:10:00.000Z", lateMinutes: 10 });
  assert.equal(dailyAttendanceStatus(base).status, "ABSENT");
  assert.equal(dailyAttendanceStatus({ ...base, now: Date.parse("2026-11-02T04:09:00Z") }).status, "NOT_YET_DUE");
  // Same instant, different zone: 09:30 UTC.
  assert.equal(dailyAttendanceStatus({ ...base, timeZone: "UTC", firstClockInAt: "2026-11-02T09:35:00Z" }).status, "PRESENT");
});

test("H-3: half-day and short leave shape the working part of the day (IST, 09:30 + 10 min grace, 8 h default day)", () => {
  // 09:30 IST = 04:00Z. Default day 04:00Z–12:00Z, mid-point 08:00Z (13:30 IST).
  const at = (firstClockInAt: string | null, leave: Parameters<typeof dailyAttendanceStatus>[0]["leave"], now = base.now) => dailyAttendanceStatus({ ...base, firstClockInAt, leave, now });
  const half1 = [{ kind: "FIRST_HALF" as const }];
  assert.deepEqual(at("2026-11-02T08:10:00.000Z", half1), { status: "PRESENT", scheduled: true, dueAt: "2026-11-02T08:10:00.000Z", lateMinutes: null, leaveKind: "FIRST_HALF" }, "on time at mid-day");
  assert.deepEqual(at("2026-11-02T08:40:00.000Z", half1), { status: "LATE", scheduled: true, dueAt: "2026-11-02T08:10:00.000Z", lateMinutes: 40, leaveKind: "FIRST_HALF" }, "late from mid-day");
  assert.equal(at(null, half1).status, "ABSENT", "no clock-in on a half day");
  assert.equal(at(null, half1, Date.parse("2026-11-02T08:05:00Z")).status, "NOT_YET_DUE", "not absent before the moved due time");
  // Second half: normal start; leaving at mid-day is not flagged.
  assert.deepEqual(at("2026-11-02T04:05:00.000Z", [{ kind: "SECOND_HALF" }]), { status: "PRESENT", scheduled: true, dueAt: "2026-11-02T04:10:00.000Z", lateMinutes: null, leaveKind: "SECOND_HALF" });
  assert.equal(at("2026-11-02T04:30:00.000Z", [{ kind: "SECOND_HALF" }]).status, "LATE");
  // Short leave 09:00–11:00 IST covers the 09:30 start: due 11:10 IST (05:40Z).
  const shortAm = [{ kind: "SHORT" as const, startTime: "09:00", endTime: "11:00" }];
  assert.deepEqual(at("2026-11-02T05:35:00.000Z", shortAm), { status: "PRESENT", scheduled: true, dueAt: "2026-11-02T05:40:00.000Z", lateMinutes: null, leaveKind: "SHORT_LATE_ARRIVAL" }, "within the interval: present, not late");
  assert.deepEqual(at("2026-11-02T06:00:00.000Z", shortAm), { status: "LATE", scheduled: true, dueAt: "2026-11-02T05:40:00.000Z", lateMinutes: 30, leaveKind: "SHORT_LATE_ARRIVAL" }, "late measured from the short end");
  // Starting within the grace period (09:35) also covers the start.
  assert.equal(at("2026-11-02T06:00:00.000Z", [{ kind: "SHORT", startTime: "09:35", endTime: "11:35" }]).status, "PRESENT");
  // Short leave later in the day (15:00–16:00): normal start rule, labelled early departure.
  const shortPm = [{ kind: "SHORT" as const, startTime: "15:00", endTime: "16:00" }];
  assert.deepEqual(at("2026-11-02T04:05:00.000Z", shortPm), { status: "PRESENT", scheduled: true, dueAt: "2026-11-02T04:10:00.000Z", lateMinutes: null, leaveKind: "SHORT_EARLY_DEPARTURE" });
  assert.equal(at("2026-11-02T10:00:00.000Z", shortPm).status, "LATE", "the audit's probe P4: no longer hidden as ON_LEAVE");
  assert.equal(at(null, shortPm).status, "ABSENT");
  // Full day / both halves (leaveCover turns both halves into FULL) = ON_LEAVE even with a clock-in.
  assert.equal(at("2026-11-02T04:00:00.000Z", [{ kind: "FULL" }]).status, "ON_LEAVE");
  assert.equal(at(null, leaveCover([{ startDate: "2026-11-02", endDate: "2026-11-02", portion: "FIRST_HALF", startTime: null, endTime: null }, { startDate: "2026-11-02", endDate: "2026-11-02", portion: "SECOND_HALF", startTime: null, endTime: null }], "2026-11-02")).status, "ON_LEAVE");
  // Holidays and non-workdays unchanged.
  assert.equal(dailyAttendanceStatus({ ...base, holiday: true, leave: half1 }).status, "HOLIDAY");
  assert.equal(dailyAttendanceStatus({ ...base, date: "2026-11-07", leave: half1 }).status, "NOT_SCHEDULED");
  assert.equal(dailyAttendanceStatus({ ...base, policy: null, leave: half1 }).status, "NO_POLICY");
});

test("half-day leave: shift day length, overnight shift, DST day in New York", () => {
  // Shift 09:30–13:30 IST (4 h): mid-point 11:30 IST = 06:00Z.
  const shift = { startAt: "2026-11-02T04:00:00.000Z", endAt: "2026-11-02T08:00:00.000Z" };
  assert.equal(dailyAttendanceStatus({ ...base, shift, leave: [{ kind: "FIRST_HALF" }] }).dueAt, "2026-11-02T06:10:00.000Z");
  // Overnight 22:00–06:00 UTC: the first half ends at 02:00 next day.
  const night = { enabled: true, expectedStart: "22:00", graceMinutes: 10, workdays: "12345" };
  const n = { date: "2026-11-02", timeZone: "UTC", policy: night, shift: { startAt: "2026-11-02T22:00:00.000Z", endAt: "2026-11-03T06:00:00.000Z" }, leave: [{ kind: "FIRST_HALF" as const }], now: Date.parse("2026-11-04T00:00:00Z") };
  assert.equal(dailyAttendanceStatus({ ...n, firstClockInAt: "2026-11-03T02:05:00.000Z" }).status, "PRESENT");
  assert.deepEqual(dailyAttendanceStatus({ ...n, firstClockInAt: "2026-11-03T02:30:00.000Z" }), { status: "LATE", scheduled: true, dueAt: "2026-11-03T02:10:00.000Z", lateMinutes: 30, leaveKind: "FIRST_HALF" });
  // 2026-03-09 is the Monday after US DST started: 09:00 EDT = 13:00Z; mid-point 17:00Z (13:00 EDT).
  const ny = { date: "2026-03-09", timeZone: "America/New_York", policy: { ...policy, expectedStart: "09:00" }, now: Date.parse("2026-03-10T00:00:00Z") };
  assert.equal(dailyAttendanceStatus({ ...ny, firstClockInAt: null, leave: [{ kind: "FIRST_HALF" }] }).dueAt, "2026-03-09T17:10:00.000Z");
  // A short leave 08:30–10:30 EDT (12:30Z–14:30Z): due 10:40 EDT.
  assert.deepEqual(dailyAttendanceStatus({ ...ny, firstClockInAt: "2026-03-09T14:35:00.000Z", leave: [{ kind: "SHORT", startTime: "08:30", endTime: "10:30" }] }), { status: "PRESENT", scheduled: true, dueAt: "2026-03-09T14:40:00.000Z", lateMinutes: null, leaveKind: "SHORT_LATE_ARRIVAL" });
});

test("leaveAdjustedDay: full = null, first half + covering short chain, second half ends at mid-day", () => {
  const day = { startMs: 0, midMs: 4 * 3_600_000, endMs: 8 * 3_600_000 };
  assert.equal(leaveAdjustedDay(day, [{ kind: "FULL" }], "1970-01-01", "UTC", 0), null);
  assert.deepEqual(leaveAdjustedDay(day, [], "1970-01-01", "UTC", 0), { startMs: 0, endMs: day.endMs, kind: null });
  assert.deepEqual(leaveAdjustedDay(day, [{ kind: "SECOND_HALF" }], "1970-01-01", "UTC", 0), { startMs: 0, endMs: day.midMs, kind: "SECOND_HALF" });
  assert.deepEqual(leaveAdjustedDay(day, [{ kind: "FIRST_HALF" }, { kind: "SHORT", startTime: "04:00", endTime: "05:00" }], "1970-01-01", "UTC", 0), { startMs: 5 * 3_600_000, endMs: day.endMs, kind: "FIRST_HALF" });
});

test("schedule input: HH:MM, grace 0-240, unique ISO weekdays (sorted), reason required", () => {
  const ok = { enabled: true, expectedStart: "09:00", graceMinutes: 0, workdays: "54321", reason: "pilot" };
  assert.equal(workScheduleSchema.parse(ok).workdays, "12345");
  for (const bad of [{ expectedStart: "9:00" }, { expectedStart: "24:00" }, { graceMinutes: 241 }, { workdays: "" }, { workdays: "118" }, { workdays: "11" }, { reason: "x" }, { extra: 1 }]) {
    assert.equal(workScheduleSchema.safeParse({ ...ok, ...bad }).success, false, JSON.stringify(bad));
  }
});

test("application labels: identifier before name, case-insensitive, otherwise Unclassified", () => {
  const rules = [
    { id: "n", matchKind: "NAME" as const, value: "safari", category: "UNPRODUCTIVE" as const },
    { id: "i", matchKind: "IDENTIFIER" as const, value: "com.apple.Safari", category: "PRODUCTIVE" as const },
  ];
  assert.deepEqual(categorizeApplication({ applicationIdentifier: "COM.APPLE.SAFARI", applicationName: "Safari" }, rules), { category: "PRODUCTIVE", ruleId: "i" });
  assert.deepEqual(categorizeApplication({ applicationIdentifier: null, applicationName: "Safari" }, rules), { category: "UNPRODUCTIVE", ruleId: "n" });
  assert.deepEqual(categorizeApplication({ applicationIdentifier: "x", applicationName: "Code" }, rules), { category: "UNCLASSIFIED", ruleId: null });
  assert.equal(applicationCategorySchema.safeParse({ matchKind: "NAME", value: "Code", category: "UNCLASSIFIED" }).success, false);
  assert.equal(applicationCategorySchema.parse({ matchKind: "NAME", value: "  Code ", category: "NEUTRAL" }).value, "Code");
});

test("per-person override: null fields inherit; an override start/workdays changes the late flag; idle never below two samples", () => {
  assert.deepEqual(withScheduleOverride(policy, null), policy);
  assert.deepEqual(withScheduleOverride(policy, { expectedStart: null, workdays: "67" }), { ...policy, workdays: "67" });
  const late = { date: "2026-11-02", timeZone: "Asia/Kolkata", firstClockInAt: "2026-11-02T05:00:00.000Z", now: Date.parse("2026-11-03T00:00:00Z") };
  assert.equal(dailyAttendanceStatus({ ...late, policy }).status, "LATE");
  assert.equal(dailyAttendanceStatus({ ...late, policy: withScheduleOverride(policy, { expectedStart: "10:30", workdays: null }) }).status, "PRESENT", "10:30 IST = 05:00Z");
  assert.equal(dailyAttendanceStatus({ ...late, policy: withScheduleOverride(policy, { expectedStart: null, workdays: "67" }) }).status, "NOT_SCHEDULED");
  assert.equal(effectiveIdleThreshold({ idleThresholdSeconds: 300, sampleSeconds: 15 }, null), 300);
  assert.equal(effectiveIdleThreshold({ idleThresholdSeconds: 300, sampleSeconds: 15 }, 900), 900);
  assert.equal(effectiveIdleThreshold({ idleThresholdSeconds: 300, sampleSeconds: 60 }, 60), 120);
  assert.equal(employeeTrackingOverrideSchema.parse({ expectedStart: null, workdays: "531", idleThresholdSeconds: null, reason: "night shift" }).workdays, "135");
  for (const bad of [{ expectedStart: "9:00" }, { workdays: "11" }, { idleThresholdSeconds: 10 }, { reason: "x" }, { extra: 1 }]) {
    assert.equal(employeeTrackingOverrideSchema.safeParse({ expectedStart: null, workdays: null, idleThresholdSeconds: null, reason: "valid", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.deepEqual(idleExcludedAppsSchema.parse([" us.zoom.xos ", "US.ZOOM.XOS", "Teams.exe"]), ["us.zoom.xos", "Teams.exe"]);
  assert.equal(idleExcludedAppsSchema.safeParse([""]).success, false);
});
