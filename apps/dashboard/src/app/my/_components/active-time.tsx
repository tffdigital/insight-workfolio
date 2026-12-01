"use client";

import { useEffect, useState } from "react";
import { formatDuration, formatDurationShort, liveActiveMs, type ActivityStatusResponse } from "@workfolio/shared";
import { StatCard } from "@/components/kit";

const PAUSED: Record<ActivityStatusResponse["liveStatus"], string> = {
  ACTIVE: "Counting",
  IDLE: "Paused: idle",
  ON_BREAK: "Paused: on a break",
  UNKNOWN: "Paused: no recent report from the desktop app",
  NOT_CLOCKED_IN: "Stopped at clock-out",
};

/** Seconds always shown, so the live count visibly moves: "38s", "4m 07s", "1h 29m 47s". */
const clock = (ms: number) => (ms < 3_600_000 ? formatDurationShort(ms) : `${formatDuration(ms)} ${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}s`);

const ActivityIcon = () => (
  <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 text-muted" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
  </svg>
);

/**
 * Active time of the current shift: the server's total (idle and breaks excluded) plus, only while the
 * server reports ACTIVE now, the seconds since its last synced interval. Recomputed from the snapshot
 * every second (no increments to drift); each poll replaces the snapshot. `receivedAt` = Date.now() at load.
 */
export function ActiveTimeCard({ status, receivedAt, now }: { status: ActivityStatusResponse; receivedAt: number; now?: number }) {
  const snap = status.activeTime;
  const counting = !!snap?.open && status.liveStatus === "ACTIVE";
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!counting) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [counting]);
  if (!snap) return <StatCard label="Active Time" icon={<ActivityIcon />} value={null} reason="No shift yet" />;
  const ms = liveActiveMs(snap, status.liveStatus, status.liveSince, (now ?? tick) - receivedAt);
  const state = snap.open ? PAUSED[status.liveStatus] : PAUSED.NOT_CLOCKED_IN;
  return (
    <StatCard
      label="Active Time"
      icon={<ActivityIcon />}
      value={<span data-testid="active-time" data-counting={counting}>{clock(ms)}</span>}
      hint={
        <span className="inline-flex items-center gap-1.5">
          {counting && <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-success" />}
          {state}
        </span>
      }
    />
  );
}
