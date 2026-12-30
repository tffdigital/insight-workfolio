// Leave management v2: the canonical monthly calculation, eligibility, cover and the import CSV parser.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLeaveSchema,
  entitledForMonth,
  entitlementShortfall,
  leaveCover,
  leaveDayWeight,
  leaveImportAdjustmentRowSchema,
  leaveImportLeaveRowSchema,
  leaveImportNaturalRef,
  monthEnd,
  monthlyBalances,
  monthlyUnits,
  monthsBetween,
  nextMonth,
  parseCsv,
  updateLeavePolicySchema,
  type MonthInput,
} from "../dist/index.js";

const none = new Set<string>();
const full = (startDate: string, endDate = startDate) => ({ startDate, endDate, portion: "FULL_DAY" as const });
const half = (d: string, portion: "FIRST_HALF" | "SECOND_HALF" = "FIRST_HALF") => ({ startDate: d, endDate: d, portion });
const short = (d: string) => ({ startDate: d, endDate: d, portion: "SHORT" as const, startTime: "09:00", endTime: "10:00" });
const month = (m: string, usage: MonthInput["usage"], entitlement: MonthInput["entitlement"] = { fullDays: 1, shortLeaves: 2 }, adjustments: MonthInput["adjustments"] = []): MonthInput => ({ month: m, entitlement, adjustments, usage });

test("months: next, ranges and month ends (leap years)", () => {
  assert.equal(nextMonth("2026-12"), "2027-01");
  assert.deepEqual(monthsBetween("2026-11", "2027-02"), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  assert.deepEqual(monthsBetween("2027-01", "2026-12"), []);
  assert.equal(monthEnd("2028-02"), "2028-02-29");
  assert.equal(monthEnd("2026-02"), "2026-02-28");
});

test("monthlyUnits: full days per working date in the month, halves 0.5, short leave counts 1 and never a day", () => {
  assert.deepEqual(monthlyUnits(full("2026-12-30", "2027-01-02"), "2026-12", none, null), { days: 2, shorts: 0 }, "clipped to the month");
  assert.deepEqual(monthlyUnits(full("2026-12-30", "2027-01-02"), "2027-01", none, null), { days: 2, shorts: 0 });
  // 2026-12-05 is a Saturday, 12-06 Sunday; Monday-Friday workdays and one holiday.
  assert.deepEqual(monthlyUnits(full("2026-12-04", "2026-12-08"), "2026-12", new Set(["2026-12-08"]), "12345"), { days: 2, shorts: 0 });
  assert.deepEqual(monthlyUnits(half("2026-12-04"), "2026-12", none, null), { days: 0.5, shorts: 0 });
  assert.deepEqual(monthlyUnits(half("2026-12-05"), "2026-12", none, "12345"), { days: 0, shorts: 0 }, "a half on a non-workday uses nothing");
  assert.deepEqual(monthlyUnits(short("2026-12-04"), "2026-12", none, null), { days: 0, shorts: 1 });
  assert.deepEqual(monthlyUnits(short("2026-12-04"), "2027-01", none, null), { days: 0, shorts: 0 });
});

test("entitlement: 1 full OK; 2 halves OK; full + half refused; third half refused; short x2 OK, third refused", () => {
  const b = (usage: MonthInput["usage"]) => monthlyBalances([month("2026-12", usage)], 0)[0]!;
  const fullDay = { status: "APPROVED" as const, portion: "FULL_DAY" as const, days: 1, shorts: 0 };
  const halfDay = { status: "APPROVED" as const, portion: "FIRST_HALF" as const, days: 0.5, shorts: 0 };
  const pendingHalf = { ...halfDay, status: "PENDING" as const };
  const sh = { status: "APPROVED" as const, portion: "SHORT" as const, days: 0, shorts: 1 };
  assert.equal(entitlementShortfall(b([]), { days: 1, shorts: 0 }, "create"), null);
  assert.equal(entitlementShortfall(b([halfDay]), { days: 0.5, shorts: 0 }, "create"), null);
  assert.match(entitlementShortfall(b([fullDay]), { days: 0.5, shorts: 0 }, "create")!, /Not enough leave for 2026-12: 0 of 1 days remain/);
  assert.match(entitlementShortfall(b([halfDay, halfDay]), { days: 0.5, shorts: 0 }, "approve")!, /Not enough leave/);
  // Pending usage holds its share on create but not on approve.
  assert.match(entitlementShortfall(b([halfDay, pendingHalf]), { days: 0.5, shorts: 0 }, "create")!, /pending requests included/);
  assert.equal(entitlementShortfall(b([halfDay, pendingHalf]), { days: 0.5, shorts: 0 }, "approve"), null);
  assert.equal(entitlementShortfall(b([sh]), { days: 0, shorts: 1 }, "create"), null);
  assert.match(entitlementShortfall(b([sh, sh]), { days: 0, shorts: 1 }, "create")!, /No short leave left for 2026-12: 0 of 2/);
  const bal = b([fullDay]);
  assert.deepEqual([bal.usedDays, bal.remainingDays, bal.fullDaysUsed, bal.halfDaysUsed], [1, 0, 1, 0]);
  assert.equal(b([halfDay, halfDay]).halfDaysUsed, 2);
});

test("balances: monthly reset, adjustments, carry-forward 0 by default and capped when set", () => {
  const used = { status: "APPROVED" as const, portion: "FULL_DAY" as const, days: 1, shorts: 0 };
  const two = [month("2026-11", []), month("2026-12", [used])];
  const noCarry = monthlyBalances(two, 0);
  assert.deepEqual(noCarry.map((x) => [x.availableDays, x.remainingDays, x.carriedDays]), [[1, 1, 0], [1, 0, 0]], "reset each month");
  const big = monthlyBalances([month("2026-10", [], { fullDays: 3, shortLeaves: 2 }), month("2026-11", [])], 1.5);
  assert.deepEqual(big.map((x) => x.carriedDays), [0, 1.5], "carry capped at 1.5");
  const adj = monthlyBalances([month("2026-12", [used], { fullDays: 1, shortLeaves: 2 }, [{ fullDaysDelta: 1, shortLeavesDelta: 1 }])], 0)[0]!;
  assert.deepEqual([adj.availableDays, adj.remainingDays, adj.shortAllowance], [2, 1, 3]);
  const unallocated = monthlyBalances([month("2026-12", [], null)], 0)[0]!;
  assert.deepEqual([unallocated.allocated, unallocated.availableDays], [false, 0]);
});

test("eligibility: policy off, before the effective month, terminated, joiner cutoff", () => {
  const p = { enabled: true, effectiveMonth: "2026-12", joinerCutoffDay: 15 };
  assert.equal(entitledForMonth({ ...p, enabled: false }, "2026-12", "2026-01-01", false), false);
  assert.equal(entitledForMonth(p, "2026-11", "2026-01-01", false), false);
  assert.equal(entitledForMonth(p, "2026-12", "2026-01-01", true), false);
  assert.equal(entitledForMonth(p, "2026-12", "2026-12-15", false), true, "joined on the cutoff day");
  assert.equal(entitledForMonth(p, "2026-12", "2026-12-16", false), false, "joined after the cutoff");
  assert.equal(entitledForMonth(p, "2027-01", "2026-12-16", false), true, "entitled from the next month");
  assert.equal(entitledForMonth(p, "2026-12", "2027-01-01", false), false, "not yet joined");
});

test("leave cover and day weight", () => {
  assert.deepEqual(leaveCover([full("2026-12-01", "2026-12-03")], "2026-12-02"), [{ kind: "FULL" }]);
  assert.deepEqual(leaveCover([half("2026-12-02"), half("2026-12-02", "SECOND_HALF")], "2026-12-02"), [{ kind: "FULL" }], "both halves = full");
  assert.deepEqual(leaveCover([short("2026-12-02")], "2026-12-02"), [{ kind: "SHORT", startTime: "09:00", endTime: "10:00" }]);
  assert.equal(leaveDayWeight([{ kind: "FIRST_HALF" }]), 0.5);
  assert.equal(leaveDayWeight([{ kind: "SHORT", startTime: "09:00", endTime: "10:00" }]), 0);
  assert.equal(leaveDayWeight([]), 0);
});

test("short leave is at most 2 hours; the policy needs an effective month once enabled", () => {
  const s = (startTime: string, endTime: string) => createLeaveSchema.safeParse({ startDate: "2026-12-02", endDate: "2026-12-02", portion: "SHORT", startTime, endTime }).success;
  assert.equal(s("09:00", "11:00"), true);
  assert.equal(s("09:00", "11:01"), false);
  assert.equal(s("00:00", "23:59"), false);
  const policy = { enabled: true, effectiveMonth: null, fullDaysPerMonth: 1, shortLeavesPerMonth: 2, carryForwardMaxDays: 0, joinerCutoffDay: 15, reason: "Start the policy" };
  assert.equal(updateLeavePolicySchema.safeParse(policy).success, false);
  assert.equal(updateLeavePolicySchema.safeParse({ ...policy, effectiveMonth: "2026-12" }).success, true);
  assert.equal(updateLeavePolicySchema.safeParse({ ...policy, effectiveMonth: "2026-12", fullDaysPerMonth: 1.25 }).success, false, "steps of 0.5");
});

test("parseCsv: quotes, escaped quotes, CRLF, BOM, trailing blank lines; unterminated quote throws", () => {
  assert.deepEqual(parseCsv('﻿a,b,c\r\n1,"x, y","he said ""hi"""\n\n\n'), [["a", "b", "c"], ["1", "x, y", 'he said "hi"']]);
  assert.deepEqual(parseCsv('a,"multi\nline"\n'), [["a", "multi\nline"]]);
  assert.deepEqual(parseCsv("a,,\n"), [["a", "", ""]]);
  assert.deepEqual(parseCsv("x"), [["x"]]);
  assert.throws(() => parseCsv('a,"open\n'), /Unterminated/);
});

test("import row schemas and the natural duplicate key", () => {
  const leave = { recordType: "LEAVE", employeeCode: " emp-1 ", startDate: "2026-03-02", endDate: "2026-03-02", portion: "SHORT", startTime: "09:00", endTime: "13:00", status: "APPROVED" };
  const parsed = leaveImportLeaveRowSchema.parse(leave);
  assert.equal(parsed.employeeCode, "EMP-1");
  assert.equal(parsed.sourceRef, undefined);
  assert.equal(leaveImportNaturalRef(parsed), "auto:2026-03-02|2026-03-02|SHORT|09:00|13:00", "history may hold short leave over 2 hours");
  assert.equal(leaveImportLeaveRowSchema.safeParse({ ...leave, endTime: undefined }).success, false);
  assert.equal(leaveImportLeaveRowSchema.safeParse({ ...leave, portion: "FULL_DAY" }).success, false, "times only on short leave");
  assert.equal(leaveImportLeaveRowSchema.safeParse({ ...leave, status: "REVOKED" }).success, false);
  const adj = leaveImportAdjustmentRowSchema.parse({ recordType: "ADJUSTMENT", employeeCode: "EMP-1", sourceRef: "B-1", month: "2026-03", fullDaysDelta: "0.5", note: "Opening balance" });
  assert.deepEqual([adj.fullDaysDelta, adj.shortLeavesDelta], [0.5, 0]);
  assert.equal(leaveImportAdjustmentRowSchema.safeParse({ recordType: "ADJUSTMENT", employeeCode: "EMP-1", sourceRef: "B-1", month: "2026-03", note: "Nothing" }).success, false, "must change something");
  assert.equal(leaveImportAdjustmentRowSchema.safeParse({ recordType: "ADJUSTMENT", employeeCode: "EMP-1", sourceRef: "", month: "2026-03", fullDaysDelta: "1", note: "Needs a ref" }).success, false);
});
