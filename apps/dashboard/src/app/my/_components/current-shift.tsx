"use client";

import { useEffect, useState } from "react";
import { attendanceTotals, formatDuration, type AttendanceCurrent } from "@workfolio/shared";
import { StatCard } from "@/components/kit";
import { timeIn } from "@/components/my-ui";

const STATE_LABEL: Record<AttendanceCurrent["state"], string> = { CLOCKED_IN: "Clocked in", ON_BREAK: "On a break", CLOCKED_OUT: "Clocked out" };

/**
 * "Attendance now" + "Current shift (net of breaks)". Totals are measured to the server's clock:
 * `serverTime` of the latest /attendance/current poll plus the time since it arrived (`receivedAt` =
 * Date.now() at load). Recomputed every second from the snapshot, so a running break's duration grows
 * and each poll (new break, break ended, clock-out) replaces the snapshot without drift.
 */
export function CurrentShiftCards({ current, receivedAt, tz, now }: { current: AttendanceCurrent; receivedAt: number; tz: string; now?: number }) {
  const open = current.session?.status === "OPEN" ? current.session : null;
  const [tick, setTick] = useState(() => Date.now());
  const ticking = !!open;
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  const at = Date.parse(current.serverTime) + Math.max(0, (now ?? tick) - receivedAt);
  const t = open ? attendanceTotals({ start: open.clockInAt, end: null }, open.breaks.map((b) => ({ start: b.startedAt, end: b.endedAt })), at) : null;
  return (
    <>
      <StatCard label="Attendance now" value={STATE_LABEL[current.state]} hint={open ? `Since ${timeIn(open.clockInAt, tz)}` : undefined} />
      <StatCard
        label="Current shift (net of breaks)"
        value={t ? <span data-testid="current-shift">{formatDuration(t.netMs)}</span> : null}
        reason="No open shift"
        hint={t ? <span data-testid="current-breaks">Breaks {formatDuration(t.breakMs)}</span> : undefined}
      />
    </>
  );
}
