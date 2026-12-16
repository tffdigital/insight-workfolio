import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { attendanceTotals, type AttendanceCurrent } from "@workfolio/shared";
import { lockBreakStep, lockContext, type LockBreakMarker, type LockInput } from "../src/lock-break.ts";
import { project, SyncEngine, type QueuedEvent } from "../src/sync.ts";

// Synthetic events only: a fake clocked-in session and an in-memory queue, driven the way main.ts does
// (marker before BREAK_START, cleared after BREAK_END, events through the attendance state machine).
const T0 = Date.parse("2026-11-17T09:00:00Z");
const at = (s: number) => T0 + s * 1000;
const clockedIn: AttendanceCurrent = {
  state: "CLOCKED_IN",
  session: { id: "s1", clockInAt: new Date(T0).toISOString(), clockOutAt: null, status: "OPEN", breaks: [], corrected: false, clockInSource: "ONLINE" },
  serverTime: new Date(T0).toISOString(),
  missingClockOut: false,
};

function device(current: AttendanceCurrent = clockedIn) {
  const queued: QueuedEvent[] = [];
  let marker: LockBreakMarker | null = null;
  return {
    queued,
    get marker() {
      return marker;
    },
    restartWith(m: LockBreakMarker | null) {
      marker = m; // persisted in the kv store across restarts
    },
    state: () => project(current, queued)!.state,
    session: () => project(current, queued)!.session!,
    send(input: LockInput) {
      const step = lockBreakStep(this.state(), marker, input, { cause: this.session().breaks.find((b) => !b.endedAt)?.cause });
      if (step.marker) marker = step.marker;
      if (step.event) queued.push({ id: crypto.randomUUID(), userId: "u", deviceId: "d", type: step.event.type, occurredAt: new Date(step.event.atMs).toISOString(), status: "PENDING", ...(step.event.type === "BREAK_START" ? { cause: "SCREEN_LOCK" as const } : {}) });
      if (!step.marker) marker = null;
    },
  };
}

test("lock → break from the lock time; unlock → break ends, duration recorded, then working (not assumed active)", () => {
  const d = device();
  d.send({ kind: "locked", atMs: at(600) });
  assert.equal(d.state(), "ON_BREAK");
  assert.deepEqual(d.session().breaks.map((b) => [b.startedAt, b.endedAt]), [[new Date(at(600)).toISOString(), null]]);
  d.send({ kind: "unlocked", atMs: at(900) });
  assert.equal(d.state(), "CLOCKED_IN", "back to clocked in: activity detection decides ACTIVE/IDLE from the next sample");
  const totals = attendanceTotals({ start: d.session().clockInAt, end: null }, d.session().breaks.map((b) => ({ start: b.startedAt, end: b.endedAt })), at(1200));
  assert.equal(totals.breakMs, 300_000, "5 min break");
  assert.equal(totals.netMs, 900_000);
  assert.equal(d.marker, null);
  assert.deepEqual(d.queued.map((e) => e.type), ["BREAK_START", "BREAK_END"]);
});

test("repeated lock and unlock notifications create one break", () => {
  const d = device();
  for (const s of [10, 11, 12]) d.send({ kind: "locked", atMs: at(s) });
  for (const s of [20, 21]) d.send({ kind: "unlocked", atMs: at(s) });
  d.send({ kind: "check", locked: false, nowMs: at(30) });
  assert.deepEqual(d.queued.map((e) => e.type), ["BREAK_START", "BREAK_END"]);
  assert.equal(d.queued[1]!.occurredAt, new Date(at(20)).toISOString(), "the first unlock ends it");
});

test("a break the employee started is never ended by an unlock or a check", () => {
  const d = device();
  d.queued.push({ id: "manual", userId: "u", deviceId: "d", type: "BREAK_START", occurredAt: new Date(at(5)).toISOString(), status: "PENDING" });
  d.send({ kind: "locked", atMs: at(10) }); // already on a break: nothing
  d.send({ kind: "unlocked", atMs: at(20) });
  d.send({ kind: "check", locked: false, nowMs: at(30) });
  assert.equal(d.state(), "ON_BREAK");
  assert.equal(d.queued.length, 1);
});

test("clocked out: a lock does nothing", () => {
  const d = device({ ...clockedIn, state: "CLOCKED_OUT", session: { ...clockedIn.session!, clockOutAt: new Date(T0).toISOString(), status: "CLOSED" } });
  d.send({ kind: "locked", atMs: at(10) });
  d.send({ kind: "unlocked", atMs: at(20) });
  assert.equal(d.queued.length, 0);
});

test("restart while locked keeps the break; restart after a missed unlock ends it at the check", () => {
  const d = device();
  d.send({ kind: "locked", atMs: at(100) });
  const persisted = d.marker;
  d.restartWith(persisted); // app restarted; the queue and marker survive on disk
  d.send({ kind: "check", locked: true, nowMs: at(200) });
  assert.equal(d.state(), "ON_BREAK", "still locked: still on break");
  d.send({ kind: "check", locked: false, nowMs: at(400) });
  assert.equal(d.state(), "CLOCKED_IN");
  assert.equal(d.queued.at(-1)!.occurredAt, new Date(at(400)).toISOString(), "unlock time unknown: ended when seen unlocked");
});

test("offline: the break stays a break while events wait in the queue (never idle)", () => {
  const d = device();
  d.send({ kind: "locked", atMs: at(100) });
  // Nothing uploaded: the projection from the local queue still says on break.
  assert.equal(d.state(), "ON_BREAK");
  d.send({ kind: "unlocked", atMs: at(700) });
  assert.ok(d.queued.every((e) => e.status === "PENDING"), "both wait for upload with their device times");
  assert.equal(d.state(), "CLOCKED_IN");
});

test("an unlock stamped before the lock (clock step, reordering) never ends the break before it started", () => {
  const d = device();
  d.send({ kind: "locked", atMs: at(100) });
  d.send({ kind: "unlocked", atMs: at(50) });
  assert.ok(Date.parse(d.queued[1]!.occurredAt) > Date.parse(d.queued[0]!.occurredAt));
});

test("unlock or check without a previous lock: nothing queued, manual break still works afterwards", () => {
  const d = device();
  d.send({ kind: "unlocked", atMs: at(10) });
  d.send({ kind: "check", locked: false, nowMs: at(20) });
  d.send({ kind: "check", locked: true, nowMs: at(30) }); // locked but no lock break marker: not ours
  assert.equal(d.queued.length, 0);
  assert.equal(d.state(), "CLOCKED_IN");
  // Manual break through the same queue (the break buttons): start, a lock/unlock in between, end.
  const manual = (type: "BREAK_START" | "BREAK_END", s: number) => d.queued.push({ id: crypto.randomUUID(), userId: "u", deviceId: "d", type, occurredAt: new Date(at(s)).toISOString(), status: "PENDING" });
  manual("BREAK_START", 100);
  d.send({ kind: "locked", atMs: at(110) });
  d.send({ kind: "unlocked", atMs: at(200) });
  manual("BREAK_END", 400);
  assert.deepEqual(d.queued.map((e) => e.type), ["BREAK_START", "BREAK_END"]);
  const totals = attendanceTotals({ start: d.session().clockInAt, end: null }, d.session().breaks.map((b) => ({ start: b.startedAt, end: b.endedAt })), at(600));
  assert.equal(totals.breakMs, 300_000, "the manual break's own times, untouched by the lock");
});

test("attendance not loaded after a restart: the marker is kept and the unlock still ends the lock's break", () => {
  const marker = { lockedAtMs: at(100) };
  for (const input of [
    { kind: "check", locked: false, nowMs: at(200) },
    { kind: "unlocked", atMs: at(200) },
  ] satisfies LockInput[]) {
    const waiting = lockBreakStep(null, marker, input);
    assert.deepEqual(waiting, { event: null, marker: { ...marker, unlockedAtMs: at(200) } }, input.kind);
    // Loaded by the next check: ended at the unlock, not when attendance answered.
    assert.deepEqual(lockBreakStep("ON_BREAK", waiting.marker, { kind: "check", locked: false, nowMs: at(215) }), { event: { type: "BREAK_END", atMs: at(200) }, marker: null });
  }
  assert.deepEqual(lockBreakStep(null, marker, { kind: "check", locked: true, nowMs: at(200) }), { event: null, marker }, "still locked");
});

test("unlock missed, employee ends the break by button and starts their own: the check does not end it", () => {
  const d = device();
  const press = (type: "BREAK_START" | "BREAK_END", s: number) => {
    d.queued.push({ id: crypto.randomUUID(), userId: "u", deviceId: "d", type, occurredAt: new Date(at(s)).toISOString(), status: "PENDING" });
    d.restartWith(null); // forgetLockBreak in main.ts
  };
  d.send({ kind: "locked", atMs: at(100) });
  press("BREAK_END", 300);
  press("BREAK_START", 305); // all within one 15 s check period
  d.send({ kind: "check", locked: false, nowMs: at(310) });
  assert.equal(d.state(), "ON_BREAK");
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /dataset\.action as AttendanceEventType\)\.then\(\(ok\) => ok && forgetLockBreak\(\)\)/, "the buttons clear the marker");
});

test("locked in the evening, asleep, unlocked after the automatic clock-out: nothing is sent that the server must reject", () => {
  const marker = { lockedAtMs: at(0) };
  const autoClockOutMs = at(3600);
  // The cached attendance still says ON_BREAK when the computer wakes.
  for (const input of [{ kind: "unlocked", atMs: at(50_000) }, { kind: "check", locked: false, nowMs: at(50_000) }] satisfies LockInput[]) {
    const held = lockBreakStep("ON_BREAK", marker, input, { cause: "SCREEN_LOCK", autoClockOutMs });
    assert.equal(held.event, null, `${input.kind}: no BREAK_END after the clock-out`);
    // Refreshed: the server clocked out at the deadline. The marker goes, nothing is queued.
    assert.deepEqual(lockBreakStep("CLOCKED_OUT", held.marker, { kind: "check", locked: false, nowMs: at(50_010) }, {}), { event: null, marker: null });
    // Refreshed: the shift was extended or automatic clock-out switched off. The break ends at the unlock itself.
    for (const later of [at(90_000), null]) {
      assert.deepEqual(lockBreakStep("ON_BREAK", held.marker, { kind: "check", locked: false, nowMs: at(50_010) }, { cause: "SCREEN_LOCK", autoClockOutMs: later }), {
        event: { type: "BREAK_END", atMs: at(50_000) },
        marker: null,
      });
    }
  }
  // Before the clock-out time: ended as always. Still locked over it: nothing yet.
  assert.equal(lockBreakStep("ON_BREAK", marker, { kind: "unlocked", atMs: at(3599) }, { autoClockOutMs }).event?.type, "BREAK_END");
  assert.deepEqual(lockBreakStep("ON_BREAK", marker, { kind: "check", locked: true, nowMs: at(4000) }, { autoClockOutMs }), { event: null, marker });
  // A lock after it, with a stale "clocked in": no break is started either.
  assert.deepEqual(lockBreakStep("CLOCKED_IN", null, { kind: "locked", atMs: at(4000) }, { autoClockOutMs }), { event: null, marker: null });
});

test("the clock-out time is the server's shift's only: a shift clocked in offline after it still gets its lock breaks", () => {
  const ev = (id: string, type: QueuedEvent["type"], s: number): QueuedEvent => ({ id, userId: "u", deviceId: "d", type, occurredAt: new Date(at(s)).toISOString(), status: "PENDING" });
  const current = { ...clockedIn, autoClockOutAt: new Date(at(1000)).toISOString() };
  // Same shift: in device time (the server's clock is 5 s ahead here).
  assert.equal(lockContext(current, project(current, []), 5000).autoClockOutMs, at(995));
  assert.equal(lockContext({ ...current, autoClockOutAt: null }, project(current, []), 0).autoClockOutMs, null);
  assert.deepEqual(lockContext(null, null, 0), { cause: undefined, autoClockOutMs: null });
  // Offline: clocked out, clocked in again after the old shift's time, locked, unlocked.
  const queued = [ev("out", "CLOCK_OUT", 900), ev("in2", "CLOCK_IN", 2000)];
  let p = project(current, queued);
  assert.equal(p!.state, "CLOCKED_IN");
  const lock = lockBreakStep(p!.state, null, { kind: "locked", atMs: at(2100) }, lockContext(current, p, 0));
  assert.deepEqual(lock, { event: { type: "BREAK_START", atMs: at(2100) }, marker: { lockedAtMs: at(2100) } });
  p = project(current, [...queued, { ...ev("b", "BREAK_START", 2100), cause: "SCREEN_LOCK" }]);
  assert.deepEqual(lockBreakStep(p!.state, lock.marker, { kind: "unlocked", atMs: at(2200) }, lockContext(current, p, 0)), { event: { type: "BREAK_END", atMs: at(2200) }, marker: null });
});

test("a stale marker from before a switch to another device never ends a break started by hand there", () => {
  // Locked on this computer, sign-in taken over elsewhere, lock break ended and an own break started there, back here.
  const stale = { lockedAtMs: at(100) };
  for (const input of [{ kind: "check", locked: false, nowMs: at(5000) }, { kind: "unlocked", atMs: at(5000) }] satisfies LockInput[]) {
    assert.deepEqual(lockBreakStep("ON_BREAK", stale, input, { cause: null }), { event: null, marker: null }, "the server says: started by hand");
    assert.equal(lockBreakStep("ON_BREAK", stale, input, { cause: "SCREEN_LOCK" }).event?.type, "BREAK_END");
    // A server from before 0039 sends no cause: the lock's break must still end.
    assert.equal(lockBreakStep("ON_BREAK", stale, input, {}).event?.type, "BREAK_END");
  }
  const queued = (cause?: "SCREEN_LOCK"): QueuedEvent => ({ id: "b", userId: "u", deviceId: "d", type: "BREAK_START", occurredAt: new Date(at(5)).toISOString(), status: "PENDING", cause });
  assert.equal(project(clockedIn, [queued()])!.session!.breaks[0]!.cause, null, "queued by the button: known as by hand");
  assert.equal(project(clockedIn, [queued("SCREEN_LOCK")])!.session!.breaks[0]!.cause, "SCREEN_LOCK");
});

test("session switch or sleep while on a lock break: not ended until this user's unlocked screen is seen", () => {
  const d = device();
  d.send({ kind: "locked", atMs: at(100) });
  // lib.rs screen_locked: locked || away (asleep, another user in front, RDP disconnected).
  for (const s of [115, 130, 145]) d.send({ kind: "check", locked: true, nowMs: at(s) });
  assert.equal(d.state(), "ON_BREAK");
  d.send({ kind: "unlocked", atMs: at(900) });
  assert.deepEqual(d.queued.map((e) => [e.type, e.occurredAt]), [["BREAK_START", new Date(at(100)).toISOString()], ["BREAK_END", new Date(at(900)).toISOString()]]);
});

test("offline lock and unlock: queued, then uploaded once, in order, with device times and the cause", async () => {
  const items: QueuedEvent[] = [];
  const event = (type: "BREAK_START" | "BREAK_END", s: number, cause?: "SCREEN_LOCK"): QueuedEvent => ({ id: `${type}-${s}`, userId: "u", deviceId: "d", type, occurredAt: new Date(at(s)).toISOString(), status: "PENDING", ...(cause ? { cause } : {}) });
  const queue = {
    add: async (e: QueuedEvent) => void items.push(e),
    list: async () => [...items],
    ack: async (ids: string[]) => ids.forEach((id) => items.splice(items.findIndex((e) => e.id === id), 1)),
    reject: async () => assert.fail("nothing is rejected"),
    dismissRejected: async () => undefined,
  };
  let online = false;
  const sent: QueuedEvent[][] = [];
  const engine = new SyncEngine<QueuedEvent>(
    queue,
    async (body) => {
      if (!online) throw new TypeError("Failed to fetch");
      sent.push(body.items);
      return { results: body.items.map((e) => ({ id: e.id, status: "ACCEPTED" as const })), current: clockedIn } as never;
    },
    { setTimer: () => 0, clearTimer: () => undefined },
  );
  await queue.add(event("BREAK_START", 100, "SCREEN_LOCK"));
  await engine.kick();
  await queue.add(event("BREAK_END", 700));
  await engine.kick();
  assert.equal(engine.status.phase, "offline");
  assert.equal(items.length, 2, "nothing lost while offline");
  online = true;
  await engine.kick();
  await engine.kick();
  engine.stop();
  assert.deepEqual(sent.flat().map((e) => [e.type, e.occurredAt, e.cause]), [
    ["BREAK_START", new Date(at(100)).toISOString(), "SCREEN_LOCK"],
    ["BREAK_END", new Date(at(700)).toISOString(), undefined],
  ]);
  assert.equal(items.length, 0);
});

test("Q8: lock → break is wired on macOS and Windows alike (no platform gate in main.ts)", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const wiring = main.slice(main.indexOf("// ---- Screen lock → break"), main.indexOf('$<HTMLFormElement>("#login-form")'));
  assert.match(wiring, /listen<\{ locked: boolean; atMs: number \}>\("screen-lock"/);
  assert.doesNotMatch(wiring, /platform/, "no macOS/Windows split");
});
