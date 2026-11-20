"use client";

import { useState } from "react";
import { MAX_RANGE_DAYS, type EmployeeAnalyticsResponse } from "@workfolio/shared";
import { BarChart, formatMinutes, formatPercent } from "@/components/charts";
import { DataTable, EmptyState, StatCard, StatGrid } from "@/components/kit";
import { UpdatedAt, dayLabel, useApi, useMe } from "@/components/my-ui";
import { RangePicker, presetRange, type Range } from "@/components/range-picker";
import { Card } from "@/components/ui";
import { Loaded } from "./states";

const NO_ACTIVITY = "No activity recorded";

/** First clock-in and last clock-out ("Working" while a shift is open) per local date, from the clock log. */
export function dayBounds(a: EmployeeAnalyticsResponse): Map<string, { firstIn: string; lastOut: string | null }> {
  const out = new Map<string, { firstIn: string; lastOut: string | null }>();
  // The clock log is newest first; walk oldest first so the first entry of a date is its first clock-in.
  for (const e of [...a.clockLog].reverse()) {
    const prev = out.get(e.date);
    out.set(e.date, { firstIn: prev?.firstIn ?? e.startLocal, lastOut: e.open ? "Working" : e.endLocal });
  }
  return out;
}

/** The figures for one period (PP-04 / PP-05). Pure: server-rendered in tests. */
export function MyWorkFigures({ a }: { a: EmployeeAnalyticsResponse }) {
  const { kpis } = a;
  const single = a.from === a.to;
  const bounds = dayBounds(a);
  const today = single ? bounds.get(a.from) : undefined;
  const openSoFar = a.clockLog.filter((e) => e.open).reduce((n, e) => n + e.workedMinutes, 0);
  const hasShift = a.days.some((d) => d.workedMinutes > 0) || a.clockLog.length > 0;
  return (
    <div className="flex flex-col gap-4">
      <StatGrid>
        <StatCard label="Total worked" value={formatMinutes(kpis.workedMinutes)} hint={openSoFar ? `Completed shifts; plus ${formatMinutes(openSoFar)} so far in the open shift` : "Completed shifts, breaks excluded"} />
        <StatCard label="Active time" value={kpis.activeMinutes === null ? null : formatMinutes(kpis.activeMinutes)} reason={NO_ACTIVITY} hint="Keyboard or mouse use recorded by the desktop app" />
        <StatCard label="Productive apps" value={kpis.productiveShare === null ? null : formatPercent(kpis.productiveShare)} reason="Your organization has not labelled any applications yet" hint="Time in apps your organization marked productive, over clocked-in time" />
        <StatCard label="Idle time" value={kpis.idleShare === null ? null : formatPercent(kpis.idleShare)} reason={NO_ACTIVITY} hint="No keyboard or mouse input, as a share of recorded activity" />
        {single && (
          <>
            <StatCard label="Clock-in" value={today?.firstIn ?? null} reason="No clock-in on this day" hint="First clock-in of the day" />
            <StatCard label="Clock-out" value={today?.lastOut ?? null} reason="No clock-out on this day" hint={today?.lastOut === "Working" ? "A shift is still open" : "Last clock-out of the day"} />
          </>
        )}
      </StatGrid>

      {!single && (
        <BarChart
          label="Hours per day"
          series={[{ label: "Worked", color: "var(--success)" }, { label: "Active", color: "var(--brand)" }, { label: "Idle", color: "var(--warning)" }]}
          data={a.days.map((d) => ({ label: d.date.slice(5), values: [d.workedMinutes, d.activeMinutes ?? 0, d.idleMinutes ?? 0] }))}
          format={formatMinutes}
          empty="No work recorded in this period."
        />
      )}

      {hasShift ? (
        <DataTable label="My work per day" head={["Date", "Clock-in", "Clock-out", "Worked", "Break", "Active", "Idle"]}>
          {a.days.filter((d) => d.workedMinutes > 0 || bounds.has(d.date) || (d.activeMinutes ?? 0) > 0).map((d) => {
            const b = bounds.get(d.date);
            return (
              <tr key={d.date}>
                <td className="whitespace-nowrap">{dayLabel(d.date)}</td>
                <td className="tabular-nums">{b?.firstIn ?? "—"}</td>
                <td className="tabular-nums">{b?.lastOut ?? "—"}</td>
                <td className="tabular-nums">{formatMinutes(d.workedMinutes)}</td>
                <td className="tabular-nums">{formatMinutes(d.breakMinutes)}</td>
                <td className="tabular-nums">{d.activeMinutes === null ? "—" : formatMinutes(d.activeMinutes)}</td>
                <td className="tabular-nums">{d.idleMinutes === null ? "—" : formatMinutes(d.idleMinutes)}</td>
              </tr>
            );
          })}
        </DataTable>
      ) : (
        <EmptyState title="No work recorded in this period." hint="Clock in with the desktop app to start recording." />
      )}
    </div>
  );
}

/** "My work" on the employee dashboard: own figures for a chosen period (default: today). */
export function MyWork() {
  const me = useMe();
  const [range, setRange] = useState<Range>(() => presetRange("Today", me.timezone));
  const data = useApi<EmployeeAnalyticsResponse>(`/employees/me/analytics?from=${range.from}&to=${range.to}`);
  return (
    <Card title="My work" actions={data.load.state === "ready" ? <UpdatedAt at={data.load.at} /> : undefined}>
      <div className="flex flex-col gap-4">
        <RangePicker value={range} onChange={setRange} maxDays={MAX_RANGE_DAYS} timeZone={me.timezone} />
        <Loaded load={data.load} reload={data.reload} label="your work figures" rows={3}>
          {(a) => <MyWorkFigures a={a} />}
        </Loaded>
      </div>
    </Card>
  );
}
