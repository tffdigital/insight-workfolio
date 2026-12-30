"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { can, type LeaveRequest, type LeaveType, type Paginated } from "@workfolio/shared";
import { useAuth } from "@/components/auth-provider";
import { EmptyState, ErrorState, FilterBar, PageHeader, Pagination, SkeletonRows, Tabs } from "@/components/kit";
import { Card, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { LeaveSummary } from "../_components/leave-summary";
import { LeaveBalances } from "./leave-balances";
import { LeaveCalendar } from "./leave-calendar";
import { LeaveCard } from "./leave-card";
import { RecordLeaveForm } from "./leave-create";
import { LeaveImport } from "./leave-import";

const STATUS_FILTERS = [
  { id: "PENDING", label: "Pending" },
  { id: "APPROVED", label: "Approved" },
  { id: "REJECTED", label: "Rejected" },
  { id: "CANCELLED", label: "Cancelled" },
  { id: "REVOKED", label: "Revoked" },
  { id: "SUPERSEDED", label: "Superseded" },
  { id: "ALL", label: "All" },
] as const;
type Filter = (typeof STATUS_FILTERS)[number]["id"];
const VIEWS = [
  { id: "requests", label: "Requests" },
  { id: "calendar", label: "Calendar" },
  { id: "balances", label: "Balances" },
  { id: "summary", label: "Summary" },
  { id: "import", label: "History import" },
] as const;
type View = (typeof VIEWS)[number]["id"];
const PAGE_SIZE = 20;

function Requests({ canDecide, ownEmployeeId }: { canDecide: boolean; ownEmployeeId: string | null }) {
  const [filter, setFilter] = useState<Filter>("PENDING");
  const [month, setMonth] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paginated<LeaveRequest> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [types, setTypes] = useState<LeaveType[] | null>(null);
  const [recording, setRecording] = useState(false);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (filter !== "ALL") params.set("status", filter);
    if (month) params.set("month", month);
    try {
      setData(await api<Paginated<LeaveRequest>>(`/leave?${params}`));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [filter, month, page]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount / filter change
    void load();
  }, [load]);
  useEffect(() => {
    // Leave types for the edit and record forms (a failure leaves the default type only).
    if (canDecide) api<LeaveType[]>("/leave/types").then(setTypes, () => undefined);
  }, [canDecide]);

  const reset = () => (setData(null), setPage(1));
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="flex flex-col gap-4">
      {canDecide && (
        <div>
          <button type="button" className={secondaryButtonClass} aria-expanded={recording} onClick={() => setRecording((v) => !v)}>
            {recording ? "Close" : "Record leave for an employee"}
          </button>
        </div>
      )}
      {canDecide && recording && (
        <Card title="Record leave for an employee">
          <RecordLeaveForm types={types} ownEmployeeId={ownEmployeeId} onCreated={() => void load()} />
        </Card>
      )}
      <Tabs label="Status" tabs={STATUS_FILTERS} value={filter} idPrefix="leave" onChange={(f) => (reset(), setFilter(f))}>
        <div className="flex flex-col gap-4">
          <FilterBar label="Leave request filters">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-xs text-muted">Month (requests overlapping it)</span>
              <input type="month" value={month} onChange={(e) => (reset(), setMonth(e.target.value))} className={`${inputClass} w-44`} />
            </label>
            {month && <button type="button" className={secondaryButtonClass} onClick={() => (reset(), setMonth(""))}>All months</button>}
          </FilterBar>
          {error && <ErrorState title="Could not load leave requests" message={error} onRetry={() => void load()} />}
          {!data && !error && <SkeletonRows label="leave requests" />}
          {data?.items.length === 0 && <EmptyState title={filter === "PENDING" ? "No leave requests waiting for a decision." : "No leave requests."} hint={month ? "Try another month or All months." : undefined} />}
          {data?.items.map((r) => <LeaveCard key={r.id} request={r} canDecide={canDecide} ownEmployeeId={ownEmployeeId} admin types={types} onChanged={() => void load()} />)}
          {data && pages > 1 && <Pagination label="Leave request pages" page={page} pageCount={pages} onPage={(p) => (setData(null), setPage(p))} />}
        </div>
      </Tabs>
    </div>
  );
}

export default function LeavePage() {
  const { auth } = useAuth();
  const me = auth.status === "authenticated" ? auth.me : null;
  const canDecide = !!me && can(me.user, "leave:decide");
  const views = canDecide ? VIEWS : VIEWS.filter((v) => v.id !== "import");
  const [view, setView] = useState<View>("requests");

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title="Leave"
        about="Employees request leave from the desktop app or the web panel (My leave). Only a Super Admin approves, rejects, revokes, edits or records leave, and never their own; Admins and team heads can read. Every change is kept in the audit log. Leave never changes attendance records; the daily view labels the day."
      />
      <Notice tone="info">
        Each employee accrues 1 day a month, carried forward within the calendar year. Days beyond the available balance are recorded as unpaid; short leave is
        limited to 2 a month of up to 2 hours. {canDecide ? "You can decide requests." : "You can read leave here; a Super Admin decides it."} Leave types are categories:{" "}
        <Link href="/settings/leave-types" className="underline">Settings → Leave types</Link>.
      </Notice>
      <Tabs label="Leave views" tabs={views} value={view} idPrefix="leave-view" onChange={setView}>
        {view === "summary" ? (
          <LeaveSummary />
        ) : view === "balances" ? (
          <LeaveBalances />
        ) : view === "calendar" ? (
          <LeaveCalendar />
        ) : view === "import" && canDecide ? (
          <LeaveImport />
        ) : (
          <Requests canDecide={canDecide} ownEmployeeId={me?.employee?.id ?? null} />
        )}
      </Tabs>
    </div>
  );
}
