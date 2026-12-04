// "Breaks today" KPI on /my: completed-shift breaks (timesheet) + the current shift's breaks
// (/attendance/current), never counted twice. `now` stands in for the 1 s tick.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { buildTimesheet, type AttendanceCurrent, type AttendanceSession, type TimesheetDay } from "@workfolio/shared";
import { BreaksTodayCard } from "@/app/my/_components/breaks-today";
import { CurrentShiftCards } from "@/app/my/_components/current-shift";
import { breaksTodayMs } from "@/app/my/_lib/breaks-today";

const M = 60_000;
const TZ = "Asia/Kolkata";
const TODAY = "2026-12-01";
const RECEIVED = 1_000_000;
const T0 = Date.parse("2026-12-01T04:42:00.000Z"); // 10:12 IST, the reported clock-in
const iso = (min: number) => new Date(T0 + min * M).toISOString();
type Brk = { startedAt: string; endedAt: string | null };
const brk = (s: number, e: number | null): Brk => ({ startedAt: iso(s), endedAt: e === null ? null : iso(e) });
const session = (id: string, inMin: number, outMin: number | null, breaks: Brk[]) =>
  ({ id, clockInAt: iso(inMin), clockOutAt: outMin === null ? null : iso(outMin), status: outMin === null ? "OPEN" : "CLOSED", breaks, corrected: false, clockInSource: "ONLINE" }) as unknown as AttendanceSession;
const current = (serverMin: number, s: AttendanceSession | null): AttendanceCurrent =>
  ({
    state: !s || s.clockOutAt ? "CLOCKED_OUT" : s.breaks.some((b) => !b.endedAt) ? "ON_BREAK" : "CLOCKED_IN",
    serverTime: iso(serverMin),
    missingClockOut: false,
    session: s,
  }) as AttendanceCurrent;
/** Today's row exactly as the server builds it (unchanged payroll rule), from the sessions it has seen. */
const dayOf = (sessions: AttendanceSession[], nowMin: number, today = TODAY): TimesheetDay | undefined =>
  buildTimesheet(sessions as never, { from: today, to: today, timeZone: TZ, now: T0 + nowMin * M }).days.find((d) => d.date === today);
const card = (day: TimesheetDay | undefined, c: AttendanceCurrent | null, now = RECEIVED, today = TODAY) =>
  renderToStaticMarkup(<BreaksTodayCard day={day} current={c} receivedAt={RECEIVED} today={today} tz={TZ} now={now} />);
const shown = (html: string) => /data-testid="breaks-today"[^>]*>([^<]+)</.exec(html)?.[1];

test("1. no shifts today: 0h 00m", () => {
  assert.equal(shown(card(undefined, current(0, null))), "0h 00m");
  assert.equal(shown(card(undefined, null)), "0h 00m", "attendance not loaded yet");
  assert.match(card(undefined, null), />Breaks today</);
});

test("2. completed shift only: the timesheet value, the closed latest session not added again", () => {
  const s = session("a", 0, 240, [brk(60, 90)]);
  const day = dayOf([s], 300);
  assert.equal(day!.breakMs, 30 * M);
  assert.equal(shown(card(day, current(300, s))), "0h 30m");
});

test("3. open shift only: the screenshot case (completed 0h 00m + open 0h 26m = 0h 26m)", () => {
  const s = session("a", 0, null, [brk(60, 76), brk(200, 210)]);
  const day = dayOf([s], 320);
  assert.equal(day!.breakMs, 0, "timesheet still excludes the open shift");
  assert.equal(shown(card(day, current(320, s))), "0h 26m");
});

test("4. completed shifts plus an open shift", () => {
  const a = session("a", 0, 120, [brk(30, 45)]);
  const b = session("b", 150, null, [brk(200, 226)]);
  const day = dayOf([a, b], 300);
  assert.equal(shown(card(day, current(300, b))), "0h 41m");
});

test("5. break starts: the total grows live every tick from one snapshot", () => {
  const s = session("a", 0, null, [brk(60, 76), brk(300, null)]);
  const day = dayOf([s], 310);
  const c = current(310, s);
  assert.equal(shown(card(day, c)), "0h 26m");
  assert.equal(shown(card(day, c, RECEIVED + 5 * M)), "0h 31m");
  assert.match(card(day, c), /data-live="true"/);
  assert.match(card(day, c), /On a break now/);
});

test("6. break ends: the total stays put as time passes", () => {
  const s = session("a", 0, null, [brk(60, 76), brk(300, 315)]);
  const day = dayOf([s], 320);
  const c = current(320, s);
  assert.equal(shown(card(day, c)), "0h 31m");
  assert.equal(shown(card(day, c, RECEIVED + 30 * M)), "0h 31m");
  assert.match(card(day, c), /data-live="false"/);
});

test("7 + 8. clock-out: every arrival order of the two polls shows the same total (transfer, no double count)", () => {
  const open = session("a", 0, null, [brk(60, 76), brk(200, 210)]);
  const closed = session("a", 0, 320, [brk(60, 76), brk(200, 210)]);
  const oldDay = dayOf([open], 319); // timesheet polled before clock-out: shift incomplete
  const newDay = dayOf([closed], 321); // after: breaks in the completed total
  assert.equal(newDay!.breakMs, 26 * M);
  const combos: [string, TimesheetDay | undefined, AttendanceCurrent][] = [
    ["both before", oldDay, current(319, open)],
    ["current after, timesheet before", oldDay, current(321, closed)],
    ["both after", newDay, current(321, closed)],
    ["timesheet after, current before (stale OPEN)", newDay, current(319, open)],
  ];
  for (const [name, day, c] of combos) {
    for (const dt of [0, 30_000, 5 * M]) assert.equal(shown(card(day, c, RECEIVED + dt)), "0h 26m", `${name} +${dt}`);
  }
  // Components: the session's share moves to the completed share, the sum is unchanged.
  const at = T0 + 321 * M;
  assert.deepEqual(breaksTodayMs(oldDay, closed, TODAY, TZ, at), { totalMs: 26 * M, completedMs: 0, sessionMs: 26 * M });
  assert.deepEqual(breaksTodayMs(newDay, closed, TODAY, TZ, at), { totalMs: 26 * M, completedMs: 26 * M, sessionMs: 0 });
  assert.deepEqual(breaksTodayMs(newDay, open, TODAY, TZ, at), { totalMs: 26 * M, completedMs: 26 * M, sessionMs: 0 });
});

test("9. multiple shifts on the same calendar day (two completed + one open, then all closed)", () => {
  const a = session("a", 0, 100, [brk(20, 30)]);
  const b = session("b", 120, 200, [brk(150, 155)]);
  const c = session("c", 220, null, [brk(240, 260)]);
  assert.equal(shown(card(dayOf([a, b, c], 300), current(300, c))), "0h 35m");
  const cDone = session("c", 220, 300, [brk(240, 260)]);
  assert.equal(shown(card(dayOf([a, b, cDone], 301), current(301, cDone))), "0h 35m");
  assert.equal(shown(card(dayOf([a, b, c], 299), current(301, cDone))), "0h 35m", "closed before the timesheet caught up");
});

// ---- Overnight open shift (Option A, owner-approved 2026-12-03) -------------------------------------
// MON/TUE = the owner's Monday/Tuesday example, on 12-01/12-02. Clock-in 12-01 22:00 IST (T0 + 708 min). Midnight IST = T0 + 828. Mon break 22:42–22:57 (15 min).
const MON = "2026-12-01";
const TUE = "2026-12-02";
const NIGHT_IN = 708;
const monBreak = brk(750, 765);
const onDay = (sessions: AttendanceSession[], nowMin: number, d: string) => dayOf(sessions, nowMin, d);
const cardOn = (d: string, sessions: AttendanceSession[], c: AttendanceCurrent, now = RECEIVED) => shown(card(onDay(sessions, c ? Date.parse(c.serverTime) / M - T0 / M : 0, d), c, now, d));

test("A1. same-day open shift: all accumulated breaks visible (12:00 clock-in, two breaks)", () => {
  const s = session("a", 0, null, [brk(60, 76), brk(200, 210)]);
  assert.equal(cardOn(MON, [s], current(320, s)), "0h 26m");
});

test("A2. previous-day open shift: its full accumulated breaks are visible today", () => {
  const n = session("n", NIGHT_IN, null, [monBreak]);
  assert.equal(onDay([n], 900, TUE), undefined, "the timesheet has no row for Tuesday (clock-in date rule)");
  const html = card(undefined, current(900, n), RECEIVED, TUE);
  assert.equal(shown(html), "0h 15m");
  assert.match(html, /Includes the shift open since Tue, 1 Dec 2026</, "dashboard dayLabel, the IST clock-in date");
  assert.doesNotMatch(html, /2026-12-01/, "no raw ISO date");
  assert.equal(cardOn(MON, [n], current(900, n)), "0h 15m", "also on Monday's view, once");
});

test("A3. previous-day open shift with more breaks today: full duration, live while on a break", () => {
  const running = session("n", NIGHT_IN, null, [monBreak, brk(900, null)]); // Tue 01:12 IST
  const c = current(905, running);
  assert.equal(cardOn(TUE, [running], c), "0h 20m");
  assert.equal(cardOn(TUE, [running], c, RECEIVED + 5 * M), "0h 25m", "live: +5 min");
  assert.match(card(undefined, c, RECEIVED, TUE), /On a break now · Includes the shift open since Tue, 1 Dec 2026/);
  const ended = session("n", NIGHT_IN, null, [monBreak, brk(900, 910)]);
  assert.equal(cardOn(TUE, [ended], current(915, ended)), "0h 25m", "the owner's example: 15 + 10");
  assert.equal(cardOn(TUE, [ended], current(915, ended), RECEIVED + 60 * M), "0h 25m", "ended: no longer grows");
});

test("A2b. overnight hint date uses the employee's time zone (same instant, different local clock-in date)", () => {
  // Clock-in 12-01 19:00Z = Tue 12-02 00:30 IST (not overnight in IST) but Mon 12-01 in UTC.
  const n = session("z", 858, null, [brk(870, 880)]);
  const ist = card(undefined, current(1000, n), RECEIVED, TUE);
  assert.doesNotMatch(ist, /Includes the shift open since/, "IST: clocked in today, no hint");
  const utc = renderToStaticMarkup(<BreaksTodayCard day={undefined} current={current(1600, n)} receivedAt={RECEIVED} today={TUE} tz="UTC" now={RECEIVED} />);
  assert.match(utc, /Includes the shift open since Tue, 1 Dec 2026</, "UTC: clocked in the previous day");
  assert.equal(shown(utc), "0h 10m");
});

test("A4. open shift with no breaks: 0h 00m, same day and overnight", () => {
  const s = session("a", 0, null, []);
  assert.equal(cardOn(MON, [s], current(100, s)), "0h 00m");
  const n = session("n", NIGHT_IN, null, []);
  assert.equal(shown(card(undefined, current(900, n), RECEIVED, TUE)), "0h 00m");
});

test("A5. completed shifts plus an overnight open shift: each break counted once", () => {
  const a = session("a", 0, 240, [brk(60, 80)]); // Mon day shift, 20 min
  const n = session("n", NIGHT_IN, null, [monBreak, brk(900, 910)]);
  // Monday's view: completed a (timesheet) + open n (current), n not in the completed total.
  const mon = onDay([a, n], 915, MON);
  assert.equal(mon!.breakMs, 20 * M);
  assert.equal(shown(card(mon, current(915, n), RECEIVED, MON)), "0h 45m");
  // Tuesday's view: a is Monday's; n counted once.
  assert.equal(shown(card(onDay([a, n], 915, TUE), current(915, n), RECEIVED, TUE)), "0h 25m");
  // Stale timesheet from before a closed: n still once, a not yet in.
  assert.equal(shown(card(onDay([session("a", 0, null, [brk(60, 80)])], 200, MON), current(915, n), RECEIVED, MON)), "0h 25m");
});

test("A6. overnight shift clocks out: clock-in-date attribution preserved; Tuesday's card drops to the Tuesday-attributed total", () => {
  const open = session("n", NIGHT_IN, null, [monBreak, brk(900, 910)]);
  const closed = session("n", NIGHT_IN, 948, [monBreak, brk(900, 910)]); // out Tue 02:00 IST
  // The completed shift is Monday's, including the break taken on Tuesday (unchanged timesheet rule).
  assert.equal(onDay([closed], 950, MON)!.breakMs, 25 * M);
  assert.equal(onDay([closed], 950, TUE), undefined);
  // Tuesday: 25 min while open, 0 once closed (documented transition, no new attribution policy).
  assert.equal(cardOn(TUE, [open], current(947, open)), "0h 25m");
  assert.equal(cardOn(TUE, [closed], current(950, closed)), "0h 00m");
  // Monday's view keeps 25 min across the clock-out, from either source.
  assert.equal(shown(card(onDay([open], 947, MON), current(950, closed), RECEIVED, MON)), "0h 25m");
  assert.equal(shown(card(onDay([closed], 950, MON), current(950, closed), RECEIVED, MON)), "0h 25m");
});

test("A7. overnight clock-out with independently refreshed polls: never counted twice", () => {
  const open = session("n", NIGHT_IN, null, [monBreak, brk(900, 910)]);
  const closed = session("n", NIGHT_IN, 948, [monBreak, brk(900, 910)]);
  for (const [d, expectOpen, expectClosed] of [[TUE, 25, 0], [MON, 25, 25]] as const) {
    const before = onDay([open], 947, d);
    const after = onDay([closed], 950, d);
    for (const [name, day, c, want] of [
      ["both before", before, current(947, open), expectOpen],
      ["current after", before, current(950, closed), expectClosed],
      ["both after", after, current(950, closed), expectClosed],
      ["timesheet after, current stale OPEN", after, current(947, open), d === MON ? 25 : expectOpen],
    ] as const) {
      const ms = breaksTodayMs(day, c.session, d, TZ, Date.parse(c.serverTime)).totalMs;
      assert.equal(ms, want * M, `${d} ${name}`);
      assert.ok(ms <= 25 * M, `${d} ${name}: at most the shift's 25 min`);
    }
  }
});

test("A8. dashboard reload: a fresh snapshot at the same instant shows the same total (same-day and overnight)", () => {
  const n = session("n", NIGHT_IN, null, [monBreak, brk(900, null)]);
  const atMin = 905 + 7; // 7 min after poll 1
  const beforeReload = shown(renderToStaticMarkup(<BreaksTodayCard day={undefined} current={current(905, n)} receivedAt={RECEIVED} today={TUE} tz={TZ} now={RECEIVED + 7 * M} />));
  const afterReload = shown(renderToStaticMarkup(<BreaksTodayCard day={undefined} current={current(atMin, n)} receivedAt={RECEIVED + 7 * M} today={TUE} tz={TZ} now={RECEIVED + 7 * M} />));
  assert.equal(beforeReload, "0h 27m");
  assert.equal(afterReload, beforeReload);
  const s = session("a", 0, null, [brk(60, 76), brk(300, null)]);
  assert.equal(
    shown(renderToStaticMarkup(<BreaksTodayCard day={onDay([s], 310, MON)} current={current(310, s)} receivedAt={RECEIVED} today={MON} tz={TZ} now={RECEIVED + 4 * M} />)),
    shown(renderToStaticMarkup(<BreaksTodayCard day={onDay([s], 314, MON)} current={current(314, s)} receivedAt={RECEIVED} today={MON} tz={TZ} now={RECEIVED} />)),
  );
});

test("A10. time zone and midnight boundary: closed shifts follow the local clock-in date", () => {
  // 23:59 IST Mon vs 00:00 IST Tue clock-ins (T0 + 827 / 828), each with a 5-min break, already closed.
  const late = session("l", 827, 840, [brk(830, 835)]);
  const early = session("e", 828, 840, [brk(830, 835)]);
  assert.equal(shown(card(onDay([late], 841, TUE), current(841, late), RECEIVED, TUE)), "0h 00m", "Mon 23:59 IST shift is Monday's");
  assert.equal(shown(card(onDay([early], 841, TUE), current(841, early), RECEIVED, TUE)), "0h 05m", "Tue 00:00 IST shift is Tuesday's");
  // Same instant, UTC employee: 23:59 IST = 18:29Z Monday, so both are Monday's in UTC.
  const utc = (s: AttendanceSession, d: string) =>
    breaksTodayMs(buildTimesheet([s] as never, { from: d, to: d, timeZone: "UTC", now: T0 + 841 * M }).days[0], s, d, "UTC", T0 + 841 * M).totalMs;
  assert.equal(utc(early, MON), 5 * M);
  assert.equal(utc(early, TUE), 0);
});

test("11. desktop offline, then sync: the back-dated break appears in full and is counted once", () => {
  // Offline 200–230: the server has no break yet.
  const before = session("a", 0, null, [brk(60, 76)]);
  assert.equal(shown(card(dayOf([before], 235), current(235, before))), "0h 16m");
  // Sync uploads BREAK_START/END with their device times (200, 220).
  const after = session("a", 0, null, [brk(60, 76), brk(200, 220)]);
  assert.equal(shown(card(dayOf([after], 236), current(236, after))), "0h 36m");
  // Offline break + clock-out synced together; timesheet not yet re-polled.
  const closed = session("a", 0, 240, [brk(60, 76), brk(200, 220)]);
  assert.equal(shown(card(dayOf([before], 235), current(241, closed))), "0h 36m");
  assert.equal(shown(card(dayOf([closed], 242), current(241, closed))), "0h 36m");
});

test("Current shift card no longer shows a separate break duration", () => {
  const s = session("a", 0, null, [brk(60, 76), brk(300, null)]);
  const html = renderToStaticMarkup(<CurrentShiftCards current={current(310, s)} receivedAt={RECEIVED} tz={TZ} now={RECEIVED} />);
  assert.match(html, /Current shift \(net of breaks\)/);
  assert.match(html, /data-testid="current-shift"[^>]*>4h 44m</); // 310 − 16 − 10
  assert.doesNotMatch(html, /current-breaks|Breaks /);
});
