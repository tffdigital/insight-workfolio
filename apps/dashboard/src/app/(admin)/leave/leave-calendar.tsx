"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { LeaveCalendarResponse } from "@workfolio/shared";
import { EmptyState, ErrorState, FilterBar, Pagination, SkeletonRows } from "@/components/kit";
import { inputClass, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { CalendarLegend, currentMonth, LeaveCalendarGrid, MonthNav, monthTitle } from "./leave-ui";

const PAGE_SIZE = 50;

/** R7: employees × days for a month (GET /leave/calendar; team heads get their teams only, from the API). */
export function LeaveCalendar() {
  const [month, setMonth] = useState(() => currentMonth());
  const [status, setStatus] = useState<"ACTIVE" | "APPROVED">("ACTIVE");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LeaveCalendarResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({ month, status, page: String(page), pageSize: String(PAGE_SIZE) });
    if (search) params.set("q", search);
    api<LeaveCalendarResponse>(`/leave/calendar?${params}`).then(
      (r) => live && (setData(r), setError(null)),
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [month, status, search, page, retry]);

  const reset = () => (setData(null), setPage(1));
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Leave calendar filters" onSubmit={() => (reset(), setSearch(q.trim()))}>
        <MonthNav month={month} onMonth={(m) => (reset(), setMonth(m))} />
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Show</span>
          <select value={status} onChange={(e) => (reset(), setStatus(e.target.value as "ACTIVE" | "APPROVED"))} className={`${inputClass} w-auto`}>
            <option value="ACTIVE">Approved and pending</option>
            <option value="APPROVED">Approved only</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Employee name, e-mail or code</span>
          <input type="search" value={q} maxLength={100} onChange={(e) => setQ(e.target.value)} className={`${inputClass} w-56 max-w-full`} />
        </label>
        <button type="submit" className={secondaryButtonClass}>Search</button>
      </FilterBar>
      <CalendarLegend />
      {error && <ErrorState title="Could not load the leave calendar" message={error} onRetry={() => setRetry((n) => n + 1)} />}
      {!data && !error && <SkeletonRows label="leave calendar" />}
      {data && data.items.length === 0 && <EmptyState title={search ? "No employees match this search." : "No employees to show."} />}
      {data && data.items.length > 0 && (
        <>
          <h3 className="text-sm font-medium">{monthTitle(data.month)}</h3>
          <LeaveCalendarGrid
            days={data.days}
            rows={data.items}
            employeeCell={(row) => (
              <>
                <Link href={`/timesheets/${row.employee.id}`} className="font-medium text-brand hover:underline">{row.employee.fullName}</Link>{" "}
                <span className="font-mono text-[11px] text-muted">{row.employee.employeeCode}</span>
              </>
            )}
          />
          <p className="text-xs text-muted">Each row uses the employee&apos;s own dates. The line under a name is the month&apos;s position: available days, paid and unpaid days taken, short leaves used.</p>
        </>
      )}
      {data && pages > 1 && <Pagination label="Leave calendar pages" page={page} pageCount={pages} onPage={(p) => (setData(null), setPage(p))} />}
    </div>
  );
}
