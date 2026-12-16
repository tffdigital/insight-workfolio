// P0 (docs/audits/priority-p0): screen lock = break (cause recorded), lock never clocks out, and the
// automatic clock-out at shift end + 1 h still applies to lock breaks and approved leave.
// In-process API, in-memory database, synthetic accounts only.
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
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
const { AutoClockOutService } = await import("../dist/shifts/auto-clock-out.service.js");

const ORIGIN = "http://localhost:3000";
const ADMIN = { email: "p0-admin@example.com", password: "admin password 123" };
const PASSWORD = "employee password 1";
const H = 3_600_000;
const M = 60_000;

type Db = { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let app: INestApplication;
let base: string;
let db: Db;
let worker: { sweep: (now?: number) => Promise<number> };
let adminCookie: string;
let adminId: string;
let passwordHash: string;

type Opts = { method?: string; body?: unknown; cookie?: string; bearer?: string; device?: string; key?: string };
async function api(path: string, { method = "GET", body, cookie, bearer, device, key }: Opts = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (device) headers["x-device-id"] = device;
  if (key) headers["idempotency-key"] = key;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text, cookies: res.headers.getSetCookie() };
}
const cookieOf = (cookies: string[]) => cookies.map((c) => c.split(";")[0]).join("; ");

let seq = 0;
async function employee() {
  const n = ++seq;
  const email = `p0-${n}@example.com`;
  const r = await api("/employees", { method: "POST", cookie: adminCookie, body: { email, employeeCode: `P0-${n}`, fullName: `P0 ${n}`, timezone: "UTC" } });
  assert.equal(r.status, 201, r.text);
  await db.execute({ sql: "UPDATE users SET password_hash = ? WHERE email = ?", args: [passwordHash, email] });
  const login = await api("/auth/login", { method: "POST", body: { email, password: PASSWORD, client: "desktop" } });
  assert.equal(login.status, 200, login.text);
  const e = { id: r.body.employee.id as string, userId: r.body.employee.userId as string, bearer: login.body.accessToken as string, device: randomUUID() };
  assert.equal((await api("/devices/register", { method: "POST", bearer: e.bearer, body: { installationId: e.device, deviceName: "Work Mac", platform: "macos" } })).status, 201);
  return e;
}
type Emp = Awaited<ReturnType<typeof employee>>;

const iso = (ms: number) => new Date(ms).toISOString();
const hm = (ms: number) => iso(ms).slice(11, 16);
const floorMin = (ms: number) => Math.floor(ms / M) * M;
type Ev = { type: string; occurredAt: string; cause?: string; id?: string };
const sync = (e: Emp, events: Ev[]) =>
  api("/attendance/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), events: events.map((ev) => ({ id: randomUUID(), ...ev })) } });
const accepted = async (e: Emp, events: Ev[]) => {
  const r = await sync(e, events);
  assert.equal(r.status, 200, r.text);
  for (const x of r.body.results) assert.equal(x.status, "ACCEPTED", JSON.stringify(x));
};
const latest = async (e: Emp) => (await api(`/attendance/history?employeeId=${e.id}&pageSize=1`, { cookie: adminCookie })).body.items[0];
/** A UTC shift that ended `endAgo` ago, 8 h long, every day a working day, assigned 10 h ago. */
async function shiftEndedAgo(e: Emp, endAgo: number) {
  const end = floorMin(Date.now() - endAgo);
  const r = await api(`/employees/${e.id}/shift`, { method: "PUT", cookie: adminCookie, body: { startTime: hm(end - 8 * H), endTime: hm(end), timezone: "UTC", workdays: "1234567" } });
  assert.equal(r.status, 200, r.text);
  await db.execute({ sql: "UPDATE employee_shifts SET updated_at = ? WHERE employee_id = ?", args: [iso(end - 10 * H), e.id] });
  return end;
}

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  worker = app.get(AutoClockOutService);
  passwordHash = await hashPassword(PASSWORD);
  adminId = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, ?, 'ADMIN', 'SUPER_ADMIN', ?)", args: [adminId, ADMIN.email, await hashPassword(ADMIN.password)] });
  adminCookie = cookieOf((await api("/auth/login", { method: "POST", body: ADMIN })).cookies);
});
after(() => app.close());

test("screen-lock break: recorded with cause SCREEN_LOCK, session stays open, unlock resumes work, break excluded from net time", async () => {
  const e = await employee();
  const t0 = Date.now() - 3 * H;
  await accepted(e, [
    { type: "CLOCK_IN", occurredAt: iso(t0) },
    { type: "BREAK_START", occurredAt: iso(t0 + H), cause: "SCREEN_LOCK" },
    { type: "BREAK_END", occurredAt: iso(t0 + H + 20 * M) },
    { type: "BREAK_START", occurredAt: iso(t0 + 2 * H), cause: "SCREEN_LOCK" },
    { type: "BREAK_END", occurredAt: iso(t0 + 2 * H + 5 * M) },
  ]);
  const s = await latest(e);
  assert.equal(s.status, "OPEN", "a lock never clocks out");
  assert.equal(s.clockOutAt, null);
  assert.deepEqual(s.breaks.map((b: { cause: string | null }) => b.cause), ["SCREEN_LOCK", "SCREEN_LOCK"]);
  assert.equal((await api("/attendance/current", { bearer: e.bearer })).body.state, "CLOCKED_IN", "unlock resumes CLOCKED_IN");
  const breakMs = s.breaks.reduce((n: number, b: { startedAt: string; endedAt: string }) => n + Date.parse(b.endedAt) - Date.parse(b.startedAt), 0);
  assert.equal(breakMs, 25 * M);
});

test("manual break has no cause; cause on non-break events is ignored; unknown cause is a 400", async () => {
  const e = await employee();
  await accepted(e, [{ type: "CLOCK_IN", occurredAt: iso(Date.now() - H), cause: "SCREEN_LOCK" }]);
  const r = await api("/attendance/break/start", { method: "POST", bearer: e.bearer, device: e.device, key: randomUUID() });
  assert.equal(r.status, 200, r.text);
  assert.equal((await latest(e)).breaks[0].cause, null, "button break = manual");
  assert.equal((await sync(e, [{ type: "BREAK_END", occurredAt: iso(Date.now()), cause: "SLEEP" }])).status, 400);
});

test("duplicate lock events: a replayed BREAK_START is DUPLICATE, a second one while on break is REJECTED; one break row", async () => {
  const e = await employee();
  const id = randomUUID();
  const at = Date.now() - 30 * M;
  await accepted(e, [{ type: "CLOCK_IN", occurredAt: iso(at - H) }, { id, type: "BREAK_START", occurredAt: iso(at), cause: "SCREEN_LOCK" }]);
  assert.equal((await sync(e, [{ id, type: "BREAK_START", occurredAt: iso(at), cause: "SCREEN_LOCK" }])).body.results[0].status, "DUPLICATE");
  assert.equal((await sync(e, [{ type: "BREAK_START", occurredAt: iso(at + M), cause: "SCREEN_LOCK" }])).body.results[0].status, "REJECTED");
  assert.equal((await latest(e)).breaks.length, 1);
});

test("offline lock and unlock uploaded hours later: device times and cause kept; an older app without a cause stays a manual break", async () => {
  const [e, old] = [await employee(), await employee()];
  const t0 = floorMin(Date.now() - 6 * H);
  const events: Ev[] = [
    { id: randomUUID(), type: "CLOCK_IN", occurredAt: iso(t0) },
    { id: randomUUID(), type: "BREAK_START", occurredAt: iso(t0 + H), cause: "SCREEN_LOCK" },
    { id: randomUUID(), type: "BREAK_END", occurredAt: iso(t0 + H + 30 * M) },
  ];
  await accepted(e, events);
  const again = await sync(e, events); // the answer was lost: the same batch is sent again
  assert.deepEqual(again.body.results.map((r: { status: string }) => r.status), ["DUPLICATE", "DUPLICATE", "DUPLICATE"]);
  const s = await latest(e);
  assert.equal(s.clockInSource, "OFFLINE_SYNC");
  assert.equal(s.breaks.length, 1);
  const [b] = s.breaks as [{ startedAt: string; endedAt: string; cause: string | null }];
  assert.equal(b.cause, "SCREEN_LOCK");
  // The server corrects the device clock by its offset from `sentAt` (milliseconds here), never to the upload time.
  for (const [got, want] of [[b.startedAt, t0 + H], [b.endedAt, t0 + H + 30 * M]] as const) assert.ok(Math.abs(Date.parse(got) - want) < 5_000, got);
  await accepted(old, events.map(({ type, occurredAt }) => ({ type, occurredAt })));
  assert.equal((await latest(old)).breaks[0].cause, null);
});

test("lock before shift end, never unlocked: deadline unchanged (end + 60 min); auto clock-out closes the lock break at it", async () => {
  const e = await employee();
  const end = await shiftEndedAgo(e, 2 * H);
  await accepted(e, [{ type: "CLOCK_IN", occurredAt: iso(end - 8 * H) }, { type: "BREAK_START", occurredAt: iso(end - 30 * M), cause: "SCREEN_LOCK" }]);
  await worker.sweep();
  const s = await latest(e);
  assert.equal(s.status, "CLOSED");
  assert.equal(s.clockOutAt, iso(end + H), "exactly shift end + 1 h, the lock did not move it");
  assert.equal(s.clockOutReason, "AUTOMATIC_SHIFT_END");
  assert.deepEqual([s.breaks[0].cause, s.breaks[0].endedAt], ["SCREEN_LOCK", iso(end + H)], "lock break closed at the deadline, no fabricated unlock time");
  const auto = (await db.execute({ sql: "SELECT break_ended, reason FROM auto_clock_outs WHERE employee_id = ?", args: [e.id] })).rows;
  assert.deepEqual(auto.map((a) => [Number(a.break_ended), a.reason]), [[1, "AUTOMATIC_SHIFT_END"]]);
});

test("unlocked after the automatic clock-out: the server refuses a BREAK_END, and tells the app the time up front (desktop lock-break.ts relies on both)", async () => {
  const e = await employee();
  const end = await shiftEndedAgo(e, 2 * H);
  const r = await sync(e, [{ type: "CLOCK_IN", occurredAt: iso(end - 8 * H) }]);
  assert.equal(r.body.results[0].status, "ACCEPTED");
  const s = await latest(e);
  assert.equal(s.clockOutAt, iso(end + H), "clocked out at shift end + 1 h");
  const late = await sync(e, [{ type: "BREAK_END", occurredAt: iso(Date.now() - M) }]);
  assert.equal(late.body.results[0].status, "REJECTED");
  assert.equal(late.body.current.state, "CLOCKED_OUT");
  // While the shift runs, the same answer carries the clock-out time the app compares the unlock with.
  const f = await employee();
  const later = await shiftEndedAgo(f, -H);
  const now = await sync(f, [{ type: "CLOCK_IN", occurredAt: iso(Date.now() - M) }, { type: "BREAK_START", occurredAt: iso(Date.now() - 30_000), cause: "SCREEN_LOCK" }]);
  assert.equal(now.body.current.autoClockOutAt, iso(later + H));
  assert.equal(now.body.current.session.breaks[0].cause, "SCREEN_LOCK", "and whose break it is");
  assert.equal((await api("/attendance/current", { bearer: f.bearer, device: f.device })).body.session.breaks[0].cause, "SCREEN_LOCK");
});

test("never before shift end + 1 h: 30 min after shift end, a locked employee stays clocked in", async () => {
  const e = await employee();
  const end = await shiftEndedAgo(e, 30 * M);
  await accepted(e, [{ type: "CLOCK_IN", occurredAt: iso(end - 8 * H) }, { type: "BREAK_START", occurredAt: iso(end + 5 * M), cause: "SCREEN_LOCK" }]);
  await worker.sweep();
  assert.equal((await latest(e)).status, "OPEN");
});

test("approved leave today does not exempt an open session: still auto clocked out at shift end + 1 h", async () => {
  const e = await employee();
  const end = await shiftEndedAgo(e, 2 * H);
  await accepted(e, [{ type: "CLOCK_IN", occurredAt: iso(end - 8 * H) }]);
  const day = iso(end).slice(0, 10);
  await db.execute({
    sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, 'FULL_DAY', 'APPROVED', ?, ?)",
    args: [randomUUID(), e.id, e.userId, day, day, adminId, iso(Date.now())],
  });
  await worker.sweep();
  const s = await latest(e);
  assert.deepEqual([s.status, s.clockOutAt, s.clockOutReason], ["CLOSED", iso(end + H), "AUTOMATIC_SHIFT_END"]);
});

test("isolation: an employee cannot read another employee's breaks", async () => {
  const [a, b] = [await employee(), await employee()];
  await accepted(a, [{ type: "CLOCK_IN", occurredAt: iso(Date.now() - H) }, { type: "BREAK_START", occurredAt: iso(Date.now() - M), cause: "SCREEN_LOCK" }]);
  assert.equal((await api(`/attendance/history?employeeId=${a.id}`, { bearer: b.bearer })).status, 404);
});

test("reports: separate screen-lock break minutes in monthly report, its CSV export and the summary report; break and worked totals unchanged", async () => {
  const e = await employee();
  const t0 = floorMin(Date.now() - 5 * H);
  await accepted(e, [
    { type: "CLOCK_IN", occurredAt: iso(t0) },
    { type: "BREAK_START", occurredAt: iso(t0 + H), cause: "SCREEN_LOCK" },
    { type: "BREAK_END", occurredAt: iso(t0 + H + 20 * M) },
    { type: "BREAK_START", occurredAt: iso(t0 + 2 * H) },
    { type: "BREAK_END", occurredAt: iso(t0 + 2 * H + 10 * M) },
    { type: "CLOCK_OUT", occurredAt: iso(t0 + 4 * H) },
  ]);
  const day = iso(t0).slice(0, 10);
  const code = `P0-${seq}`;
  const monthly = await api(`/attendance/monthly?month=${day.slice(0, 7)}&q=${code}`, { cookie: adminCookie });
  assert.equal(monthly.status, 200, monthly.text);
  const row = monthly.body.items.find((r: { employee: { id: string } }) => r.employee.id === e.id);
  assert.equal(row.totals.screenLockBreakMinutes, 20);
  assert.equal(row.totals.workedMinutes, 4 * 60 - 30, "worked = 4 h minus both breaks (unchanged arithmetic)");
  assert.equal(row.days.find((d: { date: string }) => d.date === day).breakMinutes, 30, "break total still includes the lock break once");
  const csv = await fetch(`${base}/api/v1/attendance/monthly/export?month=${day.slice(0, 7)}&format=csv`, { headers: { origin: ORIGIN, cookie: adminCookie } });
  assert.equal(csv.status, 200);
  const lines = (await csv.text()).replace(/^\uFEFF/, "").trim().split("\r\n").map((l) => l.split(","));
  assert.equal(lines[0]!.at(-1), "Screen-lock break minutes");
  assert.equal(lines.find((l) => l[0] === code)!.at(-1), "20");
  const summary = await api(`/attendance/summary-report?from=${day}&to=${day}&pageSize=100`, { cookie: adminCookie });
  assert.equal(summary.status, 200, summary.text);
  const s = summary.body.items.find((r: { employee: { id: string } }) => r.employee.id === e.id);
  assert.deepEqual([s.breakMinutes, s.screenLockBreakMinutes, s.workedMinutes], [30, 20, 210]);
});
