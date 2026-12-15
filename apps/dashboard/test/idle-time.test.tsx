// SSR tests for the Idle Time card on /my. `now` stands in for the 1 s tick.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActivityStatusResponse, IdleTimeSnapshot } from "@workfolio/shared";
import { IdleTimeCard } from "@/app/my/_components/idle-time";

const M = 60_000;
const RECEIVED = 1_000_000;
const idleTime = (o: Partial<IdleTimeSnapshot> = {}): IdleTimeSnapshot => ({
  date: "2026-12-01",
  dayStart: "2026-11-30T18:30:00.000Z",
  dayEnd: "2026-12-01T18:30:00.000Z",
  idleMs: 25 * M,
  observedUntil: "2026-12-01T09:30:00.000Z",
  serverTime: "2026-12-01T09:31:00.000Z",
  ...o,
});
const status = (o: Partial<ActivityStatusResponse> = {}, it: Partial<IdleTimeSnapshot> = {}): ActivityStatusResponse =>
  ({ liveStatus: "IDLE", liveSince: "2026-12-01T09:30:00.000Z", idleTime: idleTime(it), ...o }) as ActivityStatusResponse;
const render = (s: ActivityStatusResponse, now = RECEIVED, receivedAt = RECEIVED) => renderToStaticMarkup(<IdleTimeCard status={s} receivedAt={receivedAt} now={now} />);
const shown = (html: string) => /data-testid="idle-time"[^>]*>([^<]+)</.exec(html)?.[1];

test("zero state: 0h 00m, not idling", () => {
  const html = render(status({ liveStatus: "ACTIVE" }, { idleMs: 0, observedUntil: null }));
  assert.match(html, /Idle Time/);
  assert.equal(shown(html), "0h 00m");
  assert.match(html, /data-idling="false"/);
  assert.match(html, /Today, from the desktop app/);
});

test("idling: the value grows with now on the server clock", () => {
  const s = status();
  const a = render(s);
  const b = render(s, RECEIVED + M);
  assert.equal(shown(a), "0h 26m", "25 stored + 1 since observedUntil");
  assert.equal(shown(b), "0h 27m");
  assert.match(a, /data-idling="true"/);
  assert.match(a, /Idle now/);
});

test("not idle (ACTIVE, ON_BREAK, UNKNOWN, NOT_CLOCKED_IN): paused at the server total", () => {
  for (const liveStatus of ["ACTIVE", "ON_BREAK", "UNKNOWN", "NOT_CLOCKED_IN"] as const) {
    const html = render(status({ liveStatus }), RECEIVED + 10 * M);
    assert.equal(shown(html), "0h 25m", liveStatus);
    assert.match(html, /data-idling="false"/);
  }
});

test("poll replacement does not double count", () => {
  const before = render(status(), RECEIVED + 2 * M); // 25 + 1 + 2 = 28
  const after = render(status({}, { idleMs: 28 * M, observedUntil: "2026-12-01T09:33:00.000Z", serverTime: "2026-12-01T09:33:00.000Z" }), RECEIVED + 2 * M, RECEIVED + 2 * M);
  assert.equal(shown(before), "0h 28m");
  assert.equal(shown(after), "0h 28m");
});
