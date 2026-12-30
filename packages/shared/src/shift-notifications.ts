import { z } from "zod";
import type { EmployeeRef, Paginated } from "./api.js";
import { occurrenceOn, type ShiftOccurrence, type ShiftTimes } from "./shifts.js";
import { addDays, localDate } from "./timesheet.js";

/**
 * Automated shift email reminders (docs/features/AUTOMATED-SHIFT-EMAIL-NOTIFICATIONS.md).
 * SEN-01 CLOCK_IN_REMINDER  10 min before the shift starts.
 * SEN-02 CLOCK_OUT_REMINDER 10 min before the shift ends.
 * SEN-03 MISSED_CLOCK_OUT   10 min after the shift ended, only if still clocked in.
 */
export const SHIFT_NOTIFICATION_TYPES = ["CLOCK_IN_REMINDER", "CLOCK_OUT_REMINDER", "MISSED_CLOCK_OUT"] as const;
export type ShiftNotificationType = (typeof SHIFT_NOTIFICATION_TYPES)[number];

export const SHIFT_NOTIFICATION_STATUSES = ["PENDING", "PROCESSING", "SENT", "SKIPPED", "FAILED"] as const;
export type ShiftNotificationStatus = (typeof SHIFT_NOTIFICATION_STATUSES)[number];

/** Why a queued reminder was not sent (re-checked immediately before every send attempt). */
export const SHIFT_NOTIFICATION_SKIP_REASONS = [
  "DISABLED", // the type was switched off after it was queued
  "NO_SHIFT", // the shift was removed
  "SHIFT_CHANGED", // the shift's start/end/zone/workdays changed: this occurrence no longer exists as queued
  "HOLIDAY",
  "ON_LEAVE", // approved leave covering that reminder (portion-aware: full day all; first half clock-in; second half clock-out and missed clock-out) on the occurrence date
  "EMPLOYEE_INACTIVE", // account not ACTIVE or employment status not ACTIVE
  "INVALID_EMAIL",
  "ALREADY_CLOCKED_IN",
  "NOT_CLOCKED_IN", // a clock-out reminder for a shift the employee never clocked in to
  "ALREADY_CLOCKED_OUT",
  "EXPIRED", // too late to be useful (downtime, or retries ran past the window)
] as const;
export type ShiftNotificationSkipReason = (typeof SHIFT_NOTIFICATION_SKIP_REASONS)[number];

const MIN = 60_000;
/**
 * When each reminder is due relative to its anchor (shift start or end), and how long after that it is still
 * worth sending. ponytail: fixed offsets (owner-approved temporary policy, 2026-12-01); make them settings if the owner asks.
 */
export const SHIFT_REMINDER_TIMING: Record<ShiftNotificationType, { anchor: "start" | "end"; offsetMs: number; validForMs: number }> = {
  CLOCK_IN_REMINDER: { anchor: "start", offsetMs: -10 * MIN, validForMs: 25 * MIN }, // until 15 min into the shift
  CLOCK_OUT_REMINDER: { anchor: "end", offsetMs: -10 * MIN, validForMs: 10 * MIN }, // until the shift ends
  MISSED_CLOCK_OUT: { anchor: "end", offsetMs: 10 * MIN, validForMs: 60 * MIN },
};

export interface ShiftReminderPlan {
  type: ShiftNotificationType;
  occurrence: ShiftOccurrence;
  /** The anchor instant (shift start or end, UTC ISO): part of the idempotency key. */
  anchorAt: string;
  scheduledAt: string;
  expiresAt: string;
}

export function reminderPlan(type: ShiftNotificationType, occurrence: ShiftOccurrence): ShiftReminderPlan {
  const t = SHIFT_REMINDER_TIMING[type];
  const anchorAt = t.anchor === "start" ? occurrence.startAt : occurrence.endAt;
  const scheduled = Date.parse(anchorAt) + t.offsetMs;
  return { type, occurrence, anchorAt, scheduledAt: new Date(scheduled).toISOString(), expiresAt: new Date(scheduled + t.validForMs).toISOString() };
}

/**
 * Unique per employee, type and shift occurrence. The anchor instant (not just the date) is in the key, so a
 * changed shift time is a new reminder and the old one goes stale; an unchanged shift is always the same key.
 */
export const shiftReminderKey = (employeeId: string, p: Pick<ShiftReminderPlan, "type" | "anchorAt">) => `${p.type}:${employeeId}:${p.anchorAt}`;

/**
 * Reminders due at `now` for one shift: working-day occurrences around now (shift zone; overnight and DST via
 * occurrenceOn) whose scheduled time has passed and whose window has not. Pure: the caller queues them.
 */
export function dueShiftReminders(s: ShiftTimes, now: number, types: readonly ShiftNotificationType[] = SHIFT_NOTIFICATION_TYPES): ShiftReminderPlan[] {
  const today = localDate(now, s.timezone);
  const out: ShiftReminderPlan[] = [];
  for (const d of [-1, 0, 1]) {
    const o = occurrenceOn(s, addDays(today, d));
    if (!o.workday) continue;
    for (const type of types) {
      const p = reminderPlan(type, o);
      if (Date.parse(p.scheduledAt) <= now && now < Date.parse(p.expiresAt)) out.push(p);
    }
  }
  return out;
}

export interface ShiftNotificationSettings {
  clockInReminder: boolean;
  clockOutReminder: boolean;
  missedClockOutReminder: boolean;
  /** Also raise the admin/HR MISSING_CLOCK_OUT notification (recipients: that notification rule's). Off by default. */
  adminMissedClockOut: boolean;
  updatedAt: string;
  updatedBy: { id: string; email: string } | null;
}

export const shiftNotificationSettingsSchema = z.strictObject({
  clockInReminder: z.boolean(),
  clockOutReminder: z.boolean(),
  missedClockOutReminder: z.boolean(),
  adminMissedClockOut: z.boolean(),
});
export type ShiftNotificationSettingsInput = z.infer<typeof shiftNotificationSettingsSchema>;

export const shiftNotificationHistoryQuerySchema = z.object({
  status: z.enum(SHIFT_NOTIFICATION_STATUSES).optional(),
  type: z.enum(SHIFT_NOTIFICATION_TYPES).optional(),
  employeeId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type ShiftNotificationHistoryQuery = z.infer<typeof shiftNotificationHistoryQuerySchema>;

export interface ShiftNotificationRecord {
  id: string;
  employee: EmployeeRef;
  type: ShiftNotificationType;
  occurrenceDate: string;
  shiftStartAt: string;
  shiftEndAt: string;
  shiftTimezone: string;
  scheduledAt: string;
  status: ShiftNotificationStatus;
  skipReason: ShiftNotificationSkipReason | null;
  attempts: number;
  nextAttemptAt: string | null;
  sentAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface ShiftNotificationHistoryResponse extends Paginated<ShiftNotificationRecord> {
  /** Counts over the last 7 days by status. */
  summary: Record<ShiftNotificationStatus, number>;
}
