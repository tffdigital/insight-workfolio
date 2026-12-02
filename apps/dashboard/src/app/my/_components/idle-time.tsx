"use client";

import { useEffect, useState } from "react";
import { formatDuration, liveIdleMs, type ActivityStatusResponse } from "@workfolio/shared";
import { StatCard } from "@/components/kit";

const PauseIcon = () => (
  <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 text-muted" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <path d="M10 15V9M14 15V9" />
  </svg>
);

/**
 * Idle time of the employee's local day: the server's total of stored IDLE intervals (breaks and active
 * time excluded) plus, only while the server reports IDLE now, the stretch since the last synced interval.
 * Recomputed from the snapshot every second while idle; each poll replaces the snapshot.
 */
export function IdleTimeCard({ status, receivedAt, now }: { status: ActivityStatusResponse; receivedAt: number; now?: number }) {
  const idling = status.liveStatus === "IDLE";
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!idling) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [idling]);
  // An API older than this card sends no idleTime (deploy-order window): show "not available", never a guess.
  if (!status.idleTime) return <StatCard label="Idle Time" icon={<PauseIcon />} value={null} reason="Not available yet" />;
  const ms = liveIdleMs(status.idleTime, status.liveStatus, status.liveSince, (now ?? tick) - receivedAt);
  return (
    <StatCard
      label="Idle Time"
      icon={<PauseIcon />}
      value={<span data-testid="idle-time" data-idling={idling}>{formatDuration(ms)}</span>}
      hint={idling ? "Idle now" : "Today, from the desktop app"}
    />
  );
}
