// B1–B7 allocation (allocateLeave) and the history-import CSV parsers (B17/B18). Pure logic, no database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allocateLeave, leaveDaysByMonth, parseCsvRows, parseLeaveAdjustmentCsv, parseLeaveRecordCsv, type LeaveLedgerRequest } from "../dist/index.js";

const none = new Set<string>();
const full = (s: string, e = s) => leaveDaysByMonth({ startDate: s, endDate: e, portion: "FULL_DAY" }, none, null);
const half = (d: string) => leaveDaysByMonth({ startDate: d, endDate: d, portion: "FIRST_HALF" }, none, null);
let n = 0;
/** `paid` days placed on the earliest months of `days`: a split as stored at approval. */
const splitOf = (days: Map<string, number>, paid: number) =>
  new Map([...days].map(([m, d]) => { const p = Math.min(d, paid); paid -= p; return [m, { paid: p, unpaid: d - p }]; }));
/** A held approval; `paid` null = legacy. Approved in order of creation unless `at` is given. */
const req = (days: Map<string, number>, paid: number | null = null, extra: Partial<LeaveLedgerRequest> = {}): LeaveLedgerRequest => ({
  id: `r${String(++n).padStart(3, "0")}`, days, split: paid === null ? null : splitOf(days, paid), approvedAt: `2026-12-01T00:00:${String(n % 60).padStart(2, "0")}.000Z`, releasedAt: null, ...extra,
});
const ledger = (requests: LeaveLedgerRequest[] = [], adjustments: { month: string; days: number }[] = []) => allocateLeave({ requests, adjustments });
const proj = (l: ReturnType<typeof ledger>, days: Map<string, number>) => { const p = l.project(days); return [p.paidDays, p.unpaidDays]; };

test("B1/B5: 1 day per month; the excess is unpaid; half days 0.5", () => {
  const l = ledger();
  assert.deepEqual(proj(l, full("2026-01-05")), [1, 0]);
  assert.deepEqual(proj(l, full("2026-01-05", "2026-01-06")), [1, 1], "January has 1 day");
  assert.deepEqual(proj(l, half("2026-01-05")), [0.5, 0]);
  const two = ledger([req(half("2026-01-05"), 0.5), req(half("2026-01-06"), 0.5)]);
  assert.deepEqual(proj(two, half("2026-01-07")), [0, 0.5], "two halves use the January day");
  assert.equal(two.position("2026-01").availableDays, 0);
});

test("B2: carry-forward within the year; reset on 1 January, nothing carries over", () => {
  const l = ledger();
  assert.deepEqual(proj(l, full("2026-04-06", "2026-04-09")), [4, 0], "Jan–Apr unused: 4 days in April");
  assert.deepEqual(proj(l, full("2026-04-06", "2026-04-10")), [4, 1]);
  assert.equal(l.position("2026-12").availableDays, 12);
  assert.equal(l.position("2027-01").availableDays, 1, "December's 12 unused days do not reach January");
  // Dec 30 – Jan 2 (no schedule): 2 days in each year. December has 12, January 1.
  assert.deepEqual(proj(l, full("2026-12-30", "2027-01-02")), [3, 1]);
});

test("B3: no borrowing, cumulative headroom across months", () => {
  const l = ledger();
  assert.deepEqual(proj(l, full("2026-03-02", "2026-03-06")), [3, 2], "March can use Jan–Mar only");
  const spent = ledger([req(full("2026-04-06", "2026-04-09"), 4)]);
  assert.equal(spent.position("2026-04").availableDays, 0);
  assert.deepEqual(proj(spent, full("2026-02-02")), [0, 1], "a back-dated February day finds April already used it");
  assert.equal(spent.position("2026-05").availableDays, 1);
  // Multi-month: Jan 30 – Feb 3, every date counts: Jan 2 days (1 paid), Feb 3 days (1 paid... plus Feb's own).
  const m = ledger().project(full("2026-01-30", "2026-02-03"));
  assert.deepEqual([m.paidDays, m.unpaidDays], [2, 3]);
  // A later month with headroom does not lend it backwards (Feb 1 + Mar 5 = only 2 paid by February).
  const ahead = ledger([req(full("2026-03-02", "2026-03-02"), 1)]);
  assert.deepEqual(proj(ahead, full("2026-02-02", "2026-02-04")), [2, 1]);
});

test("leap year: 29 February is a February day", () => {
  const days = full("2028-02-28", "2028-03-01");
  assert.deepEqual([...days], [["2028-02", 2], ["2028-03", 1]]);
  assert.deepEqual(proj(ledger(), days), [3, 0]);
});

test("B4: holidays and non-workdays use nothing", () => {
  const days = leaveDaysByMonth({ startDate: "2026-11-06", endDate: "2026-11-10", portion: "FULL_DAY" }, new Set(["2026-11-10"]), "12345");
  assert.deepEqual([...days], [["2026-11", 2]], "Fri + Mon; weekend and the Tuesday holiday skipped");
  assert.equal(leaveDaysByMonth({ startDate: "2026-11-07", endDate: "2026-11-07", portion: "SECOND_HALF" }, none, "12345").size, 0);
});

test("B18: adjustments add or remove from their month on", () => {
  const plus = ledger([], [{ month: "2026-01", days: 2.5 }]);
  assert.equal(plus.position("2026-01").availableDays, 3.5);
  assert.deepEqual(proj(plus, full("2026-01-05", "2026-01-08")), [3.5, 0.5]);
  const minus = ledger([], [{ month: "2026-03", days: -1 }]);
  assert.equal(minus.position("2026-02").availableDays, 2);
  assert.equal(minus.position("2026-03").availableDays, 2);
  assert.equal(minus.position("2026-03").adjustmentDays, -1);
  const deep = ledger([], [{ month: "2026-03", days: -5 }]);
  assert.equal(deep.position("2026-01").availableDays, 0, "a later negative adjustment blocks earlier months too (no borrowing)");
  assert.equal(deep.position("2026-06").availableDays, 1);
  assert.equal(ledger([], [{ month: "2025-12", days: 5 }]).position("2026-01").availableDays, 1, "adjustments never cross years");
});

test("B6: snapshots stay; a revoke frees days for later approvals only", () => {
  const a = req(full("2026-01-05"), 1, { approvedAt: "2026-12-01T10:00:00.000Z" });
  const b = req(full("2026-01-06"), 0, { approvedAt: "2026-12-01T11:00:00.000Z" });
  const held = ledger([a, b]);
  assert.deepEqual([held.allocations.get(b.id)!.paidDays, held.allocations.get(b.id)!.unpaidDays], [0, 1]);
  const revoked = ledger([{ ...a, releasedAt: "2026-12-02T00:00:00.000Z" }, b]);
  assert.equal(revoked.allocations.get(b.id)!.paidDays, 0, "the earlier split does not change");
  assert.equal(revoked.position("2026-01").availableDays, 1);
  assert.equal(revoked.position("2026-01").paidUsedDays, 0);
  assert.equal(revoked.position("2026-01").unpaidDays, 1, "only held requests count");
  assert.deepEqual(proj(revoked, full("2026-01-07")), [1, 0], "a later approval uses the returned day");
  // A snapshot that no longer fits (e.g. a negative adjustment added afterwards) keeps its total; availability floors at 0.
  const late = ledger([req(full("2026-01-05"), 1)], [{ month: "2026-01", days: -1 }]);
  assert.equal(late.position("2026-01").paidUsedDays, 1);
  assert.equal(late.position("2026-01").availableDays, 0);
});

test("B7: legacy approvals are allocated first, in approval order, before any snapshot", () => {
  const snap = req(full("2026-01-05"), 1, { approvedAt: "2026-12-01T00:00:00.000Z" });
  const old2 = req(full("2026-01-07"), null, { approvedAt: "2026-01-03T00:00:00.000Z" });
  const old1 = req(full("2026-01-06"), null, { approvedAt: "2026-01-02T00:00:00.000Z" });
  const l = ledger([snap, old2, old1]);
  assert.deepEqual({ ...l.allocations.get(old1.id)!, byMonth: undefined }, { paidDays: 1, unpaidDays: 0, legacy: true, byMonth: undefined });
  assert.deepEqual([l.allocations.get(old2.id)!.paidDays, l.allocations.get(old2.id)!.unpaidDays], [0, 1]);
  assert.equal(l.allocations.get(snap.id)!.legacy, false);
  assert.equal(l.allocations.get(snap.id)!.paidDays, 1);
  assert.equal(l.position("2026-01").availableDays, 0);
  assert.equal(l.position("2026-01").paidUsedDays, 2, "the snapshot keeps its stored day even though the legacy row took January's");
});

test("positions: accrued, adjustments, month split", () => {
  const l = ledger([req(full("2026-02-02", "2026-02-04"), 2)], [{ month: "2026-02", days: 0.5 }]);
  assert.deepEqual(l.position("2026-02"), { accruedDays: 2, adjustmentDays: 0.5, paidUsedDays: 2, unpaidDays: 1, availableDays: 0.5, monthPaidDays: 2, monthUnpaidDays: 1 });
  assert.deepEqual(l.position("2026-03"), { accruedDays: 3, adjustmentDays: 0.5, paidUsedDays: 2, unpaidDays: 1, availableDays: 1.5, monthPaidDays: 0, monthUnpaidDays: 0 });
});

test("F-01: a stored split is replayed exactly, whatever today's calendar says", () => {
  // Approved 2026-12-16 as paid 1; the day later became a holiday, so today's day count for it is 0.
  const a = req(new Map(), null, { split: new Map([["2026-12", { paid: 1, unpaid: 0 }]]) });
  const l = ledger([a]);
  assert.deepEqual({ ...l.allocations.get(a.id)!, byMonth: [...l.allocations.get(a.id)!.byMonth] }, { paidDays: 1, unpaidDays: 0, legacy: false, byMonth: [["2026-12", { paid: 1, unpaid: 0 }]] });
  assert.deepEqual([l.position("2026-12").paidUsedDays, l.position("2026-12").availableDays], [1, 11], "no refund");
  // A stored unpaid day stays unpaid and takes no paid day, even with headroom now (no re-split by today's balance).
  const u = req(full("2026-03-02", "2026-03-03"), null, { split: new Map([["2026-03", { paid: 0, unpaid: 2 }]]) });
  const lu = ledger([u]);
  assert.deepEqual([lu.position("2026-03").paidUsedDays, lu.position("2026-03").unpaidDays, lu.position("2026-03").monthUnpaidDays], [0, 2, 2]);
  // Days the current calendar would add (schedule switched off) or remove change nothing either.
  const w = req(full("2026-05-04", "2026-05-10"), null, { split: new Map([["2026-05", { paid: 4, unpaid: 1 }]]) });
  assert.deepEqual([ledger([w]).allocations.get(w.id)!.paidDays, ledger([w]).allocations.get(w.id)!.unpaidDays], [4, 1]);
  // Over cap as stored (e.g. a later negative adjustment): kept, availability floors at 0.
  const over = ledger([req(new Map(), null, { split: new Map([["2026-01", { paid: 1, unpaid: 0 }]]) })], [{ month: "2026-01", days: -1 }]);
  assert.deepEqual([over.position("2026-01").paidUsedDays, over.position("2026-01").availableDays], [1, 0]);
});

test("F-01: a release returns exactly the stored paid days, per month, once", () => {
  const split = new Map([["2026-01", { paid: 1, unpaid: 0 }], ["2026-02", { paid: 0.5, unpaid: 1 }]]);
  const a = req(new Map(), null, { split, approvedAt: "2026-12-01T00:00:00.000Z", releasedAt: "2026-12-02T00:00:00.000Z" });
  const l = ledger([a]);
  assert.deepEqual([l.position("2026-02").paidUsedDays, l.position("2026-02").unpaidDays, l.position("2026-02").availableDays], [0, 0, 2]);
  assert.deepEqual([...l.allocations.get(a.id)!.byMonth], [...split], "the record keeps its split");
  // Superseded and re-approved: the replacement takes its own fresh split after the release.
  const b = req(full("2026-01-05", "2026-01-06"), null, { split: new Map([["2026-01", { paid: 1, unpaid: 1 }]]), approvedAt: "2026-12-02T00:00:00.000Z" });
  const lb = ledger([a, b]);
  assert.deepEqual([lb.position("2026-02").paidUsedDays, lb.position("2026-02").availableDays], [1, 1]);
  const p = ledger([a]).project(full("2026-02-02", "2026-02-04"));
  assert.deepEqual([p.paidDays, p.unpaidDays, [...p.byMonth]], [2, 1, [["2026-02", { paid: 2, unpaid: 1 }]]], "project returns the split to store");
});

test("CSV rows: quotes, embedded commas and newlines, CRLF, BOM, blank lines", () => {
  assert.deepEqual(parseCsvRows('\uFEFFa,b\r\n"x, y","say ""hi"""\n\n"multi\nline",z\n'), [
    { line: 1, cells: ["a", "b"] },
    { line: 2, cells: ["x, y", 'say "hi"'] },
    { line: 4, cells: ["multi\nline", "z"] },
  ]);
});

test("record import CSV: header, line-numbered errors, no short-leave cap for history", () => {
  const head = "employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason\n";
  const ok = parseLeaveRecordCsv(`${head}emp-1,2026-03-02,2026-03-04,full_day,,,approved,,Trip\nEMP-2,2026-03-05,2026-03-05,SHORT,09:00,13:00,REJECTED,Sick,\n`);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.rows.length, 2);
  assert.deepEqual({ ...ok.rows[0] }, { line: 2, employeeCode: "EMP-1", startDate: "2026-03-02", endDate: "2026-03-04", portion: "FULL_DAY", status: "APPROVED", leaveType: null, reason: "Trip" });
  assert.deepEqual([ok.rows[1]!.startTime, ok.rows[1]!.endTime, ok.rows[1]!.leaveType], ["09:00", "13:00", "Sick"], "4 hours of history is fine");
  const bad = parseLeaveRecordCsv(`${head}EMP-1,2026-03-04,2026-03-02,FULL_DAY,,,APPROVED,,\n,2026-03-02,2026-03-02,FULL_DAY,,,APPROVED,,\nEMP-1,2026-03-02,2026-03-02,FULL_DAY,,,PENDING,,\nEMP-1,2026-03-02\nEMP-1,2026-02-30,2026-02-30,FULL_DAY,,,APPROVED,,\n`);
  assert.deepEqual(bad.errors.map((e) => e.line), [2, 3, 4, 5, 6]);
  assert.match(bad.errors[2]!.message, /status/);
  assert.match(bad.errors[3]!.message, /9 columns/);
  assert.match(parseLeaveRecordCsv("code,date\nx,y\n").errors[0]!.message, /header/);
  assert.match(parseLeaveRecordCsv(head).errors[0]!.message, /no rows/);
});

test("adjustment import CSV: signed half steps with a reason", () => {
  const head = "employee_code,year,month,days,reason\n";
  const ok = parseLeaveAdjustmentCsv(`${head}EMP-1,2026,1,2.5,Opening balance\nEMP-1,2026,3,-1,"Correction, see ticket"\n`);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.rows.map((r) => [r.line, r.days, r.reason]), [[2, 2.5, "Opening balance"], [3, -1, "Correction, see ticket"]]);
  const bad = parseLeaveAdjustmentCsv(`${head}EMP-1,2026,13,1,Bad month\nEMP-1,2026,1,0,Zero\nEMP-1,2026,1,0.25,Quarter\nEMP-1,2026,1,1,\nEMP-1,twenty,1,1,Text year\n`);
  assert.deepEqual(bad.errors.map((e) => e.line), [2, 3, 4, 5, 6]);
});
