import assert from "node:assert/strict";
import { test } from "node:test";
import { activeTimeMs, kindTimeMs, liveIdleMs, LIVE_STATUS_STALE_MS, type IdleTimeSnapshot } from "../dist/index.js";

// Times in minutes from the employee's local midnight (D0 = 00:00 IST on 2 Dec 2026).
const M = 60_000;
const D0 = Date.parse("2026-12-01T18:30:00.000Z");
const at = (min: number) => D0 + min * M;
const isoAt = (min: number) => new Date(at(min)).toISOString();
const A = (s: number, e: number) => ({ kind: "ACTIVE" as const, start: at(s), end: at(e) });
const I = (s: number, e: number) => ({ kind: "IDLE" as const, start: at(s), end: at(e) });
const seg = (s: number, e: number) => ({ start: at(s), end: at(e) });
const idle = (iv: { kind: "ACTIVE" | "IDLE"; start: number; end: number }[], segs = [seg(0, 1440)]) => kindTimeMs("IDLE", iv, segs);

test("idle: no intervals → 0", () => {
  assert.equal(idle([]), 0);
  assert.equal(idle([I(10, 20)], []), 0, "no clocked-in time → 0");
});

test("idle: one interval counts in full", () => {
  assert.equal(idle([I(600, 615)]), 15 * M);
});

test("idle: several intervals add up", () => {
  assert.equal(idle([I(600, 605), I(700, 720), I(800, 801)]), 26 * M);
});

test("idle: overlapping and duplicate intervals are merged, never counted twice", () => {
  assert.equal(idle([I(600, 630), I(600, 630), I(620, 640), I(639, 645)]), 45 * M);
  assert.equal(idle([I(600, 610), I(610, 620)]), 20 * M, "touching intervals");
});

test("idle: ACTIVE is excluded; zero-length and inverted intervals ignored", () => {
  assert.equal(idle([A(600, 660), I(660, 670), A(670, 700)]), 10 * M);
  assert.equal(idle([I(600, 600), I(610, 605)]), 0);
});

test("idle: clipped to the day window (segments already clipped to midnight)", () => {
  // Overnight idle 23:30 yesterday → 00:20 today; the caller clips segments to [dayStart, dayEnd).
  assert.equal(idle([I(-30, 20)], [seg(0, 1440)]), 20 * M, "yesterday's portion excluded");
  // Idle 23:50 → 00:10 tomorrow: only today's 10 min.
  assert.equal(idle([I(1430, 1450)], [seg(0, 1440)]), 10 * M, "tomorrow's portion excluded");
});

test("idle: clipped to clocked-in segments — a break gap is excluded", () => {
  // Clocked in 540–720, break 600–630 → segments 540–600, 630–720. Lock idle 590–640 (synced late).
  assert.equal(idle([I(590, 640)], [seg(540, 600), seg(630, 720)]), 20 * M);
  assert.equal(idle([I(500, 530)], [seg(540, 600)]), 0, "before clock-in");
});

test("regression: activeTimeMs is kindTimeMs('ACTIVE') and its results are unchanged", () => {
  const tl = [A(0, 10), I(10, 20), A(20, 35), A(20, 35), A(30, 40), I(35, 60)];
  assert.equal(activeTimeMs(tl, [seg(0, 120)]), 30 * M);
  assert.equal(activeTimeMs(tl, [seg(0, 120)]), kindTimeMs("ACTIVE", tl, [seg(0, 120)]));
  assert.equal(activeTimeMs([A(0, 32), A(45, 60)], [seg(0, 30), seg(45, 90)]), 45 * M);
  assert.equal(kindTimeMs("IDLE", tl, [seg(0, 120)]), 35 * M);
});

const snap = (o: Partial<IdleTimeSnapshot> = {}): IdleTimeSnapshot => ({
  date: "2026-12-02",
  dayStart: isoAt(0),
  dayEnd: isoAt(1440),
  idleMs: 10 * M,
  observedUntil: isoAt(600),
  serverTime: isoAt(600.5),
  ...o,
});

test("live idle: IDLE extrapolates on the server clock from the last synced interval", () => {
  const since = isoAt(605); // idle since 605 (after observedUntil 600)
  assert.equal(liveIdleMs(snap({ serverTime: isoAt(607) }), "IDLE", since, 0), 12 * M, "10 stored + 2 since liveSince");
  assert.equal(liveIdleMs(snap({ serverTime: isoAt(607) }), "IDLE", since, 30_000), 12.5 * M, "1 s of wall time = 1 s");
  assert.equal(liveIdleMs(snap(), "IDLE", null, 60_000), 10 * M, "no liveSince → stored total");
  assert.equal(liveIdleMs(snap(), "IDLE", isoAt(590), -5_000), 10.5 * M, "negative elapsed clamps to 0");
});

test("live idle: non-IDLE statuses return the stored total", () => {
  for (const s of ["ACTIVE", "ON_BREAK", "UNKNOWN", "NOT_CLOCKED_IN"] as const) assert.equal(liveIdleMs(snap(), s, isoAt(590), 120_000), 10 * M, s);
});

test("live idle: base respects observedUntil, so a poll never double counts", () => {
  // liveSince 590 < observedUntil 600 → base is 600 (590–600 is already in idleMs).
  const before = liveIdleMs(snap(), "IDLE", isoAt(590), 30_000); // server-time 601
  assert.equal(before, 11 * M);
  // Next poll: the server stored 600–601 as IDLE.
  const after = liveIdleMs(snap({ idleMs: 11 * M, observedUntil: isoAt(601), serverTime: isoAt(601) }), "IDLE", isoAt(590), 0);
  assert.equal(after, before);
});

test("live idle: capped at dayEnd", () => {
  const s = snap({ observedUntil: isoAt(1437), serverTime: isoAt(1439) });
  assert.equal(liveIdleMs(s, "IDLE", isoAt(1438), 5 * M), 10 * M + 2 * M);
});

test("live idle: the server-side stretch (serverTime − base) is not capped — backdated IDLE counts in full", () => {
  // Desktop backdates IDLE by the 5-min threshold and uploads in ≤15-min chunks: 10 min unsynced idle is real.
  assert.equal(liveIdleMs(snap({ serverTime: isoAt(610) }), "IDLE", isoAt(600), 0), 20 * M, "10 stored + 10 since base");
});

test("live idle: only local elapsed time is capped at LIVE_STATUS_STALE_MS (lost connection never invents idle time)", () => {
  assert.equal(liveIdleMs(snap(), "IDLE", isoAt(600), 3_600_000), 10 * M + 0.5 * M + LIVE_STATUS_STALE_MS);
  assert.equal(liveIdleMs(snap({ serverTime: isoAt(610) }), "IDLE", isoAt(600), 10 * M), 20 * M + LIVE_STATUS_STALE_MS, "elapsed 10 min → only +3 min local");
});

test("live idle: liveSince before dayStart is clipped to midnight", () => {
  const s = snap({ idleMs: 0, observedUntil: null, serverTime: isoAt(1) });
  assert.equal(liveIdleMs(s, "IDLE", isoAt(-60), 0), 1 * M);
});
