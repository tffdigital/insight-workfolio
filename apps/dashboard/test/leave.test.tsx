// SSR tests for the leave UI: calendar grid (R7), entitlement card, Super Admin-only actions (B10/B11)
// and the history import's dry-run gating (B17/B18).
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LeaveCalendarDay, LeaveCalendarRow, LeaveEntitlement, LeaveImportResult, LeaveRequest } from "@workfolio/shared";
import { CalendarLegend, EntitlementCard, LeaveCalendarGrid, MyMonthCalendar, shiftMonth, splitText } from "@/app/(admin)/leave/leave-ui";
import { LeaveCard } from "@/app/(admin)/leave/leave-card";
import { ImportPanel, importReady } from "@/app/(admin)/leave/leave-import";

const days: LeaveCalendarDay[] = Array.from({ length: 7 }, (_, i) => ({
  date: `2026-12-0${i + 1}`,
  weekday: ((i + 1) % 7) + 1, // 1 Dec 2026 is a Tuesday
  holiday: i === 2 ? "Founders' Day" : null,
}));
const row: LeaveCalendarRow = {
  employee: { id: "e1", fullName: "Ana Lima", employeeCode: "A-1", timezone: "UTC" },
  nonWorkdays: ["2026-12-05", "2026-12-06"],
  entries: [
    { requestId: "r1", date: "2026-12-01", portion: "FULL_DAY", startTime: null, endTime: null, status: "APPROVED", leaveType: { id: "t", name: "General" } },
    { requestId: "r2", date: "2026-12-02", portion: "FIRST_HALF", startTime: null, endTime: null, status: "PENDING", leaveType: { id: "t", name: "General" } },
    { requestId: "r3", date: "2026-12-04", portion: "SHORT", startTime: "14:00", endTime: "15:30", status: "APPROVED", leaveType: { id: "t", name: "Personal" } },
  ],
  entitlement: { availableDays: 2.5, monthPaidDays: 1, monthUnpaidDays: 0, shortUsed: 1, shortRemaining: 1 },
};
const cell = (html: string, date: string) => new RegExp(`data-date="${date}"[^>]*>(.*?)</td>`).exec(html)?.[1] ?? "";

test("calendar grid: one row per employee, a column per day, accessible markers", () => {
  const html = renderToStaticMarkup(<LeaveCalendarGrid days={days} rows={[row]} />);
  assert.match(html, /aria-label="Leave calendar"/);
  assert.equal((html.match(/<th scope="col"/g) ?? []).length, 8, "employee + 7 days");
  assert.match(html, /Ana Lima/);
  assert.match(cell(html, "2026-12-01"), /data-status="APPROVED"/);
  assert.match(cell(html, "2026-12-01"), /Approved full day \(General\)/);
  assert.match(cell(html, "2026-12-02"), /data-status="PENDING"/);
  assert.match(cell(html, "2026-12-02"), /border-dashed/, "pending is outlined, not only coloured");
  assert.match(cell(html, "2026-12-04"), /Approved short leave 14:00–15:30 \(Personal\)/);
  assert.match(cell(html, "2026-12-03"), /Holiday: Founders(&#x27;|')? ?Day/);
  assert.match(cell(html, "2026-12-05"), /Non-workday/);
  assert.equal(cell(html, "2026-12-07").includes("data-status"), false, "empty day");
  assert.match(html, /data-testid="row-entitlement"[^>]*>2.5 days available · paid 1, unpaid 0 · short 1\/2/);
});

test("my month calendar: Monday-first weeks, holiday name shown, legend lists every marker", () => {
  const html = renderToStaticMarkup(<MyMonthCalendar days={days} row={row} />);
  assert.match(html, /aria-label="My leave calendar"/);
  // Tuesday 1 December: one blank Monday cell first.
  assert.match(html, /<tbody><tr><td class="border border-border"><\/td><td data-date="2026-12-01"/);
  assert.match(html, /Founders/);
  const legend = renderToStaticMarkup(<CalendarLegend />);
  for (const t of ["Full day", "First half", "Second half", "Short leave", "Approved", "Pending", "Holiday", "Non-workday"]) assert.match(legend, new RegExp(t));
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
});

test("calendars: the scroll container is the containing block of the sr-only labels (no page-wide horizontal scroll)", () => {
  for (const html of [renderToStaticMarkup(<LeaveCalendarGrid days={days} rows={[row]} />), renderToStaticMarkup(<MyMonthCalendar days={days} row={row} />)]) {
    assert.match(html, /^<div class="relative [^"]*overflow-x-auto/, "absolutely positioned sr-only text must not escape the overflow container");
  }
});

test("entitlement card: every figure and the policy rule", () => {
  const e: LeaveEntitlement = {
    year: 2026, month: "2026-12", accruedDays: 12, adjustmentDays: -1, paidUsedDays: 8.5, unpaidDays: 1, availableDays: 2.5,
    pendingDays: 0.5, monthPaidDays: 1, monthUnpaidDays: 0, shortUsed: 1, shortMinutes: 90, shortRemaining: 1,
  };
  const html = renderToStaticMarkup(<EntitlementCard e={e} />);
  for (const t of ["Available now", "2.5 days", "Accrued", "12 days", "Adjustments", "-1 days", "Paid leave used", "8.5 days", "Unpaid leave", "1 day", "Pending", "0.5 days", "Short leave", "1 of 2", "1 remaining in 2026-12"]) {
    assert.ok(html.includes(t), t);
  }
  assert.match(html, /carry forward/);
});

const request = (o: Partial<LeaveRequest> = {}): LeaveRequest => ({
  id: "r1",
  employee: { id: "e1", fullName: "Ana Lima", employeeCode: "A-1", timezone: "UTC" },
  startDate: "2026-12-01",
  endDate: "2026-12-02",
  portion: "FULL_DAY",
  leaveType: { id: "t", name: "General", paid: true },
  startTime: null,
  endTime: null,
  reason: "Family",
  status: "PENDING",
  requestedBy: { id: "u1", email: "ana@example.com" },
  requestedAt: "2026-11-20T09:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  source: "EMPLOYEE",
  adminReason: null,
  paidDays: null,
  unpaidDays: null,
  allocation: null,
  projection: { paidDays: 1.5, unpaidDays: 0.5 },
  revokedBy: null,
  revokedAt: null,
  revokeReason: null,
  supersededBy: null,
  supersededAt: null,
  supersedeReason: null,
  supersedesId: null,
  supersededById: null,
  history: [{ action: "SUBMITTED", at: "2026-11-20T09:00:00.000Z", by: { id: "u1", email: "ana@example.com" }, note: null }],
  ...o,
});
const card = (r: LeaveRequest, canDecide: boolean, ownEmployeeId: string | null = null) =>
  renderToStaticMarkup(<LeaveCard request={r} canDecide={canDecide} ownEmployeeId={ownEmployeeId} admin onChanged={() => undefined} />);
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

test("Super Admin actions: shown only to a Super Admin, never on their own leave", () => {
  const superAdmin = card(request(), true);
  assert.match(superAdmin, /data-testid="super-admin-actions"/);
  assert.deepEqual(buttons(superAdmin).filter((b) => ["Approve", "Reject", "Edit", "Revoke"].includes(b!)), ["Approve", "Reject", "Edit"]);
  assert.match(superAdmin, /If approved now: paid 1.5 days, unpaid 0.5 days/);

  const admin = card(request(), false);
  assert.doesNotMatch(admin, /super-admin-actions/);
  assert.equal(buttons(admin).some((b) => ["Approve", "Reject", "Edit", "Revoke"].includes(b!)), false);
  assert.match(admin, /Only a Super Admin can approve or reject leave/);

  const own = card(request(), true, "e1");
  assert.doesNotMatch(own, /super-admin-actions/);
  assert.match(own, /another Super Admin must decide/);

  const approved = card(request({ status: "APPROVED", allocation: { paidDays: 1, unpaidDays: 1, legacy: false }, projection: null }), true);
  assert.deepEqual(buttons(approved).filter((b) => ["Approve", "Reject", "Edit", "Revoke"].includes(b!)), ["Revoke", "Edit"]);
  assert.match(approved, /Paid 1 day, unpaid 1 day/);

  for (const status of ["REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"] as const) assert.doesNotMatch(card(request({ status, projection: null }), true), /super-admin-actions/, status);
});

test("revoked and superseded requests show who, when and why", () => {
  const revoked = card(request({ status: "REVOKED", revokedAt: "2026-12-03T10:00:00.000Z", revokedBy: { id: "u9", email: "ceo@example.com" }, revokeReason: "Project emergency", projection: null, allocation: { paidDays: 2, unpaidDays: 0, legacy: false } }), true);
  assert.match(revoked, />Revoked</);
  assert.match(revoked, /by ceo@example.com: Project emergency/);
  assert.match(revoked, /paid days returned by the revoke/);
  const superseded = card(request({ status: "SUPERSEDED", supersededAt: "2026-12-03T10:00:00.000Z", supersededBy: { id: "u9", email: "ceo@example.com" }, supersedeReason: "Wrong dates", projection: null }), false);
  assert.match(superseded, />Superseded</);
  assert.match(superseded, /Wrong dates/);
  assert.equal(splitText(request({ portion: "SHORT", projection: null })), "Short leave uses no days.");
});

test("import: offered only after a clean dry run of exactly the same text", () => {
  const clean: LeaveImportResult = { dryRun: true, accepted: 2, errors: [], preview: ["a", "b"] };
  const text = "employee_code,year,month,days,reason\nA-1,2026,1,2,Opening";
  assert.equal(importReady(null, text), false, "no dry run yet");
  assert.equal(importReady({ text, result: clean }, text), true);
  assert.equal(importReady({ text, result: clean }, `${text}\n`), false, "text changed since the dry run");
  assert.equal(importReady({ text, result: { ...clean, accepted: 0, errors: [{ line: 2, message: "Unknown employee" }] } }, text), false, "dry run had errors");
  assert.equal(importReady({ text, result: { ...clean, dryRun: false } }, text), false, "a real import is not a dry run");
  assert.equal(importReady({ text, result: { ...clean, accepted: 0 } }, text), false, "nothing to import");

  const html = renderToStaticMarkup(<ImportPanel kind="adjustments" />);
  assert.match(html, /employee_code,year,month,days,reason/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Import<\/button>/, "Import disabled before a dry run");
  assert.match(html, /Run a clean dry run of this text first/);
});
