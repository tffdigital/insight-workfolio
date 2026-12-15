// Shift email reminders: pure timing (docs/features/AUTOMATED-SHIFT-EMAIL-NOTIFICATIONS.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { dueShiftReminders, reminderPlan, SHIFT_REMINDER_TIMING, shiftReminderKey, occurrenceOn, type ShiftTimes } from "../dist/index.js";

const MIN = 60_000;
const at = (iso: string) => Date.parse(iso);
const shift = (over: Partial<ShiftTimes> = {}): ShiftTimes => ({ startTime: "09:00", endTime: "17:00", timezone: "UTC", graceMinutes: 60, workdays: "1234567", ...over });
/** "TYPE@scheduledAt(date)" for everything due at `iso`. */
const due = (s: ShiftTimes, iso: string) => dueShiftReminders(s, at(iso)).map((p) => `${p.type}@${p.scheduledAt}(${p.occurrence.date})`);
/** The three instants for the occurrence starting on `date`. */
const instants = (s: ShiftTimes, date: string) => {
  const o = occurrenceOn(s, date);
  return Object.fromEntries((["CLOCK_IN_REMINDER", "CLOCK_OUT_REMINDER", "MISSED_CLOCK_OUT"] as const).map((t) => [t, reminderPlan(t, o).scheduledAt]));
};

test("timing constants: clock-in start-10m (25m), clock-out end-10m (10m), missed end+10m (60m)", () => {
  assert.deepEqual(SHIFT_REMINDER_TIMING, {
    CLOCK_IN_REMINDER: { anchor: "start", offsetMs: -10 * MIN, validForMs: 25 * MIN },
    CLOCK_OUT_REMINDER: { anchor: "end", offsetMs: -10 * MIN, validForMs: 10 * MIN },
    MISSED_CLOCK_OUT: { anchor: "end", offsetMs: 10 * MIN, validForMs: 60 * MIN },
  });
  const o = occurrenceOn(shift(), "2026-11-23");
  assert.deepEqual(reminderPlan("CLOCK_IN_REMINDER", o), { type: "CLOCK_IN_REMINDER", occurrence: o, anchorAt: "2026-11-23T09:00:00.000Z", scheduledAt: "2026-11-23T08:50:00.000Z", expiresAt: "2026-11-23T09:15:00.000Z" });
  assert.equal(reminderPlan("CLOCK_OUT_REMINDER", o).expiresAt, "2026-11-23T17:00:00.000Z");
  assert.equal(reminderPlan("MISSED_CLOCK_OUT", o).expiresAt, "2026-11-23T18:10:00.000Z");
});

test("due exactly at start-10m, not 1 ms before; window end is exclusive", () => {
  const s = shift();
  assert.deepEqual(due(s, "2026-11-23T08:49:59.999Z"), []);
  assert.deepEqual(due(s, "2026-11-23T08:50:00.000Z"), ["CLOCK_IN_REMINDER@2026-11-23T08:50:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-23T09:14:59.999Z"), ["CLOCK_IN_REMINDER@2026-11-23T08:50:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-23T09:15:00.000Z"), []);
  assert.deepEqual(due(s, "2026-11-23T16:49:59.999Z"), []);
  assert.deepEqual(due(s, "2026-11-23T16:50:00.000Z"), ["CLOCK_OUT_REMINDER@2026-11-23T16:50:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-23T17:00:00.000Z"), [], "clock-out reminder window closes at the shift end");
  assert.deepEqual(due(s, "2026-11-23T17:09:59.999Z"), []);
  assert.deepEqual(due(s, "2026-11-23T17:10:00.000Z"), ["MISSED_CLOCK_OUT@2026-11-23T17:10:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-23T18:10:00.000Z"), []);
});

test("only enabled types are returned", () => {
  assert.deepEqual(dueShiftReminders(shift(), at("2026-11-23T08:50:00.000Z"), ["MISSED_CLOCK_OUT"]), []);
  assert.equal(dueShiftReminders(shift(), at("2026-11-23T17:10:00.000Z"), ["MISSED_CLOCK_OUT"]).length, 1);
});

test("non-working day: nothing due (2026-11-23 is a Monday)", () => {
  assert.deepEqual(due(shift({ workdays: "234567" }), "2026-11-23T08:50:00.000Z"), []);
  assert.deepEqual(due(shift({ workdays: "1" }), "2026-11-23T08:50:00.000Z").length, 1);
});

test("idempotency key: same occurrence -> same key; changed start time -> new key; employee and type in the key", () => {
  const p = reminderPlan("CLOCK_IN_REMINDER", occurrenceOn(shift(), "2026-11-23"));
  const again = dueShiftReminders(shift(), at("2026-11-23T09:00:00.000Z"))[0]!;
  assert.equal(shiftReminderKey("e1", p), "CLOCK_IN_REMINDER:e1:2026-11-23T09:00:00.000Z");
  assert.equal(shiftReminderKey("e1", again), shiftReminderKey("e1", p));
  assert.notEqual(shiftReminderKey("e2", p), shiftReminderKey("e1", p));
  const moved = reminderPlan("CLOCK_IN_REMINDER", occurrenceOn(shift({ startTime: "09:30" }), "2026-11-23"));
  assert.notEqual(shiftReminderKey("e1", moved), shiftReminderKey("e1", p));
  // A changed end time leaves the clock-in key alone (its anchor is the start).
  const endMoved = reminderPlan("CLOCK_IN_REMINDER", occurrenceOn(shift({ endTime: "18:00" }), "2026-11-23"));
  assert.equal(shiftReminderKey("e1", endMoved), shiftReminderKey("e1", p));
});

test("overnight 22:00–06:00 UTC: reminders on the right instants, all for the start date", () => {
  const s = shift({ startTime: "22:00", endTime: "06:00" });
  assert.deepEqual(instants(s, "2026-11-23"), {
    CLOCK_IN_REMINDER: "2026-11-23T21:50:00.000Z",
    CLOCK_OUT_REMINDER: "2026-11-24T05:50:00.000Z",
    MISSED_CLOCK_OUT: "2026-11-24T06:10:00.000Z",
  });
  assert.deepEqual(due(s, "2026-11-23T21:50:00.000Z"), ["CLOCK_IN_REMINDER@2026-11-23T21:50:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-24T05:50:00.000Z"), ["CLOCK_OUT_REMINDER@2026-11-24T05:50:00.000Z(2026-11-23)"]);
  assert.deepEqual(due(s, "2026-11-24T06:10:00.000Z"), ["MISSED_CLOCK_OUT@2026-11-24T06:10:00.000Z(2026-11-23)"]);
  // Working day is the START date: Monday only -> Tuesday morning's reminders still fire, Tuesday night's do not.
  const monOnly = shift({ startTime: "22:00", endTime: "06:00", workdays: "1" });
  assert.equal(due(monOnly, "2026-11-24T05:50:00.000Z").length, 1);
  assert.deepEqual(due(monOnly, "2026-11-24T21:50:00.000Z"), []);
});

test("time zones: the shift's zone decides the UTC instants", () => {
  assert.deepEqual(instants(shift({ timezone: "Asia/Kolkata", endTime: "18:00" }), "2026-11-23"), {
    CLOCK_IN_REMINDER: "2026-11-23T03:20:00.000Z", // 08:50 IST
    CLOCK_OUT_REMINDER: "2026-11-23T12:20:00.000Z", // 17:50 IST
    MISSED_CLOCK_OUT: "2026-11-23T12:40:00.000Z", // 18:10 IST
  });
  assert.deepEqual(instants(shift({ timezone: "America/New_York" }), "2026-11-23"), {
    CLOCK_IN_REMINDER: "2026-11-23T13:50:00.000Z", // 08:50 EST
    CLOCK_OUT_REMINDER: "2026-11-23T21:50:00.000Z",
    MISSED_CLOCK_OUT: "2026-11-23T22:10:00.000Z",
  });
  // Same local time, different zones: different instants; neither is due at the other's instant.
  assert.deepEqual(due(shift({ timezone: "America/New_York" }), "2026-11-23T03:20:00.000Z"), []);
  // Kolkata overnight crossing the UTC date line: 22:00 IST Monday is 16:30Z Monday.
  assert.deepEqual(due(shift({ timezone: "Asia/Kolkata", startTime: "22:00", endTime: "06:00" }), "2026-11-23T16:20:00.000Z"), ["CLOCK_IN_REMINDER@2026-11-23T16:20:00.000Z(2026-11-23)"]);
});

test("DST spring forward, America/New_York 2026-03-08", () => {
  const ny = (o: Partial<ShiftTimes>) => shift({ timezone: "America/New_York", ...o });
  // Overnight 22:00 EST (Sat 7th) -> 06:00 EDT: only 7 real hours.
  assert.deepEqual(instants(ny({ startTime: "22:00", endTime: "06:00" }), "2026-03-07"), {
    CLOCK_IN_REMINDER: "2026-03-08T02:50:00.000Z",
    CLOCK_OUT_REMINDER: "2026-03-08T09:50:00.000Z", // 05:50 EDT
    MISSED_CLOCK_OUT: "2026-03-08T10:10:00.000Z", // 06:10 EDT
  });
  // Day shift on the switch day is already EDT (-4).
  assert.deepEqual(instants(ny({}), "2026-03-08"), { CLOCK_IN_REMINDER: "2026-03-08T12:50:00.000Z", CLOCK_OUT_REMINDER: "2026-03-08T20:50:00.000Z", MISSED_CLOCK_OUT: "2026-03-08T21:10:00.000Z" });
  // Day before is EST (-5).
  assert.equal(instants(ny({}), "2026-03-07").CLOCK_IN_REMINDER, "2026-03-07T13:50:00.000Z");
  // A start at 02:30 (does not exist that night) resolves forward to 03:30 EDT = 07:30Z.
  assert.equal(instants(ny({ startTime: "02:30", endTime: "10:00" }), "2026-03-08").CLOCK_IN_REMINDER, "2026-03-08T07:20:00.000Z");
  // start-10m lands across the gap: 03:05 EDT (07:05Z) -> reminder 06:55Z = 01:55 EST, 10 real minutes earlier.
  assert.equal(instants(ny({ startTime: "03:05", endTime: "11:00" }), "2026-03-08").CLOCK_IN_REMINDER, "2026-03-08T06:55:00.000Z");
  assert.equal(instants(ny({ startTime: "02:05", endTime: "11:00" }), "2026-03-08").CLOCK_IN_REMINDER, "2026-03-08T06:55:00.000Z", "02:05 does not exist: resolves to 03:05 EDT");
  // Exactly one reminder per type at each instant (no double from the -1/0/+1 day scan).
  assert.equal(dueShiftReminders(ny({ startTime: "22:00", endTime: "06:00" }), at("2026-03-08T09:50:00.000Z")).length, 1);
});

test("DST fall back, America/New_York 2026-11-01", () => {
  const ny = (o: Partial<ShiftTimes>) => shift({ timezone: "America/New_York", ...o });
  // Overnight 22:00 EDT (Sat 31 Oct) -> 06:00 EST: 9 real hours.
  assert.deepEqual(instants(ny({ startTime: "22:00", endTime: "06:00" }), "2026-10-31"), {
    CLOCK_IN_REMINDER: "2026-11-01T01:50:00.000Z",
    CLOCK_OUT_REMINDER: "2026-11-01T10:50:00.000Z", // 05:50 EST
    MISSED_CLOCK_OUT: "2026-11-01T11:10:00.000Z",
  });
  assert.deepEqual(instants(ny({}), "2026-11-01"), { CLOCK_IN_REMINDER: "2026-11-01T13:50:00.000Z", CLOCK_OUT_REMINDER: "2026-11-01T21:50:00.000Z", MISSED_CLOCK_OUT: "2026-11-01T22:10:00.000Z" });
  // A start at 01:30 (happens twice) resolves to the first one (EDT): 05:30Z, reminder 05:20Z, and only once.
  const twice = ny({ startTime: "01:30", endTime: "09:00" });
  assert.equal(instants(twice, "2026-11-01").CLOCK_IN_REMINDER, "2026-11-01T05:20:00.000Z");
  assert.deepEqual(due(twice, "2026-11-01T05:20:00.000Z"), ["CLOCK_IN_REMINDER@2026-11-01T05:20:00.000Z(2026-11-01)"]);
  assert.deepEqual(due(twice, "2026-11-01T06:20:00.000Z"), [], "the repeated 01:20 EST is not a second reminder");
  // start-10m inside the repeated hour: 02:05 EST (07:05Z) -> reminder 06:55Z (01:55 EST, the second 01:55).
  assert.equal(instants(ny({ startTime: "02:05", endTime: "10:00" }), "2026-11-01").CLOCK_IN_REMINDER, "2026-11-01T06:55:00.000Z");
});
