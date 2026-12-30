"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { LEAVE_POLICY, type LeaveEntitlementsResponse } from "@workfolio/shared";
import { DataTable, EmptyState, ErrorState, FilterBar, Pagination, SkeletonRows } from "@/components/kit";
import { inputClass, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { currentMonth, MonthNav } from "./leave-ui";

const PAGE_SIZE = 20;

/** Admin: every employee's entitlement position for a month (GET /leave/balances, B1–B8). */
export function LeaveBalances() {
  const [month, setMonth] = useState(() => currentMonth());
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LeaveEntitlementsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({ month, page: String(page), pageSize: String(PAGE_SIZE) });
    if (search) params.set("q", search);
    api<LeaveEntitlementsResponse>(`/leave/balances?${params}`).then(
      (r) => live && (setData(r), setError(null)),
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [month, search, page, retry]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Leave balance filters" onSubmit={() => (setData(null), setPage(1), setSearch(q.trim()))}>
        <MonthNav month={month} onMonth={(m) => (setData(null), setPage(1), setMonth(m))} label="Position at the end of" />
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email or employee code" aria-label="Search employees" maxLength={100} className={`${inputClass} flex-1 sm:w-auto`} />
        <button type="submit" className={secondaryButtonClass}>Search</button>
      </FilterBar>
      {data && <p className="text-xs text-muted">{data.rule}</p>}
      {error && <ErrorState title="Could not load leave balances" message={error} onRetry={() => setRetry((n) => n + 1)} />}
      {!data && !error && <SkeletonRows label="leave balances" />}
      {data?.items.length === 0 && <EmptyState title={search ? "No employees match your search." : "No employees yet."} />}
      {data && data.items.length > 0 && (
        <DataTable
          label="Leave balances"
          caption={`Year ${data.month.slice(0, 4)} up to ${data.month}`}
          head={["Employee", "Available", "Accrued", "Adjustments", "Paid used", "Unpaid", "Pending", `${data.month} paid / unpaid`, "Short leave"]}
          minWidth={900}
        >
          {data.items.map(({ employee, entitlement: e }) => (
            <tr key={employee.id} className="align-top tabular-nums">
              <td>
                <Link href={`/timesheets/${employee.id}`} className="font-medium text-brand hover:underline">{employee.fullName}</Link>
                <div className="font-mono text-xs text-muted">{employee.employeeCode}</div>
              </td>
              <td className="font-medium">{e.availableDays}</td>
              <td>{e.accruedDays}</td>
              <td>{e.adjustmentDays > 0 ? `+${e.adjustmentDays}` : e.adjustmentDays}</td>
              <td>{e.paidUsedDays}</td>
              <td className={e.unpaidDays ? "text-amber-700 dark:text-amber-300" : undefined}>{e.unpaidDays}</td>
              <td>{e.pendingDays}</td>
              <td>{e.monthPaidDays} / {e.monthUnpaidDays}</td>
              <td>{e.shortUsed} of {LEAVE_POLICY.shortLeavesPerMonth} ({e.shortRemaining} left)</td>
            </tr>
          ))}
        </DataTable>
      )}
      {data && pages > 1 && <Pagination label="Leave balance pages" page={page} pageCount={pages} onPage={(p) => (setData(null), setPage(p))} />}
    </div>
  );
}
