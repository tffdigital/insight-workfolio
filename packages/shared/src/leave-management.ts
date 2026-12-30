import { z } from "zod";
import type { EmployeeRef, Paginated, UserRef } from "./api.js";
import {
  LEAVE_PORTIONS,
  leaveSlotFields,
  refineLeaveSlot,
  type LeavePortion,
  type LeaveStatus,
  type Slot,
} from "./leave.js";

/**
 * Leave management v2: the monthly entitlement, Super Admin administration, historical import, calendar
 * and audit. THE canonical leave calculation lives here (monthlyUnits / monthlyBalances / leaveCover);
 * the API, dashboard, desktop and attendance reports must call these, never re-derive them.
 *
 * Monthly entitlement model (when the policy is enabled, from its effective month):
 * - each eligible employee gets `fullDaysPerMonth` days (default 1) and `shortLeavesPerMonth` short leaves
 *   (default 2) per calendar month of their own time zone;
 * - a FULL_DAY uses 1 day per working date, a half day 0.5 (so 1 day = 1 full or 2 halves, never 1 full + 1 half);
 * - a SHORT leave uses 1 short leave (at most SHORT_LEAVE_MAX_MINUTES long) and never a day;
 * - only leave types with `monthlyEntitlement` draw on it; other types keep their yearly allowance (W36);
 * - available = entitlement + adjustments + carried (carry-forward is capped by the policy, default 0 = none);
 * - creating needs approved + pending + new ≤ available; approving needs approved + new ≤ available.
 */

// ---- Policy -----------------------------------------------------------------------------------

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM");
export const leaveMonthSchema = month;
const halfSteps = (min: number, max: number) => z.number().min(min).max(max).multipleOf(0.5, "Use steps of 0.5");

export interface LeavePolicy {
  enabled: boolean;
  /** First month the entitlement applies (YYYY-MM); null while never enabled. Earlier months are never re-rated. */
  effectiveMonth: string | null;
  fullDaysPerMonth: number;
  shortLeavesPerMonth: number;
  /** Unused full-day balance carried into the next month, at most this many days. 0 = no carry-forward (default). */
  carryForwardMaxDays: number;
  /** An employee who joins on or before this local day of a month is entitled for that month; later joiners start next month. */
  joinerCutoffDay: number;
  updatedBy: UserRef | null;
  updatedAt: string;
}
/** PUT /leave/policy (Super Admin). Reason is mandatory and audited. */
export const updateLeavePolicySchema = z.strictObject({
  enabled: z.boolean(),
  effectiveMonth: month.nullable(),
  fullDaysPerMonth: halfSteps(0, 31),
  shortLeavesPerMonth: z.number().int().min(0).max(31),
  carryForwardMaxDays: halfSteps(0, 31),
  joinerCutoffDay: z.number().int().min(1).max(31),
  reason: z.string().trim().min(3).max(500),
}).refine((v) => !v.enabled || v.effectiveMonth !== null, { message: "Choose the first month the entitlement applies", path: ["effectiveMonth"] });
export type UpdateLeavePolicy = z.infer<typeof updateLeavePolicySchema>;

export const LEAVE_ENTITLEMENT_RULE =
  "Each month (your time zone) you get the full-day entitlement and the short-leave allowance shown. A full day uses 1 day, a first or second half 0.5 day: one day is one full day or two halves. Holidays and non-workdays use nothing. A short leave uses one short leave, never a day, and lasts at most 2 hours. Pending requests hold their share until decided; cancelled, rejected and revoked leave gives it back.";

// ---- Months and eligibility ----------------------------------------------------------------------

/** "2026-12" → "2027-01". */
export function nextMonth(m: string): string {
  const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
}
/** Inclusive list of months from `from` to `to` (empty when from > to). */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
}
/** Last calendar date of a month. */
export function monthEnd(m: string): string {
  const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
  return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, "0")}`;
}

/**
 * Whether an employee is entitled for `month`: the policy is enabled and the month is on/after its effective
 * month, the employee is not terminated, and they joined (local date) before the month, or within it on or
 * before the cutoff day.
 */
export function entitledForMonth(policy: Pick<LeavePolicy, "enabled" | "effectiveMonth" | "joinerCutoffDay">, m: string, joinedLocalDate: string, terminated: boolean): boolean {
  if (!policy.enabled || !policy.effectiveMonth || m < policy.effectiveMonth || terminated) return false;
  const joinMonth = joinedLocalDate.slice(0, 7);
  if (m > joinMonth) return true;
  return m === joinMonth && Number(joinedLocalDate.slice(8, 10)) <= policy.joinerCutoffDay;
}

// ---- Usage (the one place a request is converted into entitlement units) -----------------------

const DAY_MS = 86_400_000;
/**
 * What one request uses of `month`'s entitlement: working days (FULL_DAY 1 per working date, halves 0.5)
 * and short leaves (1 per SHORT dated in the month). Holidays and, when `workdays` is set ("12345" ISO
 * weekdays), non-workdays use nothing — the same rule as the yearly balance (LEAVE_BALANCE_DAY_RULE).
 */
export function monthlyUnits(r: Slot, m: string, holidays: ReadonlySet<string>, workdays: string | null): { days: number; shorts: number } {
  if (r.portion === "SHORT") return { days: 0, shorts: r.startDate.startsWith(m) ? 1 : 0 };
  const from = r.startDate > `${m}-01` ? r.startDate : `${m}-01`;
  const to = r.endDate < monthEnd(m) ? r.endDate : monthEnd(m);
  let days = 0;
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (holidays.has(d) || (workdays && !workdays.includes(String(new Date(t).getUTCDay() || 7)))) continue;
    days++;
  }
  return { days: r.portion === "FULL_DAY" ? days : days / 2, shorts: 0 };
}

export interface MonthInput {
  month: string;
  /** The allocation record, or null when none exists (not eligible, or not allocated yet). */
  entitlement: { fullDays: number; shortLeaves: number } | null;
  adjustments: { fullDaysDelta: number; shortLeavesDelta: number }[];
  /** Usage of entitlement-type leave in this month, from the ledger (APPROVED / PENDING only). */
  usage: { status: LeaveStatus; portion: LeavePortion; days: number; shorts: number }[];
}

export interface MonthlyLeaveBalance {
  month: string;
  allocated: boolean;
  entitlementDays: number;
  carriedDays: number;
  adjustmentDays: number;
  /** entitlement + carried + adjustments. */
  availableDays: number;
  /** Approved days from FULL_DAY requests and approved half-day requests (count), for display. */
  fullDaysUsed: number;
  halfDaysUsed: number;
  /** Approved days (full + 0.5 × halves). */
  usedDays: number;
  pendingDays: number;
  /** available − used (may be negative only after an audited adjustment below usage). */
  remainingDays: number;
  shortAllowance: number;
  shortUsed: number;
  shortPending: number;
  shortRemaining: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Balances for consecutive months (ascending, no gaps), carrying unused days forward up to
 * `carryForwardMaxDays`. Pass months from the policy's effective month so carry is complete.
 */
export function monthlyBalances(inputs: readonly MonthInput[], carryForwardMaxDays: number): MonthlyLeaveBalance[] {
  const out: MonthlyLeaveBalance[] = [];
  let carry = 0;
  for (const i of inputs) {
    const sum = <K extends "days" | "shorts">(k: K, s: LeaveStatus, p?: (x: LeavePortion) => boolean) =>
      i.usage.filter((u) => u.status === s && (!p || p(u.portion))).reduce((n, u) => n + u[k], 0);
    const entitlementDays = i.entitlement?.fullDays ?? 0;
    const adjustmentDays = i.adjustments.reduce((n, a) => n + a.fullDaysDelta, 0);
    const availableDays = r2(entitlementDays + carry + adjustmentDays);
    const usedDays = r2(sum("days", "APPROVED"));
    const shortAllowance = (i.entitlement?.shortLeaves ?? 0) + i.adjustments.reduce((n, a) => n + a.shortLeavesDelta, 0);
    const shortUsed = sum("shorts", "APPROVED");
    out.push({
      month: i.month,
      allocated: i.entitlement !== null,
      entitlementDays,
      carriedDays: carry,
      adjustmentDays: r2(adjustmentDays),
      availableDays,
      fullDaysUsed: r2(sum("days", "APPROVED", (p) => p === "FULL_DAY")),
      halfDaysUsed: i.usage.filter((u) => u.status === "APPROVED" && (u.portion === "FIRST_HALF" || u.portion === "SECOND_HALF") && u.days > 0).length,
      usedDays,
      pendingDays: r2(sum("days", "PENDING")),
      remainingDays: r2(availableDays - usedDays),
      shortAllowance,
      shortUsed,
      shortPending: sum("shorts", "PENDING"),
      shortRemaining: shortAllowance - shortUsed,
    });
    carry = Math.min(carryForwardMaxDays, Math.max(0, r2(availableDays - usedDays)));
  }
  return out;
}

/**
 * Whether `need` fits `b`. On create pending usage also counts (an employee cannot queue more than they
 * have); on approve only approved usage does. Returns the refusal message, or null when it fits.
 */
export function entitlementShortfall(b: MonthlyLeaveBalance, need: { days: number; shorts: number }, stage: "create" | "approve"): string | null {
  const days = b.usedDays + (stage === "create" ? b.pendingDays : 0);
  const shorts = b.shortUsed + (stage === "create" ? b.shortPending : 0);
  if (need.days && days + need.days > b.availableDays) {
    return `Not enough leave for ${b.month}: ${r2(Math.max(0, b.availableDays - days))} of ${b.availableDays} days remain${stage === "create" && b.pendingDays ? " (pending requests included)" : ""} and this request uses ${need.days}`;
  }
  if (need.shorts && shorts + need.shorts > b.shortAllowance) {
    return `No short leave left for ${b.month}: ${Math.max(0, b.shortAllowance - shorts)} of ${b.shortAllowance} remain${stage === "create" && b.shortPending ? " (pending requests included)" : ""}`;
  }
  return null;
}

// ---- Attendance cover (the one rule for how approved leave affects a working day) ----------------

/**
 * How approved leave covers one local date. FULL: the whole day is leave. FIRST_HALF / SECOND_HALF: half of
 * the scheduled day (the other half follows normal attendance rules). SHORT: only [startTime, endTime).
 * Pass APPROVED ledger rows only.
 */
export type LeaveCover = { kind: "FULL" } | { kind: "FIRST_HALF" } | { kind: "SECOND_HALF" } | { kind: "SHORT"; startTime: string; endTime: string };
export function leaveCover(approved: readonly Slot[], date: string): LeaveCover[] {
  const out: LeaveCover[] = [];
  for (const r of approved) {
    if (r.startDate > date || r.endDate < date) continue;
    if (r.portion === "FULL_DAY") return [{ kind: "FULL" }];
    if (r.portion === "SHORT") out.push({ kind: "SHORT", startTime: r.startTime!, endTime: r.endTime! });
    else out.push({ kind: r.portion });
  }
  // Both halves approved = the full day.
  return out.some((c) => c.kind === "FIRST_HALF") && out.some((c) => c.kind === "SECOND_HALF") ? [{ kind: "FULL" }] : out;
}
/** Leave-day weight for reports: 1 full, 0.5 per half, 0 for short leave. */
export const leaveDayWeight = (cover: readonly LeaveCover[]): number =>
  cover.some((c) => c.kind === "FULL") ? 1 : cover.filter((c) => c.kind === "FIRST_HALF" || c.kind === "SECOND_HALF").length * 0.5;

// ---- Super Admin actions --------------------------------------------------------------------

const reason = z.string().trim().min(3, "Give a reason (at least 3 characters)").max(500);
/** POST /leave/admin: enter leave for an employee (requested_by = that employee, entered_by = the Super Admin). */
export const adminCreateLeaveSchema = z
  .strictObject({ ...leaveSlotFields, employeeId: z.uuid(), approve: z.boolean().default(false), adminReason: reason })
  .superRefine(refineLeaveSlot);
export type AdminCreateLeave = z.infer<typeof adminCreateLeaveSchema>;
/** POST /leave/:id/correct: replace a pending/approved request (the old one becomes SUPERSEDED). */
export const correctLeaveSchema = z.strictObject({ ...leaveSlotFields, adminReason: reason }).superRefine(refineLeaveSlot);
export type CorrectLeave = z.infer<typeof correctLeaveSchema>;
/** POST /leave/:id/revoke (approved) and /leave/:id/withdraw (pending, Super Admin). */
export const closeLeaveSchema = z.strictObject({ reason });
/** POST /leave/adjustments. */
export const leaveAdjustmentSchema = z
  .strictObject({ employeeId: z.uuid(), month, fullDaysDelta: halfSteps(-31, 31).default(0), shortLeavesDelta: z.number().int().min(-31).max(31).default(0), reason })
  .refine((v) => v.fullDaysDelta !== 0 || v.shortLeavesDelta !== 0, { message: "Change the days or the short leaves", path: ["fullDaysDelta"] });
export type LeaveAdjustmentInput = z.infer<typeof leaveAdjustmentSchema>;
export interface LeaveAdjustment {
  id: string;
  employee: EmployeeRef;
  month: string;
  fullDaysDelta: number;
  shortLeavesDelta: number;
  reason: string;
  importBatchId: string | null;
  createdBy: UserRef;
  createdAt: string;
}

// ---- Entitlement API ------------------------------------------------------------------------

/** GET /leave/entitlements/me?month — the caller's own month (profile from the session). */
export const leaveEntitlementMeQuerySchema = z.strictObject({ month: month.optional() });
/** GET /leave/entitlements?month&q&teamId&page&pageSize — admins; team heads their teams. */
export const leaveEntitlementQuerySchema = z.object({
  month: month.optional(),
  q: z.string().trim().max(100).optional(),
  teamId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export interface LeaveEntitlementRow {
  employee: EmployeeRef;
  eligible: boolean;
  balance: MonthlyLeaveBalance;
}
export interface LeaveEntitlementMeResponse {
  month: string;
  policy: Pick<LeavePolicy, "enabled" | "effectiveMonth" | "fullDaysPerMonth" | "shortLeavesPerMonth" | "carryForwardMaxDays">;
  row: LeaveEntitlementRow;
  rule: string;
}
export interface LeaveEntitlementsResponse extends Paginated<LeaveEntitlementRow> {
  month: string;
  rule: string;
}

/** GET /leave/allocations?month — allocation status; POST /leave/allocations/run {month} — reconcile (idempotent). */
export const leaveAllocationRunSchema = z.strictObject({ month });
export interface LeaveAllocationStatus {
  month: string;
  policyEnabled: boolean;
  eligible: number;
  allocated: number;
  /** Eligible employees without a record for the month (the reconcile run creates them). */
  missing: EmployeeRef[];
  lastAllocatedAt: string | null;
}

// ---- Calendar -------------------------------------------------------------------------------

/** GET /leave/calendar?month&employeeId&teamId&mine. Employees always get their own. */
export const leaveCalendarQuerySchema = z.object({
  month,
  employeeId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  mine: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
});
export interface LeaveCalendarEntry {
  id: string;
  source: "WORKFOLIO" | "IMPORT";
  employee: EmployeeRef;
  startDate: string;
  endDate: string;
  portion: LeavePortion;
  startTime: string | null;
  endTime: string | null;
  status: LeaveStatus;
  leaveType: { id: string; name: string };
  /** Only for the employee themself and admins; null for anyone else. */
  reason: string | null;
  decidedBy: UserRef | null;
  decidedAt: string | null;
}
export interface LeaveCalendarResponse {
  month: string;
  /** Every date of the month, first to last. */
  days: string[];
  /** "Today" in the viewer's own zone (employees) or the organisation default (admins). */
  today: string;
  entries: LeaveCalendarEntry[];
}

// ---- Audit ----------------------------------------------------------------------------------

export const LEAVE_AUDIT_ACTIONS = [
  "REQUEST_CREATED",
  "REQUEST_ENTERED_FOR_EMPLOYEE",
  "REQUEST_CORRECTED",
  "REQUEST_APPROVED",
  "REQUEST_REJECTED",
  "REQUEST_CANCELLED",
  "REQUEST_REVOKED",
  "BALANCE_ADJUSTED",
  "ENTITLEMENT_ALLOCATED",
  "HISTORY_IMPORTED",
  "TYPE_CREATED",
  "TYPE_CHANGED",
  "POLICY_CHANGED",
] as const;
export type LeaveAuditAction = (typeof LEAVE_AUDIT_ACTIONS)[number];
export const LEAVE_ACTOR_ROLES = ["SUPER_ADMIN", "ADMIN", "TEAM_HEAD", "EMPLOYEE", "SYSTEM"] as const;
export type LeaveActorRole = (typeof LEAVE_ACTOR_ROLES)[number];
export const leaveAuditQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  leaveRequestId: z.uuid().optional(),
  action: z.enum(LEAVE_AUDIT_ACTIONS).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export interface LeaveAuditEvent {
  id: string;
  action: LeaveAuditAction;
  actor: UserRef | null;
  actorRole: LeaveActorRole;
  employee: EmployeeRef | null;
  leaveRequestId: string | null;
  relatedId: string | null;
  previous: unknown;
  next: unknown;
  reason: string | null;
  at: string;
}

// ---- Historical import ------------------------------------------------------------------------

/** CSV columns, in template order. record_type LEAVE uses the leave columns; ADJUSTMENT uses month and deltas. */
export const LEAVE_IMPORT_COLUMNS = [
  "record_type",
  "employee_code",
  "source_ref",
  "leave_type",
  "start_date",
  "end_date",
  "portion",
  "start_time",
  "end_time",
  "status",
  "month",
  "full_days_delta",
  "short_leaves_delta",
  "note",
] as const;
/** Optional trailing column of a failed-row file (the reasons); ignored on import, so the file can be fixed and re-imported. */
export const LEAVE_IMPORT_ERRORS_COLUMN = "errors";
export const LEAVE_IMPORT_MAX_ROWS = 5000;
export const LEAVE_IMPORT_MAX_BYTES = 1_000_000;
export const LEAVE_IMPORT_TEMPLATE = [
  LEAVE_IMPORT_COLUMNS.join(","),
  "LEAVE,EMP-001,OLD-1001,General,2026-03-02,2026-03-02,FULL_DAY,,,APPROVED,,,,Imported from the old HR sheet",
  "LEAVE,EMP-001,OLD-1002,General,2026-03-10,2026-03-10,FIRST_HALF,,,APPROVED,,,,",
  "LEAVE,EMP-001,OLD-1003,General,2026-03-12,2026-03-12,SHORT,09:00,11:00,APPROVED,,,,Late arrival",
  "ADJUSTMENT,EMP-001,OLD-BAL-2026-03,,,,,,,,2026-03,0.5,0,Opening balance from the old HR sheet",
].join("\n") + "\n";

/** POST /leave/imports/preview and POST /leave/imports. `fileSha256` (commit only) must match the previewed file. */
export const leaveImportPreviewSchema = z.strictObject({ fileName: z.string().trim().min(1).max(200), csv: z.string().min(1).max(LEAVE_IMPORT_MAX_BYTES) });
export const leaveImportCommitSchema = leaveImportPreviewSchema.extend({ fileSha256: z.string().regex(/^[0-9a-f]{64}$/) });

/** One CSV row validated in isolation (employee mapping, type lookup and duplicates are the API's). */
export const leaveImportLeaveRowSchema = z
  .strictObject({
    recordType: z.literal("LEAVE"),
    employeeCode: z.string().trim().min(2).max(32).transform((v) => v.toUpperCase()),
    sourceRef: z.string().trim().max(200).optional().transform((v) => v || undefined),
    leaveType: z.string().trim().max(60).optional().transform((v) => v || undefined),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    portion: z.enum(LEAVE_PORTIONS),
    startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 14:30").optional(),
    endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 14:30").optional(),
    status: z.enum(["APPROVED", "REJECTED", "PENDING", "CANCELLED"]),
    note: z.string().trim().max(500).optional().transform((v) => v || undefined),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (v.endDate < v.startDate) issue("end_date is before start_date");
    if (v.portion !== "FULL_DAY" && v.endDate !== v.startDate) issue("A half day or short leave is on a single date");
    if (v.portion === "SHORT") {
      if (!v.startTime || !v.endTime) issue("A short leave needs start_time and end_time");
      else if (v.endTime <= v.startTime) issue("end_time must be after start_time");
    } else if (v.startTime || v.endTime) issue("Times are only for a short leave");
  });
export const leaveImportAdjustmentRowSchema = z.strictObject({
  recordType: z.literal("ADJUSTMENT"),
  employeeCode: z.string().trim().min(2).max(32).transform((v) => v.toUpperCase()),
  sourceRef: z.string().trim().min(1, "An adjustment needs a source_ref").max(200),
  month,
  fullDaysDelta: z.coerce.number().min(-31).max(31).multipleOf(0.5, "Use steps of 0.5").default(0),
  shortLeavesDelta: z.coerce.number().int().min(-31).max(31).default(0),
  note: z.string().trim().min(3, "An adjustment needs a note (its reason)").max(500),
}).refine((v) => v.fullDaysDelta !== 0 || v.shortLeavesDelta !== 0, "An adjustment must change something");
export type LeaveImportLeaveRow = z.infer<typeof leaveImportLeaveRowSchema>;
export type LeaveImportAdjustmentRow = z.infer<typeof leaveImportAdjustmentRowSchema>;

/** Natural duplicate key for a LEAVE row without a source_ref. */
export const leaveImportNaturalRef = (r: Pick<LeaveImportLeaveRow, "startDate" | "endDate" | "portion" | "startTime" | "endTime">) =>
  `auto:${r.startDate}|${r.endDate}|${r.portion}|${r.startTime ?? ""}|${r.endTime ?? ""}`;

export interface LeaveImportPreviewRow {
  /** 1-based CSV line (the header is line 1). */
  line: number;
  recordType: "LEAVE" | "ADJUSTMENT" | null;
  employee: EmployeeRef | null;
  /** IMPORT: will be imported. DUPLICATE: already imported, or the same leave exists in Workfolio (skipped). ERROR: refused. */
  outcome: "IMPORT" | "DUPLICATE" | "ERROR";
  errors: string[];
  warnings: string[];
  /** The values that will be stored (LEAVE or ADJUSTMENT row), when parsable. */
  record: LeaveImportLeaveRow | LeaveImportAdjustmentRow | null;
  /** The raw CSV cells of the line, as uploaded (for a failed-row file that can be fixed and re-imported). */
  cells: string[];
}
export interface LeaveImportPreview {
  fileName: string;
  fileSha256: string;
  /** True when this exact file was already imported (commit will be refused). */
  alreadyImported: boolean;
  totals: { rows: number; import: number; duplicate: number; error: number };
  rows: LeaveImportPreviewRow[];
}
export interface LeaveImportBatch {
  id: string;
  fileName: string;
  fileSha256: string;
  totalRows: number;
  importedRows: number;
  duplicateRows: number;
  failedRows: number;
  createdBy: UserRef;
  createdAt: string;
}
export interface LeaveImportResult {
  batch: LeaveImportBatch;
  /** Rows not imported (duplicates and errors) with their reasons: the failed-row report. */
  skipped: LeaveImportPreviewRow[];
}
export interface HistoricalLeaveRecord {
  id: string;
  employee: EmployeeRef;
  importBatchId: string;
  sourceRef: string;
  leaveType: { id: string; name: string };
  startDate: string;
  endDate: string;
  portion: LeavePortion;
  startTime: string | null;
  endTime: string | null;
  status: Extract<LeaveStatus, "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED">;
  note: string | null;
  importedAt: string;
}
/** GET /leave/history?employeeId&page — imported records (admins; employees: their own via mine=true). */
export const leaveHistoryQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  mine: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
  importBatchId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * Minimal RFC 4180 CSV parser (quoted fields, "" escapes, CRLF/LF). Returns rows of raw strings; blank
 * trailing lines are dropped. Throws on an unterminated quote.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  const endField = () => {
    row.push(field);
    field = "";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") endField();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      endField();
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error("Unterminated quoted field");
  if (field !== "" || row.length) {
    endField();
    rows.push(row);
  }
  while (rows.length && rows.at(-1)!.every((f) => f.trim() === "")) rows.pop();
  return rows;
}

/** Status labels for every UI. */
export const LEAVE_STATUS_LABEL: Record<LeaveStatus, string> = {
  PENDING: "Pending",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
  REVOKED: "Revoked",
  SUPERSEDED: "Corrected",
};
export const LEAVE_PORTION_LABEL: Record<LeavePortion, string> = { FULL_DAY: "Full day", FIRST_HALF: "First half", SECOND_HALF: "Second half", SHORT: "Short leave" };
