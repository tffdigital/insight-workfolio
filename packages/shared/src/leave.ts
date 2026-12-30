import { z } from "zod";
import type { EmployeeRef, Paginated, UserRef } from "./api.js";

/**
 * Leave management (docs/leave-management/IMPLEMENTATION-PLAN.md): requests with leave types, monthly accrual with
 * carry-forward inside the calendar year (LEAVE_POLICY), and a paid/unpaid split per month frozen at approval. Approved
 * leave never changes attendance records (the daily view only labels the day).
 */
export const LEAVE_PORTIONS = ["FULL_DAY", "FIRST_HALF", "SECOND_HALF", "SHORT"] as const;
export type LeavePortion = (typeof LEAVE_PORTIONS)[number];
export const LEAVE_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
/** Statuses that hold a date (overlap checks, short-leave quota, calendar). */
export const ACTIVE_LEAVE_STATUSES = ["PENDING", "APPROVED"] as const satisfies readonly LeaveStatus[];
export const LEAVE_SOURCES = ["EMPLOYEE", "ADMIN", "IMPORT"] as const;
export type LeaveSource = (typeof LEAVE_SOURCES)[number];

/**
 * Owner leave policy (2026-12-09, docs/leave-management/IMPLEMENTATION-PLAN.md §2). One place to change it.
 * B1/B2: 1 day accrues per calendar month and carries forward within the calendar year (reset 1 January).
 * B5: full/half days beyond the available balance are recorded as unpaid. B8: short leave is hard-capped.
 */
export const LEAVE_POLICY = {
  monthlyAccrualDays: 1,
  carryForward: "WITHIN_CALENDAR_YEAR",
  shortLeavesPerMonth: 2,
  shortLeaveMaxMinutes: 120,
} as const;

/** Input sanity limits, not policy: a request spans at most this many calendar dates... */
export const MAX_LEAVE_DAYS = 366;
/** ...and lies within this many days before or after today (the employee's time zone; checked by the API). */
export const LEAVE_WINDOW_DAYS = 366;

const DAY_MS = 86_400_000;
const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 14:30");

const leaveFields = {
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  portion: z.enum(LEAVE_PORTIONS),
  /** Omitted: the default "General" type (older clients such as the desktop app send none). */
  leaveTypeId: z.uuid().optional(),
  startTime: time.optional(),
  endTime: time.optional(),
};
type SlotInput = { startDate: string; endDate: string; portion: LeavePortion; startTime?: string; endTime?: string };
/** Date, portion and time rules shared by every way a request is entered (employee, Super Admin, edit). */
function checkSlot(v: SlotInput, ctx: z.RefinementCtx, capShort = true) {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (v.endDate < v.startDate) issue("The end date must not be before the start date");
  else if (Date.parse(v.endDate) - Date.parse(v.startDate) > (MAX_LEAVE_DAYS - 1) * DAY_MS) issue(`A request can cover at most ${MAX_LEAVE_DAYS} days`);
  if (v.portion !== "FULL_DAY" && v.endDate !== v.startDate) issue("A half day or short leave is on a single date");
  if (v.portion === "SHORT") {
    if (!v.startTime || !v.endTime) issue("Give a start and an end time");
    else if (v.endTime <= v.startTime) issue("The end time must be after the start time");
    else if (capShort && minutesOf(v.endTime) - minutesOf(v.startTime) > LEAVE_POLICY.shortLeaveMaxMinutes) issue(`A short leave is at most ${LEAVE_POLICY.shortLeaveMaxMinutes / 60} hours`);
  } else if (v.startTime || v.endTime) issue("Times are only for a short leave");
}

export const createLeaveSchema = z
  .strictObject({
    ...leaveFields,
    // Optional on purpose: no reason is required, and none should be medical detail.
    reason: z.string().trim().max(500).optional().transform((v) => v || undefined),
  })
  .superRefine(checkSlot);
export type CreateLeaveInput = z.input<typeof createLeaveSchema>;
export type CreateLeave = z.infer<typeof createLeaveSchema>;

/** Approve and reject: the note is optional (kept with the decision). */
export const decideLeaveSchema = z.strictObject({ note: z.string().trim().max(1000).optional().transform((v) => v || undefined) });

export const listLeaveQuerySchema = z.object({
  status: z.enum(LEAVE_STATUSES).optional(),
  employeeId: z.uuid().optional(),
  /** "true": only the caller's own profile (from the session), even for administrators. */
  mine: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
  /** YYYY-MM: requests overlapping this month (local dates). */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM").optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})
  .refine((q) => !(q.mine && q.employeeId), { message: "Use either mine or employeeId, not both", path: ["mine"] });

export interface LeaveRequest {
  id: string;
  employee: EmployeeRef;
  startDate: string;
  endDate: string;
  portion: LeavePortion;
  leaveType: { id: string; name: string; paid: boolean };
  startTime: string | null;
  endTime: string | null;
  reason: string | null;
  status: LeaveStatus;
  requestedBy: UserRef;
  requestedAt: string;
  decidedBy: UserRef | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** Who entered it: the employee, a Super Admin on their behalf, or a history import (B14/B17). */
  source: LeaveSource;
  /** Reason a Super Admin gave when creating on behalf or importing (mandatory then); null otherwise. */
  adminReason: string | null;
  /** B6 split stored at approval (null while not approved, and for legacy approvals: see `allocation`). */
  paidDays: number | null;
  unpaidDays: number | null;
  /** Effective split: the stored snapshot, or for legacy approvals the B7 on-read allocation; null unless APPROVED/REVOKED. */
  allocation: { paidDays: number; unpaidDays: number; legacy: boolean } | null;
  /** Pending only: what approving now would record (B5 preview); null otherwise. */
  projection: { paidDays: number; unpaidDays: number } | null;
  revokedBy: UserRef | null;
  revokedAt: string | null;
  revokeReason: string | null;
  supersededBy: UserRef | null;
  supersededAt: string | null;
  supersedeReason: string | null;
  /** B13: the request this one replaces, and the one that replaced this (ids). */
  supersedesId: string | null;
  supersededById: string | null;
  /** Every recorded step, oldest first (derived from the immutable request row). */
  history: { action: LeaveHistoryAction; at: string; by: UserRef; note: string | null }[];
}
export type LeaveHistoryAction = "SUBMITTED" | "CREATED_BY_ADMIN" | "IMPORTED" | Exclude<LeaveStatus, "PENDING">;

type Slot = Pick<LeaveRequest, "startDate" | "endDate" | "portion"> & { startTime?: string | null; endTime?: string | null };

/**
 * Whether two requests claim the same time. Two halves of one day, or short leaves at different
 * times, do not overlap. A half day and a short leave on the same date always count as overlapping:
 * which hours a half day covers is not defined.
 */
export function leaveOverlaps(a: Slot, b: Slot): boolean {
  if (a.startDate > b.endDate || b.startDate > a.endDate) return false;
  if (a.portion === "FULL_DAY" || b.portion === "FULL_DAY") return true;
  if (a.portion === "SHORT" && b.portion === "SHORT") return a.startTime! < b.endTime! && b.startTime! < a.endTime!;
  return a.portion === b.portion || a.portion === "SHORT" || b.portion === "SHORT";
}

/** "Mon 2 Nov 2026 – Wed 4 Nov 2026", "Mon 2 Nov 2026, first half", "Mon 2 Nov 2026, 14:00–16:00". */
export function leaveWhen(r: Slot): string {
  const day = (d: string) =>
    new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${d}T00:00:00Z`));
  if (r.portion === "FULL_DAY") return r.startDate === r.endDate ? `${day(r.startDate)}, full day` : `${day(r.startDate)} – ${day(r.endDate)}, full days`;
  if (r.portion === "SHORT") return `${day(r.startDate)}, ${r.startTime}–${r.endTime}`;
  return `${day(r.startDate)}, ${r.portion === "FIRST_HALF" ? "first" : "second"} half`;
}

// ---- Leave summary (W37) ---------------------------------------------------------------------
// Counts of recorded requests per status for a date range, by the current calendar (B4 day rule, see
// LEAVE_SUMMARY_DAY_RULE). Display only: paid/unpaid days and balances come from the split frozen at approval.
// Half days count 0.5. Short leave is counted in minutes only.

/** A summary range spans at most this many calendar dates. */
export const LEAVE_SUMMARY_MAX_DAYS = 366;
/** B4: the same day rule as balances (M-6). */
export const LEAVE_SUMMARY_DAY_RULE =
  "A full day counts 1 and a half day 0.5, except on holidays and, when the work schedule is enabled, on the employee's non-workdays. Short leave is counted in minutes, not days. These are recorded requests; see Balances for entitlement.";

const summaryRange = {
  from: z.iso.date(),
  to: z.iso.date(),
};
const rangeOk = (r: { from: string; to: string }, ctx: z.RefinementCtx) => {
  if (r.from > r.to) ctx.addIssue({ code: "custom", message: "from must not be after to", path: ["from"] });
  else if (Date.parse(r.to) - Date.parse(r.from) > (LEAVE_SUMMARY_MAX_DAYS - 1) * DAY_MS) ctx.addIssue({ code: "custom", message: `Range is limited to ${LEAVE_SUMMARY_MAX_DAYS} days`, path: ["to"] });
};
/** GET /leave/summary (admins): one row per employee, searchable and paginated. */
export const leaveSummaryQuerySchema = z
  .object({
    ...summaryRange,
    q: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .superRefine(rangeOk);
export type LeaveSummaryQuery = z.infer<typeof leaveSummaryQuerySchema>;
/** GET /leave/summary/me: the caller's own row (employee from the session; no employeeId accepted). */
export const leaveSummaryMeQuerySchema = z.strictObject(summaryRange).superRefine(rangeOk);

export interface LeaveTally {
  /** Requests of this status overlapping the range (every portion). */
  requests: number;
  /** Calendar dates of full-day requests inside the range. */
  fullDays: number;
  /** First- or second-half requests inside the range (0.5 day each). */
  halfDays: number;
  shortRequests: number;
  shortMinutes: number;
  /** fullDays + 0.5 × halfDays (short leave excluded). */
  days: number;
}
export interface LeaveSummaryRow {
  employee: EmployeeRef;
  byStatus: Record<LeaveStatus, LeaveTally>;
}
export interface LeaveSummaryMeta {
  dayRule: string;
}
export interface LeaveSummaryResponse extends Paginated<LeaveSummaryRow> {
  from: string;
  to: string;
  meta: LeaveSummaryMeta;
}
export interface LeaveSummaryMeResponse {
  from: string;
  to: string;
  row: LeaveSummaryRow;
  meta: LeaveSummaryMeta;
}

const emptyTally = (): LeaveTally => ({ requests: 0, fullDays: 0, halfDays: 0, shortRequests: 0, shortMinutes: 0, days: 0 });

/** Per-status totals of the requests overlapping [from, to] (local dates; requests outside are ignored). */
/**
 * With `calendar` (B4, M-6): holidays and the employee's non-workdays (workdays null = every day) count 0, the same
 * day rule as balances. Without it every calendar date counts.
 */
export function tallyLeave(
  requests: readonly (Slot & { status: LeaveStatus })[],
  from: string,
  to: string,
  calendar?: { holidays: ReadonlySet<string>; workdays: string | null },
): Record<LeaveStatus, LeaveTally> {
  const out = Object.fromEntries(LEAVE_STATUSES.map((s) => [s, emptyTally()])) as Record<LeaveStatus, LeaveTally>;
  const counts = (d: string) => !calendar || (!calendar.holidays.has(d) && (!calendar.workdays || calendar.workdays.includes(String(new Date(`${d}T00:00:00Z`).getUTCDay() || 7))));
  for (const r of requests) {
    if (r.startDate > to || r.endDate < from) continue;
    const t = out[r.status];
    t.requests++;
    if (r.portion === "FULL_DAY") {
      const start = r.startDate < from ? from : r.startDate;
      const end = r.endDate > to ? to : r.endDate;
      for (let at = Date.parse(start); at <= Date.parse(end); at += DAY_MS) if (counts(new Date(at).toISOString().slice(0, 10))) t.fullDays++;
    } else if (r.portion === "SHORT") {
      t.shortRequests++;
      t.shortMinutes += minutesOf(r.endTime!) - minutesOf(r.startTime!);
    } else if (counts(r.startDate)) t.halfDays++;
  }
  for (const t of Object.values(out)) t.days = t.fullDays + t.halfDays / 2;
  return out;
}

/** "2.5 days" / "1 day", plus short leave: "2.5 days + 1 short (90 min)". "—" when there is nothing. */
export function leaveTallyLabel(t: LeaveTally): string {
  if (!t.requests) return "—";
  const parts: string[] = [];
  if (t.days || !t.shortRequests) parts.push(`${t.days} ${t.days === 1 ? "day" : "days"}`);
  if (t.shortRequests) parts.push(`${t.shortRequests} short (${t.shortMinutes} min)`);
  return parts.join(" + ");
}

// ---- Leave types (categories, B16) --------------------------------------------------------------
// Per-type yearly allowance and monthly short-hours quota are RETIRED by the owner policy (LEAVE_POLICY):
// still stored and editable for history, never enforced or shown as balances. `paid` no longer decides pay.

/** Created by migration 0021; every request recorded before types existed belongs to it. */
export const DEFAULT_LEAVE_TYPE_ID = "00000000-0000-4000-8000-000000000001";

const hours = (max: number) => z.number().min(0).max(max).multipleOf(0.5, "Use steps of 0.5");
export const leaveTypeSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  paid: z.boolean(),
  /** null = no yearly limit. */
  yearlyAllowanceDays: hours(366).nullable(),
  /** null = no monthly short-leave limit. */
  shortHoursPerMonth: hours(744).nullable(),
});
export type LeaveTypeInput = z.infer<typeof leaveTypeSchema>;
export const updateLeaveTypeSchema = leaveTypeSchema.partial().extend({ active: z.boolean().optional() }).refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type UpdateLeaveTypeInput = z.infer<typeof updateLeaveTypeSchema>;

export interface LeaveType {
  id: string;
  name: string;
  paid: boolean;
  yearlyAllowanceDays: number | null;
  shortHoursPerMonth: number | null;
  active: boolean;
}


// ---- Entitlement balances (B1–B7, B18) ----------------------------------------------------------
const yearMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM");
export const leaveBalanceQuerySchema = z.object({
  month: yearMonth.optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const leaveBalanceMeQuerySchema = z.strictObject({ month: yearMonth.optional() });

/** One employee's entitlement position for `month` (YYYY-MM) within its calendar year. */
export interface LeaveEntitlement {
  year: number;
  month: string;
  /** B1: months Jan..month × monthlyAccrualDays. */
  accruedDays: number;
  /** B18: signed adjustments dated Jan..month of this year. */
  adjustmentDays: number;
  /** Paid days of approved leave dated Jan..month (snapshots + legacy allocation). */
  paidUsedDays: number;
  /** Unpaid (loss of pay) days of approved leave dated Jan..month. */
  unpaidDays: number;
  /** B3: what a new request dated in `month` could still take as paid (never below 0). */
  availableDays: number;
  /** Full/half days of pending requests dated in this year (not yet allocated). */
  pendingDays: number;
  /** Approved leave of `month` only. */
  monthPaidDays: number;
  monthUnpaidDays: number;
  /** B8 for `month`: active (pending + approved) short leaves and their minutes. */
  shortUsed: number;
  shortMinutes: number;
  shortRemaining: number;
}
export interface LeaveEntitlementRow {
  employee: EmployeeRef;
  entitlement: LeaveEntitlement;
}
export interface LeaveEntitlementsResponse extends Paginated<LeaveEntitlementRow> {
  month: string;
  rule: string;
}
export interface LeaveEntitlementMeResponse {
  month: string;
  row: LeaveEntitlementRow;
  rule: string;
}
export const LEAVE_ENTITLEMENT_RULE =
  "1 day accrues each calendar month and unused days carry forward to later months of the same year (reset on 1 January). A full day uses 1 and a half day 0.5; holidays and non-workdays use nothing. Days beyond the available balance are recorded as unpaid. Short leave: at most 2 per month, 2 hours each; it never uses days.";

// ---- Super Admin actions (B10–B14) --------------------------------------------------------------
const adminReason = z.string().trim().min(3, "Give a reason (at least 3 characters)").max(500);
export const revokeLeaveSchema = z.strictObject({ reason: adminReason });
/** POST /leave/:id/edit (B13): the full new request plus the mandatory reason for the change. */
export const editLeaveSchema = z.strictObject({ ...leaveFields, reason: adminReason }).superRefine(checkSlot);
export type EditLeave = z.infer<typeof editLeaveSchema>;
/** POST /leave/admin (B14): record leave for an employee (PENDING, or APPROVED at once with approve: true). */
export const adminCreateLeaveSchema = z
  .strictObject({
    ...leaveFields,
    employeeId: z.uuid(),
    approve: z.boolean(),
    /** The employee-facing reason (optional, like an employee's own request). */
    reason: z.string().trim().max(500).optional().transform((v) => v || undefined),
    /** Why a Super Admin entered it (mandatory, audited). */
    adminReason,
  })
  .superRefine(checkSlot);
export type AdminCreateLeave = z.infer<typeof adminCreateLeaveSchema>;

// ---- Adjustments and history import (B17, B18) -------------------------------------------------
export const leaveAdjustmentSchema = z.strictObject({
  employeeId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  month: z.number().int().min(1).max(12),
  /** Signed days in half steps, never 0. */
  days: z.number().min(-31).max(31).multipleOf(0.5, "Use steps of 0.5").refine((d) => d !== 0, "An adjustment cannot be 0"),
  reason: adminReason,
});
export type LeaveAdjustmentInput = z.infer<typeof leaveAdjustmentSchema>;
export const leaveAdjustmentQuerySchema = z.object({ employeeId: z.uuid().optional(), year: z.coerce.number().int().min(2000).max(2100).optional() });
export interface LeaveAdjustment {
  id: string;
  employee: EmployeeRef;
  year: number;
  month: number;
  days: number;
  reason: string;
  source: "ADMIN" | "IMPORT";
  createdBy: UserRef;
  createdAt: string;
}
export const leaveImportSchema = z.strictObject({ csv: z.string().min(1).max(2_000_000), dryRun: z.boolean() });
export type LeaveImportInput = z.infer<typeof leaveImportSchema>;
/** CSV headers (first line, in this order). */
export const LEAVE_RECORD_CSV_COLUMNS = ["employee_code", "start_date", "end_date", "portion", "start_time", "end_time", "status", "leave_type", "reason"] as const;
export const LEAVE_ADJUSTMENT_CSV_COLUMNS = ["employee_code", "year", "month", "days", "reason"] as const;
export interface LeaveImportResult {
  dryRun: boolean;
  /** Rows that would be (dry run) or were written; 0 when any row has an error (all or nothing). */
  accepted: number;
  errors: { line: number; message: string }[];
  /** Dry run and success: one line per row, e.g. "EMP-1 2026-03-02 full day APPROVED (paid 1, unpaid 0)". */
  preview: string[];
}

// ---- Audit (B15) ----------------------------------------------------------------------------------
export const LEAVE_AUDIT_ACTIONS = [
  "REQUESTED", "CREATED_BY_ADMIN", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "EDITED", "IMPORTED",
  "ADJUSTMENT_ADDED", "TYPE_CREATED", "TYPE_CHANGED",
] as const;
export type LeaveAuditAction = (typeof LEAVE_AUDIT_ACTIONS)[number];
export interface LeaveAuditEntry {
  id: string;
  action: LeaveAuditAction;
  actor: UserRef;
  employeeId: string | null;
  leaveRequestId: string | null;
  leaveTypeId: string | null;
  adjustmentId: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
  at: string;
}

// ---- Monthly calendar (R7) -----------------------------------------------------------------------
export const leaveCalendarQuerySchema = z.object({
  month: yearMonth,
  q: z.string().trim().max(100).optional(),
  teamId: z.uuid().optional(),
  /** Include PENDING (default) or only APPROVED. */
  status: z.enum(["ACTIVE", "APPROVED"]).default("ACTIVE"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type LeaveCalendarQuery = z.infer<typeof leaveCalendarQuerySchema>;
export const leaveCalendarMeQuerySchema = z.strictObject({ month: yearMonth });
export interface LeaveCalendarEntry {
  requestId: string;
  date: string;
  portion: LeavePortion;
  startTime: string | null;
  endTime: string | null;
  status: "PENDING" | "APPROVED";
  leaveType: { id: string; name: string };
}
export interface LeaveCalendarDay {
  date: string;
  /** ISO weekday 1 = Monday … 7 = Sunday. */
  weekday: number;
  holiday: string | null;
}
export interface LeaveCalendarRow {
  employee: EmployeeRef;
  /** Dates (YYYY-MM-DD) that are not workdays for this employee under the enabled schedule; empty when no schedule. */
  nonWorkdays: string[];
  entries: LeaveCalendarEntry[];
  entitlement: Pick<LeaveEntitlement, "availableDays" | "monthPaidDays" | "monthUnpaidDays" | "shortUsed" | "shortRemaining">;
}
export interface LeaveCalendarResponse extends Paginated<LeaveCalendarRow> {
  month: string;
  days: LeaveCalendarDay[];
}
export interface LeaveCalendarMeResponse {
  month: string;
  days: LeaveCalendarDay[];
  row: LeaveCalendarRow;
}

// ---- Day counting (B4) ----------------------------------------------------------------------------

/** Leave days of one request per month (YYYY-MM → days), skipping holidays and non-workdays (workdays null = every day counts). Short leave: empty. */
export function leaveDaysByMonth(r: Slot, holidays: ReadonlySet<string>, workdays: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (r.portion === "SHORT") return out;
  const unit = r.portion === "FULL_DAY" ? 1 : 0.5;
  for (let t = Date.parse(r.startDate); t <= Date.parse(r.endDate); t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (holidays.has(d) || (workdays && !workdays.includes(String(new Date(t).getUTCDay() || 7)))) continue;
    out.set(d.slice(0, 7), (out.get(d.slice(0, 7)) ?? 0) + unit);
  }
  return out;
}

/** Leave days of one request inside `year` (YYYY). */
export function leaveDaysInYear(r: Slot, year: number, holidays: ReadonlySet<string>, workdays: string | null): number {
  let n = 0;
  for (const [m, d] of leaveDaysByMonth(r, holidays, workdays)) if (m.startsWith(`${year}-`)) n += d;
  return n;
}

/** Short-leave minutes of one request inside `month` (YYYY-MM); 0 for other portions. */
export function shortMinutesInMonth(r: Slot, month: string): number {
  if (r.portion !== "SHORT" || !r.startDate.startsWith(month)) return 0;
  return minutesOf(r.endTime!) - minutesOf(r.startTime!);
}


// ---- Allocation (B1–B7) ---------------------------------------------------------------------------

/** An approved request as the ledger sees it. */
export interface LeaveLedgerRequest {
  id: string;
  /** leaveDaysByMonth of the request (B4): YYYY-MM → days. Used only when `split` is null. */
  days: ReadonlyMap<string, number>;
  /** B6/F-01: the split per month frozen at approval, replayed exactly; null = a legacy approval (B7: allocated on read). */
  split: ReadonlyMap<string, LeaveMonthSplit> | null;
  /** decided_at of the approval. */
  approvedAt: string;
  /** When its days were given back (revoked or superseded); null = still held. */
  releasedAt: string | null;
}
export interface LeaveMonthSplit {
  paid: number;
  unpaid: number;
}
export interface LeaveAllocation {
  paidDays: number;
  unpaidDays: number;
  legacy: boolean;
  byMonth: Map<string, LeaveMonthSplit>;
}
/** One employee's entitlement position for a month (the day fields of LeaveEntitlement). */
export type LeavePosition = Pick<LeaveEntitlement, "accruedDays" | "adjustmentDays" | "paidUsedDays" | "unpaidDays" | "availableDays" | "monthPaidDays" | "monthUnpaidDays">;
export interface LeaveLedger {
  /** The split of every request given (held or released). */
  allocations: Map<string, LeaveAllocation>;
  /** What approving a request with these days now would record (B3/B5), per month too. Does not change the ledger. */
  project(days: ReadonlyMap<string, number>): { paidDays: number; unpaidDays: number; byMonth: Map<string, LeaveMonthSplit> };
  /** The position at the end of `month` (YYYY-MM) within its calendar year, after every release. */
  position(month: string): LeavePosition;
}

const sumMap = (m: ReadonlyMap<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Replays one employee's approvals and releases and allocates paid days (B1–B7):
 * - 1 day accrues per calendar month and carries forward within the year only (B1/B2); adjustments add or remove (B18).
 * - B3, no borrowing: a request's days in month m are paid only while, for every month k from m to December, the
 *   cumulative headroom `accrued(≤k) + adjustments(≤k) − paidUsed(≤k)` stays ≥ 0. Months are filled in date order,
 *   each year in its own ledger (a cross-year request splits at 1 January).
 * - B5: the rest is unpaid. B6/F-01: an approval with a stored split is replayed exactly as stored, never re-split by
 *   today's holidays, schedule or balance. Releases (revoke, supersede) return exactly its stored paid days.
 * - B7: legacy approvals (no snapshot) are split on read, first, in approval order; then everything else in time order
 *   (a release before an approval at the same instant).
 */
export function allocateLeave(input: { requests: readonly LeaveLedgerRequest[]; adjustments: readonly { month: string; days: number }[] }): LeaveLedger {
  const accrual = LEAVE_POLICY.monthlyAccrualDays;
  const adj = new Map<number, number[]>();
  const used = new Map<number, number[]>();
  const year = (m: Map<number, number[]>, y: number) => m.get(y) ?? m.set(y, Array<number>(12).fill(0)).get(y)!;
  /** Adds `delta` to month `ym` (YYYY-MM) of ledger `m`. */
  const bump = (m: Map<number, number[]>, ym: string, delta: number) => {
    const a = year(m, Number(ym.slice(0, 4)));
    const i = Number(ym.slice(5, 7)) - 1;
    a[i] = a[i]! + delta;
  };
  for (const a of input.adjustments) bump(adj, a.month, a.days);
  const headroom = (u: Map<number, number[]>, y: number, i: number) => {
    const a = year(adj, y);
    const p = year(u, y);
    let h = (i + 1) * accrual;
    for (let k = 0; k <= i; k++) h += a[k]! - p[k]!;
    return h;
  };
  const cap = (u: Map<number, number[]>, y: number, i: number) => {
    let c = Infinity;
    for (let k = i; k < 12; k++) c = Math.min(c, headroom(u, y, k));
    return Math.max(0, c);
  };
  /** Places a request's paid days on ledger `u` (mutated), month by month in date order, as far as each cap allows. */
  const take = (u: Map<number, number[]>, days: ReadonlyMap<string, number>) => {
    const out = new Map<string, LeaveMonthSplit>();
    for (const m of [...days.keys()].sort()) {
      const d = days.get(m)!;
      const p = Math.max(0, Math.min(d, cap(u, Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1)));
      bump(u, m, p);
      out.set(m, { paid: p, unpaid: d - p });
    }
    return out;
  };

  type Event = { group: 0 | 1; at: string; release: boolean; r: LeaveLedgerRequest };
  const events: Event[] = [];
  for (const r of input.requests) {
    events.push({ group: r.split === null ? 0 : 1, at: r.approvedAt, release: false, r });
    if (r.releasedAt) events.push({ group: 1, at: r.releasedAt, release: true, r });
  }
  events.sort((a, b) => a.group - b.group || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || Number(b.release) - Number(a.release) || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));

  const allocations = new Map<string, LeaveAllocation>();
  for (const e of events) {
    if (e.release) {
      for (const [m, s] of allocations.get(e.r.id)?.byMonth ?? []) bump(used, m, -s.paid);
      continue;
    }
    let byMonth: Map<string, LeaveMonthSplit>;
    if (e.r.split) {
      byMonth = new Map([...e.r.split].map(([m, s]) => [m, { ...s }]));
      for (const [m, s] of byMonth) bump(used, m, s.paid);
    } else byMonth = take(used, e.r.days);
    allocations.set(e.r.id, {
      paidDays: r2([...byMonth.values()].reduce((n, s) => n + s.paid, 0)),
      unpaidDays: r2([...byMonth.values()].reduce((n, s) => n + s.unpaid, 0)),
      legacy: e.r.split === null,
      byMonth,
    });
  }
  const released = new Set(input.requests.filter((r) => r.releasedAt).map((r) => r.id));

  return {
    allocations,
    project(days) {
      const copy = new Map([...used].map(([y, a]) => [y, [...a]]));
      const byMonth = take(copy, days);
      const paid = r2([...byMonth.values()].reduce((n, s) => n + s.paid, 0));
      return { paidDays: paid, unpaidDays: r2(sumMap(days) - paid), byMonth };
    },
    position(month) {
      const [y, i] = [Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1];
      let unpaid = 0;
      let monthPaid = 0;
      let monthUnpaid = 0;
      for (const [id, a] of allocations) {
        if (released.has(id)) continue;
        for (const [m, s] of a.byMonth) {
          if (!m.startsWith(`${y}-`) || m > month) continue;
          unpaid += s.unpaid;
          if (m === month) [monthPaid, monthUnpaid] = [monthPaid + s.paid, monthUnpaid + s.unpaid];
        }
      }
      const a = year(adj, y);
      const p = year(used, y);
      return {
        accruedDays: (i + 1) * accrual,
        adjustmentDays: r2(a.slice(0, i + 1).reduce((n, x) => n + x, 0)),
        paidUsedDays: r2(p.slice(0, i + 1).reduce((n, x) => n + x, 0)),
        unpaidDays: r2(unpaid),
        availableDays: r2(cap(used, y, i)),
        monthPaidDays: r2(monthPaid),
        monthUnpaidDays: r2(monthUnpaid),
      };
    },
  };
}

// ---- History import CSV (B17, B18) -----------------------------------------------------------------

/** RFC 4180-ish: quoted fields ("" escapes a quote, commas and newlines inside quotes), CRLF or LF, BOM ignored. */
export function parseCsvRows(text: string): { line: number; cells: string[] }[] {
  const out: { line: number; cells: string[] }[] = [];
  const src = text.replace(/^\uFEFF/, "");
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const end = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim() !== "")) out.push({ line: start, cells: cells.map((c) => c.trim()) });
    cells = [];
    cell = "";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else {
        if (c === "\n") line++;
        cell += c;
      }
    } else if (c === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (c === ",") {
      cells.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      end();
      start = ++line;
    } else cell += c;
  }
  if (cell !== "" || cells.length) end();
  return out;
}

/** At most this many data rows per import file. */
export const LEAVE_IMPORT_MAX_ROWS = 5000;
export const LEAVE_IMPORT_STATUSES = ["APPROVED", "REJECTED", "CANCELLED"] as const;

/** Slot rules of an imported row: like a request, but the short-leave cap (B8) does not apply to history (B17). */
const importSlotSchema = z
  .strictObject({ ...leaveFields, leaveTypeId: z.undefined().optional() })
  .superRefine((v, ctx) => checkSlot(v, ctx, false));

export interface LeaveRecordCsvRow {
  line: number;
  employeeCode: string;
  startDate: string;
  endDate: string;
  portion: LeavePortion;
  startTime?: string;
  endTime?: string;
  status: (typeof LEAVE_IMPORT_STATUSES)[number];
  /** Type name; null = the default type. */
  leaveType: string | null;
  reason: string | null;
}
export interface LeaveAdjustmentCsvRow {
  line: number;
  employeeCode: string;
  year: number;
  month: number;
  days: number;
  reason: string;
}
type CsvResult<T> = { rows: T[]; errors: { line: number; message: string }[] };

function readCsv<T>(text: string, columns: readonly string[], row: (cells: Record<string, string>) => T | string, line: (r: T, n: number) => T): CsvResult<T> {
  const lines = parseCsvRows(text);
  const errors: { line: number; message: string }[] = [];
  const head = lines.shift();
  if (!head || head.cells.map((c) => c.toLowerCase()).join(",") !== columns.join(",")) {
    return { rows: [], errors: [{ line: head?.line ?? 1, message: `The first line must be the header: ${columns.join(",")}` }] };
  }
  if (!lines.length) return { rows: [], errors: [{ line: head.line, message: "The file has no rows" }] };
  if (lines.length > LEAVE_IMPORT_MAX_ROWS) return { rows: [], errors: [{ line: head.line, message: `At most ${LEAVE_IMPORT_MAX_ROWS} rows per import` }] };
  const rows: T[] = [];
  for (const l of lines) {
    if (l.cells.length !== columns.length) {
      errors.push({ line: l.line, message: `Expected ${columns.length} columns, found ${l.cells.length}` });
      continue;
    }
    const r = row(Object.fromEntries(columns.map((c, i) => [c, l.cells[i]!])));
    if (typeof r === "string") errors.push({ line: l.line, message: r });
    else rows.push(line(r, l.line));
  }
  return { rows, errors };
}
const firstIssue = (e: z.ZodError) => e.issues[0]?.message ?? "Invalid row";

/** B17: parses and validates the leave-records CSV (LEAVE_RECORD_CSV_COLUMNS). Employees and types are resolved by the API. */
export function parseLeaveRecordCsv(text: string): CsvResult<LeaveRecordCsvRow> {
  return readCsv<LeaveRecordCsvRow>(
    text,
    LEAVE_RECORD_CSV_COLUMNS,
    (c) => {
      if (!c.employee_code) return "employee_code is empty";
      const portion = c.portion!.toUpperCase();
      if (!(LEAVE_PORTIONS as readonly string[]).includes(portion)) return `portion must be one of ${LEAVE_PORTIONS.join(", ")}`;
      const status = c.status!.toUpperCase();
      if (!(LEAVE_IMPORT_STATUSES as readonly string[]).includes(status)) return `status must be one of ${LEAVE_IMPORT_STATUSES.join(", ")}`;
      const slot = importSlotSchema.safeParse({ startDate: c.start_date, endDate: c.end_date, portion, ...(c.start_time ? { startTime: c.start_time } : {}), ...(c.end_time ? { endTime: c.end_time } : {}) });
      if (!slot.success) return firstIssue(slot.error);
      if ((c.reason ?? "").length > 500) return "reason is longer than 500 characters";
      if ((c.leave_type ?? "").length > 60) return "leave_type is longer than 60 characters";
      return {
        line: 0,
        employeeCode: c.employee_code.toUpperCase(),
        startDate: slot.data.startDate,
        endDate: slot.data.endDate,
        portion: slot.data.portion,
        ...(slot.data.startTime ? { startTime: slot.data.startTime, endTime: slot.data.endTime } : {}),
        status: status as LeaveRecordCsvRow["status"],
        leaveType: c.leave_type || null,
        reason: c.reason || null,
      };
    },
    (r, line) => ({ ...r, line }),
  );
}

/** B18: parses and validates the adjustments CSV (LEAVE_ADJUSTMENT_CSV_COLUMNS). */
export function parseLeaveAdjustmentCsv(text: string): CsvResult<LeaveAdjustmentCsvRow> {
  const fields = leaveAdjustmentSchema.omit({ employeeId: true });
  return readCsv<LeaveAdjustmentCsvRow>(
    text,
    LEAVE_ADJUSTMENT_CSV_COLUMNS,
    (c) => {
      if (!c.employee_code) return "employee_code is empty";
      const num = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : NaN);
      const v = fields.safeParse({ year: num(c.year!), month: num(c.month!), days: num(c.days!), reason: c.reason });
      if (!v.success) return `${v.error.issues[0]?.path.join(".") || "row"}: ${firstIssue(v.error)}`;
      return { line: 0, employeeCode: c.employee_code.toUpperCase(), ...v.data };
    },
    (r, line) => ({ ...r, line }),
  );
}
