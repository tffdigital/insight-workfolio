import { z } from "zod";
import type { EmployeeRef, Paginated } from "./api.js";
import type { LeavePortion } from "./leave.js";
import type { LeaveCover } from "./leave-management.js";
import { SETTINGS_LIMITS } from "./activity.js";
import { zonedToUtc } from "./timesheet.js";
import { workdaysSchema } from "./schemas.js";

// ---- Work schedule policy (W17/W18) -------------------------------------------------------
// Organisation-wide, with optional per-employee start/workday overrides (employeeTrackingOverrideSchema).
// Append-only history; no row = disabled, and a disabled policy never labels anyone late or absent.
// Holidays (W38) are never ABSENT.

export interface WorkScheduleSettings {
  enabled: boolean;
  /** Local wall-clock start in each employee's own profile time zone, "HH:MM". */
  expectedStart: string;
  /** Minutes after expectedStart before a clock-in counts as late (and absence becomes due). */
  graceMinutes: number;
  /** ISO weekday digits, ascending, each once: 1 = Monday … 7 = Sunday (e.g. "12345"). */
  workdays: string;
}

/** Shown before the first change. Proposed values pending business approval; disabled. */
export const DEFAULT_WORK_SCHEDULE: WorkScheduleSettings = { enabled: false, expectedStart: "09:00", graceMinutes: 15, workdays: "12345" };

export interface WorkSchedulePolicy extends WorkScheduleSettings {
  /** null = never set (defaults shown, disabled). */
  seq: number | null;
  changedBy: { id: string; email: string } | null;
  reason: string | null;
  effectiveAt: string | null;
}

export interface WorkScheduleResponse {
  current: WorkSchedulePolicy;
  history: WorkSchedulePolicy[];
}

const expectedStartSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24-hour)");

export const workScheduleSchema = z.strictObject({
  enabled: z.boolean(),
  expectedStart: expectedStartSchema,
  graceMinutes: z.number().int().min(0).max(240),
  workdays: workdaysSchema,
  reason: z.string().trim().min(3).max(500),
});
export type WorkScheduleInput = z.infer<typeof workScheduleSchema>;

// ---- Daily attendance status -----------------------------------------------------------------

export const DAILY_ATTENDANCE_STATUSES = ["NO_POLICY", "NOT_SCHEDULED", "HOLIDAY", "ON_LEAVE", "PRESENT", "LATE", "ABSENT", "NOT_YET_DUE"] as const;
export type DailyAttendanceStatus = (typeof DAILY_ATTENDANCE_STATUSES)[number];

export const dailyAttendanceQuerySchema = z.object({
  date: z.iso.date(),
  teamId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type DailyAttendanceQuery = z.infer<typeof dailyAttendanceQuerySchema>;

export interface DailyAttendanceRow {
  employee: EmployeeRef;
  /** The requested date, read as a local date in the employee's own time zone. */
  date: string;
  /** Whether the policy in force that day makes it a workday; null when no enabled policy applied. */
  scheduled: boolean | null;
  /** expectedStart + grace on that local date, as a UTC instant; null when not scheduled. */
  dueAt: string | null;
  /** Earliest clock-in that started on that local date (UTC), and the same instant in the employee's zone ("YYYY-MM-DDTHH:mm"). */
  firstClockInAt: string | null;
  firstClockInLocal: string | null;
  /** Minutes after expectedStart (not after the grace period), only when LATE. */
  lateMinutes: number | null;
  /**
   * How approved leave shapes the day (null/absent = no leave): FULL (ON_LEAVE), FIRST_HALF (due from mid-day),
   * SECOND_HALF (normal start, may leave at mid-day), SHORT_LATE_ARRIVAL (a short leave covering the start: due
   * from its end), SHORT_EARLY_DEPARTURE (a short leave later in the day: normal start).
   */
  leaveKind?: LeaveKind;
  /** An approved leave request covering the date (any portion). */
  leave: { id: string; portion: LeavePortion; startTime: string | null; endTime: string | null } | null;
  /** The organisation holiday on that local date. */
  holiday: { name: string } | null;
  status: DailyAttendanceStatus;
}

export interface DailyAttendanceResponse extends Paginated<DailyAttendanceRow> {
  date: string;
  /** Counts over every matching employee (all pages). */
  summary: Record<DailyAttendanceStatus, number>;
  meta: {
    /** Whether any holiday exists; a holiday is HOLIDAY, never ABSENT. */
    holidaysConfigured: boolean;
    /** Per-employee start / workday overrides apply (the override in force at the start of the local day). */
    perPersonOverrides: true;
    /** The policy version in force at the start of each employee's local day applies to that day. */
    policyRule: string;
  };
}

/** ISO weekday (1 = Monday … 7 = Sunday) of a YYYY-MM-DD date. */
export const isoWeekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

export const LEAVE_KINDS = ["FULL", "FIRST_HALF", "SECOND_HALF", "SHORT_LATE_ARRIVAL", "SHORT_EARLY_DEPARTURE"] as const;
export type LeaveKind = (typeof LEAVE_KINDS)[number];
/** Report labels ("" = plain attendance). */
export const LEAVE_KIND_LABEL: Record<LeaveKind, string> = {
  FULL: "Full-day leave",
  FIRST_HALF: "Half-day leave (first half)",
  SECOND_HALF: "Half-day leave (second half)",
  SHORT_LATE_ARRIVAL: "Late arrival with approved short leave",
  SHORT_EARLY_DEPARTURE: "Early departure with approved short leave",
};

/** Default scheduled day length when the employee has no shift: 8 hours from the expected start. */
export const DEFAULT_SCHEDULED_DAY_MS = 8 * 3_600_000;

/**
 * The working part of one scheduled day after approved leave (the one rule shared by attendance status and
 * shift reminders). `day`: the scheduled start, mid-point and end (UTC ms). Returns null for FULL leave.
 * - FIRST_HALF: work starts at the mid-point.
 * - A SHORT leave covering the (possibly moved) start — start_time ≤ start < end_time, or starting within
 *   `graceMs` after it — moves the start to its end (repeated, so back-to-back covers chain).
 * - SECOND_HALF: work ends at the mid-point (no early-departure flag before it).
 * Short-leave times are local wall-clock times of `date` in `timeZone`.
 */
export function leaveAdjustedDay(
  day: { startMs: number; midMs: number; endMs: number },
  cover: readonly LeaveCover[],
  date: string,
  timeZone: string,
  graceMs: number,
): { startMs: number; endMs: number; kind: LeaveKind | null } | null {
  if (cover.some((c) => c.kind === "FULL")) return null;
  const first = cover.some((c) => c.kind === "FIRST_HALF");
  const second = cover.some((c) => c.kind === "SECOND_HALF");
  const shorts = cover.flatMap((c) => (c.kind === "SHORT" ? [[Date.parse(zonedToUtc(`${date}T${c.startTime}`, timeZone)), Date.parse(zonedToUtc(`${date}T${c.endTime}`, timeZone))] as const] : []));
  const base = first ? day.midMs : day.startMs;
  let start = base;
  for (let moved = true; moved; ) {
    const hit = shorts.find(([a, b]) => b > start && a <= start + graceMs);
    moved = !!hit;
    if (hit) start = hit[1];
  }
  const kind: LeaveKind | null = first ? "FIRST_HALF" : start > base ? "SHORT_LATE_ARRIVAL" : second ? "SECOND_HALF" : shorts.length ? "SHORT_EARLY_DEPARTURE" : null;
  return { startMs: start, endMs: second ? day.midMs : day.endMs, kind };
}

/**
 * Status of one employee on one local date. Precedence: holiday → HOLIDAY; no enabled policy →
 * NO_POLICY (ON_LEAVE for full-day leave); not a workday → NOT_SCHEDULED; full-day leave (or both halves) →
 * ON_LEAVE; otherwise the working part of the day (leaveAdjustedDay) decides: a clock-in that day → PRESENT or
 * LATE (minutes after the moved start), else ABSENT once the moved start + grace has passed, else NOT_YET_DUE.
 *
 * Scheduled day (for the half-day mid-point): the employee's shift occurrence on that date when they have one
 * (`shift`, e.g. 22:00–06:00 → mid-point 02:00 next day), else expectedStart + 8 h (mid-point expectedStart + 4 h).
 * The normal (no-leave) start is always the schedule's expectedStart, as before.
 */
export function dailyAttendanceStatus(input: {
  date: string;
  timeZone: string;
  policy: WorkScheduleSettings | null;
  firstClockInAt: string | null;
  /** leaveCover(approved leave_ledger rows, date); omitted = no leave. */
  leave?: readonly LeaveCover[];
  /** The employee's shift occurrence starting on `date` (UTC ISO), when they have a shift. */
  shift?: { startAt: string; endAt: string } | null;
  holiday?: boolean;
  now: number;
}): Pick<DailyAttendanceRow, "status" | "scheduled" | "dueAt" | "lateMinutes" | "leaveKind"> {
  if (input.holiday) return { status: "HOLIDAY", scheduled: false, dueAt: null, lateMinutes: null };
  const cover = input.leave ?? [];
  const full = cover.some((c) => c.kind === "FULL");
  const p = input.policy?.enabled ? input.policy : null;
  if (!p) return { status: full ? "ON_LEAVE" : "NO_POLICY", scheduled: null, dueAt: null, lateMinutes: null, ...(full && { leaveKind: "FULL" as const }) };
  if (!p.workdays.includes(String(isoWeekday(input.date)))) return { status: "NOT_SCHEDULED", scheduled: false, dueAt: null, lateMinutes: null };
  const graceMs = p.graceMinutes * 60_000;
  const startMs = Date.parse(zonedToUtc(`${input.date}T${p.expectedStart}`, input.timeZone));
  const [from, to] = input.shift ? [Date.parse(input.shift.startAt), Date.parse(input.shift.endAt)] : [startMs, startMs + DEFAULT_SCHEDULED_DAY_MS];
  const work = leaveAdjustedDay({ startMs, midMs: from + (to - from) / 2, endMs: to }, cover, input.date, input.timeZone, graceMs);
  if (!work) return { scheduled: true, dueAt: new Date(startMs + graceMs).toISOString(), status: "ON_LEAVE", lateMinutes: null, leaveKind: "FULL" };
  const due = work.startMs + graceMs;
  const base = { scheduled: true, dueAt: new Date(due).toISOString(), ...(work.kind && { leaveKind: work.kind }) };
  if (input.firstClockInAt) {
    const at = Date.parse(input.firstClockInAt);
    return at > due ? { ...base, status: "LATE", lateMinutes: Math.floor((at - work.startMs) / 60_000) } : { ...base, status: "PRESENT", lateMinutes: null };
  }
  return { ...base, status: input.now > due ? "ABSENT" : "NOT_YET_DUE", lateMinutes: null };
}

// ---- Per-employee overrides (W17 start/workdays, W21 idle threshold) --------------------------
// Append-only history per employee; each version is the full override set. null = inherit the
// organisation value. Grace minutes and the on/off switch always come from the organisation schedule.

export interface EmployeeTrackingOverride {
  expectedStart: string | null;
  workdays: string | null;
  idleThresholdSeconds: number | null;
  /** F08: may this employee view their own screenshots? null = the organisation switch. */
  screenshotSelfView: boolean | null;
}

export const employeeTrackingOverrideSchema = z.strictObject({
  expectedStart: expectedStartSchema.nullable(),
  workdays: workdaysSchema.nullable(),
  idleThresholdSeconds: z.number().int().min(SETTINGS_LIMITS.idleThresholdSeconds.min).max(SETTINGS_LIMITS.idleThresholdSeconds.max).nullable(),
  /** Omitted (older clients): the current value carries over. */
  screenshotSelfView: z.boolean().nullable().optional(),
  reason: z.string().trim().min(3).max(500),
});
export type EmployeeTrackingOverrideInput = z.infer<typeof employeeTrackingOverrideSchema>;

export interface EmployeeTrackingOverridesResponse {
  employeeId: string;
  /** The override in force now (all null = none). */
  override: EmployeeTrackingOverride;
  organisation: { schedule: WorkScheduleSettings; idleThresholdSeconds: number; sampleSeconds: number; screenshotSelfView: boolean };
  /** What applies to this employee: new days' schedule, the idle threshold the desktop receives, own-screenshot access. */
  effective: { schedule: WorkScheduleSettings; idleThresholdSeconds: number; screenshotSelfView: boolean };
  /** Newest first. */
  history: (EmployeeTrackingOverride & { reason: string; changedBy: { id: string; email: string }; effectiveAt: string })[];
}

/** The organisation schedule with an employee's start/workday override applied (null fields inherit). */
export const withScheduleOverride = <T extends WorkScheduleSettings>(policy: T, o: Pick<EmployeeTrackingOverride, "expectedStart" | "workdays"> | null | undefined): T => ({
  ...policy,
  expectedStart: o?.expectedStart ?? policy.expectedStart,
  workdays: o?.workdays ?? policy.workdays,
});

/** Idle threshold for an employee: their override, never below two sampling intervals (as the organisation setting). */
export const effectiveIdleThreshold = (org: { idleThresholdSeconds: number; sampleSeconds: number }, override: number | null | undefined) =>
  override == null ? org.idleThresholdSeconds : Math.max(override, 2 * org.sampleSeconds);

// ---- Expected work window (W24) ---------------------------------------------------------------

/** One scheduled local day: when work is expected to start, and when a clock-in becomes late. */
export interface ExpectedWorkDay {
  date: string;
  /** expectedStart on that local date (UTC instant). */
  startAt: string;
  /** startAt + grace (UTC instant). */
  dueAt: string;
}

/**
 * GET /attendance/expected?from&to[&employeeId]: the effective schedule (per-person override, else the
 * organisation) for each local date in the range. Only scheduled days are listed: no enabled schedule,
 * non-workdays and holidays have no window. The schedule defines a start only, never an end.
 */
export interface ExpectedScheduleResponse {
  employeeId: string;
  timezone: string;
  days: ExpectedWorkDay[];
}
