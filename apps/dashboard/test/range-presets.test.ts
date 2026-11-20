// PP-03: period presets of the shared RangePicker, in the employee's time zone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { presetRange, RANGE_PRESETS } from "@/components/range-picker";

// Thu 2026-01-01 03:00 UTC: still Wed 31 Dec 2025 in New York, already 1 Jan in Kolkata.
const NOW = Date.parse("2026-01-01T03:00:00Z");

test("presets in Asia/Kolkata (Thu 1 Jan 2026): month and year boundaries", () => {
  const r = (p: (typeof RANGE_PRESETS)[number]) => presetRange(p, "Asia/Kolkata", NOW);
  assert.deepEqual(r("Today"), { from: "2026-01-01", to: "2026-01-01" });
  assert.deepEqual(r("Yesterday"), { from: "2025-12-31", to: "2025-12-31" });
  assert.deepEqual(r("This week"), { from: "2025-12-29", to: "2026-01-04" });
  assert.deepEqual(r("Last week"), { from: "2025-12-22", to: "2025-12-28" });
  assert.deepEqual(r("Last 7 days"), { from: "2025-12-26", to: "2026-01-01" });
  assert.deepEqual(r("This month"), { from: "2026-01-01", to: "2026-01-01" });
  assert.deepEqual(r("Last month"), { from: "2025-12-01", to: "2025-12-31" });
});

test("the employee's zone decides 'today' (New York is still on 31 Dec)", () => {
  assert.deepEqual(presetRange("Today", "America/New_York", NOW), { from: "2025-12-31", to: "2025-12-31" });
  assert.deepEqual(presetRange("Last month", "America/New_York", NOW), { from: "2025-11-01", to: "2025-11-30" });
});

test("every preset fits the shortest page limit (31 days)", () => {
  for (const p of RANGE_PRESETS) {
    const { from, to } = presetRange(p, "UTC", Date.parse("2026-03-31T12:00:00Z"));
    assert.ok((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 <= 31, p);
  }
});
