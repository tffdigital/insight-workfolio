import { LEAVE_PORTION_LABEL, LEAVE_STATUS_LABEL, monthEnd, type LeaveCalendarEntry, type LeaveStatus } from "@workfolio/shared";

/** Pure date math and labels for the leave calendar (no React; unit-tested). Dates are local "YYYY-MM-DD" strings. */

const DAY_MS = 86_400_000;
const utc = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Every date of the month, first to last. */
export function monthDays(month: string): string[] {
  const out: string[] = [];
  for (let t = utc(`${month}-01`); t <= utc(monthEnd(month)); t += DAY_MS) out.push(iso(t));
  return out;
}

/** ISO weekday, 1 = Monday … 7 = Sunday. */
export const weekday = (d: string) => new Date(utc(d)).getUTCDay() || 7;
export const isWeekend = (d: string) => weekday(d) >= 6;

/** The month as Monday-first weeks of 7; null = a blank before the 1st or after the last date. */
export function monthGrid(month: string): (string | null)[][] {
  const days = monthDays(month);
  const cells: (string | null)[] = [...Array<null>(weekday(days[0]!) - 1).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** "2026-12" ± n months. */
export function addMonths(month: string, n: number): string {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1));
  return iso(d.getTime()).slice(0, 7);
}

/** Entries on each date of the month (a multi-day FULL_DAY appears on every date it covers; parts outside the month are dropped). */
export function entriesByDate(month: string, entries: readonly LeaveCalendarEntry[]): Map<string, LeaveCalendarEntry[]> {
  const map = new Map(monthDays(month).map((d) => [d, [] as LeaveCalendarEntry[]]));
  for (const e of entries) {
    for (let t = utc(e.startDate); t <= utc(e.endDate); t += DAY_MS) map.get(iso(t))?.push(e);
  }
  return map;
}

/** How a status is drawn: pending outlined, approved solid, rejected muted, closed (cancelled/revoked/corrected) struck through. */
export type EntryLook = "pending" | "approved" | "rejected" | "history";
export const entryLook = (s: LeaveStatus): EntryLook => (s === "PENDING" ? "pending" : s === "APPROVED" ? "approved" : s === "REJECTED" ? "rejected" : "history");

/** "Full day", "First half", "Short leave 09:00–11:00". */
export const portionText = (e: Pick<LeaveCalendarEntry, "portion" | "startTime" | "endTime">) =>
  e.portion === "SHORT" ? `${LEAVE_PORTION_LABEL.SHORT} ${e.startTime ?? "?"}–${e.endTime ?? "?"}` : LEAVE_PORTION_LABEL[e.portion];

/** Compact marker text for a small cell. */
export const markerText = (e: Pick<LeaveCalendarEntry, "portion" | "startTime" | "endTime">) =>
  ({ FULL_DAY: "Full", FIRST_HALF: "1st half", SECOND_HALF: "2nd half", SHORT: `${e.startTime ?? "?"}–${e.endTime ?? "?"}` })[e.portion];

/** "Tue 8 Dec". */
export const dayLabel = (d: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(utc(d)));

/** Accessible name: "Tue 8 Dec: Short leave 09:00–11:00, Approved" (+ employee name, imported). */
export function entryLabel(date: string, e: LeaveCalendarEntry, showEmployee: boolean): string {
  return `${dayLabel(date)}: ${showEmployee ? `${e.employee.fullName}, ` : ""}${portionText(e)}, ${LEAVE_STATUS_LABEL[e.status]}${e.source === "IMPORT" ? ", imported" : ""}`;
}
