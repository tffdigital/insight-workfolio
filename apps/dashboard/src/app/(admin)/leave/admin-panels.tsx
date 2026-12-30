"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  LEAVE_AUDIT_ACTIONS,
  leaveAdjustmentSchema,
  updateLeavePolicySchema,
  type LeaveAdjustment,
  type LeaveAllocationStatus,
  type LeaveAuditEvent,
  type LeavePolicy,
  type Paginated,
} from "@workfolio/shared";
import { Button, DataTable, EmptyState, ErrorState, FilterBar, Pagination, SkeletonRows, StatCard, StatGrid, SuccessNotice } from "@/components/kit";
import { Card, Field, formatInZone, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { EmployeePicker } from "../_components/employee-picker";
import { auditDiff, itemsOf, monthOf, toQuery } from "./leave-lib";

const firstIssue = (e: { issues: { path: PropertyKey[]; message: string }[] }) => {
  const i = e.issues[0];
  return `${i?.path.length ? `${i.path.join(".")}: ` : ""}${i?.message ?? "Check the values"}`;
};
const localTime = (iso: string | null) => (iso ? formatInZone(iso, Intl.DateTimeFormat().resolvedOptions().timeZone) : "never");

/** GET a path with loading / error and a reload; the path changing refetches. */
function useGet<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [path]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on path change
    setData(null);
    void reload();
  }, [reload]);
  return { data, error, reload };
}

/** Super Admin: monthly allocation status and the idempotent reconcile run. */
export function Allocation() {
  const [month, setMonth] = useState(monthOf);
  const { data, error, reload } = useGet<LeaveAllocationStatus>(`/leave/allocations?month=${month}`);
  const [busy, setBusy] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setRunError(null);
    try {
      const r = await api<LeaveAllocationStatus>("/leave/allocations/run", { method: "POST", body: { month } });
      setOk(`Reconciled ${month}: ${r.allocated} of ${r.eligible} eligible employees allocated.`);
      await reload();
    } catch (err) {
      setRunError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Allocation month">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Month</span>
          <input type="month" required value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className={inputClass} />
        </label>
        <Button pending={busy} pendingLabel="Reconciling…" onClick={() => void run()}>Reconcile now</Button>
      </FilterBar>
      <p className="text-xs text-muted">Allocation runs automatically each month. Reconcile creates only the missing records; existing ones are never changed.</p>
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      {runError && <Notice tone="error">{runError}</Notice>}
      {error && <ErrorState message={error} onRetry={() => void reload()} />}
      {!data && !error && <SkeletonRows label="allocation status" />}
      {data && (
        <>
          {!data.policyEnabled && <Notice tone="warning">The monthly entitlement policy is off; nobody is eligible. Turn it on under Policy.</Notice>}
          <StatGrid>
            <StatCard label="Eligible" value={data.eligible} />
            <StatCard label="Allocated" value={data.allocated} />
            <StatCard label="Missing" value={data.missing.length} tone={data.missing.length ? "warning" : undefined} />
            <StatCard label="Last allocation" value={localTime(data.lastAllocatedAt)} />
          </StatGrid>
          {data.missing.length > 0 && (
            <DataTable label="Employees missing an allocation" head={["Employee", "Code", "Time zone"]}>
              {data.missing.map((e) => (
                <tr key={e.id}>
                  <td>{e.fullName}</td>
                  <td className="font-mono text-xs">{e.employeeCode}</td>
                  <td>{e.timezone}</td>
                </tr>
              ))}
            </DataTable>
          )}
        </>
      )}
    </div>
  );
}

/** Adjustments list (admins, team heads: their teams) and the Super Admin create form. */
export function Adjustments({ canAdminister }: { canAdminister: boolean }) {
  const [employeeId, setEmployeeId] = useState("");
  const [month, setMonth] = useState("");
  const { data, error, reload } = useGet<LeaveAdjustment[] | Paginated<LeaveAdjustment>>(`/leave/adjustments${toQuery({ employeeId, month })}`);
  const [ok, setOk] = useState<string | null>(null);
  const items = data ? itemsOf(data) : null;
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Adjustment filters">
        <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} allLabel="All employees" />
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Month</span>
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className={inputClass} />
        </label>
      </FilterBar>
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      {error && <ErrorState message={error} onRetry={() => void reload()} />}
      {!items && !error && <SkeletonRows label="adjustments" />}
      {items?.length === 0 && <EmptyState title="No adjustments." />}
      {items && items.length > 0 && (
        <DataTable label="Leave adjustments" head={["Employee", "Month", "Days", "Short leaves", "Reason", "By", "When"]} minWidth={820}>
          {items.map((a) => (
            <tr key={a.id} className="align-top">
              <td>{a.employee.fullName}<div className="font-mono text-xs text-muted">{a.employee.employeeCode}</div></td>
              <td>{a.month}</td>
              <td className="tabular-nums">{a.fullDaysDelta > 0 ? "+" : ""}{a.fullDaysDelta}</td>
              <td className="tabular-nums">{a.shortLeavesDelta > 0 ? "+" : ""}{a.shortLeavesDelta}</td>
              <td>{a.reason}{a.importBatchId && <span className="block text-xs text-muted">Imported</span>}</td>
              <td>{a.createdBy.email}</td>
              <td>{formatInZone(a.createdAt, a.employee.timezone)}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {canAdminister && (
        <Card title="New adjustment">
          <AdjustmentForm onSaved={() => (setOk("Adjustment recorded."), void reload())} />
        </Card>
      )}
    </div>
  );
}

function AdjustmentForm({ onSaved }: { onSaved: () => void }) {
  const [employeeId, setEmployeeId] = useState("");
  const [month, setMonth] = useState(monthOf);
  const [days, setDays] = useState("0");
  const [shorts, setShorts] = useState("0");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = leaveAdjustmentSchema.safeParse({ employeeId, month, fullDaysDelta: Number(days || 0), shortLeavesDelta: Number(shorts || 0), reason });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    setError(null);
    try {
      await api("/leave/adjustments", { method: "POST", body: parsed.data });
      setReason("");
      setDays("0");
      setShorts("0");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New leave adjustment" onSubmit={submit} className="flex flex-col gap-4">
      <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Month">
          <input type="month" required value={month} onChange={(e) => setMonth(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Days (+/−)" hint="Steps of 0.5.">
          <input type="number" step={0.5} min={-31} max={31} value={days} onChange={(e) => setDays(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Short leaves (+/−)">
          <input type="number" step={1} min={-31} max={31} value={shorts} onChange={(e) => setShorts(e.target.value)} className={inputClass} />
        </Field>
      </div>
      <Field label="Reason (required; recorded in the leave audit)">
        <textarea required minLength={3} maxLength={500} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <div>
        <Button type="submit" pending={busy} pendingLabel="Saving…">Record adjustment</Button>
      </div>
    </form>
  );
}

type PolicyDraft = { enabled: boolean; effectiveMonth: string; fullDaysPerMonth: string; shortLeavesPerMonth: string; carryForwardMaxDays: string; joinerCutoffDay: string; reason: string };
const toDraft = (p: LeavePolicy): PolicyDraft => ({
  enabled: p.enabled,
  effectiveMonth: p.effectiveMonth ?? "",
  fullDaysPerMonth: String(p.fullDaysPerMonth),
  shortLeavesPerMonth: String(p.shortLeavesPerMonth),
  carryForwardMaxDays: String(p.carryForwardMaxDays),
  joinerCutoffDay: String(p.joinerCutoffDay),
  reason: "",
});

/** The monthly entitlement policy; editable by Super Admins only. */
export function Policy({ canAdminister }: { canAdminister: boolean }) {
  const { data, error, reload } = useGet<LeavePolicy>("/leave/policy");
  const [ok, setOk] = useState<string | null>(null);
  if (error) return <ErrorState message={error} onRetry={() => void reload()} />;
  if (!data) return <SkeletonRows label="leave policy" />;
  return (
    <div className="flex flex-col gap-4">
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      <p className="text-sm text-muted">
        {data.enabled ? `On from ${data.effectiveMonth}` : "Off"}. Last changed {localTime(data.updatedAt)}{data.updatedBy ? ` by ${data.updatedBy.email}` : ""}.
      </p>
      <PolicyForm key={data.updatedAt} policy={data} readOnly={!canAdminister} onSaved={() => (setOk("Policy saved."), void reload())} />
    </div>
  );
}

function PolicyForm({ policy, readOnly, onSaved }: { policy: LeavePolicy; readOnly: boolean; onSaved: () => void }) {
  const [d, setD] = useState(() => toDraft(policy));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof PolicyDraft>(k: K, v: PolicyDraft[K]) => setD((x) => ({ ...x, [k]: v }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = updateLeavePolicySchema.safeParse({
      enabled: d.enabled,
      effectiveMonth: d.effectiveMonth || null,
      fullDaysPerMonth: Number(d.fullDaysPerMonth),
      shortLeavesPerMonth: Number(d.shortLeavesPerMonth),
      carryForwardMaxDays: Number(d.carryForwardMaxDays),
      joinerCutoffDay: Number(d.joinerCutoffDay),
      reason: d.reason,
    });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    setError(null);
    try {
      await api<LeavePolicy>("/leave/policy", { method: "PUT", body: parsed.data });
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Leave policy" onSubmit={submit} className="flex flex-col gap-4">
      <Notice tone="warning">
        Turning the policy on changes balances and approvals for leave types marked “monthly entitlement” from the effective month onward only. Earlier months are never
        re-rated, and leave already approved stays approved.
      </Notice>
      <fieldset disabled={readOnly} className="flex flex-col gap-4">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={d.enabled} onChange={(e) => set("enabled", e.target.checked)} />
          Monthly entitlement on
        </label>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Effective month" hint="First month it applies.">
            <input type="month" value={d.effectiveMonth} onChange={(e) => set("effectiveMonth", e.target.value)} className={inputClass} />
          </Field>
          <Field label="Days per month" hint="Steps of 0.5.">
            <input type="number" min={0} max={31} step={0.5} required value={d.fullDaysPerMonth} onChange={(e) => set("fullDaysPerMonth", e.target.value)} className={inputClass} />
          </Field>
          <Field label="Short leaves per month">
            <input type="number" min={0} max={31} step={1} required value={d.shortLeavesPerMonth} onChange={(e) => set("shortLeavesPerMonth", e.target.value)} className={inputClass} />
          </Field>
          <Field label="Carry-forward cap (days)" hint="0 = no carry-forward.">
            <input type="number" min={0} max={31} step={0.5} required value={d.carryForwardMaxDays} onChange={(e) => set("carryForwardMaxDays", e.target.value)} className={inputClass} />
          </Field>
          <Field label="Joiner cutoff day" hint="Joined on or before this day: entitled that month.">
            <input type="number" min={1} max={31} step={1} required value={d.joinerCutoffDay} onChange={(e) => set("joinerCutoffDay", e.target.value)} className={inputClass} />
          </Field>
        </div>
        {!readOnly && (
          <Field label="Reason (required; recorded in the leave audit)">
            <textarea required minLength={3} maxLength={500} rows={2} value={d.reason} onChange={(e) => set("reason", e.target.value)} className={inputClass} />
          </Field>
        )}
      </fieldset>
      {readOnly && <p className="text-xs text-muted">Only a Super Admin can change the policy.</p>}
      {error && <Notice tone="error">{error}</Notice>}
      {!readOnly && (
        <div>
          <Button type="submit" pending={busy} pendingLabel="Saving…">Save policy</Button>
        </div>
      )}
    </form>
  );
}

type AuditFilters = { employeeId: string; action: string; from: string; to: string };
const NO_AUDIT: AuditFilters = { employeeId: "", action: "", from: "", to: "" };

/** Super Admin: the append-only leave audit (GET /leave/audit). */
export function LeaveAudit() {
  const [draft, setDraft] = useState(NO_AUDIT);
  const [filters, setFilters] = useState(NO_AUDIT);
  const [page, setPage] = useState(1);
  const { data, error, reload } = useGet<Paginated<LeaveAuditEvent>>(`/leave/audit${toQuery({ ...filters, page, pageSize: 50 })}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Leave audit filters" onSubmit={() => (setPage(1), setFilters(draft))}>
        <EmployeePicker value={draft.employeeId} onChange={(id) => setDraft((d) => ({ ...d, employeeId: id }))} allLabel="All employees" />
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Action</span>
          <select value={draft.action} onChange={(e) => setDraft((d) => ({ ...d, action: e.target.value }))} className={inputClass}>
            <option value="">All actions</option>
            {LEAVE_AUDIT_ACTIONS.map((a) => <option key={a} value={a}>{a.replace(/_/g, " ").toLowerCase()}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">From</span>
          <input type="date" value={draft.from} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} className={inputClass} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">To</span>
          <input type="date" value={draft.to} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} className={inputClass} />
        </label>
        <button type="submit" className={secondaryButtonClass}>Apply</button>
      </FilterBar>
      {error && <ErrorState message={error} onRetry={() => void reload()} />}
      {!data && !error && <SkeletonRows label="leave audit" />}
      {data?.items.length === 0 && <EmptyState title="No audit events match." />}
      {data && data.items.length > 0 && (
        <DataTable label="Leave audit" head={["When", "Actor", "Employee", "Action", "Change", "Reason"]} minWidth={960}>
          {data.items.map((ev) => (
            <tr key={ev.id} className="align-top">
              <td className="whitespace-nowrap">{localTime(ev.at)}</td>
              <td>{ev.actor?.email ?? "System"}<div className="text-xs text-muted">{ev.actorRole.replace(/_/g, " ").toLowerCase()}</div></td>
              <td>{ev.employee ? <>{ev.employee.fullName}<div className="font-mono text-xs text-muted">{ev.employee.employeeCode}</div></> : "—"}</td>
              <td className="whitespace-nowrap">{ev.action.replace(/_/g, " ").toLowerCase()}</td>
              <td>
                <ul className="font-mono text-xs break-all">
                  {auditDiff(ev.previous, ev.next).map((l, i) => <li key={i}>{l}</li>)}
                </ul>
              </td>
              <td>{ev.reason ?? <span className="text-muted">—</span>}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {data && pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} />}
    </div>
  );
}
