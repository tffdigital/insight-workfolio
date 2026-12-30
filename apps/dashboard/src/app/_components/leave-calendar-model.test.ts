import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LeaveCalendarEntry, LeaveCalendarResponse } from "@workfolio/shared";
import { addMonths, entriesByDate, entryLabel, entryLook, monthDays, monthGrid } from "./leave-calendar-model";
import { LeaveCalendar, type LeaveCalendarProps } from "./leave-calendar";

const entry = (o: Partial<LeaveCalendarEntry> = {}): LeaveCalendarEntry => ({
  id: "e1",
  source: "WORKFOLIO",
  employee: { id: "p1", fullName: "Asha Rao", employeeCode: "EMP-1", timezone: "Asia/Kolkata" },
  startDate: "2026-12-08",
  endDate: "2026-12-08",
  portion: "FULL_DAY",
  startTime: null,
  endTime: null,
  status: "APPROVED",
  leaveType: { id: "t1", name: "General" },
  reason: null,
  decidedBy: null,
  decidedAt: null,
  ...o,
});

test("monthGrid: Monday-first weeks with leading and trailing blanks", () => {
  // November 2026 starts on a Sunday: 6 leading blanks, 30 days, 6 trailing blanks.
  const nov = monthGrid("2026-11");
  assert.equal(nov.length, 6);
  assert.deepEqual(nov[0], [null, null, null, null, null, null, "2026-11-01"]);
  assert.deepEqual(nov[5], ["2026-11-30", null, null, null, null, null, null]);
  assert.ok(nov.every((w) => w.length === 7));
  assert.equal(nov.flat().filter(Boolean).length, 30);
});

test("monthGrid: February in leap year 2028 (starts Tuesday, 29 days)", () => {
  const feb = monthGrid("2028-02");
  assert.deepEqual(feb[0]!.slice(0, 2), [null, "2028-02-01"]);
  assert.equal(feb.flat().filter(Boolean).length, 29);
  assert.equal(feb.flat().filter(Boolean).at(-1), "2028-02-29");
  assert.equal(monthDays("2027-02").length, 28);
});

test("monthGrid: 31-day month (December 2026 starts Tuesday)", () => {
  const dec = monthGrid("2026-12");
  assert.equal(dec.flat().filter(Boolean).length, 31);
  assert.equal(dec[0]![1], "2026-12-01");
  assert.deepEqual(dec.at(-1), ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", null, null, null]);
});

test("addMonths crosses years", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.equal(addMonths("2028-02", 0), "2028-02");
});

test("entriesByDate: multi-day full day spans, clipped at the month boundary", () => {
  const span = entry({ id: "span", startDate: "2026-11-29", endDate: "2026-12-02" });
  const late = entry({ id: "late", startDate: "2026-12-31", endDate: "2027-01-03" });
  const short = entry({ id: "short", portion: "SHORT", startDate: "2026-12-01", endDate: "2026-12-01", startTime: "09:00", endTime: "11:00" });
  const m = entriesByDate("2026-12", [span, late, short]);
  assert.equal(m.size, 31);
  assert.deepEqual(m.get("2026-12-01")!.map((e) => e.id), ["span", "short"]);
  assert.deepEqual(m.get("2026-12-02")!.map((e) => e.id), ["span"]);
  assert.deepEqual(m.get("2026-12-03"), []);
  assert.deepEqual(m.get("2026-12-31")!.map((e) => e.id), ["late"]);
  assert.equal(m.has("2026-11-30"), false);
  assert.equal(m.has("2027-01-01"), false);
});

test("labels and status looks", () => {
  const s = entry({ portion: "SHORT", startTime: "09:00", endTime: "11:00" });
  assert.equal(entryLabel("2026-12-08", s, false), "Tue 8 Dec: Short leave 09:00–11:00, Approved");
  assert.equal(entryLabel("2026-12-08", entry({ portion: "FIRST_HALF", status: "PENDING", source: "IMPORT" }), true), "Tue 8 Dec: Asha Rao, First half, Pending, imported");
  assert.deepEqual(
    (["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"] as const).map(entryLook),
    ["pending", "approved", "rejected", "history", "history", "history"],
  );
});

const props = (o: Partial<LeaveCalendarProps> = {}): LeaveCalendarProps => ({ month: "2026-12", onMonthChange: () => {}, data: null, loading: false, error: null, showEmployee: false, ...o });
const data = (entries: LeaveCalendarEntry[]): LeaveCalendarResponse => ({ month: "2026-12", days: monthDays("2026-12"), today: "2026-12-09", entries });
const render = (p: LeaveCalendarProps) => renderToStaticMarkup(createElement(LeaveCalendar, p));

test("component: grid, today, markers per portion/status, agenda and legend", () => {
  const html = render(props({
    showEmployee: true,
    data: data([
      entry({ id: "a", portion: "SHORT", startTime: "09:00", endTime: "11:00" }),
      entry({ id: "b", startDate: "2026-12-10", endDate: "2026-12-10", status: "REVOKED", portion: "SECOND_HALF" }),
    ]),
  }));
  assert.equal((html.match(/data-date="/g) ?? []).length, 31);
  assert.match(html, /aria-current="date"[^>]*data-date="2026-12-09"|data-date="2026-12-09"[^>]*aria-current="date"/);
  // Each entry appears twice: grid and the small-screen agenda.
  assert.equal((html.match(/aria-label="Tue 8 Dec: Asha Rao, Short leave 09:00–11:00, Approved"/g) ?? []).length, 2);
  assert.match(html, /data-status="REVOKED" data-portion="SECOND_HALF"[^>]*line-through/);
  assert.match(html, /sm:hidden/);
  assert.match(html, /aria-label="Calendar legend"/);
  assert.match(html, /December 2026/);
});

test("component: loading, error and empty states", () => {
  assert.match(render(props({ loading: true })), /Loading the leave calendar/);
  assert.match(render(props({ error: "Boom" })), /role="alert"[\s\S]*Boom/);
  const empty = render(props({ data: data([]) }));
  assert.match(empty, /No leave in December 2026/);
  assert.equal((empty.match(/data-date="/g) ?? []).length, 31, "the empty month still shows every date");
});
