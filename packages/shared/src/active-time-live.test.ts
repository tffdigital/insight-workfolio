// B-1 / O-1 regression: the live Active Time counter driven end to end through the real shared functions
// (deriveLiveStatus, activeTimeMs, liveActiveMs, isTodaysSession) with a modelled desktop and dashboard:
//  - desktop: one open interval per app, uploaded only when it closes (switch, idle, 15 min); "current"
//    keepalive every 60 s (KEEPALIVE_MS in apps/desktop/src/live-state.ts); nothing while offline/asleep
//  - server: builds the snapshot the way ActivityService.status does
//  - dashboard: polls every 30 s, recomputes every second from the latest snapshot
import assert from "node:assert/strict";
import { test } from "node:test";
import { activeTimeMs, deriveLiveStatus, isTodaysSession, liveActiveMs, LIVE_STATUS_STALE_MS, type ActiveTimeSnapshot, type DeviceActivityReport } from "../dist/index.js";

const S = 1000;
const M = 60_000;
const T0 = Date.parse("2026-12-01T03:30:00.000Z"); // clock-in
const iso = (ms: number) => new Date(ms).toISOString();

type Iv = { kind: "ACTIVE" | "IDLE"; start: number; end: number };
interface World {
  stored: Iv[]; // what the server has (uploaded intervals)
  breaks: { startedAt: string; endedAt: string | null }[];
  clockOut: number | null;
  report: DeviceActivityReport | null;
}

/** ActivityService.status for one employee at `now`. */
function serve(w: World, now: number) {
  const session = { clockInAt: iso(T0), clockOutAt: w.clockOut === null ? null : iso(w.clockOut), breaks: w.breaks };
  const segments: { start: number; end: number }[] = [];
  let cursor = T0;
  for (const b of w.breaks) {
    segments.push({ start: cursor, end: Date.parse(b.startedAt) });
    cursor = b.endedAt ? Date.parse(b.endedAt) : Infinity;
  }
  segments.push({ start: cursor, end: w.clockOut ?? now });
  const active = w.stored.filter((i) => i.kind === "ACTIVE");
  const snap: ActiveTimeSnapshot = {
    sessionId: "s1",
    open: w.clockOut === null,
    activeMs: activeTimeMs(w.stored, segments),
    observedUntil: active.length ? iso(Math.max(...active.map((i) => i.end))) : null,
    serverTime: iso(now),
    deviceReportedAt: w.report?.reportedAt ?? null,
  };
  return { snap, ...deriveLiveStatus(session, w.report, now) };
}

/** Second-by-second dashboard values over [from, to), polling every 30 s; `step(t)` advances the world first. */
function run(w: World, from: number, to: number, step: (t: number) => void) {
  const shown: { t: number; ms: number; status: string }[] = [];
  let last = serve(w, from);
  let receivedAt = from;
  for (let t = from; t < to; t += S) {
    step(t);
    if ((t - from) % (30 * S) === 0) {
      last = serve(w, t);
      receivedAt = t;
    }
    shown.push({ t, ms: liveActiveMs(last.snap, last.liveStatus, last.liveSince, t - receivedAt), status: last.liveStatus });
  }
  return shown;
}

const keepalive = (w: World, t: number, state: "ACTIVE" | "IDLE", since: number) => {
  if ((t - T0) % M === 0) w.report = { state, since: iso(since), reportedAt: iso(t) };
};
const world = (): World => ({ stored: [], breaks: [], clockOut: null, report: null });
/** Longest run of seconds in which the shown value did not move while the truth did. */
const longestStall = (xs: { ms: number }[]) => {
  let run = 0, worst = 0;
  for (let i = 1; i < xs.length; i++) {
    run = xs[i]!.ms === xs[i - 1]!.ms ? run + 1 : 0;
    worst = Math.max(worst, run);
  }
  return worst;
};

test("B-1 #1/#2: 25 min of continuous work in one app counts every second, past the old +3 min cap and the 15-min upload", () => {
  const w = world();
  const xs = run(w, T0, T0 + 25 * M, (t) => {
    keepalive(w, t, "ACTIVE", T0);
    if (t === T0 + 15 * M) w.stored.push({ kind: "ACTIVE", start: T0, end: T0 + 15 * M }); // max_interval split, uploaded
  });
  const counted = xs.filter((x) => x.status === "ACTIVE");
  assert.ok(counted.length >= 25 * 60 - 60, "ACTIVE once the first keepalive is seen");
  assert.equal(longestStall(counted), 0, "never freezes");
  for (const x of counted) assert.ok(Math.abs(x.ms - (x.t - T0)) <= S, `t+${(x.t - T0) / S}s shown ${x.ms} true ${x.t - T0}`);
  for (let i = 1; i < counted.length; i++) assert.ok(counted[i]!.ms >= counted[i - 1]!.ms, "never goes backwards while counting");
  assert.ok(counted.some((x) => x.t - T0 > 4 * M && x.ms > LIVE_STATUS_STALE_MS + M), "beyond the +3 min allowance");
});

test("B-1 before/after: the old cap (no deviceReportedAt, as PR #4) froze at +3 min; the new bound does not", () => {
  const counts = (strip: boolean) => {
    const w = world();
    const out: number[] = [];
    let last = serve(w, T0), rx = T0;
    for (let t = T0; t < T0 + 12 * M; t += S) {
      keepalive(w, t, "ACTIVE", T0);
      if ((t - T0) % (30 * S) === 0) {
        last = serve(w, t);
        if (strip) last.snap = { ...last.snap, deviceReportedAt: undefined };
        rx = t;
      }
      out.push(liveActiveMs(last.snap, last.liveStatus, last.liveSince, t - rx));
    }
    return out;
  };
  const before = counts(true), after = counts(false);
  assert.equal(Math.max(...before), LIVE_STATUS_STALE_MS, "PR #4: stuck at 3m 00s");
  assert.equal(before.filter((x) => x === LIVE_STATUS_STALE_MS).length > 8 * 60, true, "frozen for > 8 minutes of the 12");
  assert.ok(after.at(-1)! >= 12 * M - 2 * S, "fix: keeps counting");
});

test("B-1 #3: app switches upload closed intervals; the count stays continuous and exact", () => {
  const w = world();
  const switches = [4, 7.5, 9, 13, 21].map((m) => T0 + m * M);
  let open = T0;
  const xs = run(w, T0, T0 + 24 * M, (t) => {
    keepalive(w, t, "ACTIVE", T0);
    if (switches.includes(t)) {
      w.stored.push({ kind: "ACTIVE", start: open, end: t });
      open = t;
    }
  });
  const counted = xs.filter((x) => x.status === "ACTIVE");
  assert.equal(longestStall(counted), 0);
  for (const x of counted) assert.ok(Math.abs(x.ms - (x.t - T0)) <= S);
});

test("B-1 #4: idle (retroactive to the last input) pauses at the stored total; recovery resumes from the first input", () => {
  const w = world();
  // Input stops at 10 min; idle threshold 5 min → the desktop reports IDLE since 10 at 15 and uploads ACTIVE 0–10.
  // Input again at 20: IDLE 10–20 uploaded, ACTIVE since 20.
  let state: "ACTIVE" | "IDLE" = "ACTIVE", since = T0;
  const xs = run(w, T0, T0 + 30 * M, (t) => {
    if (t === T0 + 15 * M) {
      state = "IDLE"; since = T0 + 10 * M;
      w.stored.push({ kind: "ACTIVE", start: T0, end: T0 + 10 * M });
      w.report = { state, since: iso(since), reportedAt: iso(t) };
    }
    if (t === T0 + 20 * M) {
      state = "ACTIVE"; since = t;
      w.stored.push({ kind: "IDLE", start: T0 + 10 * M, end: t });
      w.report = { state, since: iso(since), reportedAt: iso(t) };
    }
    keepalive(w, t, state, since);
  });
  const idle = xs.filter((x) => x.status === "IDLE");
  assert.ok(idle.length > 0);
  for (const x of idle) assert.equal(x.ms, 10 * M, "paused at the stored total; idle never counted");
  const end = xs.at(-1)!;
  assert.ok(Math.abs(end.ms - (10 * M + (end.t - (T0 + 20 * M)))) <= S, "resumes from the input at 20, idle 10–20 excluded");
  // Provisional count before idle is detected (10–15) is corrected down by at most the idle threshold.
  const peak = Math.max(...xs.filter((x) => x.t < T0 + 15 * M).map((x) => x.ms));
  assert.ok(peak - 10 * M <= 5 * M + 30 * S, `correction ${peak - 10 * M} ms bounded by idle threshold + one poll`);
});

test("B-1 #5: a manual break pauses the count; nothing during the break is counted; it resumes after", () => {
  const w = world();
  const state = "ACTIVE";
  let since = T0;
  const xs = run(w, T0, T0 + 40 * M, (t) => {
    if (t === T0 + 10 * M) {
      w.stored.push({ kind: "ACTIVE", start: T0, end: t }); // closed at the break
      w.breaks.push({ startedAt: iso(t), endedAt: null });
      w.report = null; // the desktop stops reporting while on a break
    }
    if (t === T0 + 25 * M) {
      w.breaks[0]!.endedAt = iso(t);
      since = t;
      w.report = { state, since: iso(since), reportedAt: iso(t) };
    }
    if (w.breaks.length === 0 || w.breaks[0]!.endedAt) keepalive(w, t, state, since);
  });
  for (const x of xs.filter((x) => x.status === "ON_BREAK")) assert.equal(x.ms, 10 * M);
  const end = xs.at(-1)!;
  assert.ok(Math.abs(end.ms - (10 * M + (end.t - (T0 + 25 * M)))) <= S);
});

test("B-1 #6/#7: clock-out (manual or automatic) freezes the total at the stored value", () => {
  for (const reason of ["manual", "automatic shift end"]) {
    const w = world();
    const xs = run(w, T0, T0 + 20 * M, (t) => {
      if (t === T0 + 12 * M) {
        w.stored.push({ kind: "ACTIVE", start: T0, end: t });
        w.clockOut = t;
        w.report = null; // cleared at clock-out
      }
      if (w.clockOut === null) keepalive(w, t, "ACTIVE", T0);
    });
    const after = xs.filter((x) => x.t >= T0 + 12.5 * M);
    assert.ok(after.every((x) => x.status === "NOT_CLOCKED_IN" && x.ms === 12 * M), reason);
  }
});

test("B-1 #8/#10: offline or asleep — reports stop — the count stops within the staleness limit, then shows the stored total; reconnect catches up exactly", () => {
  const w = world();
  const off = T0 + 6 * M, back = T0 + 16 * M;
  const xs = run(w, T0, T0 + 22 * M, (t) => {
    if (t < off || t >= back) keepalive(w, t, "ACTIVE", t < off ? T0 : back);
    if (t === back) w.stored.push({ kind: "ACTIVE", start: T0, end: off }, { kind: "ACTIVE", start: back - 0, end: back }); // queued upload
  });
  const lastReport = T0 + 6 * M - M; // last keepalive before going offline was at 5 min
  for (const x of xs.filter((x) => x.t >= off && x.t < back)) {
    assert.ok(x.ms <= lastReport - T0 + LIVE_STATUS_STALE_MS, `t+${(x.t - T0) / M}m: ${x.ms} never past the last report + 3 min`);
  }
  assert.ok(xs.some((x) => x.t > off && x.status === "UNKNOWN" && x.ms === 0), "UNKNOWN: back to the stored total (nothing uploaded yet)");
  const end = xs.at(-1)!;
  assert.ok(Math.abs(end.ms - (6 * M + (end.t - back))) <= S, "after reconnect: synced total + time since resuming; the offline gap is not invented");
});

test("B-1 #9: desktop restart — new ACTIVE stretch after the restart; the gap is not counted", () => {
  const w = world();
  const quit = T0 + 8 * M, start = T0 + 11 * M;
  const xs = run(w, T0, T0 + 20 * M, (t) => {
    if (t === quit) w.stored.push({ kind: "ACTIVE", start: T0, end: quit }); // closed and uploaded on quit/recovery
    if (t < quit) keepalive(w, t, "ACTIVE", T0);
    if (t >= start) keepalive(w, t, "ACTIVE", start);
  });
  const end = xs.at(-1)!;
  assert.ok(Math.abs(end.ms - (8 * M + (end.t - start))) <= S);
});

test("B-1: a report never extends the count past what the device has vouched for plus 3 min, however long the page stays open", () => {
  const snap: ActiveTimeSnapshot = { sessionId: "s", open: true, activeMs: 0, observedUntil: null, serverTime: iso(T0 + 10 * M), deviceReportedAt: iso(T0 + 9.5 * M) };
  assert.equal(liveActiveMs(snap, "ACTIVE", iso(T0), 10 * 3_600_000), 9.5 * M + LIVE_STATUS_STALE_MS);
  assert.equal(liveActiveMs({ ...snap, deviceReportedAt: "not a date" }, "ACTIVE", iso(T0), 10 * 3_600_000), LIVE_STATUS_STALE_MS, "unparseable → old cap");
  assert.equal(liveActiveMs({ ...snap, deviceReportedAt: iso(T0 - M) }, "ACTIVE", iso(T0), 0), LIVE_STATUS_STALE_MS, "report older than the stretch never subtracts");
});

// ---- O-1 --------------------------------------------------------------------------------------

const TZ = "Asia/Kolkata"; // UTC+5:30
const s = (inAt: string, outAt: string | null) => ({ clockInAt: inAt, clockOutAt: outAt });

test("O-1 #12/#13: yesterday's finished shift is not today's; today's first clock-in is", () => {
  const today = "2026-12-02";
  assert.equal(isTodaysSession(s("2026-12-01T03:30:00Z", "2026-12-01T12:30:00Z"), today, TZ), false, "yesterday 09:00–18:00 IST");
  assert.equal(isTodaysSession(s("2026-12-02T03:30:00Z", null), today, TZ), true, "clocked in today, open");
  assert.equal(isTodaysSession(s("2026-12-02T03:30:00Z", "2026-12-02T05:00:00Z"), today, TZ), true, "clocked in and out today");
});

test("O-1 #11: midnight and overnight shifts", () => {
  const today = "2026-12-02";
  assert.equal(isTodaysSession(s("2026-12-01T16:30:00Z", null), today, TZ), true, "22:00 IST yesterday, still open after midnight: the current shift");
  assert.equal(isTodaysSession(s("2026-12-01T16:30:00Z", "2026-12-02T00:30:00Z"), today, TZ), true, "22:00–06:00 IST: ended today");
  assert.equal(isTodaysSession(s("2026-12-01T12:30:00Z", "2026-12-01T18:29:59Z"), today, TZ), false, "ended 23:59:59 IST yesterday");
  assert.equal(isTodaysSession(s("2026-12-01T12:30:00Z", "2026-12-01T18:30:00Z"), today, TZ), true, "ended exactly at local midnight = today");
});

test("OD-1 Option A: an overnight shift stays on its clock-out date's card all day, and is gone the next day", () => {
  // 22:00 Dec 1 – 06:00 Dec 2 IST.
  const overnight = s("2026-12-01T16:30:00Z", "2026-12-02T00:30:00Z");
  assert.equal(isTodaysSession(overnight, "2026-12-02", TZ), true, "clock-out date: shown (until the next clock-in replaces it)");
  assert.equal(isTodaysSession(overnight, "2026-12-03", TZ), false, "next day, no clock-in yet: No shift yet");
  // Negative-offset zone: 22:00 Dec 1 – 06:00 Dec 2 Los Angeles (UTC-8) = 06:00Z–14:00Z Dec 2.
  const la = s("2026-12-02T06:00:00Z", "2026-12-02T14:00:00Z");
  assert.equal(isTodaysSession(la, "2026-12-02", "America/Los_Angeles"), true);
  assert.equal(isTodaysSession(la, "2026-12-03", "America/Los_Angeles"), false);
  // Same-day shift ending at 23:59:59 local stays until midnight, then drops.
  const sameDay = s("2026-12-02T03:30:00Z", "2026-12-02T18:29:59Z");
  assert.equal(isTodaysSession(sameDay, "2026-12-02", TZ), true);
  assert.equal(isTodaysSession(sameDay, "2026-12-03", TZ), false);
});

test("O-1: the employee's time zone decides the day, not UTC", () => {
  // 2026-12-02T02:00Z is 2026-12-01 18:00 in Los Angeles and 2026-12-02 07:30 in Kolkata.
  const shift = s("2026-12-01T20:00:00Z", "2026-12-02T02:00:00Z");
  assert.equal(isTodaysSession(shift, "2026-12-02", TZ), true);
  assert.equal(isTodaysSession(shift, "2026-12-02", "America/Los_Angeles"), false);
  assert.equal(isTodaysSession(shift, "2026-12-01", "America/Los_Angeles"), true);
});
