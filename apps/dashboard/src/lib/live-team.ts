import {
  ANOMALY_THRESHOLDS,
  attendanceTotals,
  DEFAULT_POLICY,
  localDate,
  zonedToUtc,
  type AttendanceOverviewRow,
  type OverviewFreshness,
} from "@workfolio/shared";
import type { Tone } from "@/components/kit";
import { ago, lastSeenLabel } from "@/lib/attendance-ui";

export type MemberRow = AttendanceOverviewRow & OverviewFreshness;

/** Per-member data from the other reads (/attendance/daily, /attendance/timesheets, /activity/overview); null/false when unavailable. */
export interface MemberExtras {
  onLeave: boolean;
  /** Today is a workday under the schedule; null = unknown or no schedule (the 8 h default applies). */
  scheduled: boolean | null;
  /** activeMs / clockedInMs today, 0..1; null when not monitored or nothing clocked in. */
  activeShare: number | null;
  /** /attendance/timesheets totals for one local date: net time of the shifts clocked in that day and already closed (open shifts excluded). */
  closed: { date: string; netMs: number } | null;
}

export const NO_EXTRAS: MemberExtras = { onLeave: false, scheduled: null, activeShare: null, closed: null };

export const MEMBER_STATES = ["WORKING", "ON_BREAK", "STOPPED", "ON_LEAVE", "APP_NOT_INSTALLED", "NOT_STARTED", "OFFLINE"] as const;
export type MemberState = (typeof MEMBER_STATES)[number];

export const STATE_META: Record<MemberState, { label: string; tone: Tone }> = {
  WORKING: { label: "Working", tone: "success" },
  ON_BREAK: { label: "On break", tone: "warning" },
  STOPPED: { label: "Stopped", tone: "danger" },
  ON_LEAVE: { label: "On leave", tone: "info" },
  APP_NOT_INSTALLED: { label: "App not installed", tone: "neutral" },
  NOT_STARTED: { label: "Not started", tone: "warning" },
  OFFLINE: { label: "Offline", tone: "neutral" },
};

/** Clocked in (not on a break) with no device contact for this long: shown as Offline, not Working (contract §9). */
export const STALE_DEVICE_MS = ANOMALY_THRESHOLDS.staleDeviceMinutes * 60_000;

export interface MemberCard {
  state: MemberState;
  /** "Working since 09:12", "Stopped 3 h 44 m ago", … */
  statusLine: string;
  /** "Online" only when the overview says online; else "Last seen …" / "Never seen". */
  presence: string;
  /** Clock-in of the open or today's session, "HH:MM" in the employee's zone. */
  clockIn: string | null;
  /**
   * Net worked time today: every closed shift clocked in today (timesheet totals) + the open shift's part since local
   * midnight. Null when the timesheet total is unavailable or was read for another date than the employee's today.
   */
  workedMs: number | null;
  /** Scheduled time today; null on a non-workday. */
  scheduledMs: number | null;
  activeShare: number | null;
  missingClockOut: boolean;
}

export const clockTime = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(new Date(iso));

export function describeMember(row: MemberRow, extras: MemberExtras, now: number): MemberCard {
  const tz = row.timezone;
  const today = localDate(now, tz);
  const s = row.session;
  const open = s && !s.clockOutAt ? s : null;
  const openBreak = open?.breaks.find((b) => !b.endedAt);
  const seenMs = row.lastSeenAt ? now - Date.parse(row.lastSeenAt) : Infinity;

  const [state, statusLine]: [MemberState, string] = open
    ? openBreak
      ? ["ON_BREAK", `On break since ${clockTime(openBreak.startedAt, tz)}${openBreak.cause === "SCREEN_LOCK" ? " (screen lock)" : ""}`]
      : seenMs > STALE_DEVICE_MS
        ? ["OFFLINE", `Clocked in ${clockTime(open.clockInAt, tz)}, no contact from the desktop app`]
        : ["WORKING", `Working since ${clockTime(open.clockInAt, tz)}`]
    : extras.onLeave
      ? ["ON_LEAVE", "On approved leave today"]
      : !row.lastSeenAt
        ? ["APP_NOT_INSTALLED", "Desktop app not installed"]
        : s?.clockOutAt && localDate(s.clockOutAt, tz) === today
          ? ["STOPPED", `Stopped ${ago(now - Date.parse(s.clockOutAt))}`]
          : ["NOT_STARTED", "Not started yet today"];

  // The open shift's part since the employee's local midnight (closed shifts come from the timesheet total).
  const midnight = Date.parse(zonedToUtc(`${today}T00:00`, tz));
  const clip = (iso: string) => new Date(Math.max(Date.parse(iso), midnight)).toISOString();
  const openTodayMs = open
    ? attendanceTotals(
        { start: clip(open.clockInAt), end: null },
        open.breaks.filter((b) => !b.endedAt || Date.parse(b.endedAt) > midnight).map((b) => ({ start: clip(b.startedAt), end: b.endedAt && clip(b.endedAt) })),
        now,
      ).netMs
    : 0;
  const workedMs = extras.closed?.date === today ? extras.closed.netMs + openTodayMs : null;
  const touchesToday = s && (!s.clockOutAt || Date.parse(s.clockOutAt) > midnight);

  return {
    state,
    statusLine,
    presence: lastSeenLabel(row.online === true, row.lastSeenAt, now),
    clockIn: touchesToday ? clockTime(s.clockInAt, tz) : null,
    workedMs,
    scheduledMs: extras.scheduled === false ? null : DEFAULT_POLICY.scheduledDailyMinutes * 60_000,
    activeShare: extras.activeShare,
    missingClockOut: row.missingClockOut,
  };
}

export const CHIPS = ["ALL", "WORKING", "ON_BREAK", "STOPPED", "ON_LEAVE", "APP_NOT_INSTALLED", "NOT_STARTED", "OFFLINE"] as const;
export type Chip = (typeof CHIPS)[number];

export function countByChip(states: MemberState[]): Record<Chip, number> {
  const counts = Object.fromEntries(CHIPS.map((c) => [c, 0])) as Record<Chip, number>;
  counts.ALL = states.length;
  for (const s of states) counts[s]++;
  return counts;
}

/** Chip + case-insensitive name/code search. */
export const matches = (m: { fullName: string; employeeCode: string; state: MemberState }, chip: Chip, q: string) =>
  (chip === "ALL" || m.state === chip) && (!q || `${m.fullName} ${m.employeeCode}`.toLowerCase().includes(q.trim().toLowerCase()));
