"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  createLeaveSchema,
  LEAVE_STATUSES,
  LEAVE_SUMMARY_MAX_DAYS,
  leaveWhen,
  type LeaveCalendarMeResponse,
  type LeaveEntitlementMeResponse,
  type LeaveRequest,
  type LeaveSummaryMeResponse,
  type LeaveType,
  type Paginated,
} from "@workfolio/shared";
import { Button, ConfirmDialog, DataTable, EmptyState, ErrorState, PageHeader, SkeletonRows, StatCard, StatGrid, SuccessNotice } from "@/components/kit";
import { UpdatedAt, useApi, useMe, type Load } from "@/components/my-ui";
import { RangePicker, type Range } from "@/components/range-picker";
import { Card, Field, formatInZone, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { errorText } from "../_components/states";
import { LEAVE_STATUS_LABEL, monthRange, SUMMARY_ORDER, TallyCell } from "../../(admin)/_components/leave-summary";
import {
  CalendarLegend,
  currentMonth,
  days,
  EntitlementCard,
  emptySlot,
  firstIssue,
  MonthNav,
  monthTitle,
  MyMonthCalendar,
  POLICY_HINT,
  SlotFields,
  slotBody,
  splitText,
  STATUS,
  StatusTag,
  type SlotDraft,
} from "../../(admin)/leave/leave-ui";

const failure = (err: unknown) => (err instanceof ApiRequestError ? errorText(err.message, err.status) : errorMessage(err));
// ponytail: one page of the 100 most recent; add paging if anyone has more.
const PAGE_SIZE = 100;
const REASON_HINT = "Up to 500 characters. Super Admins, administrators and your team heads can read it. Please do not include medical or other sensitive details.";

/** Own leave requests: `mine=true` makes the server scope the list to the caller's own profile (admins included). */
function useMyLeave() {
  const [load, setLoad] = useState<Load<{ items: LeaveRequest[]; truncated: boolean }>>({ state: "loading" });
  const reload = useCallback(async () => {
    try {
      const res = await api<Paginated<LeaveRequest>>(`/leave?mine=true&pageSize=${PAGE_SIZE}`);
      setLoad({ state: "ready", data: { items: res.items, truncated: res.items.length < res.total }, at: Date.now() });
    } catch (err) {
      setLoad({ state: "error", message: errorMessage(err), status: err instanceof ApiRequestError ? err.status : undefined });
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount
    void reload();
  }, [reload]);
  return { load, reload };
}

function NewRequest({ today, onCreated }: { today: string; onCreated: () => void }) {
  const [slot, setSlot] = useState<SlotDraft>(() => emptySlot(today));
  const [reason, setReason] = useState("");
  const { load: types } = useApi<LeaveType[]>("/leave/types");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setOk(null);
    const parsed = createLeaveSchema.safeParse({ ...slotBody(slot), ...(reason.trim() ? { reason: reason.trim() } : {}) });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    try {
      const created = await api<LeaveRequest>("/leave", { method: "POST", body: parsed.data });
      const p = splitText(created);
      setOk(`Requested: ${leaveWhen(created)}. A Super Admin will decide it.${p ? ` ${p}.` : ""}`);
      setReason("");
      onCreated();
    } catch (err) {
      setError(failure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New leave request" onSubmit={submit} className="flex flex-col gap-4">
      <p className="text-xs text-muted" data-testid="policy-hint">{POLICY_HINT}</p>
      <SlotFields value={slot} onChange={(p) => (setOk(null), setSlot((s) => ({ ...s, ...p })))} types={types.state === "ready" ? types.data : null} idPrefix="my-leave" />
      <Field label="Reason (optional)" hint={REASON_HINT}>
        <textarea value={reason} maxLength={500} rows={2} onChange={(e) => setReason(e.target.value)} className={inputClass} />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} timeoutMs={0} />
      <div>
        <Button type="submit" pending={busy} pendingLabel="Sending…">Request leave</Button>
      </div>
    </form>
  );
}

function CancelCell({ request, onCancelled }: { request: LeaveRequest; onCancelled: () => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button type="button" className={`${secondaryButtonClass} px-3 py-1`} onClick={() => setConfirming(true)} aria-label={`Cancel request: ${leaveWhen(request)}`}>Cancel</button>
      <ConfirmDialog
        open={confirming}
        title="Cancel this leave request?"
        description={<>{leaveWhen(request)}. A Super Admin will no longer be asked to decide it. You can request it again later.</>}
        confirmLabel="Yes, cancel"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={async () => {
          try {
            await api<LeaveRequest>(`/leave/${request.id}/cancel`, { method: "POST" });
          } catch (err) {
            throw new Error(failure(err));
          }
          onCancelled();
        }}
        onClose={() => setConfirming(false)}
      />
    </>
  );
}

/** Own entitlement for this month (GET /leave/balances/me: the server takes the employee from the session). */
function MyEntitlement() {
  const { load, reload } = useApi<LeaveEntitlementMeResponse>("/leave/balances/me");
  if (load.state === "loading") return <SkeletonRows label="your leave entitlement" rows={2} />;
  if (load.state === "error") return <ErrorState title="Could not load your leave entitlement" message={errorText(load.message, load.status)} onRetry={() => void reload()} />;
  return <EntitlementCard e={load.data.row.entitlement} rule={load.data.rule} />;
}

/** Own month calendar (GET /leave/calendar/me?month=). */
function MyCalendar({ timeZone }: { timeZone: string }) {
  const [month, setMonth] = useState(() => currentMonth(timeZone));
  const { load, reload } = useApi<LeaveCalendarMeResponse>(`/leave/calendar/me?month=${month}`);
  return (
    <div className="flex flex-col gap-3">
      <MonthNav month={month} onMonth={setMonth} />
      <CalendarLegend />
      {load.state === "loading" && <SkeletonRows label="your leave calendar" rows={4} />}
      {load.state === "error" && <ErrorState title="Could not load your leave calendar" message={errorText(load.message, load.status)} onRetry={() => void reload()} />}
      {load.state === "ready" && (
        <>
          <h4 className="text-sm font-medium">{monthTitle(load.data.month)}</h4>
          <MyMonthCalendar days={load.data.days} row={load.data.row} />
          <p className="text-xs text-muted" data-testid="my-calendar-summary">
            {monthTitle(load.data.month)}: {days(load.data.row.entitlement.monthPaidDays)} paid, {days(load.data.row.entitlement.monthUnpaidDays)} unpaid, {load.data.row.entitlement.shortUsed} short{" "}
            {load.data.row.entitlement.shortUsed === 1 ? "leave" : "leaves"} ({load.data.row.entitlement.shortRemaining} left). {days(load.data.row.entitlement.availableDays)} available.
            {load.data.row.entries.length === 0 && " No leave this month."}
          </p>
        </>
      )}
    </div>
  );
}

/** Own totals per status for a range (GET /leave/summary/me: the server takes the employee from the session). */
function MySummary({ timeZone, range, onRange }: { timeZone: string; range: Range; onRange: (r: Range) => void }) {
  const { load, reload } = useApi<LeaveSummaryMeResponse>(`/leave/summary/me?from=${range.from}&to=${range.to}`);
  return (
    <div className="flex flex-col gap-3">
      <RangePicker value={range} maxDays={LEAVE_SUMMARY_MAX_DAYS} timeZone={timeZone} onChange={onRange} />
      {load.state === "loading" && <SkeletonRows label="your leave summary" rows={1} />}
      {load.state === "error" && <ErrorState title="Could not load your leave summary" message={errorText(load.message, load.status)} onRetry={() => void reload()} />}
      {load.state === "ready" && (
        <>
          <DataTable label="My leave summary" caption={`${load.data.from} to ${load.data.to}`} head={SUMMARY_ORDER.map((s) => LEAVE_STATUS_LABEL[s])}>
            <tr className="align-top">{SUMMARY_ORDER.map((s) => <td key={s} data-status={s}><TallyCell t={load.data.row.byStatus[s]} /></td>)}</tr>
          </DataTable>
          <p className="text-xs text-muted">{load.data.meta.dayRule}</p>
        </>
      )}
    </div>
  );
}

/** Decision, revoke and supersede details of one own request. */
function Outcome({ r, timeZone }: { r: LeaveRequest; timeZone: string }) {
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      {r.source !== "EMPLOYEE" && <p className="text-muted">{r.source === "IMPORT" ? "Imported from earlier records" : "Recorded by a Super Admin"}{r.adminReason ? `: ${r.adminReason}` : ""}</p>}
      {r.decisionNote && <p className="text-sm">{r.decisionNote}</p>}
      {r.decidedAt ? (
        <p className="text-muted">{r.status === "REJECTED" ? "Rejected" : "Approved"} {formatInZone(r.decidedAt, timeZone)}{r.decidedBy ? ` by ${r.decidedBy.email}` : ""}</p>
      ) : (
        <p className="text-muted">Requested {formatInZone(r.requestedAt, timeZone)}</p>
      )}
      {r.status === "REVOKED" && <p>Revoked {formatInZone(r.revokedAt, timeZone)}{r.revokeReason ? `: ${r.revokeReason}` : ""}</p>}
      {r.status === "SUPERSEDED" && <p>Changed by a Super Admin {formatInZone(r.supersededAt, timeZone)}{r.supersedeReason ? `: ${r.supersedeReason}` : ""}. The new version is listed separately.</p>}
      {r.supersedesId && <p className="text-muted">Edited version of an earlier request.</p>}
    </div>
  );
}

/** The signed-in employee's own leave: entitlement, new request, calendar, summary and history. */
export default function MyLeavePage() {
  const me = useMe();
  const { load, reload } = useMyLeave();
  const [summaryRange, setSummaryRange] = useState<Range>(() => monthRange(me.timezone));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: me.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  // Remount (refetch) the dependent cards whenever the request list reloads, e.g. after a new request or a cancel.
  const version = load.state === "ready" ? load.at : 0;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="My leave" description="Request leave and follow the decisions. Only your own requests are shown." actions={load.state === "ready" ? <UpdatedAt at={load.at} /> : undefined} />
      <Notice tone="info">
        A Super Admin decides every request. Leave does not change your attendance records; the daily view labels the day. Holidays and non-workdays use no
        days. Dates and times are in your time zone ({me.timezone}).
      </Notice>

      <Card title="Entitlement">
        <MyEntitlement key={version} />
      </Card>

      {load.state === "loading" && <SkeletonRows label="leave requests" rows={2} />}
      {load.state === "error" && <ErrorState title="Could not load leave requests" message={errorText(load.message, load.status)} onRetry={() => void reload()} />}
      {load.state === "ready" && (
        <section aria-label="Requests by status">
          <StatGrid>
            {LEAVE_STATUSES.map((s) => <StatCard key={s} label={STATUS[s].label} value={load.data.items.filter((r) => r.status === s).length} hint={load.data.truncated ? "Most recent requests only" : undefined} />)}
          </StatGrid>
        </section>
      )}

      <Card title="New leave request">
        <NewRequest today={today} onCreated={() => void reload()} />
      </Card>

      <Card title="Calendar">
        <MyCalendar key={version} timeZone={me.timezone} />
      </Card>

      <Card title="Summary for a period">
        <MySummary key={version} timeZone={me.timezone} range={summaryRange} onRange={setSummaryRange} />
      </Card>

      <Card title="History">
        {load.state === "ready" &&
          (load.data.items.length === 0 ? (
            <EmptyState title="You have not requested any leave yet." hint="Use the form above to send your first request." />
          ) : (
            <>
              {load.data.truncated && <p className="mb-2 text-xs text-muted">Showing the most recent requests only.</p>}
              <DataTable label="My leave requests" head={["Dates", "Type", "Status", "Pay", "Reason", "Outcome", "Action"]} minWidth={860}>
                {load.data.items.map((r) => (
                  <tr key={r.id} className="align-top" data-status={r.status}>
                    <td className="whitespace-nowrap">{leaveWhen(r)}</td>
                    <td>{r.leaveType.name}</td>
                    <td><StatusTag status={r.status} /></td>
                    <td className="max-w-[14rem] text-xs">{splitText(r) ?? <span className="text-muted">—</span>}</td>
                    <td className="max-w-xs break-words">{r.reason ?? <span className="text-muted">None given</span>}</td>
                    <td className="max-w-xs"><Outcome r={r} timeZone={me.timezone} /></td>
                    <td>{r.status === "PENDING" && r.employee.id === me.id && <CancelCell request={r} onCancelled={() => void reload()} />}</td>
                  </tr>
                ))}
              </DataTable>
            </>
          ))}
        {load.state !== "ready" && <p className="text-sm text-muted">The history appears once your requests have loaded.</p>}
      </Card>
    </div>
  );
}
