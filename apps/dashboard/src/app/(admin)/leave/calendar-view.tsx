"use client";

import { useEffect, useState } from "react";
import { LEAVE_PORTION_LABEL, LEAVE_STATUS_LABEL, leaveWhen, type LeaveCalendarEntry, type LeaveCalendarResponse, type Team } from "@workfolio/shared";
import { LeaveCalendar } from "@/app/_components/leave-calendar";
import { FilterBar, StatusBadge } from "@/components/kit";
import { Card, formatInZone, inputClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { EmployeePicker } from "../_components/employee-picker";
import { monthOf, STATUS_TONE, toQuery } from "./leave-lib";

/**
 * Leave calendar for admins (every employee; team and employee filters) and team heads (their teams, scoped by
 * the API; `teams` null hides the team filter). Selecting an entry shows its details.
 */
export function LeaveCalendarView({ teams }: { teams: Team[] | null }) {
  const [month, setMonth] = useState(monthOf);
  const [teamId, setTeamId] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [data, setData] = useState<LeaveCalendarResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<LeaveCalendarEntry | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on filter change
    setLoading(true);
    api<LeaveCalendarResponse>(`/leave/calendar${toQuery({ month, teamId, employeeId })}`).then(
      (r) => live && (setData(r), setError(null), setLoading(false)),
      (e) => live && (setError(errorMessage(e)), setLoading(false)),
    );
    return () => {
      live = false;
    };
  }, [month, teamId, employeeId]);

  const s = selected;
  return (
    <div className="flex flex-col gap-4">
      <FilterBar label="Calendar filters">
        {teams && (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted">Team</span>
            <select value={teamId} onChange={(e) => setTeamId(e.target.value)} className={inputClass}>
              <option value="">All teams</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        )}
        <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} allLabel="All employees" />
      </FilterBar>
      <LeaveCalendar month={month} onMonthChange={(m) => (setSelected(null), setMonth(m))} data={data} loading={loading} error={error} showEmployee onSelect={setSelected} />
      {s && (
        <Card title={`${s.employee.fullName} (${s.employee.employeeCode})`}>
          <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[10rem_1fr]">
            <dt className="text-muted">When</dt>
            <dd>{leaveWhen(s)}</dd>
            <dt className="text-muted">Portion</dt>
            <dd>{LEAVE_PORTION_LABEL[s.portion]}</dd>
            <dt className="text-muted">Type</dt>
            <dd>{s.leaveType.name}{s.source === "IMPORT" ? " (imported history)" : ""}</dd>
            <dt className="text-muted">Status</dt>
            <dd><StatusBadge tone={STATUS_TONE[s.status]}>{LEAVE_STATUS_LABEL[s.status]}</StatusBadge></dd>
            <dt className="text-muted">Decision</dt>
            <dd>{s.decidedBy && s.decidedAt ? `${formatInZone(s.decidedAt, s.employee.timezone)} by ${s.decidedBy.email}` : "—"}</dd>
            <dt className="text-muted">Reason</dt>
            <dd>{s.reason ?? <span className="text-muted">Not shown or none given</span>}</dd>
          </dl>
          <button type="button" className="mt-3 text-sm text-brand hover:underline" onClick={() => setSelected(null)}>Close</button>
        </Card>
      )}
    </div>
  );
}
