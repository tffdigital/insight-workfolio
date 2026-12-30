import assert from "node:assert/strict";
import { test } from "node:test";
import { LEAVE_STATUSES } from "@workfolio/shared";
import { durationLabel, shortMinutes, STATUS_TABS } from "./leave-model";

test("durationLabel", () => {
  assert.equal(durationLabel(90), "1 h 30 min");
  assert.equal(durationLabel(120), "2 h");
  assert.equal(durationLabel(45), "45 min");
  assert.equal(durationLabel(0), "0 min");
});

test("shortMinutes", () => {
  assert.equal(shortMinutes("09:00", "10:30"), 90);
  assert.equal(shortMinutes("10:00", "09:00"), -60);
  assert.equal(shortMinutes("", "10:00"), null);
});

test("STATUS_TABS: every status is listed under exactly one tab", () => {
  const listed = STATUS_TABS.flatMap((t) => [...t.statuses]);
  assert.deepEqual([...listed].sort(), [...LEAVE_STATUSES].sort());
  assert.deepEqual(STATUS_TABS.at(-1)!.statuses, ["CANCELLED", "REVOKED", "SUPERSEDED"]);
});
