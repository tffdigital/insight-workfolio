"use client";

import { useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { PageHeader, Tabs } from "@/components/kit";
import { LeaveCalendarView } from "@/app/(admin)/leave/calendar-view";
import { LeaveRequests } from "@/app/(admin)/leave/requests";

const VIEWS = [
  { id: "requests", label: "Requests" },
  { id: "calendar", label: "Calendar" },
] as const;

/**
 * Leave of the head's team members: every status, paginated (L-1), and the team calendar. Approve/reject is
 * checked again by the API (team members only, never the head's own request).
 */
export default function TeamLeavePage() {
  const { auth } = useAuth();
  const [view, setView] = useState<(typeof VIEWS)[number]["id"]>("requests");
  const userId = auth.status === "authenticated" ? auth.me.user.id : "";
  return (
    <>
      <PageHeader
        title="Team leave"
        about="Leave requests of your team members. Approving or rejecting records your decision only; approval is refused when it would exceed the member's balance. You cannot decide your own requests."
      />
      <Tabs label="Team leave views" tabs={VIEWS} value={view} idPrefix="team-leave-view" onChange={setView}>
        {view === "requests" ? (
          userId && <LeaveRequests viewer={{ userId, canReview: true, canAdminister: false }} teams={null} linkEmployee={false} />
        ) : (
          <LeaveCalendarView teams={null} />
        )}
      </Tabs>
    </>
  );
}
