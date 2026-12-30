"use client";

import { useState, type FormEvent } from "react";
import {
  createLeaveSchema,
  DEFAULT_LEAVE_TYPE_ID,
  LEAVE_ENTITLEMENT_RULE,
  LEAVE_PORTION_LABEL,
  LEAVE_STATUS_LABEL,
  LEAVE_SUMMARY_MAX_DAYS,
  leaveTallyLabel,
  leaveWhen,
  monthRange,
  SHORT_LEAVE_MAX_MINUTES,
  todayIn,
  type CreateLeaveInput,
  type HistoricalLeaveRecord,
  type LeaveBalance,
  type LeaveBalanceMeResponse,
  type LeaveCalendarEntry,
  type LeaveCalendarResponse,
  type LeaveEntitlementMeResponse,
  type LeavePortion,
  type LeaveRequest,
  type LeaveStatus,
  type LeaveSummaryMeResponse,
  type LeaveType,
  type Paginated,
} from "@workfolio/shared";
import { useAuth } from "@/components/auth-provider";
import { Button, ConfirmDialog, DataTable, EmptyState, ErrorState, PageHeader, Pagination, SkeletonRows, StatCard, StatGrid, StatusBadge, SuccessNotice, Tabs, type Tone } from "@/components/kit";
import { useApi, useMe } from "@/components/my-ui";
import { RangePicker, type Range } from "@/components/range-picker";
import { Card, Field, formatInZone, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { LeaveCalendar } from "../../_components/leave-calendar";
import { errorText } from "../_components/states";
import { durationLabel, shortMinutes, STATUS_TABS, type StatusTab } from "./leave-model";

const TONE: Record<LeaveStatus, Tone> = { PENDING: "warning", APPROVED: "success", REJECTED: "danger", CANCELLED: "neutral", REVOKED: "neutral", SUPERSEDED: "neutral" };
const SUMMARY_ORDER: readonly LeaveStatus[] = ["APPROVED", "PENDING", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"];
const PAGE_SIZE = 20;
/** The server's 400/409 message as sent (e.g. "Not enough leave for 2026-12 …"); other failures get the usual explanation. */
const failure = (err: unknown) =>
  err instanceof ApiRequestError ? (err.status === 400 || err.status === 409 ? err.message : errorText(err.message, err.status)) : errorMessage(err);
const monthTitle = (m: string) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));

/* ------------------------------------------------------------------ entitlement */

function BalanceText({ b }: { b: LeaveBalance }) {
  const days = b.allowanceDays === null ? `${b.approvedDays} days used (no limit)` : `${b.remainingDays} of ${b.allowanceDays} days left (${b.approvedDays} used)`;
  return (
    <>
      <span className="tabular-nums">{days}{b.pendingDays ? `, ${b.pendingDays} pending` : ""}</span>
      {(b.shortHoursPerMonth !== null || b.shortApprovedHours > 0) && (
        <span className="block text-xs text-muted tabular-nums">
          Short leave {b.month}: {b.shortHoursPerMonth === null ? `${b.shortApprovedHours} h used (no limit)` : `${b.shortRemainingHours} of ${b.shortHoursPerMonth} h left`}
          {b.shortPendingHours ? `, ${b.shortPendingHours} h pending` : ""}
        </span>
      )}
    </>
  );
}

/** Yearly balances per leave type (GET /leave/balances/me), used while the monthly entitlement is off. */
function YearlyBalances({ month }: { month: string }) {
  const { load, reload } = useApi<LeaveBalanceMeResponse>(`/leave/balances/me?month=${month}`);
  if (load.state === "loading") return <SkeletonRows label="your leave balances" rows={1} />;
  if (load.state === "error") return <ErrorState title="Could not load your leave balances" message={errorText(load.message, load.status)} onRetry={() => void reload()} />;
  return (
    <div className="flex flex-col gap-2">
      <DataTable label="My leave balances" caption={`${load.data.month.slice(0, 4)} (short leave: ${load.data.month})`} head={["Leave type", "Paid", "Balance"]}>
        {load.data.row.balances.map((b) => (
          <tr key={b.leaveType.id} className="align-top">
            <td className="font-medium">{b.leaveType.name}</td>
            <td>{b.leaveType.paid ? "Paid" : "Unpaid"}</td>
            <td><BalanceText b={b} /></td>
          </tr>
        ))}
      </DataTable>
      <p className="text-xs text-muted">{load.data.dayRule}</p>
    </div>
  );
}

const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, ""));

/** The month's entitlement (GET /leave/entitlements/me); yearly balances when the policy is off. */
function MyEntitlement({ month }: { month: string }) {
  const { load, reload } = useApi<LeaveEntitlementMeResponse>(`/leave/entitlements/me?month=${month}`);
  if (load.state === "loading") return <SkeletonRows label="your leave entitlement" rows={2} />;
  if (load.state === "error") return <ErrorState title="Could not load your leave entitlement" message={errorText(load.message, load.status)} onRetry={() => void reload()} />;
  const { policy, row } = load.data;
  if (!policy.enabled) {
    return (
      <div className="flex flex-col gap-3">
        <Notice tone="info">The monthly leave entitlement is not enabled for your organisation. Your yearly balances are shown instead.</Notice>
        <YearlyBalances month={month} />
      </div>
    );
  }
  const b = row.balance;
  const before = policy.effectiveMonth !== null && month < policy.effectiveMonth;
  return (
    <div className="flex flex-col gap-3">
      {before && <Notice tone="info">The monthly entitlement starts in {monthTitle(policy.effectiveMonth!)}; nothing is allocated for {monthTitle(month)}.</Notice>}
      {!before && (!row.eligible || !b.allocated) && (
        <Notice tone="warning">
          {row.eligible ? "No entitlement has been allocated to you for this month yet." : "You are not entitled for this month (for example, you joined after the cut-off day)."}
        </Notice>
      )}
      <section aria-label={`Full-day leave, ${monthTitle(month)}`}>
        <h3 className="mb-2 text-sm font-medium">Full-day leave</h3>
        <StatGrid>
          <StatCard label="Monthly entitlement" value={`${n(b.entitlementDays)} d`} />
          <StatCard label="Carried forward" value={`${n(b.carriedDays)} d`} />
          <StatCard label="Adjustments" value={`${b.adjustmentDays > 0 ? "+" : ""}${n(b.adjustmentDays)} d`} />
          <StatCard label="Available" value={`${n(b.availableDays)} d`} hint="Entitlement + carried + adjustments" />
          <StatCard label="Full-day leave used" value={`${n(b.fullDaysUsed)} d`} />
          <StatCard label="Half-day leaves used" value={b.halfDaysUsed} hint="0.5 day each" />
          <StatCard label="Remaining" value={`${n(b.remainingDays)} d`} hint="Full-day equivalent" tone={b.remainingDays <= 0 ? "warning" : undefined} />
          <StatCard label="Pending" value={`${n(b.pendingDays)} d`} hint="Held until decided" />
        </StatGrid>
      </section>
      <section aria-label={`Short leave, ${monthTitle(month)}`}>
        <h3 className="mb-2 text-sm font-medium">Short leave</h3>
        <StatGrid>
          <StatCard label="Allowance" value={b.shortAllowance} />
          <StatCard label="Used" value={b.shortUsed} />
          <StatCard label="Pending" value={b.shortPending} />
          <StatCard label="Remaining" value={b.shortRemaining} tone={b.shortRemaining <= 0 ? "warning" : undefined} />
        </StatGrid>
      </section>
      <p className="text-xs text-muted">{LEAVE_ENTITLEMENT_RULE}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ new request */

function NewRequest({ today, onCreated }: { today: string; onCreated: () => void }) {
  const [form, setForm] = useState({ portion: "FULL_DAY" as LeavePortion, leaveTypeId: DEFAULT_LEAVE_TYPE_ID, startDate: today, endDate: today, startTime: "", endTime: "", reason: "" });
  const { load: types } = useApi<LeaveType[]>("/leave/types");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [ok, setOk] = useState<string | null>(null);
  const single = form.portion !== "FULL_DAY";
  const minutes = form.portion === "SHORT" ? shortMinutes(form.startTime, form.endTime) : null;
  const set = (patch: Partial<typeof form>) => {
    setOk(null);
    setErrors([]);
    setForm((f) => ({ ...f, ...patch }));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErrors([]);
    setOk(null);
    const body: CreateLeaveInput = {
      portion: form.portion,
      leaveTypeId: form.leaveTypeId,
      startDate: form.startDate,
      endDate: single ? form.startDate : form.endDate,
      ...(form.portion === "SHORT" ? { startTime: form.startTime, endTime: form.endTime } : {}),
      ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
    };
    const parsed = createLeaveSchema.safeParse(body);
    if (!parsed.success) {
      setErrors([...new Set(parsed.error.issues.map((i) => i.message))]);
      return;
    }
    setBusy(true);
    try {
      const created = await api<LeaveRequest>("/leave", { method: "POST", body });
      setOk(`Requested: ${leaveWhen(created)}. Your team head or an administrator will decide it.`);
      setForm((f) => ({ ...f, reason: "" }));
      onCreated();
    } catch (err) {
      setErrors([failure(err)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New leave request" onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">Portion</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          {(Object.keys(LEAVE_PORTION_LABEL) as LeavePortion[]).map((p) => (
            <label key={p} className="flex items-center gap-2">
              <input type="radio" name="portion" value={p} checked={form.portion === p} onChange={() => set({ portion: p })} />
              {LEAVE_PORTION_LABEL[p]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Leave type" hint="Requests that exceed your entitlement or balance are refused.">
          <select value={form.leaveTypeId} onChange={(e) => set({ leaveTypeId: e.target.value })} className={inputClass}>
            {types.state === "ready"
              ? types.data.filter((t) => t.active).map((t) => <option key={t.id} value={t.id}>{t.name} ({t.paid ? "paid" : "unpaid"}{t.monthlyEntitlement ? ", monthly entitlement" : ""})</option>)
              : <option value={DEFAULT_LEAVE_TYPE_ID}>General</option>}
          </select>
        </Field>
        <div className="hidden sm:block" />
        <Field label={single ? "Date" : "Start date"}>
          <input type="date" required value={form.startDate} onChange={(e) => set({ startDate: e.target.value })} className={inputClass} />
        </Field>
        {!single && (
          <Field label="End date">
            <input type="date" required value={form.endDate} min={form.startDate} onChange={(e) => set({ endDate: e.target.value })} className={inputClass} />
          </Field>
        )}
        {form.portion === "SHORT" && (
          <>
            <Field label="Start time" hint="24-hour, your time zone">
              <input type="time" required value={form.startTime} onChange={(e) => set({ startTime: e.target.value })} className={inputClass} />
            </Field>
            <Field label="End time" hint={`24-hour, at most ${SHORT_LEAVE_MAX_MINUTES / 60} hours after the start`}>
              <input type="time" required value={form.endTime} onChange={(e) => set({ endTime: e.target.value })} className={inputClass} />
            </Field>
            <p className="text-sm sm:col-span-2" aria-live="polite" data-testid="short-duration">
              {minutes === null ? (
                <span className="text-muted">Choose a start and an end time (at most 2 hours).</span>
              ) : minutes <= 0 ? (
                <span className="text-danger">The end time must be after the start time.</span>
              ) : minutes > SHORT_LEAVE_MAX_MINUTES ? (
                <span className="text-danger">Duration {durationLabel(minutes)}: a short leave is at most 2 hours.</span>
              ) : (
                <>Duration: <span className="font-medium tabular-nums">{durationLabel(minutes)}</span></>
              )}
            </p>
          </>
        )}
      </div>
      <Field label="Reason (optional)" hint="Up to 500 characters. Your team heads and administrators can read it. Please do not include medical or other sensitive details.">
        <textarea value={form.reason} maxLength={500} rows={2} onChange={(e) => set({ reason: e.target.value })} className={inputClass} />
      </Field>
      {errors.length > 0 && (
        <Notice tone="error">
          {errors.length === 1 ? <span className="whitespace-pre-line">{errors[0]}</span> : <ul className="list-disc pl-4">{errors.map((m) => <li key={m}>{m}</li>)}</ul>}
        </Notice>
      )}
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} timeoutMs={0} />
      <div>
        <Button type="submit" pending={busy} pendingLabel="Sending…">Request leave</Button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ lists */

function CancelCell({ request, onCancelled }: { request: LeaveRequest; onCancelled: () => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button type="button" className={`${secondaryButtonClass} px-3 py-1`} onClick={() => setConfirming(true)} aria-label={`Cancel request: ${leaveWhen(request)}`}>Cancel</button>
      <ConfirmDialog
        open={confirming}
        title="Cancel this leave request?"
        description={<>{leaveWhen(request)}. It will no longer wait for a decision. You can request it again later.</>}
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

function RequestRows({ items, userId, timeZone, onChanged }: { items: LeaveRequest[]; userId: string | null; timeZone: string; onChanged: () => void }) {
  return (
    <DataTable label="My leave requests" head={["Dates", "Type", "Portion", "Status", "Reason", "Decision", "Action"]}>
      {items.map((r) => (
        <tr key={r.id} className="align-top" data-status={r.status}>
          <td className="whitespace-nowrap">{leaveWhen(r)}</td>
          <td>{r.leaveType.name}</td>
          <td className="whitespace-nowrap">{LEAVE_PORTION_LABEL[r.portion]}{r.portion === "SHORT" ? ` (${r.startTime}–${r.endTime})` : ""}</td>
          <td>
            <StatusBadge tone={TONE[r.status]}>{LEAVE_STATUS_LABEL[r.status]}</StatusBadge>
            {r.enteredBy && <span className="mt-1 block text-xs text-muted">Entered by an administrator ({r.enteredBy.email})</span>}
          </td>
          <td className="max-w-xs break-words">{r.reason ?? <span className="text-muted">None given</span>}</td>
          <td className="max-w-xs text-xs">
            {r.decisionNote && <p className="text-sm">{r.decisionNote}</p>}
            {r.decidedAt ? (
              <p className="text-muted">{r.status === "REJECTED" ? "Rejected" : "Approved"} {formatInZone(r.decidedAt, timeZone)}{r.decidedBy ? ` by ${r.decidedBy.email}` : ""}</p>
            ) : (
              <p className="text-muted">Requested {formatInZone(r.requestedAt, timeZone)}</p>
            )}
            {r.closure && (
              <p className="mt-1" data-testid="closure">
                <span className="font-medium">{LEAVE_STATUS_LABEL[r.closure.kind]}</span> {formatInZone(r.closure.at, timeZone)} by {r.closure.by.email}: {r.closure.reason}
                {r.closure.kind === "SUPERSEDED" && <span className="block text-muted">Replaced by a corrected request (listed under its own status).</span>}
              </p>
            )}
          </td>
          <td>{r.status === "PENDING" && !r.closure && r.requestedBy.id === userId && <CancelCell request={r} onCancelled={onChanged} />}</td>
        </tr>
      ))}
    </DataTable>
  );
}

function StatusList({ status, userId, timeZone, onChanged }: { status: LeaveStatus; userId: string | null; timeZone: string; onChanged: () => void }) {
  const [page, setPage] = useState(1);
  const { load, reload } = useApi<Paginated<LeaveRequest>>(`/leave?mine=true&status=${status}&page=${page}&pageSize=${PAGE_SIZE}`);
  if (load.state === "loading") return <SkeletonRows label="leave requests" rows={2} />;
  if (load.state === "error") return <ErrorState title="Could not load leave requests" message={errorText(load.message, load.status)} onRetry={() => void reload()} />;
  const { items, total } = load.data;
  if (total === 0) return <EmptyState title={`No ${LEAVE_STATUS_LABEL[status].toLowerCase()} requests.`} />;
  const pages = Math.ceil(total / PAGE_SIZE);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted">{total} {total === 1 ? "request" : "requests"}{pages > 1 ? `, page ${page} of ${pages}` : ""}</p>
      <RequestRows items={items} userId={userId} timeZone={timeZone} onChanged={onChanged} />
      {pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} label="Leave request pages" />}
    </div>
  );
}

function MyRequests({ version, userId, timeZone, onChanged }: { version: number; userId: string | null; timeZone: string; onChanged: () => void }) {
  const [tab, setTab] = useState<StatusTab>("PENDING");
  const [closed, setClosed] = useState<LeaveStatus>("CANCELLED");
  const current = STATUS_TABS.find((t) => t.id === tab)!;
  const status: LeaveStatus = current.statuses.length > 1 ? closed : current.statuses[0];
  return (
    <Tabs label="Leave requests by status" tabs={STATUS_TABS} value={tab} onChange={setTab} idPrefix="my-leave">
      <div className="flex flex-col gap-3">
        {current.statuses.length > 1 && (
          <label className="flex items-center gap-2 text-sm">
            Show
            <select value={closed} onChange={(e) => setClosed(e.target.value as LeaveStatus)} className={`${inputClass} w-auto`}>
              {current.statuses.map((s) => <option key={s} value={s}>{LEAVE_STATUS_LABEL[s]}</option>)}
            </select>
          </label>
        )}
        <StatusList key={`${status}:${version}`} status={status} userId={userId} timeZone={timeZone} onChanged={onChanged} />
      </div>
    </Tabs>
  );
}

/** Imported records (GET /leave/history?mine=true): leave taken before Workfolio, read-only. */
function ImportedHistory({ timeZone }: { timeZone: string }) {
  const [page, setPage] = useState(1);
  const { load, reload } = useApi<Paginated<HistoricalLeaveRecord>>(`/leave/history?mine=true&page=${page}&pageSize=${PAGE_SIZE}`);
  if (load.state === "loading") return <SkeletonRows label="imported leave history" rows={1} />;
  if (load.state === "error") return <ErrorState title="Could not load imported history" message={errorText(load.message, load.status)} onRetry={() => void reload()} />;
  const { items, total } = load.data;
  if (total === 0) return <EmptyState title="No imported history." hint="Leave recorded before Workfolio appears here once an administrator imports it." />;
  const pages = Math.ceil(total / PAGE_SIZE);
  return (
    <div className="flex flex-col gap-3">
      <DataTable label="Imported history" caption={`${total} imported ${total === 1 ? "record" : "records"}`} head={["Dates", "Type", "Portion", "Status", "Note", "Imported"]}>
        {items.map((r) => (
          <tr key={r.id} className="align-top">
            <td className="whitespace-nowrap">{leaveWhen(r)}</td>
            <td>{r.leaveType.name}</td>
            <td className="whitespace-nowrap">{LEAVE_PORTION_LABEL[r.portion]}{r.portion === "SHORT" ? ` (${r.startTime}–${r.endTime})` : ""}</td>
            <td><StatusBadge tone={TONE[r.status]}>{LEAVE_STATUS_LABEL[r.status]}</StatusBadge></td>
            <td className="max-w-xs break-words">{r.note ?? <span className="text-muted">—</span>}</td>
            <td className="text-xs text-muted">{formatInZone(r.importedAt, timeZone)}<span className="block">Ref {r.sourceRef}</span></td>
          </tr>
        ))}
      </DataTable>
      {pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} label="Imported history pages" />}
    </div>
  );
}

/* ------------------------------------------------------------------ summary + calendar */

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
            <tr className="align-top">
              {SUMMARY_ORDER.map((s) => {
                const t = load.data.row.byStatus[s];
                return (
                  <td key={s} data-status={s}>
                    {t ? <><span className="tabular-nums">{leaveTallyLabel(t)}</span>{t.requests > 0 && <span className="block text-xs text-muted">{t.requests} {t.requests === 1 ? "request" : "requests"}</span>}</> : "—"}
                  </td>
                );
              })}
            </tr>
          </DataTable>
          <p className="text-xs text-muted">{load.data.meta.dayRule}</p>
        </>
      )}
    </div>
  );
}

function MyCalendar({ month, onMonthChange, timeZone }: { month: string; onMonthChange: (m: string) => void; timeZone: string }) {
  const { load } = useApi<LeaveCalendarResponse>(`/leave/calendar?month=${month}&mine=true`);
  const [selected, setSelected] = useState<LeaveCalendarEntry | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <LeaveCalendar
        month={month}
        onMonthChange={(m) => (setSelected(null), onMonthChange(m))}
        data={load.state === "ready" ? load.data : null}
        loading={load.state === "loading"}
        error={load.state === "error" ? errorText(load.message, load.status) : null}
        showEmployee={false}
        onSelect={setSelected}
      />
      {selected && (
        <div role="region" aria-label="Selected leave" className="rounded-lg border border-border p-3 text-sm">
          <p className="font-medium">{leaveWhen(selected)}</p>
          <p className="text-muted">
            {selected.leaveType.name} · {LEAVE_STATUS_LABEL[selected.status]}{selected.source === "IMPORT" ? " · imported" : ""}
            {selected.decidedAt ? ` · decided ${formatInZone(selected.decidedAt, timeZone)}${selected.decidedBy ? ` by ${selected.decidedBy.email}` : ""}` : ""}
          </p>
          {selected.reason && <p className="mt-1 break-words">{selected.reason}</p>}
          <button type="button" className={`${secondaryButtonClass} mt-2 px-3 py-1`} onClick={() => setSelected(null)}>Close</button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ page */

/** The signed-in employee's own leave: entitlement, new request, requests by status, imported history and calendar. */
export default function MyLeavePage() {
  const me = useMe();
  const { auth } = useAuth();
  const userId = auth.status === "authenticated" ? auth.me.user.id : null;
  const today = todayIn(me.timezone);
  const [month, setMonth] = useState(today.slice(0, 7));
  const [summaryRange, setSummaryRange] = useState<Range>(() => monthRange(today.slice(0, 7)));
  // Bumped after a create or cancel: remounts (refetches) every section that depends on requests.
  const [version, setVersion] = useState(0);
  const changed = () => setVersion((v) => v + 1);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="My leave" description="Your entitlement, requests and calendar. Only your own leave is shown." />
      <Notice tone="info">
        A request records what you asked for and the decision; it does not change your clock-in records. Holidays use no leave. Dates and times are in your
        time zone ({me.timezone}).
      </Notice>

      <Card title={`Entitlement for ${monthTitle(month)}`}>
        <MyEntitlement key={`${month}:${version}`} month={month} />
      </Card>

      <Card title="New leave request">
        <NewRequest today={today} onCreated={changed} />
      </Card>

      <Card title="My requests">
        <MyRequests version={version} userId={userId} timeZone={me.timezone} onChanged={changed} />
      </Card>

      <Card title="Calendar">
        <MyCalendar key={version} month={month} onMonthChange={setMonth} timeZone={me.timezone} />
      </Card>

      <Card title="Summary for a period">
        <MySummary key={version} timeZone={me.timezone} range={summaryRange} onRange={setSummaryRange} />
      </Card>

      <Card title="Imported history">
        <ImportedHistory timeZone={me.timezone} />
      </Card>
    </div>
  );
}
