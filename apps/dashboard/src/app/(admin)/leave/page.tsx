"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { can, type Team } from "@workfolio/shared";
import { useAuth } from "@/components/auth-provider";
import { PageHeader, Tabs } from "@/components/kit";
import { Notice } from "@/components/ui";
import { api } from "@/lib/api";
import { LeaveSummary } from "../_components/leave-summary";
import { Adjustments, Allocation, LeaveAudit, Policy } from "./admin-panels";
import { LeaveCalendarView } from "./calendar-view";
import { LeaveImport } from "./import";
import { LeaveBalances, LeaveEntitlements } from "./leave-balances";
import { EnterLeave, LeaveRequests } from "./requests";

const VIEWS = [
  { id: "requests", label: "Requests" },
  { id: "enter", label: "Enter leave", admin: true },
  { id: "calendar", label: "Calendar" },
  { id: "balances", label: "Balances" },
  { id: "summary", label: "Summary" },
  { id: "allocation", label: "Monthly allocation", admin: true },
  { id: "adjustments", label: "Adjustments" },
  { id: "policy", label: "Policy" },
  { id: "import", label: "Historical import", admin: true },
  { id: "audit", label: "Audit log", admin: true },
] as const;
type View = (typeof VIEWS)[number]["id"];

/**
 * Leave management. Admins review, read balances and the calendar; Super Admin-only tabs and actions
 * (leave:administer) are hidden for everyone else, and the API refuses them regardless.
 */
export default function LeavePage() {
  const { auth } = useAuth();
  const user = auth.status === "authenticated" ? auth.me.user : null;
  const canAdminister = !!user && can(user, "leave:administer");
  const viewer = { userId: user?.id ?? "", canReview: !!user && can(user, "leave:review"), canAdminister };
  const [view, setView] = useState<View>("requests");
  const [teams, setTeams] = useState<Team[] | null>(null);

  useEffect(() => {
    let live = true;
    // No teams:manage: the team filter is simply not offered.
    api<Team[]>("/teams").then((t) => live && setTeams(t.filter((x) => x.active)), () => undefined);
    return () => {
      live = false;
    };
  }, []);

  const tabs = VIEWS.filter((v) => !("admin" in v) || canAdminister);
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title="Leave"
        about="Employees request leave from the desktop app or the web panel (My leave). Approving or rejecting records your decision only: attendance and timesheets are not changed, and approved leave shows in the daily attendance view. You cannot decide your own requests. Super Admins can also enter, correct, withdraw and revoke leave, adjust balances, set the monthly policy and import history; every such change needs a reason and is kept in the leave audit."
      />
      <Notice tone="info">
        Approval is refused when it would exceed the employee&apos;s balance: the monthly entitlement for types that use it (when the policy is on), else the yearly
        days or monthly short-leave hours. Leave types are set in <Link href="/settings/leave-types" className="underline">Settings → Leave types</Link>.
      </Notice>
      <Tabs label="Leave views" tabs={tabs} value={view} idPrefix="leave-view" onChange={setView}>
        {view === "requests" && user && <LeaveRequests viewer={viewer} teams={teams} />}
        {view === "enter" && canAdminister && <EnterLeave />}
        {view === "calendar" && <LeaveCalendarView teams={teams} />}
        {view === "balances" && (
          <div className="flex flex-col gap-8">
            <section aria-label="Monthly entitlement" className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">Monthly entitlement</h2>
              <LeaveEntitlements teams={teams} />
            </section>
            <section aria-label="Yearly balances" className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">Yearly balances by leave type</h2>
              <LeaveBalances />
            </section>
          </div>
        )}
        {view === "summary" && <LeaveSummary />}
        {view === "allocation" && canAdminister && <Allocation />}
        {view === "adjustments" && <Adjustments canAdminister={canAdminister} />}
        {view === "policy" && <Policy canAdminister={canAdminister} />}
        {view === "import" && canAdminister && <LeaveImport />}
        {view === "audit" && canAdminister && <LeaveAudit />}
      </Tabs>
    </div>
  );
}
