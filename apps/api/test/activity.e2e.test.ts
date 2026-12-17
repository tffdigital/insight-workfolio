import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL = ":memory:";
process.env.JWT_SECRET = "test-secret-test-secret-test-secret!";

const { AppModule } = await import("../dist/app.module.js");
const { configureApp } = await import("../dist/app.setup.js");
const { DATABASE } = await import("../dist/database/database.module.js");
const { hashPassword } = await import("../dist/auth/crypto.js");
const { AuthService } = await import("../dist/auth/auth.service.js");
const { DEFAULT_NOTICE_VERSION, localDate } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";
const TZ = "Asia/Kolkata";
const H = 3_600_000;
const M = 60_000;

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let admin: string;

type Opts = { method?: string; body?: unknown; cookie?: string; bearer?: string; device?: string };
async function api(path: string, { method = "GET", body, cookie, bearer, device }: Opts = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (device) headers["x-device-id"] = device;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text, res };
}
const iso = (ms: number) => new Date(ms).toISOString();

let seq = 0;
async function employee({ consent = true, acknowledgedAt = Date.now() - 24 * H } = {}) {
  const n = ++seq;
  const r = await api("/employees", { method: "POST", cookie: admin, body: { email: `act${n}@example.com`, employeeCode: `ACT-${n}`, fullName: `Activity ${n}`, timezone: TZ } });
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const login = await api("/auth/login", { method: "POST", body: { email: `act${n}@example.com`, password: PASSWORD, client: "desktop" } });
  const e = { id: r.body.employee.id as string, bearer: login.body.accessToken as string, device: randomUUID() };
  await api("/devices/register", { method: "POST", bearer: e.bearer, body: { installationId: e.device, deviceName: "Mac", platform: "macos" } });
  // Acknowledged a day ago by default: uploads are checked against when the notice was acknowledged.
  if (consent) await db.execute({ sql: "INSERT INTO monitoring_consents (id, employee_id, notice_version, acknowledged_at) VALUES (?, ?, ?, ?)", args: [randomUUID(), e.id, DEFAULT_NOTICE_VERSION, iso(acknowledgedAt)] });
  return e;
}
type Emp = Awaited<ReturnType<typeof employee>>;

async function attendance(e: Emp, events: [string, number][]) {
  const r = await api("/attendance/sync", {
    method: "POST", bearer: e.bearer, device: e.device,
    body: { sentAt: iso(Date.now()), events: events.map(([type, at]) => ({ id: randomUUID(), type, occurredAt: iso(at) })) },
  });
  assert.ok(r.body.results.every((x: { status: string }) => x.status === "ACCEPTED"), r.text);
}

type Iv = { id?: string; kind?: "ACTIVE" | "IDLE"; app?: string | null; start: number; end: number };
const interval = ({ id = randomUUID(), kind = "ACTIVE", app = "Code", start, end }: Iv) => ({
  id, kind, startedAt: iso(start), endedAt: iso(end),
  ...(kind === "ACTIVE" ? { applicationIdentifier: `com.example.${app}`, applicationName: app } : { applicationIdentifier: null, applicationName: null }),
});
const upload = (e: Emp, intervals: object[], sentAt = iso(Date.now()), device = e.device) =>
  api("/activity/sync", { method: "POST", bearer: e.bearer, device, body: { sentAt, platform: "macos", intervals } });
const statuses = (r: { body: { results: { status: string }[] } }) => r.body.results.map((x) => x.status);

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  // Every request here comes from 127.0.0.1; the per-IP limits are covered in auth.e2e.test.ts.
  const auth = app.get(AuthService);
  auth.loginByIp.hit = () => true;
  auth.setupByIp.hit = () => true;
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'admin@example.com', 'ADMIN', ?)", args: [randomUUID(), await hashPassword(PASSWORD)] });
  const r = await api("/auth/login", { method: "POST", body: { email: "admin@example.com", password: PASSWORD } });
  admin = r.res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
});
after(() => app.close());

describe("consent and policy", () => {
  test("activity is refused until the current monitoring notice is acknowledged, and never accepted from before it", async () => {
    const e = await employee({ consent: false });
    const me = await api("/activity/me", { bearer: e.bearer });
    assert.deepEqual(me.body.policy, { enabled: true, sampleSeconds: 15, idleThresholdSeconds: 300, idleExcludedApps: [] });
    assert.deepEqual(me.body.consent, { noticeVersion: DEFAULT_NOTICE_VERSION, acknowledgedAt: null });
    assert.equal(me.body.notice.version, DEFAULT_NOTICE_VERSION);
    assert.equal(me.body.notice.points.length, 5, "notice text is served by the API");
    await attendance(e, [["CLOCK_IN", Date.now() - H]]);
    const refused = await upload(e, [interval({ start: Date.now() - 30 * M, end: Date.now() - 29 * M })]);
    assert.equal(refused.status, 403);
    assert.equal((await api("/activity/consent", { method: "POST", bearer: e.bearer, body: { noticeVersion: "old-version" } })).status, 400);
    const ok = await api("/activity/consent", { method: "POST", bearer: e.bearer, body: { noticeVersion: DEFAULT_NOTICE_VERSION } });
    assert.ok(ok.body.consent.acknowledgedAt);
    assert.equal((await api("/activity/consent", { method: "POST", bearer: e.bearer, body: { noticeVersion: DEFAULT_NOTICE_VERSION } })).status, 200, "idempotent");
    const r = await upload(e, [interval({ start: Date.now() - 30 * M, end: Date.now() - 29 * M }), interval({ start: Date.now() - 20_000, end: Date.now() - 5_000 })]);
    assert.deepEqual(statuses(r), ["REJECTED", "ACCEPTED"], r.text);
    assert.match(r.body.results[0].reason, /before the required monitoring notice/);
    const history = await api("/activity/consents", { bearer: e.bearer });
    assert.deepEqual(history.body.items.map((c: { noticeVersion: string }) => c.noticeVersion), [DEFAULT_NOTICE_VERSION], "acknowledged once");
  });
});

describe("activity ingestion", () => {
  test("app switching and idle: per-app totals, idle separate, today and session totals, paginated timeline", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t]]);
    const r = await upload(e, [
      interval({ app: "Code", start: t, end: t + 60 * M }),
      interval({ app: "Safari", start: t + 60 * M, end: t + 70 * M }),
      interval({ kind: "IDLE", start: t + 70 * M, end: t + 90 * M }),
    ]);
    assert.deepEqual(statuses(r), ["ACCEPTED", "ACCEPTED", "ACCEPTED"], r.text);
    const day = localDate(t, TZ);
    const today = localDate(Date.now(), TZ);
    const s = await api(`/activity/summary?from=${day}&to=${today}`, { bearer: e.bearer });
    assert.equal(s.status, 200, s.text);
    const near = (a: number, b: number) => Math.abs(a - b) < 2_000;
    assert.ok(near(s.body.activeMs, 70 * M) && near(s.body.idleMs, 20 * M), JSON.stringify(s.body));
    assert.deepEqual(s.body.applications.map((a: { applicationName: string }) => a.applicationName), ["Code", "Safari"]);
    assert.ok(s.body.lastReceivedAt && s.body.deviceLastSeenAt);
    const me = await api("/activity/me", { bearer: e.bearer });
    assert.ok(near(me.body.currentSession.activeMs, 70 * M) && near(me.body.currentSession.idleMs, 20 * M));
    const tl = await api(`/activity/timeline?from=${day}&to=${today}&pageSize=2`, { bearer: e.bearer });
    assert.deepEqual([tl.body.total, tl.body.items.length, tl.body.items[0].applicationName], [3, 2, "Code"]);
    assert.ok(!("deviceId" in tl.body.items[0]) && !("device_id" in tl.body.items[0]), "no device identifiers in responses");
  });

  test("duplicate uploads (retries) are idempotent", async () => {
    const e = await employee();
    await attendance(e, [["CLOCK_IN", Date.now() - H]]);
    const batch = [interval({ start: Date.now() - 40 * M, end: Date.now() - 30 * M }), interval({ kind: "IDLE", start: Date.now() - 30 * M, end: Date.now() - 25 * M })];
    assert.deepEqual(statuses(await upload(e, batch)), ["ACCEPTED", "ACCEPTED"]);
    assert.deepEqual(statuses(await upload(e, batch)), ["DUPLICATE", "DUPLICATE"]);
    const n = await db.execute({ sql: "SELECT count(*) AS n FROM activity_intervals WHERE employee_id = ?", args: [e.id] });
    assert.equal(Number(n.rows[0]!.n), 2);
  });

  test("only clocked-in, non-break time is accepted; small edges are trimmed", async () => {
    const e = await employee();
    const t = Date.now() - 5 * H;
    await attendance(e, [["CLOCK_IN", t], ["BREAK_START", t + H], ["BREAK_END", t + 2 * H], ["CLOCK_OUT", t + 3 * H]]);
    const r = await upload(e, [
      interval({ start: t - 30 * M, end: t - 20 * M }), // before clock-in
      interval({ start: t + 70 * M, end: t + 80 * M }), // during the break
      interval({ start: t + 3 * H + 10 * M, end: t + 3 * H + 20 * M }), // after clock-out
      interval({ start: t - 30_000, end: t + 10 * M }), // 30 s before clock-in: trimmed
    ]);
    assert.deepEqual(statuses(r), ["REJECTED", "REJECTED", "REJECTED", "ACCEPTED"], r.text);
    assert.match(r.body.results[1].reason, /outside clocked-in time/);
    const row = await db.execute({ sql: "SELECT started_at FROM activity_intervals WHERE employee_id = ?", args: [e.id] });
    assert.ok(Math.abs(Date.parse(String(row.rows[0]!.started_at)) - t) < 2_000, "trimmed to clock-in");
  });

  test("no time is counted twice: large overlaps rejected, small ones trimmed", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t]]);
    await upload(e, [interval({ start: t, end: t + 30 * M })]);
    const r = await upload(e, [interval({ app: "Safari", start: t + 10 * M, end: t + 20 * M }), interval({ app: "Mail", start: t + 30 * M - 20_000, end: t + 40 * M })]);
    assert.deepEqual(statuses(r), ["REJECTED", "ACCEPTED"]);
    const s = await api(`/activity/summary?from=${localDate(t, TZ)}&to=${localDate(Date.now(), TZ)}`, { bearer: e.bearer });
    assert.ok(Math.abs(s.body.activeMs - 40 * M) < 2_000, `total ${s.body.activeMs}`);
  });

  test("clock skew: a device 2 h slow is corrected with its send time; raw device time kept", async () => {
    const e = await employee();
    const now = Date.now();
    await attendance(e, [["CLOCK_IN", now - H]]);
    const skew = -2 * H;
    const r = await upload(e, [interval({ start: now - 20 * M + skew, end: now - 10 * M + skew })], iso(now + skew));
    assert.deepEqual(statuses(r), ["ACCEPTED"], r.text);
    const row = (await db.execute({ sql: "SELECT started_at, device_started_at FROM activity_intervals WHERE employee_id = ?", args: [e.id] })).rows[0]!;
    assert.ok(Math.abs(Date.parse(String(row.started_at)) - (now - 20 * M)) < 5_000);
    assert.equal(row.device_started_at, iso(now - 20 * M + skew));
  });

  test("revoked or unknown devices cannot upload", async () => {
    const e = await employee();
    await attendance(e, [["CLOCK_IN", Date.now() - H]]);
    const iv = [interval({ start: Date.now() - 20 * M, end: Date.now() - 10 * M })];
    assert.equal((await upload(e, iv, iso(Date.now()), randomUUID())).status, 403);
    const dev = await api("/devices/me", { bearer: e.bearer, device: e.device });
    await api(`/devices/${dev.body.device.id}/revoke`, { method: "POST", cookie: admin });
    assert.equal((await upload(e, iv)).status, 401, "the device's session is revoked with it (API-08)");
  });

  test("validation: no window titles/URLs/extra fields, bounded batches and ranges", async () => {
    const e = await employee();
    const base = interval({ start: Date.now() - 2 * M, end: Date.now() - M });
    assert.equal((await upload(e, [{ ...base, windowTitle: "Salary review.xlsx" }])).status, 400);
    assert.equal((await upload(e, [{ ...base, url: "https://mail.example.com/inbox" }])).status, 400);
    assert.equal((await upload(e, Array.from({ length: 501 }, () => base))).status, 400, "batch cap");
    const big = await api("/activity/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { pad: "x".repeat(1_100_000) } });
    assert.equal(big.status, 413, "oversized bodies are a client error, not a 500");
    assert.equal((await api("/activity/summary?from=2026-01-01&to=2026-03-01", { bearer: e.bearer })).status, 400);
    assert.equal((await api("/activity/timeline?from=2026-01-02&to=2026-01-01", { bearer: e.bearer })).status, 400);
  });
});

describe("authorization", () => {
  test("employees see only their own activity; admins can filter by employee", async () => {
    const a = await employee();
    const b = await employee();
    await attendance(a, [["CLOCK_IN", Date.now() - H]]);
    await upload(a, [interval({ app: "Secret Project", start: Date.now() - 30 * M, end: Date.now() - 20 * M })]);
    const today = localDate(Date.now(), TZ);
    const q = `from=${today}&to=${today}`;
    assert.equal((await api(`/activity/summary?${q}&employeeId=${a.id}`, { bearer: b.bearer })).status, 404);
    assert.equal((await api(`/activity/timeline?${q}&employeeId=${a.id}`, { bearer: b.bearer })).status, 404);
    const own = await api(`/activity/summary?${q}`, { bearer: b.bearer });
    assert.equal(own.body.activeMs, 0);
    assert.ok(!own.text.includes("Secret Project"));
    const asAdmin = await api(`/activity/summary?${q}&employeeId=${a.id}`, { cookie: admin });
    assert.equal(asAdmin.body.applications[0].applicationName, "Secret Project");
    assert.equal((await api(`/activity/summary?${q}`, { cookie: admin })).status, 403, "admin without profile must pick an employee");
    assert.equal((await api("/activity/me")).status, 401);
    assert.equal((await api("/activity/sync", { method: "POST", cookie: admin, body: {} })).status, 400);
  });
});

describe("active time of the current shift (GET /activity/me activeTime)", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 2_000;
  const timelineActive = async (e: Emp, from: number) => {
    const tl = await api(`/activity/timeline?from=${localDate(from, TZ)}&to=${localDate(Date.now(), TZ)}&pageSize=200`, { bearer: e.bearer });
    return tl.body.items.filter((i: { kind: string }) => i.kind === "ACTIVE").reduce((n: number, i: { startedAt: string; endedAt: string }) => n + Date.parse(i.endedAt) - Date.parse(i.startedAt), 0);
  };

  test("working, idle, break, duplicates: only ACTIVE inside clocked-in non-break time; matches the timeline", async () => {
    const e = await employee();
    const t = Date.now() - 3 * H;
    await attendance(e, [["CLOCK_IN", t], ["BREAK_START", t + 60 * M], ["BREAK_END", t + 90 * M]]);
    const batch = [
      interval({ start: t, end: t + 30 * M }),
      interval({ kind: "IDLE", start: t + 30 * M, end: t + 40 * M }), // inactivity
      interval({ start: t + 40 * M, end: t + 60 * M }),
      interval({ start: t + 65 * M, end: t + 80 * M }), // during the break: refused at upload
      interval({ start: t + 90 * M, end: t + 120 * M }),
      interval({ kind: "IDLE", start: t + 120 * M, end: t + 125 * M }),
      interval({ start: t + 125 * M, end: t + 150 * M }),
    ];
    assert.deepEqual(statuses(await upload(e, batch)), ["ACCEPTED", "ACCEPTED", "ACCEPTED", "REJECTED", "ACCEPTED", "ACCEPTED", "ACCEPTED"]);
    assert.deepEqual(statuses(await upload(e, batch)), ["DUPLICATE", "DUPLICATE", "DUPLICATE", "REJECTED", "DUPLICATE", "DUPLICATE", "DUPLICATE"], "retry of the whole batch");
    // Working right now (reported with the upload, as the desktop does).
    await api("/activity/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), platform: "macos", intervals: [], current: { state: "ACTIVE", since: iso(t + 150 * M) } } });

    const me = await api("/activity/me", { bearer: e.bearer });
    const at = me.body.activeTime;
    assert.equal(at.open, true);
    assert.ok(near(at.activeMs, (30 + 20 + 30 + 25) * M), `activeMs ${at.activeMs}`);
    assert.ok(near(Date.parse(at.observedUntil), t + 150 * M));
    assert.ok(Math.abs(Date.parse(at.serverTime) - Date.now()) < 5_000);
    assert.equal(at.sessionId, me.body.currentSession.sessionId);
    assert.equal(me.body.liveStatus, "ACTIVE");
    assert.ok(near(at.activeMs, await timelineActive(e, t)), "same total as the stored timeline");

    // Now idle → the device reports IDLE: the live state pauses; the stored total does not move.
    await api("/activity/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), platform: "windows", intervals: [], current: { state: "IDLE", since: iso(Date.now() - 2 * M) } } });
    const idle = await api("/activity/me", { bearer: e.bearer });
    assert.equal(idle.body.liveStatus, "IDLE");
    assert.equal(idle.body.activeTime.activeMs, at.activeMs);
  });

  test("clock-out stops it: the total is final and closed", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t]]);
    await upload(e, [interval({ start: t, end: t + 50 * M }), interval({ kind: "IDLE", start: t + 50 * M, end: t + 60 * M })]);
    await attendance(e, [["CLOCK_OUT", t + 60 * M]]);
    const me = await api("/activity/me", { bearer: e.bearer });
    assert.equal(me.body.liveStatus, "NOT_CLOCKED_IN");
    assert.equal(me.body.activeTime.open, false);
    assert.ok(near(me.body.activeTime.activeMs, 50 * M));
    assert.deepEqual(statuses(await upload(e, [interval({ start: t + 70 * M, end: t + 80 * M })])), ["REJECTED"], "nothing after clock-out");
  });

  // Today's local midnight in TZ; `d` = time since it (> 0 unless the run starts exactly at midnight).
  const todayMidnight = () => Date.parse(zonedMidnight(localDate(Date.now(), TZ)));
  const keepalive = (e: Emp, since: number) =>
    api("/activity/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), platform: "macos", intervals: [], current: { state: "ACTIVE", since: iso(since) } } });

  test("#11 a shift across local midnight counts as one shift (ended today: still today's card)", async () => {
    const m0 = todayMidnight();
    // Acknowledged before the shift's first interval (m0 - 1 h) at any time of day. The default (now - 24 h) is
    // later than m0 - 1 h from 23:00 local, which made this test fail between 17:30 and 18:30 UTC.
    const e = await employee({ acknowledgedAt: m0 - 2 * H });
    const out = m0 + Math.floor((Date.now() - m0) / 2); // today, before now
    await attendance(e, [["CLOCK_IN", m0 - H], ["CLOCK_OUT", out]]);
    assert.deepEqual(statuses(await upload(e, [interval({ start: m0 - H, end: m0 - 1 }), interval({ start: m0 - 1, end: out })])), ["ACCEPTED", "ACCEPTED"]);
    const me = await api("/activity/me", { bearer: e.bearer });
    assert.ok(near(me.body.activeTime.activeMs, H + (out - m0)), `${me.body.activeTime.activeMs}`);
    assert.equal(me.body.activeTime.open, false);
  });

  test("#12/#13 O-1: before today's first clock-in the card has no shift; yesterday stays in the history; today's clock-in shows only today's", async () => {
    const e = await employee({ consent: false });
    await db.execute({ sql: "INSERT INTO monitoring_consents (id, employee_id, notice_version, acknowledged_at) VALUES (?, ?, ?, ?)", args: [randomUUID(), e.id, DEFAULT_NOTICE_VERSION, iso(Date.now() - 72 * H)] });
    const m0 = todayMidnight();
    const y = m0 - 10 * H; // yesterday 14:00 local
    await attendance(e, [["CLOCK_IN", y], ["CLOCK_OUT", y + 4 * H]]);
    assert.deepEqual(statuses(await upload(e, [interval({ start: y, end: y + 3 * H })])), ["ACCEPTED"]);
    const before = await api("/activity/me", { bearer: e.bearer });
    assert.equal(before.body.activeTime, null, "yesterday's 3 h is not today's Active Time");
    assert.equal(before.body.liveStatus, "NOT_CLOCKED_IN");
    // History is untouched: the session, its totals and its intervals are all still there.
    assert.ok(near(before.body.currentSession.activeMs, 3 * H), "latest-session totals unchanged");
    const yesterday = localDate(y, TZ);
    const tl = await api(`/activity/timeline?from=${yesterday}&to=${yesterday}&pageSize=200`, { bearer: e.bearer });
    assert.equal(tl.body.items.filter((i: { kind: string }) => i.kind === "ACTIVE").length, 1);
    const sheet = await api(`/attendance/timesheet?from=${yesterday}&to=${yesterday}`, { bearer: e.bearer });
    assert.equal(sheet.status, 200, sheet.text);
    assert.deepEqual([sheet.body.days[0].shifts, sheet.body.days[0].netMs], [1, 4 * H], "yesterday's shift still in the timesheet");

    const start = Math.max(m0, Date.now() - 20 * M);
    await attendance(e, [["CLOCK_IN", start]]);
    const first = await api("/activity/me", { bearer: e.bearer });
    assert.equal(first.body.activeTime.open, true);
    assert.equal(first.body.activeTime.activeMs, 0, "first clock-in today: starts at zero, nothing of yesterday");
    await upload(e, [interval({ start, end: start + (Date.now() - start) / 2 })]);
    const later = await api("/activity/me", { bearer: e.bearer });
    assert.ok(near(later.body.activeTime.activeMs, (Date.now() - start) / 2), `${later.body.activeTime.activeMs}`);
    assert.notEqual(later.body.activeTime.sessionId, before.body.currentSession.sessionId);
  });

  test("#11 an open shift that began yesterday is still the current shift after midnight", async () => {
    const e = await employee();
    const m0 = todayMidnight();
    const start = Math.min(m0 - M, Date.now() - 2 * H);
    await attendance(e, [["CLOCK_IN", start]]);
    await upload(e, [interval({ start, end: start + H })]);
    const me = await api("/activity/me", { bearer: e.bearer });
    assert.ok(me.body.activeTime, "open session shown whatever day it began");
    assert.ok(near(me.body.activeTime.activeMs, H));
  });

  test("B-1: activeTime carries the device's last keepalive (server clock) so the card can count past +3 min", async () => {
    const e = await employee();
    const t = Date.now() - 40 * M;
    await attendance(e, [["CLOCK_IN", t]]);
    await upload(e, [interval({ start: t, end: t + 20 * M })]); // then 20 min in one app, not yet uploaded
    const none = await api("/activity/me", { bearer: e.bearer });
    assert.equal(none.body.activeTime.deviceReportedAt, null, "no report yet");
    const sent = Date.now();
    await keepalive(e, t + 20 * M);
    const me = await api("/activity/me", { bearer: e.bearer });
    const at = me.body.activeTime;
    assert.equal(me.body.liveStatus, "ACTIVE");
    assert.ok(Date.parse(at.deviceReportedAt) >= sent - 1000 && Date.parse(at.deviceReportedAt) <= Date.parse(at.serverTime), "received time, server clock");
    const { liveActiveMs } = await import("@workfolio/shared");
    const shown = liveActiveMs(at, me.body.liveStatus, me.body.liveSince, 0);
    assert.ok(shown - at.activeMs > 19 * M, `counts the unuploaded 20 min (shown +${(shown - at.activeMs) / M} min), not frozen at +3`);
    assert.ok(near(at.activeMs, 20 * M), "stored total unchanged by the keepalive: it is never counted as activity");
  });

  test("#15 write frequency: a keepalive is one device UPDATE and no activity row; reading /activity/me writes nothing", async () => {
    const e = await employee();
    await attendance(e, [["CLOCK_IN", Date.now() - H]]);
    const rows = async () => Number((await db.execute({ sql: "SELECT count(*) AS n FROM activity_intervals WHERE employee_id = ?", args: [e.id] })).rows[0]!.n);
    /** Row count of every table: a read that wrote anything anywhere would change it. */
    const everything = async () => {
      const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.name));
      const out: Record<string, number> = {};
      for (const t of tables) out[t] = Number((await db.execute(`SELECT count(*) AS n FROM "${t}"`)).rows[0]!.n);
      return out;
    };
    const r0 = await rows();
    for (let i = 0; i < 10; i++) assert.equal((await keepalive(e, Date.now() - 30 * M)).status, 200); // 10 minutes of heartbeats
    assert.equal(await rows(), r0, "heartbeats never create activity records (no duplicates possible)");
    const dev = await db.execute({ sql: "SELECT count(*) AS n FROM devices WHERE employee_id = ?", args: [e.id] });
    assert.equal(Number(dev.rows[0]!.n), 1, "the state lives on the one device row, overwritten in place");
    const all0 = await everything();
    for (let i = 0; i < 20; i++) assert.equal((await api("/activity/me", { bearer: e.bearer })).status, 200); // 10 minutes of 30-s polls
    assert.deepEqual(await everything(), all0, "polling /activity/me inserts nothing in any table");
  });

  test("an employee sees only their own active time", async () => {
    const a = await employee();
    const b = await employee();
    await attendance(a, [["CLOCK_IN", Date.now() - H]]);
    await upload(a, [interval({ start: Date.now() - 30 * M, end: Date.now() - 10 * M })]);
    const other = await api(`/activity/me?employeeId=${a.id}`, { bearer: b.bearer });
    assert.equal(other.status, 200);
    assert.equal(other.body.activeTime, null, "b has no shift; a's is never returned");
    const own = await api("/activity/me", { bearer: a.bearer });
    assert.ok(near(own.body.activeTime.activeMs, 20 * M));
    // #14 b clocks in; a's device keeps reporting: b's card never carries a's report or intervals.
    await attendance(b, [["CLOCK_IN", Date.now() - 10 * M]]);
    await keepalive(a, Date.now() - 5 * M);
    const bMe = await api("/activity/me", { bearer: b.bearer });
    assert.equal(bMe.body.activeTime.activeMs, 0);
    assert.equal(bMe.body.activeTime.deviceReportedAt, null, "a's keepalive is not b's");
    assert.equal(bMe.body.liveStatus, "UNKNOWN");
    assert.notEqual(bMe.body.activeTime.sessionId, own.body.activeTime.sessionId);
    assert.ok((await api("/activity/me", { bearer: a.bearer })).body.activeTime.deviceReportedAt);
  });
});

/** UTC instant of local midnight starting `date` in TZ. */
function zonedMidnight(date: string) {
  return new Date(Date.parse(`${date}T00:00:00+05:30`)).toISOString();
}

describe("idle time of the local day (GET /activity/me idleTime)", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 2_000;
  /** Expected idle: [s, e) clipped to today's local window (Asia/Kolkata) and to now. */
  const today = () => {
    const start = Date.parse(zonedMidnight(localDate(Date.now(), TZ)));
    return { start, end: start + 24 * H };
  };
  const inDay = (s: number, e: number) => Math.max(0, Math.min(e, Date.now()) - Math.max(s, today().start));
  const me = async (e: Emp, q = "") => (await api(`/activity/me${q}`, { bearer: e.bearer })).body;
  /** Stores an interval directly, bypassing upload rules (e.g. a lock-break IDLE synced late, overlapping a break). */
  async function storeIdle(e: Emp, start: number, end: number) {
    const s = (await db.execute({ sql: "SELECT id, device_id FROM attendance_sessions WHERE employee_id = ? ORDER BY clock_in_at DESC LIMIT 1", args: [e.id] })).rows[0]!;
    await db.execute({
      sql: `INSERT INTO activity_intervals (id, employee_id, device_id, attendance_session_id, kind, application_identifier, application_name, started_at, ended_at,
              active_seconds, idle_seconds, source, device_started_at, received_at, idempotency_key) VALUES (?, ?, ?, ?, 'IDLE', NULL, NULL, ?, ?, 0, ?, 'DESKTOP_MACOS', ?, ?, ?)`,
      args: [randomUUID(), e.id, s.device_id, s.id, iso(start), iso(end), Math.round((end - start) / 1000), iso(start), iso(Date.now()), randomUUID()],
    });
  }

  test("zero when there is no idle: day window in the employee's time zone, observedUntil null", async () => {
    const e = await employee();
    const it = (await me(e)).idleTime;
    assert.equal(it.idleMs, 0);
    assert.equal(it.observedUntil, null);
    assert.equal(it.date, localDate(Date.now(), TZ));
    assert.equal(Date.parse(it.dayStart), today().start, "local midnight, Asia/Kolkata");
    assert.equal(Date.parse(it.dayEnd), today().end);
    assert.ok(Math.abs(Date.parse(it.serverTime) - Date.now()) < 5_000);
  });

  test("one completed IDLE interval counts; ACTIVE never does; activeTime unchanged", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t]]);
    assert.deepEqual(statuses(await upload(e, [interval({ start: t, end: t + 30 * M }), interval({ kind: "IDLE", start: t + 30 * M, end: t + 45 * M }), interval({ start: t + 45 * M, end: t + 60 * M })])), ["ACCEPTED", "ACCEPTED", "ACCEPTED"]);
    const body = await me(e);
    assert.ok(near(body.idleTime.idleMs, inDay(t + 30 * M, t + 45 * M)), `idleMs ${body.idleTime.idleMs}`);
    assert.ok(near(Date.parse(body.idleTime.observedUntil), t + 45 * M));
    assert.ok(near(body.activeTime.activeMs, 45 * M), "activeTime unaffected by idle");
  });

  test("multiple IDLE intervals aggregate", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t]]);
    const r = await upload(e, [
      interval({ kind: "IDLE", start: t, end: t + 10 * M }),
      interval({ start: t + 10 * M, end: t + 20 * M }),
      interval({ kind: "IDLE", start: t + 20 * M, end: t + 25 * M }),
      interval({ start: t + 25 * M, end: t + 60 * M }),
      interval({ kind: "IDLE", start: t + 60 * M, end: t + 90 * M }),
    ]);
    assert.deepEqual(statuses(r), Array(5).fill("ACCEPTED"), r.text);
    const body = await me(e);
    const want = inDay(t, t + 10 * M) + inDay(t + 20 * M, t + 25 * M) + inDay(t + 60 * M, t + 90 * M);
    assert.ok(near(body.idleTime.idleMs, want), `idleMs ${body.idleTime.idleMs} want ${want}`);
    assert.ok(near(body.activeTime.activeMs, 45 * M));
  });

  test("idle overlapping a break (lock break synced late) is excluded", async () => {
    const e = await employee();
    const t = Date.now() - 3 * H;
    await attendance(e, [["CLOCK_IN", t], ["BREAK_START", t + 60 * M], ["BREAK_END", t + 90 * M]]);
    await upload(e, [interval({ start: t, end: t + 45 * M })]); // gap: uploads are skew-corrected by a few ms
    await storeIdle(e, t + 50 * M, t + 100 * M); // 10 min before, 30 min inside, 10 min after the break
    const body = await me(e);
    const want = inDay(t + 50 * M, t + 60 * M) + inDay(t + 90 * M, t + 100 * M);
    assert.ok(near(body.idleTime.idleMs, want), `idleMs ${body.idleTime.idleMs} want ${want}`);
    assert.ok(near(body.activeTime.activeMs, 45 * M), "activeTime unchanged");
  });

  test("midnight: yesterday's portion of an overnight idle is excluded (non-UTC time zone)", async () => {
    const e = await employee();
    const midnight = today().start;
    await attendance(e, [["CLOCK_IN", midnight - H]]);
    await storeIdle(e, midnight - 30 * M, midnight + 30 * M);
    const body = await me(e);
    const want = Math.min(30 * M, Date.now() - midnight);
    assert.ok(near(body.idleTime.idleMs, want), `idleMs ${body.idleTime.idleMs} want ${want}`);
    assert.ok(body.idleTime.idleMs <= 30 * M, "the 30 min before midnight never count");
    assert.equal(body.activeTime.activeMs, 0);
  });

  test("device reports IDLE now: liveStatus IDLE with liveSince; stored idleMs is not extrapolated by the server", async () => {
    const e = await employee();
    const t = Date.now() - H;
    await attendance(e, [["CLOCK_IN", t]]);
    await upload(e, [interval({ start: t, end: t + 40 * M }), interval({ kind: "IDLE", start: t + 40 * M, end: t + 50 * M })]);
    const since = t + 50 * M;
    await api("/activity/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), platform: "macos", intervals: [], current: { state: "IDLE", since: iso(since) } } });
    const body = await me(e);
    assert.equal(body.liveStatus, "IDLE");
    assert.ok(near(Date.parse(body.liveSince), since), `liveSince ${body.liveSince}`);
    assert.ok(near(body.idleTime.idleMs, inDay(t + 40 * M, t + 50 * M)));
    assert.ok(near(body.activeTime.activeMs, 40 * M));
  });

  test("idle before clock-in and after clock-out is excluded", async () => {
    const e = await employee();
    const t = Date.now() - 2 * H;
    await attendance(e, [["CLOCK_IN", t], ["CLOCK_OUT", t + 30 * M]]);
    await storeIdle(e, t - 20 * M, t + 10 * M); // 20 min before clock-in, 10 inside
    await storeIdle(e, t + 20 * M, t + 50 * M); // 10 inside, 20 after clock-out
    const body = await me(e);
    const want = inDay(t, t + 10 * M) + inDay(t + 20 * M, t + 30 * M);
    assert.ok(near(body.idleTime.idleMs, want), `idleMs ${body.idleTime.idleMs} want ${want}`);
  });

  test("an employee sees only their own idle time; ?employeeId= is ignored", async () => {
    const a = await employee();
    const b = await employee();
    const t = Date.now() - H;
    await attendance(a, [["CLOCK_IN", t]]);
    await attendance(b, [["CLOCK_IN", t]]); // B is clocked in over A's idle window, so leaked rows would count
    await upload(a, [interval({ kind: "IDLE", start: t, end: t + 20 * M })]);
    const other = await me(b, `?employeeId=${a.id}`);
    assert.equal(other.idleTime.idleMs, 0);
    assert.equal(other.idleTime.observedUntil, null);
    assert.equal(other.activeTime.activeMs, 0);
    assert.ok(near((await me(a)).idleTime.idleMs, inDay(t, t + 20 * M)));
  });
});

describe("GET /attendance/current during a break", () => {
  test("open break: session.breaks has endedAt null and serverTime is present", async () => {
    const e = await employee();
    const t = Date.now() - H;
    await attendance(e, [["CLOCK_IN", t], ["BREAK_START", t + 30 * M]]);
    const r = await api("/attendance/current", { bearer: e.bearer });
    assert.equal(r.body.state, "ON_BREAK");
    assert.equal(r.body.session.status, "OPEN");
    assert.equal(r.body.session.breaks.length, 1);
    assert.equal(r.body.session.breaks[0].endedAt, null);
    assert.ok(Math.abs(Date.parse(r.body.session.breaks[0].startedAt) - (t + 30 * M)) < 2_000);
    assert.ok(Math.abs(Date.parse(r.body.serverTime) - Date.now()) < 5_000);
  });
});
