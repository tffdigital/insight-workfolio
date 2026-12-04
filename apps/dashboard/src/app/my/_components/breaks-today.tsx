"use client";

import { useEffect, useState } from "react";
import { formatDuration, localDate, type AttendanceCurrent, type TimesheetDay } from "@workfolio/shared";
import { StatCard } from "@/components/kit";
import { dayLabel } from "@/components/my-ui";
import { breaksTodayMs } from "../_lib/breaks-today";

/**
 * "Breaks today": completed shifts' breaks (timesheet) + the open shift's full breaks (/attendance/current,
 * even if it started on an earlier date),
 * measured to the server clock like CurrentShiftCards. Ticks every second while a break runs; each poll
 * of either endpoint replaces its snapshot. `current` is null until /attendance/current has loaded.
 */
export function BreaksTodayCard({ day, current, receivedAt, today, tz, now }: {
  day: TimesheetDay | undefined;
  current: AttendanceCurrent | null;
  receivedAt: number;
  today: string;
  tz: string;
  now?: number;
}) {
  const onBreak = !!current?.session?.breaks.some((b) => !b.endedAt) && !current.session.clockOutAt;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!onBreak) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [onBreak]);
  const at = current ? Date.parse(current.serverTime) + Math.max(0, (now ?? tick) - receivedAt) : 0;
  const { totalMs } = breaksTodayMs(day, current?.session, today, tz, at);
  const open = current?.session && !current.session.clockOutAt ? current.session : null;
  // Option A: an open shift from an earlier date counts in full; say so, since some breaks predate today.
  const since = open && localDate(open.clockInAt, tz) < today ? localDate(open.clockInAt, tz) : null;
  const hint = [onBreak ? "On a break now" : null, since ? `Includes the shift open since ${dayLabel(since)}` : null].filter(Boolean).join(" · ") || "All of today's shifts";
  return (
    <StatCard
      label="Breaks today"
      value={<span data-testid="breaks-today" data-live={onBreak}>{formatDuration(totalMs)}</span>}
      hint={hint}
    />
  );
}
