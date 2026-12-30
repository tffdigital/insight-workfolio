"use client";

// Leave display pieces shared by the admin Leave page, My leave and Team leave. Pure (props only, no
// context), so the unit tests can render them. The API decides everything; these only show it.
import type { ReactNode } from "react";
import {
  DEFAULT_LEAVE_TYPE_ID,
  LEAVE_ENTITLEMENT_RULE,
  LEAVE_POLICY,
  localDate,
  type LeaveCalendarDay,
  type LeaveCalendarEntry,
  type LeaveCalendarRow,
  type LeaveEntitlement,
  type LeaveHistoryAction,
  type LeavePortion,
  type LeaveRequest,
  type LeaveStatus,
  type LeaveType,
} from "@workfolio/shared";
import { StatCard, StatGrid, StatusBadge, type Tone } from "@/components/kit";
import { Field, formatInZone, inputClass } from "@/components/ui";

export const PORTION_LABEL: Record<LeavePortion, string> = { FULL_DAY: "Full day", FIRST_HALF: "First half", SECOND_HALF: "Second half", SHORT: "Short leave" };
export const STATUS: Record<LeaveStatus, { label: string; tone: Tone }> = {
  PENDING: { label: "Pending", tone: "warning" },
  APPROVED: { label: "Approved", tone: "success" },
  REJECTED: { label: "Rejected", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
  REVOKED: { label: "Revoked", tone: "danger" },
  SUPERSEDED: { label: "Superseded", tone: "info" },
};
const ACTION: Record<LeaveHistoryAction, string> = {
  SUBMITTED: "Requested",
  CREATED_BY_ADMIN: "Recorded by a Super Admin",
  IMPORTED: "Imported from history",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
  REVOKED: "Revoked",
  SUPERSEDED: "Superseded (edited)",
};
const SOURCE = { EMPLOYEE: "The employee", ADMIN: "A Super Admin, on the employee's behalf", IMPORT: "History import" } as const;

export const POLICY_HINT = `Each month adds ${LEAVE_POLICY.monthlyAccrualDays} day; unused days carry forward until 31 December. A full day uses 1 and a half day 0.5; days beyond your available balance are recorded as unpaid. Short leave: at most ${LEAVE_POLICY.shortLeavesPerMonth} per month, ${LEAVE_POLICY.shortLeaveMaxMinutes / 60} hours each, using no days.`;

export const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
export function StatusTag({ status }: { status: LeaveStatus }) {
  return <StatusBadge tone={STATUS[status].tone}>{STATUS[status].label}</StatusBadge>;
}

/** Paid/unpaid split once approved (or revoked), the B5 preview while pending, nothing otherwise. */
export function splitText(r: Pick<LeaveRequest, "portion" | "status" | "allocation" | "projection">): string | null {
  if (r.portion === "SHORT") return r.status === "PENDING" || r.status === "APPROVED" ? "Short leave uses no days." : null;
  if (r.allocation) return `Paid ${days(r.allocation.paidDays)}, unpaid ${days(r.allocation.unpaidDays)}${r.allocation.legacy ? " (allocated on read: approved before splits were stored)" : ""}${r.status === "REVOKED" ? "; paid days returned by the revoke" : ""}`;
  if (r.projection) return `If approved now: paid ${days(r.projection.paidDays)}, unpaid ${days(r.projection.unpaidDays)}`;
  return null;
}

/** Facts of one request: type, reasons, split, revoke/supersede details and the full history. */
export function RequestFacts({ r, timeZone }: { r: LeaveRequest; timeZone: string }) {
  const split = splitText(r);
  const row = (label: string, value: ReactNode) => (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
  return (
    <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[10rem_1fr]">
      {row("Leave type", r.leaveType.name)}
      {row("Employee's reason", r.reason ?? <span className="text-muted">None given</span>)}
      {r.source !== "EMPLOYEE" && row("Entered by", <>{SOURCE[r.source]}{r.adminReason ? `: ${r.adminReason}` : ""}</>)}
      {split && row(r.status === "PENDING" ? "Projection" : "Pay", <span data-testid="leave-split">{split}</span>)}
      {r.status === "REVOKED" && row("Revoked", <>{formatInZone(r.revokedAt, timeZone)}{r.revokedBy ? ` by ${r.revokedBy.email}` : ""}{r.revokeReason ? `: ${r.revokeReason}` : ""}</>)}
      {r.status === "SUPERSEDED" && row("Replaced", <>{formatInZone(r.supersededAt, timeZone)}{r.supersededBy ? ` by ${r.supersededBy.email}` : ""}{r.supersedeReason ? `: ${r.supersedeReason}` : ""}. The edited request replaces this one.</>)}
      {r.supersedesId && row("Edit of", "An earlier request (now Superseded)")}
      {row(
        "History",
        <ol>
          {r.history.map((h, i) => (
            <li key={i}>
              {ACTION[h.action] ?? h.action} {formatInZone(h.at, timeZone)} by {h.by.email}{h.note ? `: ${h.note}` : ""}
            </li>
          ))}
        </ol>,
      )}
    </dl>
  );
}

/* ---------------------------------------------------------------- entitlement */

/** One employee's entitlement position (B1–B8) with the rule in words. */
export function EntitlementCard({ e, rule = LEAVE_ENTITLEMENT_RULE }: { e: LeaveEntitlement; rule?: string }) {
  return (
    <div className="flex flex-col gap-3" data-testid="leave-entitlement">
      <StatGrid>
        <StatCard label="Available now" value={days(e.availableDays)} hint={`Can still be paid in ${e.month}`} tone="success" />
        <StatCard label="Accrued" value={days(e.accruedDays)} hint={`January to ${e.month}`} />
        <StatCard label="Adjustments" value={days(e.adjustmentDays)} hint="Added or removed by a Super Admin" />
        <StatCard label="Paid leave used" value={days(e.paidUsedDays)} hint={`${e.year} so far`} />
        <StatCard label="Unpaid leave" value={days(e.unpaidDays)} hint="Beyond the balance" tone={e.unpaidDays ? "warning" : undefined} />
        <StatCard label="Pending" value={days(e.pendingDays)} hint="Not yet decided" />
        <StatCard label="Short leave" value={`${e.shortUsed} of ${LEAVE_POLICY.shortLeavesPerMonth}`} hint={`${e.shortRemaining} remaining in ${e.month} (${e.shortMinutes} min)`} />
      </StatGrid>
      <p className="text-xs text-muted">{rule}</p>
    </div>
  );
}

/* ---------------------------------------------------------------- months */

export const currentMonth = (timeZone?: string) => localDate(Date.now(), timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone).slice(0, 7);
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}
export const monthTitle = (month: string) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

/** Previous / month input / next. */
export function MonthNav({ month, onMonth, label = "Month" }: { month: string; onMonth: (m: string) => void; label?: string }) {
  const btn = "rounded-md border border-border px-2 py-1.5 text-sm hover:bg-background focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none";
  return (
    <div role="group" aria-label={label} className="flex items-end gap-2">
      <button type="button" className={btn} onClick={() => onMonth(shiftMonth(month, -1))} aria-label="Previous month">‹</button>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-xs text-muted">{label}</span>
        <input type="month" required value={month} onChange={(e) => e.target.value && onMonth(e.target.value)} className={`${inputClass} w-44`} />
      </label>
      <button type="button" className={btn} onClick={() => onMonth(shiftMonth(month, 1))} aria-label="Next month">›</button>
    </div>
  );
}

/* ---------------------------------------------------------------- calendar */

const GLYPH: Record<LeavePortion, string> = { FULL_DAY: "●", FIRST_HALF: "◐", SECOND_HALF: "◑", SHORT: "◔" };
export const entryText = (e: LeaveCalendarEntry) =>
  `${e.status === "PENDING" ? "Pending" : "Approved"} ${PORTION_LABEL[e.portion].toLowerCase()}${e.portion === "SHORT" ? ` ${e.startTime}–${e.endTime}` : ""} (${e.leaveType.name})`;

/** One leave marker: the glyph is the portion; pending is outlined and amber, approved solid green. */
export function EntryGlyph({ e }: { e: LeaveCalendarEntry }) {
  const text = entryText(e);
  return (
    <span
      title={text}
      data-portion={e.portion}
      data-status={e.status}
      className={`inline-flex h-5 min-w-5 items-center justify-center rounded text-sm leading-none ${e.status === "PENDING" ? "border border-dashed border-amber-500 text-amber-700 dark:text-amber-300" : "bg-emerald-500/20 text-emerald-800 dark:text-emerald-300"}`}
    >
      <span aria-hidden>{GLYPH[e.portion]}</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}

const dayCellClass = (holiday: boolean, off: boolean) => (holiday ? "bg-sky-500/10" : off ? "bg-zinc-500/10" : "");
function DayMarks({ day, row }: { day: LeaveCalendarDay; row: LeaveCalendarRow }) {
  const entries = row.entries.filter((e) => e.date === day.date);
  const off = row.nonWorkdays.includes(day.date);
  return (
    <>
      {day.holiday && <span className="sr-only">Holiday: {day.holiday}. </span>}
      {off && !day.holiday && <span className="sr-only">Non-workday. </span>}
      <span className="flex flex-wrap justify-center gap-0.5">{entries.map((e) => <EntryGlyph key={`${e.requestId}-${e.date}`} e={e} />)}</span>
    </>
  );
}

export function CalendarLegend() {
  const sample = (portion: LeavePortion, status: "PENDING" | "APPROVED") => <EntryGlyph e={{ requestId: "", date: "", portion, startTime: "09:00", endTime: "11:00", status, leaveType: { id: DEFAULT_LEAVE_TYPE_ID, name: "example" } }} />;
  const item = (mark: ReactNode, text: string) => (
    <li className="flex items-center gap-1.5">
      {mark}
      <span>{text}</span>
    </li>
  );
  const swatch = (cls: string) => <span aria-hidden className={`inline-block h-4 w-5 rounded border border-border ${cls}`} />;
  return (
    <ul aria-label="Calendar legend" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" data-testid="calendar-legend">
      {item(<span aria-hidden>{GLYPH.FULL_DAY}</span>, "Full day")}
      {item(<span aria-hidden>{GLYPH.FIRST_HALF}</span>, "First half")}
      {item(<span aria-hidden>{GLYPH.SECOND_HALF}</span>, "Second half")}
      {item(<span aria-hidden>{GLYPH.SHORT}</span>, "Short leave")}
      {item(sample("FULL_DAY", "APPROVED"), "Approved (solid)")}
      {item(sample("FULL_DAY", "PENDING"), "Pending (dashed)")}
      {item(swatch("bg-sky-500/10"), "Holiday")}
      {item(swatch("bg-zinc-500/10"), "Non-workday")}
    </ul>
  );
}

const WEEKDAY = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Admin grid (R7): employees down, days of the month across; scrolls sideways on small screens. */
export function LeaveCalendarGrid({ days: monthDays, rows, employeeCell }: { days: LeaveCalendarDay[]; rows: LeaveCalendarRow[]; employeeCell?: (row: LeaveCalendarRow) => ReactNode }) {
  return (
    <div className="relative max-w-full overflow-x-auto rounded-lg border border-border bg-surface">
      <table aria-label="Leave calendar" className="border-collapse text-xs" data-testid="leave-calendar-grid">
        <thead className="bg-surface-muted text-muted">
          <tr>
            <th scope="col" className="sticky left-0 z-10 min-w-48 border-b border-border bg-surface-muted px-2 py-1 text-left font-medium">Employee</th>
            {monthDays.map((d) => (
              <th key={d.date} scope="col" title={d.holiday ?? undefined} className={`min-w-8 border-b border-l border-border px-0.5 py-1 text-center font-medium ${dayCellClass(!!d.holiday, d.weekday >= 6)}`}>
                <abbr title={`${WEEKDAY[d.weekday - 1]} ${d.date}${d.holiday ? `, holiday: ${d.holiday}` : ""}`} className="no-underline">
                  <span className="block">{WEEKDAY[d.weekday - 1]!.slice(0, 2)}</span>
                  <span className="block tabular-nums text-foreground">{Number(d.date.slice(8))}</span>
                </abbr>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.employee.id} data-employee={row.employee.id}>
              <th scope="row" className="sticky left-0 z-10 border-b border-border bg-surface px-2 py-1 text-left align-top font-normal">
                {employeeCell ? employeeCell(row) : <span className="font-medium">{row.employee.fullName}</span>}
                <span className="block text-[11px] text-muted tabular-nums" data-testid="row-entitlement">
                  {days(row.entitlement.availableDays)} available · paid {row.entitlement.monthPaidDays}, unpaid {row.entitlement.monthUnpaidDays} · short {row.entitlement.shortUsed}/{LEAVE_POLICY.shortLeavesPerMonth}
                </span>
              </th>
              {monthDays.map((d) => (
                <td key={d.date} data-date={d.date} className={`h-9 border-b border-l border-border px-0.5 text-center align-middle ${dayCellClass(!!d.holiday, row.nonWorkdays.includes(d.date))}`}>
                  <DayMarks day={d} row={row} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** My leave: one employee's month as a week calendar (Mon–Sun). */
export function MyMonthCalendar({ days: monthDays, row }: { days: LeaveCalendarDay[]; row: LeaveCalendarRow }) {
  const lead = (monthDays[0]?.weekday ?? 1) - 1;
  const cells: (LeaveCalendarDay | null)[] = [...Array<null>(lead).fill(null), ...monthDays];
  while (cells.length % 7) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
  return (
    // relative: the sr-only labels in the cells are absolutely positioned; without a containing block here they
    // escape the scroll container and widen the page on phones.
    <div className="relative max-w-full overflow-x-auto">
      <table aria-label="My leave calendar" className="w-full min-w-[28rem] table-fixed border-collapse text-xs" data-testid="my-leave-calendar">
        <thead>
          <tr>{WEEKDAY.map((w) => <th key={w} scope="col" className="py-1 font-medium text-muted">{w}</th>)}</tr>
        </thead>
        <tbody>
          {weeks.map((week, i) => (
            <tr key={i}>
              {week.map((d, j) =>
                d ? (
                  <td key={d.date} data-date={d.date} className={`h-16 border border-border p-1 align-top ${dayCellClass(!!d.holiday, row.nonWorkdays.includes(d.date))}`}>
                    <span className="block text-right tabular-nums">{Number(d.date.slice(8))}</span>
                    {d.holiday && <span className="block truncate text-[10px] text-sky-800 dark:text-sky-300" title={d.holiday}>{d.holiday}</span>}
                    <DayMarks day={{ ...d, holiday: null }} row={row} />
                  </td>
                ) : (
                  <td key={`x${j}`} className="border border-border" />
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------------------------------------------------------------- request form fields */

export interface SlotDraft {
  portion: LeavePortion;
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
}
export const emptySlot = (date: string): SlotDraft => ({ portion: "FULL_DAY", leaveTypeId: DEFAULT_LEAVE_TYPE_ID, startDate: date, endDate: date, startTime: "", endTime: "" });
export const slotOf = (r: LeaveRequest): SlotDraft => ({ portion: r.portion, leaveTypeId: r.leaveType.id, startDate: r.startDate, endDate: r.endDate, startTime: r.startTime ?? "", endTime: r.endTime ?? "" });
/** The API fields of a draft (dates collapse to one for halves and short leave; times only for short leave). */
export const slotBody = (s: SlotDraft) => ({
  portion: s.portion,
  leaveTypeId: s.leaveTypeId,
  startDate: s.startDate,
  endDate: s.portion === "FULL_DAY" ? s.endDate : s.startDate,
  ...(s.portion === "SHORT" ? { startTime: s.startTime, endTime: s.endTime } : {}),
});

/** Portion, leave type, dates and (short leave) times. */
export function SlotFields({ value, onChange, types, idPrefix }: { value: SlotDraft; onChange: (patch: Partial<SlotDraft>) => void; types: LeaveType[] | null; idPrefix: string }) {
  const single = value.portion !== "FULL_DAY";
  return (
    <>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">Portion</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          {(Object.keys(PORTION_LABEL) as LeavePortion[]).map((p) => (
            <label key={p} className="flex items-center gap-2">
              <input type="radio" name={`${idPrefix}-portion`} value={p} checked={value.portion === p} onChange={() => onChange({ portion: p })} />
              {PORTION_LABEL[p]}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted">
          {value.portion === "SHORT"
            ? `Short leave: one date, at most ${LEAVE_POLICY.shortLeaveMaxMinutes / 60} hours, ${LEAVE_POLICY.shortLeavesPerMonth} per month. It uses no days.`
            : value.portion === "FULL_DAY"
              ? "Each date uses 1 day, except holidays and non-workdays."
              : "A half day uses 0.5 day. Two halves of one date are allowed."}
        </p>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Leave type" hint="A category only; it does not decide pay.">
          <select value={value.leaveTypeId} onChange={(e) => onChange({ leaveTypeId: e.target.value })} className={inputClass}>
            {types ? types.filter((t) => t.active || t.id === value.leaveTypeId).map((t) => <option key={t.id} value={t.id}>{t.name}</option>) : <option value={value.leaveTypeId}>{value.leaveTypeId === DEFAULT_LEAVE_TYPE_ID ? "General" : "Current type"}</option>}
          </select>
        </Field>
        <div className="hidden sm:block" />
        <Field label={single ? "Date" : "Start date"}>
          <input type="date" required value={value.startDate} onChange={(e) => onChange({ startDate: e.target.value })} className={inputClass} />
        </Field>
        {!single && (
          <Field label="End date">
            <input type="date" required value={value.endDate} min={value.startDate} onChange={(e) => onChange({ endDate: e.target.value })} className={inputClass} />
          </Field>
        )}
        {value.portion === "SHORT" && (
          <>
            <Field label="Start time" hint="24-hour, the employee's time zone">
              <input type="time" required value={value.startTime} onChange={(e) => onChange({ startTime: e.target.value })} className={inputClass} />
            </Field>
            <Field label="End time" hint={`At most ${LEAVE_POLICY.shortLeaveMaxMinutes / 60} hours after the start`}>
              <input type="time" required value={value.endTime} onChange={(e) => onChange({ endTime: e.target.value })} className={inputClass} />
            </Field>
          </>
        )}
      </div>
    </>
  );
}

/** First Zod issue as a sentence. */
export const firstIssue = (e: { issues: { message: string }[] } | undefined) => e?.issues[0]?.message ?? "Check the form.";
