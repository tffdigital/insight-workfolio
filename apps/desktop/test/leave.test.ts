// F10: the Leave tab checks the form with the server's own schema before sending, lists only the
// caller's own requests (H-1) and words every status, the entitlement and the hints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEAVE_STATUSES, type LeaveRequest } from "@workfolio/shared";
import { entitlementLine, LEAVE_LIST_PATH, LEAVE_STATUS_LABEL, leaveFormError, outcomeLines, REASON_HINT, timeZoneHint } from "../src/leave.ts";

test("leave form: same rules as the server, with plain messages", () => {
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-02", endDate: "2026-11-04" }), null);
  assert.equal(leaveFormError({ portion: "FIRST_HALF", startDate: "2026-11-02", endDate: "2026-11-02" }), null);
  assert.equal(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "14:00", endTime: "15:00" }), null);
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "", endDate: "" }), "Choose the date(s).");
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-02", endDate: "" }), "Choose the date(s).");
  assert.match(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-04", endDate: "2026-11-02" })!, /end date must not be before/);
  assert.match(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "", endTime: "" })!, /24-hour time|start and an end time/);
  assert.match(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "15:00", endTime: "14:00" })!, /after the start time/);
  assert.match(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "09:00", endTime: "11:30" })!, /at most 2 hours/);
});

test("H-1: the list asks for the caller's own requests only", () => {
  const url = new URL(LEAVE_LIST_PATH, "http://x");
  assert.equal(url.pathname, "/leave");
  assert.equal(url.searchParams.get("mine"), "true");
  assert.equal(url.searchParams.get("pageSize"), "50");
});

test("every status has a label, including Revoked and Superseded", () => {
  for (const s of LEAVE_STATUSES) assert.ok(LEAVE_STATUS_LABEL[s]?.label, s);
  assert.equal(LEAVE_STATUS_LABEL.REVOKED.label, "Revoked");
  assert.match(LEAVE_STATUS_LABEL.SUPERSEDED.label, /Super Admin/);
});

const request = (o: Partial<LeaveRequest> = {}): LeaveRequest => ({
  id: "r1",
  employee: { id: "e1", fullName: "Ana", employeeCode: "A-1", timezone: "UTC" },
  startDate: "2026-11-02",
  endDate: "2026-11-02",
  portion: "FULL_DAY",
  leaveType: { id: "t", name: "General", paid: true },
  startTime: null,
  endTime: null,
  reason: null,
  status: "APPROVED",
  requestedBy: { id: "u1", email: "ana@example.com" },
  requestedAt: "2026-11-01T09:00:00.000Z",
  decidedBy: { id: "u2", email: "ceo@example.com" },
  decidedAt: "2026-11-01T10:00:00.000Z",
  decisionNote: null,
  source: "EMPLOYEE",
  adminReason: null,
  paidDays: 1,
  unpaidDays: 0,
  allocation: { paidDays: 1, unpaidDays: 0, legacy: false },
  projection: null,
  revokedBy: null,
  revokedAt: null,
  revokeReason: null,
  supersededBy: null,
  supersededAt: null,
  supersedeReason: null,
  supersedesId: null,
  supersededById: null,
  history: [],
  ...o,
});
const when = (iso: string) => iso.slice(0, 10);

test("outcome lines: revoke reason, supersede, split and pending projection", () => {
  const revoked = outcomeLines(request({ status: "REVOKED", revokedAt: "2026-11-03T08:00:00.000Z", revokeReason: "Project emergency" }), when);
  assert.ok(revoked.some((l) => l === "Revoked 2026-11-03: Project emergency"), revoked.join("|"));
  assert.ok(revoked.includes("Paid 1 day, unpaid 0 days"));
  const pending = outcomeLines(request({ status: "PENDING", decidedAt: null, decidedBy: null, allocation: null, projection: { paidDays: 0.5, unpaidDays: 1.5 } }), when);
  assert.deepEqual(pending, ["If approved now: paid 0.5 days, unpaid 1.5 days"]);
  const superseded = outcomeLines(request({ status: "SUPERSEDED", supersedeReason: "Wrong dates" }), when);
  assert.ok(superseded.some((l) => /Changed.*Wrong dates/.test(l)));
  assert.deepEqual(outcomeLines(request({ status: "PENDING", portion: "SHORT", decidedAt: null, allocation: null, projection: null }), when), []);
});

test("entitlement line, reason hint (L-7) and time zone hint (L-8)", () => {
  const line = entitlementLine({
    year: 2026, month: "2026-11", accruedDays: 11, adjustmentDays: 0, paidUsedDays: 9, unpaidDays: 0, availableDays: 2, pendingDays: 0,
    monthPaidDays: 0, monthUnpaidDays: 0, shortUsed: 1, shortMinutes: 60, shortRemaining: 1,
  });
  assert.equal(line, "2 days available · 1 of 2 short leaves left in 2026-11");
  assert.match(REASON_HINT, /Super Admins/);
  assert.match(REASON_HINT, /team heads/);
  assert.equal(timeZoneHint("Asia/Kolkata"), "Dates and times are in your time zone (Asia/Kolkata).");
  assert.doesNotMatch(timeZoneHint(null), /UTC/);
});
