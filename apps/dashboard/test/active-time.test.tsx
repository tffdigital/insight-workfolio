// SSR tests for the Active Time card on /my. `now` stands in for the 1 s tick.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActivityStatusResponse } from "@workfolio/shared";
import { ActiveTimeCard } from "@/app/my/_components/active-time";

const RECEIVED = 1_000_000;
const status = (o: Partial<ActivityStatusResponse> = {}): ActivityStatusResponse =>
  ({
    liveStatus: "ACTIVE",
    liveSince: "2026-12-01T09:00:00.000Z",
    activeTime: { sessionId: "s1", open: true, activeMs: 125_000, observedUntil: "2026-12-01T09:30:00.000Z", serverTime: "2026-12-01T09:30:00.000Z" },
    ...o,
  }) as ActivityStatusResponse;
const shown = (html: string) => /data-testid="active-time"[^>]*>([^<]+)</.exec(html)?.[1];

test("12. WORKING: the value advances with time between polls, without a reload", () => {
  const s = status();
  const a = renderToStaticMarkup(<ActiveTimeCard status={s} receivedAt={RECEIVED} now={RECEIVED} />);
  const b = renderToStaticMarkup(<ActiveTimeCard status={s} receivedAt={RECEIVED} now={RECEIVED + 7_000} />);
  assert.equal(shown(a), "2m 05s");
  assert.equal(shown(b), "2m 12s");
  assert.match(a, /Active Time/);
  assert.match(a, /data-counting="true"/);
  assert.match(a, /Counting/);
});

test("over an hour the seconds still show (live count visibly moves)", () => {
  const s = status({ liveStatus: "IDLE", activeTime: { ...status().activeTime!, activeMs: 5_387_000 } });
  assert.equal(shown(renderToStaticMarkup(<ActiveTimeCard status={s} receivedAt={RECEIVED} />)), "1h 29m 47s");
});

test("IDLE, BREAK, UNKNOWN: paused at the server value", () => {
  for (const [liveStatus, text] of [["IDLE", "idle"], ["ON_BREAK", "on a break"], ["UNKNOWN", "no recent report"]] as const) {
    const html = renderToStaticMarkup(<ActiveTimeCard status={status({ liveStatus })} receivedAt={RECEIVED} now={RECEIVED + 60_000} />);
    assert.equal(shown(html), "2m 05s", liveStatus);
    assert.match(html, /data-counting="false"/);
    assert.match(html, new RegExp(text));
  }
});

test("clocked out: stopped at the final total; no shift yet: not available, never zero", () => {
  const done = status({ liveStatus: "NOT_CLOCKED_IN", activeTime: { ...status().activeTime!, open: false } });
  const html = renderToStaticMarkup(<ActiveTimeCard status={done} receivedAt={RECEIVED} now={RECEIVED + 600_000} />);
  assert.equal(shown(html), "2m 05s");
  assert.match(html, /Stopped at clock-out/);
  const none = renderToStaticMarkup(<ActiveTimeCard status={status({ activeTime: null })} receivedAt={RECEIVED} />);
  assert.match(none, /aria-label="Not available"/);
  assert.match(none, /No shift yet/);
});

test("8. refresh / reconnect: a new snapshot replaces the old one (no double counting of the local seconds)", () => {
  // Poll 1 at RECEIVED; 30 s later poll 2 says the server synced those 30 s.
  const before = renderToStaticMarkup(<ActiveTimeCard status={status()} receivedAt={RECEIVED} now={RECEIVED + 30_000} />);
  const after = renderToStaticMarkup(
    <ActiveTimeCard
      status={status({ activeTime: { ...status().activeTime!, activeMs: 155_000, observedUntil: "2026-12-01T09:30:30.000Z", serverTime: "2026-12-01T09:30:30.000Z" } })}
      receivedAt={RECEIVED + 30_000}
      now={RECEIVED + 30_000}
    />,
  );
  assert.equal(shown(before), "2m 35s");
  assert.equal(shown(after), "2m 35s");
});

test("B-1: with the device's one-minute keepalive the card keeps counting past +3 min between interval uploads", () => {
  // Synced until 09:30; 12 min in one app since, not yet uploaded; the device reported ACTIVE at 09:41:30.
  const s = status({
    activeTime: { ...status().activeTime!, serverTime: "2026-12-01T09:42:00.000Z", deviceReportedAt: "2026-12-01T09:41:30.000Z" },
  });
  const at = (ms: number) => shown(renderToStaticMarkup(<ActiveTimeCard status={s} receivedAt={RECEIVED} now={RECEIVED + ms} />));
  assert.equal(at(0), "14m 05s", "2m 05s synced + 12 min since the last interval (PR #4 showed 5m 05s here)");
  assert.equal(at(25_000), "14m 30s", "still moving between polls");
  // No more reports: it stops at the last report + 3 min (09:44:30 → +14m 30s) rather than inventing time.
  assert.equal(at(3_600_000), "16m 35s");
});

test("B-1: an older API without deviceReportedAt keeps the PR #4 cap (+3 min), so a mixed deploy never over-counts", () => {
  const s = status({ activeTime: { ...status().activeTime!, serverTime: "2026-12-01T09:42:00.000Z" } });
  assert.equal(shown(renderToStaticMarkup(<ActiveTimeCard status={s} receivedAt={RECEIVED} now={RECEIVED} />)), "5m 05s");
});
