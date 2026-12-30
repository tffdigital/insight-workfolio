"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  adminCreateLeaveSchema,
  correctLeaveSchema,
  LEAVE_PORTION_LABEL,
  LEAVE_PORTIONS,
  LEAVE_STATUS_LABEL,
  leaveWhen,
  type LeavePortion,
  type LeaveRequest,
  type LeaveType,
  type Paginated,
  type Team,
} from "@workfolio/shared";
import { Button, ConfirmDialog, EmptyState, ErrorState, FilterBar, Pagination, SkeletonRows, StatusBadge, SuccessNotice, Tabs } from "@/components/kit";
import { buttonClass, Field, formatInZone, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { EmployeePicker } from "../_components/employee-picker";
import { leaveActions, STATUS_TONE, toQuery, type Viewer } from "./leave-lib";

const TABS = [
  { id: "ALL", label: "All" },
  { id: "PENDING", label: "Pending approvals" },
  { id: "APPROVED", label: "Approved" },
  { id: "REJECTED", label: "Rejected" },
  { id: "CANCELLED", label: "Cancelled" },
  { id: "REVOKED", label: "Revoked" },
  { id: "SUPERSEDED", label: "Corrected" },
] as const;
type Tab = (typeof TABS)[number]["id"];
const PAGE_SIZE = 20;
const CLOSURE = { REVOKED: "Revoked", CANCELLED: "Withdrawn", SUPERSEDED: "Corrected" } as const;

/** Active leave types (for filters and forms); null while loading. */
export function useLeaveTypes() {
  const [types, setTypes] = useState<LeaveType[] | null>(null);
  useEffect(() => {
    let live = true;
    api<LeaveType[]>("/leave/types").then((t) => live && setTypes(t), () => live && setTypes([]));
    return () => {
      live = false;
    };
  }, []);
  return types;
}

type Filters = { employeeId: string; teamId: string; month: string; year: string; leaveTypeId: string; portion: string };
const NO_FILTERS: Filters = { employeeId: "", teamId: "", month: "", year: "", leaveTypeId: "", portion: "" };

/**
 * Paginated leave requests by status with filters (GET /leave). `teams` null hides the team filter (team heads
 * cannot list teams; the API limits them to their own). Actions follow `viewer`; the API checks them again.
 */
export function LeaveRequests({ viewer, teams, linkEmployee = true }: { viewer: Viewer; teams: Team[] | null; linkEmployee?: boolean }) {
  const types = useLeaveTypes();
  const [tab, setTab] = useState<Tab>("PENDING");
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paginated<LeaveRequest> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Paginated<LeaveRequest>>(`/leave${toQuery({ ...filters, status: tab === "ALL" ? undefined : tab, page, pageSize: PAGE_SIZE })}`));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [filters, tab, page]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on filter / page change
    void load();
  }, [load]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const set = (k: keyof Filters) => (v: string) => setDraft((d) => ({ ...d, [k]: v }));
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Leave request filters" onSubmit={() => (setData(null), setPage(1), setFilters(draft))}>
        <EmployeePicker value={draft.employeeId} onChange={set("employeeId")} allLabel="All employees" />
        {teams && (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted">Team</span>
            <select value={draft.teamId} onChange={(e) => set("teamId")(e.target.value)} className={inputClass}>
              <option value="">All teams</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Month</span>
          <input type="month" value={draft.month} onChange={(e) => set("month")(e.target.value)} className={inputClass} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Year</span>
          <input type="number" min={2000} max={2100} value={draft.year} onChange={(e) => set("year")(e.target.value)} className={`${inputClass} w-24`} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Leave type</span>
          <select value={draft.leaveTypeId} onChange={(e) => set("leaveTypeId")(e.target.value)} className={inputClass}>
            <option value="">All types</option>
            {types?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Portion</span>
          <select value={draft.portion} onChange={(e) => set("portion")(e.target.value)} className={inputClass}>
            <option value="">Any</option>
            {LEAVE_PORTIONS.map((p) => <option key={p} value={p}>{LEAVE_PORTION_LABEL[p]}</option>)}
          </select>
        </label>
        <button type="submit" className={secondaryButtonClass}>Apply</button>
        <button type="button" className={secondaryButtonClass} onClick={() => (setDraft(NO_FILTERS), setData(null), setPage(1), setFilters(NO_FILTERS))}>Clear</button>
      </FilterBar>
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      <Tabs label="Status" tabs={TABS} value={tab} idPrefix="leave-status" onChange={(t) => (setData(null), setPage(1), setTab(t))}>
        <div className="flex flex-col gap-4">
          {error && <ErrorState message={error} onRetry={() => void load()} />}
          {!data && !error && <SkeletonRows label="leave requests" />}
          {data?.items.length === 0 && <EmptyState title={tab === "PENDING" ? "No leave requests waiting for a decision." : "No leave requests match."} />}
          {data && data.total > 0 && <p className="text-xs text-muted">{data.total} request{data.total === 1 ? "" : "s"}</p>}
          {data?.items.map((r) => (
            <RequestCard key={r.id} request={r} viewer={viewer} types={types ?? []} linkEmployee={linkEmployee} onChanged={(msg) => (msg && setOk(msg), void load())} />
          ))}
          {data && pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} />}
        </div>
      </Tabs>
    </div>
  );
}

function RequestCard({ request: r, viewer, types, linkEmployee, onChanged }: { request: LeaveRequest; viewer: Viewer; types: LeaveType[]; linkEmployee: boolean; onChanged: (msg?: string) => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"reject" | "withdraw" | "revoke" | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const tz = r.employee.timezone;
  const can = leaveActions(r, viewer);
  const at = (iso: string) => formatInZone(iso, tz);
  const post = (path: string, body: object) => api<LeaveRequest>(`/leave/${r.id}/${path}`, { method: "POST", body });

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      await post("approve", note.trim() ? { note } : {});
      onChanged(`Approved ${r.employee.fullName}'s leave.`);
    } catch (err) {
      setError(errorMessage(err)); // 409s (already decided, balance) are shown verbatim
    } finally {
      setBusy(false);
    }
  }
  const closing = dialog === "withdraw" || dialog === "revoke";

  return (
    <article className="rounded-lg border border-border bg-surface p-4 text-sm" aria-label={`${r.employee.fullName}: ${leaveWhen(r)}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {linkEmployee ? (
            <Link href={`/timesheets/${r.employee.id}`} className="font-medium text-brand hover:underline">{r.employee.fullName}</Link>
          ) : (
            <span className="font-medium">{r.employee.fullName}</span>
          )}{" "}
          <span className="font-mono text-xs text-muted">{r.employee.employeeCode}</span>
          <span className="ml-2 font-medium">{leaveWhen(r)}</span>
        </div>
        <StatusBadge tone={STATUS_TONE[r.status]}>{LEAVE_STATUS_LABEL[r.status]}</StatusBadge>
      </div>
      <dl className="mt-3 grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
        <dt className="text-muted">Leave type</dt>
        <dd>{r.leaveType.name} ({r.leaveType.paid ? "paid" : "unpaid"})</dd>
        <dt className="text-muted">Reason</dt>
        <dd>{r.reason ?? <span className="text-muted">None given</span>}</dd>
        <dt className="text-muted">Requested</dt>
        <dd>{at(r.requestedAt)} by {r.requestedBy.email}</dd>
        {r.enteredBy && (
          <>
            <dt className="text-muted">Entered by</dt>
            <dd>{r.enteredBy.email}</dd>
          </>
        )}
        {r.decidedBy && r.decidedAt && (
          <>
            <dt className="text-muted">Decided</dt>
            <dd>{at(r.decidedAt)} by {r.decidedBy.email}{r.decisionNote ? `: ${r.decisionNote}` : ""}</dd>
          </>
        )}
        {r.closure && (
          <>
            <dt className="text-muted">{CLOSURE[r.closure.kind]}</dt>
            <dd>
              {at(r.closure.at)} by {r.closure.by.email}: {r.closure.reason}
              {r.closure.replacedBy && <span className="block text-xs text-muted">Replaced by request {r.closure.replacedBy}</span>}
            </dd>
          </>
        )}
      </dl>
      <p className="mt-2 text-xs text-muted">Dates are in the employee&apos;s time zone ({tz}).</p>

      {r.status === "PENDING" && r.requestedBy.id === viewer.userId && <p className="mt-3 text-xs text-muted">This is your own request; another reviewer must decide it.</p>}
      {can.decide && (
        <div className="mt-3 flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted">Note to the employee (optional; kept with the decision)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} className={inputClass} />
          </label>
        </div>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {(can.decide || can.correct || can.withdraw || can.revoke) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {can.decide && <button type="button" disabled={busy} className={buttonClass} onClick={() => void approve()}>Approve</button>}
          {can.decide && <button type="button" disabled={busy} className={secondaryButtonClass} onClick={() => setDialog("reject")}>Reject</button>}
          {can.correct && <button type="button" className={secondaryButtonClass} onClick={() => setCorrecting((c) => !c)} aria-expanded={correcting}>Correct</button>}
          {can.withdraw && <button type="button" className={secondaryButtonClass} onClick={() => setDialog("withdraw")}>Withdraw</button>}
          {can.revoke && <button type="button" className={secondaryButtonClass} onClick={() => setDialog("revoke")}>Revoke</button>}
        </div>
      )}
      {correcting && (
        <div className="mt-3 rounded-md border border-border p-3">
          <p className="mb-2 text-xs text-muted">
            The correction replaces this request (it becomes “Corrected”). {r.status === "APPROVED" ? "The replacement is recorded as approved by you, so you cannot correct your own leave." : "The replacement stays pending."}
          </p>
          <SlotForm
            mode="correct"
            types={types}
            initial={r}
            onCancel={() => setCorrecting(false)}
            submit={(body) => post("correct", body)}
            onDone={() => (setCorrecting(false), onChanged(`Corrected ${r.employee.fullName}'s leave.`))}
          />
        </div>
      )}
      <ConfirmDialog
        open={dialog === "reject"}
        title={`Reject ${r.employee.fullName}'s leave request?`}
        tone="danger"
        confirmLabel="Reject request"
        description={<>{leaveWhen(r)}. {note.trim() ? <>Your note will be kept with the decision: “{note.trim()}”.</> : "No note will be sent; you can cancel and add one first."} A rejection cannot be undone.</>}
        onConfirm={async () => {
          try {
            await post("reject", note.trim() ? { note } : {});
          } catch (err) {
            throw new Error(errorMessage(err));
          }
          onChanged(`Rejected ${r.employee.fullName}'s leave.`);
        }}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={closing}
        title={dialog === "revoke" ? `Revoke ${r.employee.fullName}'s approved leave?` : `Withdraw ${r.employee.fullName}'s pending request?`}
        tone="danger"
        confirmLabel={dialog === "revoke" ? "Revoke leave" : "Withdraw request"}
        description={
          <>
            {leaveWhen(r)}. {dialog === "revoke" ? "The leave stops counting anywhere (balance, attendance) and is kept as Revoked." : "The request is closed as Cancelled and can no longer be decided."} This is recorded in the leave audit and cannot be undone.
          </>
        }
        reason={{ label: "Reason (required)", minLength: 3, maxLength: 500 }}
        onConfirm={async (reason) => {
          try {
            await post(dialog === "revoke" ? "revoke" : "withdraw", { reason });
          } catch (err) {
            throw new Error(errorMessage(err));
          }
          onChanged(`${dialog === "revoke" ? "Revoked" : "Withdrew"} ${r.employee.fullName}'s leave.`);
        }}
        onClose={() => setDialog(null)}
      />
    </article>
  );
}

type Slot = { startDate: string; endDate: string; portion: LeavePortion; leaveTypeId: string; startTime: string; endTime: string; reason: string; adminReason: string };

/**
 * The when-and-what of a leave plus the mandatory admin reason. "enter": also employee and approve-now
 * (POST /leave/admin); "correct": prefilled from the request (POST /leave/:id/correct). Validated with the
 * shared schema before sending; the API's message (e.g. a 409) is shown verbatim.
 */
export function SlotForm({
  mode,
  types,
  initial,
  submit,
  onDone,
  onCancel,
}: {
  mode: "enter" | "correct";
  types: LeaveType[];
  initial?: LeaveRequest;
  submit: (body: object) => Promise<unknown>;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const [s, setS] = useState<Slot>({
    startDate: initial?.startDate ?? "",
    endDate: initial?.endDate ?? "",
    portion: initial?.portion ?? "FULL_DAY",
    leaveTypeId: initial?.leaveType.id ?? "",
    startTime: initial?.startTime ?? "",
    endTime: initial?.endTime ?? "",
    reason: initial?.reason ?? "",
    adminReason: "",
  });
  const [employeeId, setEmployeeId] = useState("");
  const [approve, setApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Slot>(k: K, v: Slot[K]) => setS((x) => ({ ...x, [k]: v }));
  const single = s.portion !== "FULL_DAY";

  async function send(e: FormEvent) {
    e.preventDefault();
    const short = s.portion === "SHORT";
    const body = {
      startDate: s.startDate,
      endDate: single ? s.startDate : s.endDate,
      portion: s.portion,
      leaveTypeId: s.leaveTypeId || undefined,
      startTime: short ? s.startTime || undefined : undefined,
      endTime: short ? s.endTime || undefined : undefined,
      reason: s.reason,
      adminReason: s.adminReason,
      ...(mode === "enter" ? { employeeId, approve } : {}),
    };
    const parsed = (mode === "enter" ? adminCreateLeaveSchema : correctLeaveSchema).safeParse(body);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return setError(`${i?.path.join(".") ? `${i.path.join(".")}: ` : ""}${i?.message ?? "Check the values"}`);
    }
    setBusy(true);
    setError(null);
    try {
      await submit(parsed.data);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={mode === "enter" ? "Enter leave for an employee" : "Correct leave"} onSubmit={send} className="flex flex-col gap-4">
      {mode === "enter" && <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Portion">
          <select value={s.portion} onChange={(e) => set("portion", e.target.value as LeavePortion)} className={inputClass}>
            {LEAVE_PORTIONS.map((p) => <option key={p} value={p}>{LEAVE_PORTION_LABEL[p]}</option>)}
          </select>
        </Field>
        <Field label="Leave type">
          <select value={s.leaveTypeId} onChange={(e) => set("leaveTypeId", e.target.value)} className={inputClass}>
            <option value="">Default (General)</option>
            {types.filter((t) => t.active || t.id === s.leaveTypeId).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label={single ? "Date" : "Start date"}>
          <input type="date" required value={s.startDate} onChange={(e) => set("startDate", e.target.value)} className={inputClass} />
        </Field>
        {!single && (
          <Field label="End date">
            <input type="date" required value={s.endDate} onChange={(e) => set("endDate", e.target.value)} className={inputClass} />
          </Field>
        )}
        {s.portion === "SHORT" && (
          <>
            <Field label="From" hint="At most 2 hours.">
              <input type="time" required value={s.startTime} onChange={(e) => set("startTime", e.target.value)} className={inputClass} />
            </Field>
            <Field label="To">
              <input type="time" required value={s.endTime} onChange={(e) => set("endTime", e.target.value)} className={inputClass} />
            </Field>
          </>
        )}
      </div>
      <Field label="Employee's reason (optional)" hint="No medical detail.">
        <input value={s.reason} maxLength={500} onChange={(e) => set("reason", e.target.value)} className={inputClass} />
      </Field>
      <Field label="Admin reason (required; recorded in the leave audit)">
        <textarea required minLength={3} maxLength={500} rows={2} value={s.adminReason} onChange={(e) => set("adminReason", e.target.value)} className={inputClass} />
      </Field>
      {mode === "enter" && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
          Approve immediately (recorded as decided by you; not allowed for your own leave)
        </label>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex gap-2">
        <Button type="submit" pending={busy} pendingLabel="Saving…">{mode === "enter" ? "Enter leave" : "Save correction"}</Button>
        {onCancel && <Button variant="secondary" onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}

/** Super Admin: enter leave on an employee's behalf. */
export function EnterLeave() {
  const types = useLeaveTypes();
  const [ok, setOk] = useState<string | null>(null);
  const [n, setN] = useState(0);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted">
        The request is recorded as the employee&apos;s (requested by their account) and entered by you. Left pending, it waits for a reviewer; approved immediately,
        it must fit the monthly entitlement or yearly allowance like any approval.
      </p>
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      {types === null ? (
        <SkeletonRows label="leave types" />
      ) : (
        <SlotForm
          key={n}
          mode="enter"
          types={types}
          submit={(body) => api<LeaveRequest>("/leave/admin", { method: "POST", body })}
          onDone={() => (setOk("Leave entered. It is listed under Requests."), setN((x) => x + 1))}
        />
      )}
    </div>
  );
}

