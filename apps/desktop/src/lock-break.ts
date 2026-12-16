// Q8: screen lock by hand → attendance break, on macOS (Ctrl+Cmd+Q, menu, hot corner) and Windows (Win+L).
// Inactivity stays IDLE (collector.rs). The native collector decides what a hand lock is (while
// monitoring, recent input, not sleep/wake/display sleep; collector.rs) and emits `screen-lock`. This
// decides the attendance event, using the one attendance state machine (BREAK_START / BREAK_END
// through the durable offline queue). Pure (no DOM, no Tauri) so node tests cover it.
import type { AttendanceCurrent, AttendanceEventType, AttendanceState } from "@workfolio/shared";
import type { Projection } from "./sync.ts";

/** Persisted (kv `lock_break:<userId>`) while a break that a screen lock opened is running. */
export interface LockBreakMarker {
  lockedAtMs: number;
  /** The unlock was seen but the break could not be ended yet (see lockBreakStep): it ends at this time, not later. */
  unlockedAtMs?: number;
}

/** What attendance says about the running break and shift. */
export interface LockContext {
  /** Cause of the open break: null = known to be started by hand; undefined = unknown (an older server does not say). */
  cause?: "SCREEN_LOCK" | null;
  /** The server clocks this shift out by itself at this time (device clock); null = never. */
  autoClockOutMs?: number | null;
}

/**
 * The context of the shift shown now (`p`: the server's last answer plus queued actions). The server's clock-out time
 * belongs to the shift in its answer: a shift clocked in offline after it has its own, not known here yet.
 */
export function lockContext(current: AttendanceCurrent | null, p: Projection | null, clockOffsetMs: number): LockContext {
  const at = current?.autoClockOutAt && p?.session?.id === current.session?.id ? Date.parse(current.autoClockOutAt) - clockOffsetMs : null;
  return { cause: p?.session?.breaks.find((b) => !b.endedAt)?.cause, autoClockOutMs: at };
}

export type LockInput =
  /** A confirmed hand lock at `atMs` (the break starts there). */
  | { kind: "locked"; atMs: number }
  /** Any unlock at `atMs`. */
  | { kind: "unlocked"; atMs: number }
  /** Startup and periodic check: the screen's lock state now (a missed unlock, or the app restarted). */
  | { kind: "check"; locked: boolean; nowMs: number };

export interface LockStep {
  event: { type: AttendanceEventType; atMs: number } | null;
  marker: LockBreakMarker | null;
}

/**
 * Only a break the lock opened is ever ended here: a break the employee started stays theirs, also when this
 * computer still holds the marker of an older lock (sign-in switched to another device meanwhile). Repeated
 * lock or unlock notifications change nothing (the state machine allows one break at a time). A missed
 * unlock ends the break when the check sees the screen unlocked. Clocked out: nothing.
 *
 * Nothing is recorded at or after the automatic clock-out time: the server has ended (or will end) the break and
 * the shift there and would reject it, e.g. locked in the evening, computer asleep, unlocked the next morning.
 * The marker waits for the refreshed attendance: clocked out drops it, a later clock-out time ends the break.
 */
export function lockBreakStep(state: AttendanceState | null, marker: LockBreakMarker | null, input: LockInput, open: LockContext = {}): LockStep {
  const over = (atMs: number) => open.autoClockOutMs != null && atMs >= open.autoClockOutMs;
  if (input.kind === "locked" && state === "CLOCKED_IN") {
    return over(input.atMs) ? { event: null, marker: null } : { event: { type: "BREAK_START", atMs: input.atMs }, marker: { lockedAtMs: input.atMs } };
  }
  const unlockedAtMs = input.kind === "unlocked" ? input.atMs : input.kind === "check" && !input.locked ? input.nowMs : undefined;
  const seen = marker && marker.unlockedAtMs === undefined && unlockedAtMs !== undefined ? { ...marker, unlockedAtMs } : marker;
  // Attendance not loaded yet (no answer and no cache after a restart): keep the marker, or the lock's break
  // would lose its owner and never end at the unlock. The next check decides.
  if (state === null) return { event: null, marker: seen };
  const mine = state === "ON_BREAK" && open.cause !== null ? seen : null;
  if (mine?.unlockedAtMs === undefined) return { event: null, marker: mine };
  // Never before the break started, even with a late or reordered notification.
  const atMs = Math.max(mine.unlockedAtMs, mine.lockedAtMs + 1);
  return over(atMs) ? { event: null, marker: mine } : { event: { type: "BREAK_END", atMs }, marker: null };
}
