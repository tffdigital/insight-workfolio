// SSR tests for the "Attendance now" + "Current shift (net of breaks)" cards on /my. `now` stands in for the 1 s tick.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AttendanceCurrent, AttendanceSession } from "@workfolio/shared";
import { CurrentShiftCards } from "@/app/my/_components/current-shift";

const M = 60_000;
const RECEIVED = 1_000_000;
const T0 = Date.parse("2026-12-01T04:00:00.000Z"); // clock-in
const iso = (min: number) => new Date(T0 + min * M).toISOString();
const brk = (s: number, e: number | null) => ({ startedAt: iso(s), endedAt: e === null ? null : iso(e) });
const current = (serverMin: number, breaks: ReturnType<typeof brk>[] = [], o: Partial<AttendanceCurrent> = {}): AttendanceCurrent =>
  ({
    state: breaks.some((b) => b.endedAt === null) ? "ON_BREAK" : "CLOCKED_IN",
    serverTime: iso(serverMin),
    missingClockOut: false,
    session: { id: "s1", clockInAt: iso(0), clockOutAt: null, status: "OPEN", breaks, corrected: false, clockInSource: "ONLINE" } as unknown as AttendanceSession,
    ...o,
  }) as AttendanceCurrent;
const render = (c: AttendanceCurrent, now = RECEIVED, receivedAt = RECEIVED) => renderToStaticMarkup(<CurrentShiftCards current={c} receivedAt={receivedAt} tz="UTC" now={now} />);
const net = (html: string) => /data-testid="current-shift"[^>]*>([^<]+)</.exec(html)?.[1];
const breaks = (html: string) => /data-testid="current-breaks"[^>]*>([^<]+)</.exec(html)?.[1];
const mins = (s: string | undefined) => { const [, h, m] = /(\d+)h (\d+)m/.exec(s ?? "")!; return Number(h) * 60 + Number(m); };

test("clocked in, no breaks: labels, state, net advances with now", () => {
  const html = render(current(120));
  assert.match(html, /Attendance now/);
  assert.match(html, /Clocked in/);
  assert.match(html, /Since 04:00/);
  assert.match(html, /Current shift \(net of breaks\)/);
  assert.equal(net(html), "2h 00m");
  assert.equal(breaks(html), "Breaks 0h 00m");
  assert.equal(net(render(current(120), RECEIVED + 5 * M)), "2h 05m");
});

test("break begins: Breaks grows with now while the net stays constant", () => {
  const c = current(120, [brk(110, null)]);
  const a = render(c);
  const b = render(c, RECEIVED + 5 * M);
  assert.match(a, /On a break/);
  assert.equal(breaks(a), "Breaks 0h 10m");
  assert.equal(breaks(b), "Breaks 0h 15m");
  assert.equal(net(a), "1h 50m");
  assert.equal(net(b), "1h 50m");
});

test("break ends: the break total is retained and the net resumes", () => {
  const c = current(130, [brk(110, 125)]);
  assert.equal(breaks(render(c)), "Breaks 0h 15m");
  assert.equal(breaks(render(c, RECEIVED + 10 * M)), "Breaks 0h 15m");
  assert.equal(net(render(c)), "1h 55m");
  assert.equal(net(render(c, RECEIVED + 10 * M)), "2h 05m");
});

test("multiple breaks aggregate (completed + open)", () => {
  const c = current(200, [brk(30, 40), brk(100, 120), brk(190, null)]);
  assert.equal(breaks(render(c)), "Breaks 0h 40m");
  assert.equal(net(render(c)), "2h 40m");
});

test("net = elapsed − breaks at every tick", () => {
  const c = current(200, [brk(30, 40), brk(190, null)]);
  for (const dt of [0, 1, 7, 33]) {
    const html = render(c, RECEIVED + dt * M);
    assert.equal(mins(net(html)) + mins(breaks(html)), 200 + dt, `+${dt} min`);
  }
});

test("poll replacement does not double count: new snapshot at the same instant shows the same values", () => {
  const before = render(current(120, [brk(110, null)]), RECEIVED + 61.5 * M); // 61.5 min since poll 1
  const after = render(current(181.5, [brk(110, null)]), RECEIVED + 61.5 * M, RECEIVED + 61.5 * M);
  assert.equal(net(before), net(after));
  assert.equal(breaks(before), breaks(after));
  assert.equal(breaks(after), "Breaks 1h 11m");
});

test("time before receivedAt never runs the clock backwards", () => {
  assert.equal(net(render(current(120), RECEIVED - 10 * M)), "2h 00m");
});

test("clock-out: state Clocked out, session CLOSED → No open shift", () => {
  const closed = current(300, [brk(30, 40)], {
    state: "CLOCKED_OUT",
    session: { id: "s1", clockInAt: iso(0), clockOutAt: iso(240), status: "CLOSED", breaks: [brk(30, 40)], corrected: false, clockInSource: "ONLINE" } as unknown as AttendanceSession,
  });
  const html = render(closed, RECEIVED + 10 * M);
  assert.match(html, /Clocked out/);
  assert.match(html, /No open shift/);
  assert.equal(net(html), undefined);
  assert.equal(breaks(html), undefined);
  assert.doesNotMatch(html, /Since /);
  const none = render(current(0, [], { state: "CLOCKED_OUT", session: null }));
  assert.match(none, /No open shift/);
});
