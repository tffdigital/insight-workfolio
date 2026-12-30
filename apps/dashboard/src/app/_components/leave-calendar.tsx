"use client";

import type { LeaveCalendarEntry, LeaveCalendarResponse } from "@workfolio/shared";
import { EmptyState, ErrorState, SkeletonRows } from "@/components/kit";
import { secondaryButtonClass } from "@/components/ui";
import { addMonths, dayLabel, entriesByDate, entryLabel, entryLook, isWeekend, markerText, monthGrid, type EntryLook } from "./leave-calendar-model";

export interface LeaveCalendarProps {
  month: string;
  onMonthChange(m: string): void;
  data: LeaveCalendarResponse | null;
  loading: boolean;
  error: string | null;
  showEmployee: boolean;
  onSelect?(e: LeaveCalendarEntry): void;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LOOK: Record<EntryLook, string> = {
  pending: "border border-dashed border-warning bg-transparent text-foreground",
  approved: "border border-success bg-success-soft text-foreground",
  rejected: "border border-border bg-surface-muted text-muted opacity-70",
  history: "border border-border bg-transparent text-muted line-through",
};
const LEGEND: { look: EntryLook; label: string }[] = [
  { look: "pending", label: "Pending (dashed)" },
  { look: "approved", label: "Approved (solid)" },
  { look: "rejected", label: "Rejected (muted)" },
  { look: "history", label: "Cancelled, revoked or corrected (struck through)" },
];
const monthTitle = (m: string) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));

function Marker({ date, e, showEmployee, onSelect }: { date: string; e: LeaveCalendarEntry; showEmployee: boolean; onSelect?: (e: LeaveCalendarEntry) => void }) {
  const label = entryLabel(date, e, showEmployee);
  return (
    <button
      type="button"
      aria-label={label}
      title={`${label} (${e.leaveType.name})`}
      data-status={e.status}
      data-portion={e.portion}
      onClick={() => onSelect?.(e)}
      className={`block w-full truncate rounded px-1 py-0.5 text-left text-[11px] leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${LOOK[entryLook(e.status)]}`}
    >
      {showEmployee && <span className="font-medium">{e.employee.fullName} · </span>}
      {markerText(e)}
    </button>
  );
}

/**
 * One month of leave: Monday-first grid (agenda list below the `sm` breakpoint), today marked, one marker per
 * entry and date showing portion and status. Shared by /my/leave and the admin pages.
 */
export function LeaveCalendar({ month, onMonthChange, data, loading, error, showEmployee, onSelect }: LeaveCalendarProps) {
  const byDate = entriesByDate(month, data && data.month === month ? data.entries : []);
  const today = data?.today ?? null;
  const withLeave = [...byDate].filter(([, es]) => es.length);

  return (
    <div className="flex flex-col gap-3" data-testid="leave-calendar">
      <div className="flex items-center gap-2">
        <button type="button" className={`${secondaryButtonClass} px-3 py-1`} onClick={() => onMonthChange(addMonths(month, -1))} aria-label="Previous month">‹</button>
        <h3 className="min-w-36 text-center text-sm font-medium" aria-live="polite">{monthTitle(month)}</h3>
        <button type="button" className={`${secondaryButtonClass} px-3 py-1`} onClick={() => onMonthChange(addMonths(month, 1))} aria-label="Next month">›</button>
        {today && today.slice(0, 7) !== month && (
          <button type="button" className={`${secondaryButtonClass} px-3 py-1`} onClick={() => onMonthChange(today.slice(0, 7))}>This month</button>
        )}
      </div>

      {loading && <SkeletonRows label="the leave calendar" rows={3} />}
      {!loading && error && <ErrorState title="Could not load the leave calendar" message={error} />}
      {!loading && !error && data && (
        <>
          {withLeave.length === 0 && <EmptyState title={`No leave in ${monthTitle(month)}.`} />}

          {/* Below sm: agenda list of the dates that have leave. */}
          {withLeave.length > 0 && (
            <ol aria-label={`Leave in ${monthTitle(month)}`} className="flex flex-col gap-2 sm:hidden">
              {withLeave.map(([d, es]) => (
                <li key={d} className={`rounded-lg border border-border p-2 ${d === today ? "ring-2 ring-focus" : ""}`} aria-current={d === today ? "date" : undefined}>
                  <p className="mb-1 text-xs font-medium">{dayLabel(d)}{d === today ? " (today)" : ""}</p>
                  <div className="flex flex-col gap-1">{es.map((e) => <Marker key={e.id} date={d} e={e} showEmployee={showEmployee} onSelect={onSelect} />)}</div>
                </li>
              ))}
            </ol>
          )}

          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full table-fixed border-collapse text-xs">
              <caption className="sr-only">Leave in {monthTitle(month)}, Monday first</caption>
              <thead>
                <tr>{WEEKDAYS.map((w) => <th key={w} scope="col" className="py-1 font-medium text-muted">{w}</th>)}</tr>
              </thead>
              <tbody>
                {monthGrid(month).map((week, i) => (
                  <tr key={i}>
                    {week.map((d, j) =>
                      d ? (
                        <td
                          key={d}
                          data-date={d}
                          aria-current={d === today ? "date" : undefined}
                          className={`h-20 border border-border p-1 align-top ${isWeekend(d) ? "bg-surface-muted/60" : ""} ${d === today ? "ring-2 ring-focus ring-inset" : ""}`}
                        >
                          <span className={`tabular-nums ${d === today ? "font-semibold text-foreground" : "text-muted"}`}>
                            {Number(d.slice(8))}
                            {d === today && <span className="sr-only"> (today)</span>}
                          </span>
                          <div className="mt-0.5 flex flex-col gap-0.5">
                            {byDate.get(d)!.map((e) => <Marker key={e.id} date={d} e={e} showEmployee={showEmployee} onSelect={onSelect} />)}
                          </div>
                        </td>
                      ) : (
                        <td key={`b${j}`} aria-hidden="true" className="border border-border bg-surface-muted" />
                      ),
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <ul aria-label="Calendar legend" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        {LEGEND.map((l) => (
          <li key={l.look} className="flex items-center gap-1">
            <span aria-hidden="true" className={`inline-block h-3 w-5 rounded ${LOOK[l.look]}`} />
            {l.label}
          </li>
        ))}
        <li>Full = full day, 1st / 2nd half = half day, HH:MM–HH:MM = short leave.</li>
      </ul>
    </div>
  );
}
