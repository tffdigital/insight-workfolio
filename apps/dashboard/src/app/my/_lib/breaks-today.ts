// "Breaks today" KPI on /my: the timesheet's completed-shift breaks plus the latest session's breaks
// when the timesheet has not counted that session yet. Presentation only: the timesheet (payroll)
// rule in @workfolio/shared is untouched.
import { attendanceTotals, localDate, type AttendanceSession, type TimesheetDay } from "@workfolio/shared";

/**
 * Break time of the employee's local `today`, measured at `at` (server clock).
 *
 * - `day`: today's timesheet row (completed shifts only, keyed by clock-in date), or undefined.
 * - `session`: the latest session from /attendance/current (open or just closed), with its breaks.
 *
 * The session is added if the timesheet has not counted it yet, and either
 * - it is still OPEN: its full accumulated breaks, whatever its clock-in date (Option A, owner-approved
 *   2026-12-03: an overnight shift's breaks stay visible the next day while it runs); or
 * - it is CLOSED and was clocked in on `today`: the timesheet's clock-in-date rule, so a closed shift is
 *   on exactly one day's card (a just-closed overnight shift leaves today's card at clock-out).
 * Sessions never overlap, so the timesheet has counted it iff a completed shift of the day ended after
 * its clock-in. The two endpoints are polled separately; this check keeps every combination of a
 * fresher/older timesheet and a fresher/older session snapshot free of double counting, and a session
 * that closed before the timesheet caught up is still counted (from its own records).
 */
export function breaksTodayMs(
  day: Pick<TimesheetDay, "breakMs" | "lastClockOut"> | undefined,
  session: Pick<AttendanceSession, "clockInAt" | "clockOutAt" | "breaks"> | null | undefined,
  today: string,
  timeZone: string,
  at: number,
): { totalMs: number; completedMs: number; sessionMs: number } {
  const completedMs = day?.breakMs ?? 0;
  const counted = !!day?.lastClockOut && !!session && Date.parse(day.lastClockOut) > Date.parse(session.clockInAt);
  const sessionMs =
    session && !counted && (!session.clockOutAt || localDate(session.clockInAt, timeZone) === today)
      ? attendanceTotals({ start: session.clockInAt, end: session.clockOutAt }, session.breaks.map((b) => ({ start: b.startedAt, end: b.endedAt })), at).breakMs
      : 0;
  return { totalMs: completedMs + sessionMs, completedMs, sessionMs };
}
