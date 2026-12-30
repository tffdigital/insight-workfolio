import { minutesOf, type LeaveStatus } from "@workfolio/shared";

/** 90 → "1 h 30 min", 120 → "2 h", 45 → "45 min". */
export function durationLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : "", m || !h ? `${m} min` : ""].filter(Boolean).join(" ");
}

/** Minutes between two "HH:MM" times, or null when either is missing/invalid. */
export const shortMinutes = (start: string, end: string): number | null =>
  /^\d\d:\d\d$/.test(start) && /^\d\d:\d\d$/.test(end) ? minutesOf(end) - minutesOf(start) : null;

/** The request-list tabs; the last groups the closed statuses (one is fetched at a time: the API filters by one status). */
export const STATUS_TABS = [
  { id: "PENDING", label: "Pending", statuses: ["PENDING"] },
  { id: "APPROVED", label: "Approved", statuses: ["APPROVED"] },
  { id: "REJECTED", label: "Rejected", statuses: ["REJECTED"] },
  { id: "CLOSED", label: "Cancelled / revoked / corrected", statuses: ["CANCELLED", "REVOKED", "SUPERSEDED"] },
] as const satisfies readonly { id: string; label: string; statuses: readonly LeaveStatus[] }[];
export type StatusTab = (typeof STATUS_TABS)[number]["id"];
