"use client";

import { useState } from "react";
import type { LeaveRequest, Paginated } from "@workfolio/shared";
import { EmptyState, PageHeader, Pagination, Tabs } from "@/components/kit";
import { useApi } from "@/components/my-ui";
import { LeaveCard } from "../../../(admin)/leave/leave-card";
import { Loaded } from "../../_components/states";

const FILTERS = [
  { id: "PENDING", label: "Pending" },
  { id: "APPROVED", label: "Approved" },
  { id: "REJECTED", label: "Rejected" },
  { id: "CANCELLED", label: "Cancelled" },
  { id: "REVOKED", label: "Revoked" },
  { id: "ALL", label: "All" },
] as const;
type Filter = (typeof FILTERS)[number]["id"];
const PAGE_SIZE = 20;

/** Leave of the head's team members, read only (B10: only a Super Admin decides). The API scopes the list to the head's teams. */
export default function TeamLeavePage() {
  const [filter, setFilter] = useState<Filter>("PENDING");
  const [page, setPage] = useState(1);
  const { load, reload } = useApi<Paginated<LeaveRequest>>(`/leave?page=${page}&pageSize=${PAGE_SIZE}${filter === "ALL" ? "" : `&status=${filter}`}`);
  return (
    <>
      <PageHeader
        title="Team leave"
        about="Leave requests of your team members, for planning. Only a Super Admin approves, rejects, revokes or edits leave; team heads can read it. Reasons are visible to you, so treat them as confidential."
      />
      <Tabs label="Status" tabs={FILTERS} value={filter} idPrefix="team-leave" onChange={(f) => (setPage(1), setFilter(f))}>
        <div className="flex flex-col gap-4">
          <Loaded load={load} reload={reload} label="team leave requests">
            {(data) => {
              const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
              return data.items.length === 0 ? (
                <EmptyState title={filter === "PENDING" ? "No team leave waiting for a decision." : "No leave requests."} />
              ) : (
                <>
                  {data.items.map((r) => <LeaveCard key={r.id} request={r} canDecide={false} ownEmployeeId={null} admin={false} onChanged={() => void reload()} />)}
                  {pages > 1 && <Pagination label="Team leave pages" page={page} pageCount={pages} onPage={setPage} />}
                </>
              );
            }}
          </Loaded>
        </div>
      </Tabs>
    </>
  );
}
