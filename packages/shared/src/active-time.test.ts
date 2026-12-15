import assert from "node:assert/strict";
import { test } from "node:test";
import { activeTimeMs, liveActiveMs, LIVE_STATUS_STALE_MS, type ActiveTimeSnapshot } from "../dist/index.js";

// Times in minutes from clock-in (T0) for readability.
const M = 60_000;
const T0 = Date.parse("2026-12-01T03:30:00.000Z");
const at = (min: number) => T0 + min * M;
const A = (s: number, e: number) => ({ kind: "ACTIVE" as const, start: at(s), end: at(e) });
const I = (s: number, e: number) => ({ kind: "IDLE" as const, start: at(s), end: at(e) });
const seg = (s: number, e: number) => ({ start: at(s), end: at(e) });

test("1. one active working interval counts in full", () => {
  assert.equal(activeTimeMs([A(0, 45)], [seg(0, 60)]), 45 * M);
});

test("2. working then idle: idle is excluded", () => {
  assert.equal(activeTimeMs([A(0, 30), I(30, 50)], [seg(0, 60)]), 30 * M);
});

test("3. working then a manual break: break time is not a segment, so not counted even if an interval reaches into it", () => {
  // Break 30–45: segments are clocked-in time minus the break.
  assert.equal(activeTimeMs([A(0, 32), A(45, 60)], [seg(0, 30), seg(45, 90)]), 45 * M);
});

test("4. several working / idle stretches add up", () => {
  const timeline = [A(0, 10), I(10, 20), A(20, 35), I(35, 40), A(40, 41), I(41, 60), A(60, 75)];
  assert.equal(activeTimeMs(timeline, [seg(0, 120)]), (10 + 15 + 1 + 15) * M);
});

test("5. ACTIVE → IDLE → ACTIVE: the idle stretch is not active", () => {
  assert.equal(activeTimeMs([A(0, 20), I(20, 50), A(50, 60)], [seg(0, 60)]), 30 * M);
});

test("6. repeated lock/unlock cycles", () => {
  const cycles = Array.from({ length: 5 }, (_, k) => [A(k * 12, k * 12 + 7), I(k * 12 + 7, k * 12 + 12)]).flat();
  assert.equal(activeTimeMs(cycles, [seg(0, 60)]), 5 * 7 * M);
});

test("7. clock-out stops the total; time before clock-in is not counted either", () => {
  assert.equal(activeTimeMs([A(-10, 20), A(50, 80)], [seg(0, 60)]), 30 * M);
});

test("9. a shift across local midnight is one shift: no split, no loss", () => {
  // 23:00–01:00 IST = 17:30–19:30 UTC; the shift total ignores calendar days.
  const s = Date.parse("2026-12-01T17:30:00.000Z");
  const iv = { kind: "ACTIVE" as const, start: s, end: s + 120 * M };
  assert.equal(activeTimeMs([iv], [{ start: s, end: s + 120 * M }]), 120 * M);
});

test("10. duplicate and overlapping ACTIVE intervals never count twice", () => {
  assert.equal(activeTimeMs([A(0, 30), A(0, 30), A(20, 40), A(39, 41)], [seg(0, 60)]), 41 * M);
  assert.equal(activeTimeMs([], [seg(0, 60)]), 0);
});

const snap = (o: Partial<ActiveTimeSnapshot> = {}): ActiveTimeSnapshot => ({
  sessionId: "s1", open: true, activeMs: 30 * M, observedUntil: new Date(at(30)).toISOString(), serverTime: new Date(at(30.5)).toISOString(), ...o,
});
const since = new Date(at(20)).toISOString();

test("live: WORKING increases from the server total, measured on the server clock, without drift", () => {
  assert.equal(liveActiveMs(snap(), "ACTIVE", since, 0), 30.5 * M, "30 s since the last synced interval");
  assert.equal(liveActiveMs(snap(), "ACTIVE", since, 10_000), 30.5 * M + 10_000);
  assert.equal(liveActiveMs(snap(), "ACTIVE", since, 20_000) - liveActiveMs(snap(), "ACTIVE", since, 10_000), 10_000, "1 s of wall time = 1 s, whatever the tick count");
});

test("live: IDLE, BREAK, UNKNOWN and clocked out pause at the server total", () => {
  for (const s of ["IDLE", "ON_BREAK", "UNKNOWN", "NOT_CLOCKED_IN"] as const) assert.equal(liveActiveMs(snap(), s, since, 60_000), 30 * M, s);
  assert.equal(liveActiveMs(snap({ open: false }), "ACTIVE", since, 60_000), 30 * M, "closed session is final");
});

test("live: IDLE → WORKING resumes from when work resumed, not from the last interval", () => {
  // Synced until 30, idle 30–40, active again since 40; server time 40.5.
  const s = snap({ serverTime: new Date(at(40.5)).toISOString() });
  assert.equal(liveActiveMs(s, "ACTIVE", new Date(at(40)).toISOString(), 0), 30.5 * M);
});

test("live: the extrapolation is capped, so a lost connection never invents active time", () => {
  assert.equal(liveActiveMs(snap(), "ACTIVE", since, 3_600_000), 30 * M + LIVE_STATUS_STALE_MS);
  assert.equal(liveActiveMs(snap({ observedUntil: null, activeMs: 0 }), "ACTIVE", new Date(at(30.5)).toISOString(), -5), 0, "never negative");
});
