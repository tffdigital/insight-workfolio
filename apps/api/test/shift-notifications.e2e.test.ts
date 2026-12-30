// Automated shift email reminders end to end (docs/features/AUTOMATED-SHIFT-EMAIL-NOTIFICATIONS.md).
// In-process API over a temp-file database (so a second instance and a restart share it), mock mail provider.
// The engine is driven by ShiftRemindersService.tick/plan/process with explicit `now` values (the timer is off
// under NODE_ENV=test). Shifts and sessions are written with raw SQL at fixed instants, so nothing depends on
// the wall clock (except the history test, whose 7-day summary is wall-clock by design).
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

const DIR = mkdtempSync(join(tmpdir(), "wf-shift-mail-"));
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL = `file:${join(DIR, "api.db")}`;
process.env.JWT_SECRET = "test-secret-test-secret-test-secret!";
process.env.INVITATION_MAIL_PROVIDER = "mock";
process.env.MAIL_SENDER = "IT@TFFDigital.com";
process.env.DASHBOARD_URL = "https://workfolio.example.com";

const { AppModule } = await import("../dist/app.module.js");
const { configureApp } = await import("../dist/app.setup.js");
const { DATABASE } = await import("../dist/database/database.module.js");
const { hashPassword } = await import("../dist/auth/crypto.js");
const { AuthService } = await import("../dist/auth/auth.service.js");
const { INVITATION_TRANSPORT } = await import("../dist/employees/invitations.js");
const { NOTIFICATION_RETRY, NOTIFICATION_MAX_ATTEMPTS } = await import("../dist/notifications/notifications.service.js");
const { ShiftRemindersService } = await import("../dist/shifts/shift-reminders.service.js");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "shift mail password 1";
const M = 60_000;
const H = 60 * M;
const DEFAULT_BACKOFF = [...NOTIFICATION_RETRY.backoffMs];

type Rows = { rows: Record<string, unknown>[] };
type Db = { execute: (q: string | { sql: string; args: unknown[] }) => Promise<Rows>; close?: () => void };
type Sent = { to: string; subject: string; text: string; html: string; messageId: string };
type Mock = { outbox: Sent[]; failNext: (kind: "transient" | "permanent", n?: number) => void };
type Engine = { tick: (now?: number) => Promise<void>; plan: (now?: number) => Promise<number>; process: (now?: number) => Promise<void> };

let app: INestApplication;
let base: string;
let db: Db;
let mock: Mock;
let engine: Engine;
let admin: { id: string; email: string; cookie: string };

async function api(path: string, { method = "GET", body, cookie }: { method?: string; body?: unknown; cookie?: string } = {}) {
  const h: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) h["content-type"] = "application/json";
  if (cookie) h.cookie = cookie;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text };
}
async function signIn(email: string) {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  assert.equal(res.status, 200, await res.text());
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

const at = (s: string) => Date.parse(s);
const iso = (ms: number) => new Date(ms).toISOString();
const addDays = (date: string, n: number) => iso(at(`${date}T00:00:00.000Z`) + n * 24 * H).slice(0, 10);
const isoWeekday = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
/** A distinct fixed date per test (UTC calendar), far from the wall clock. */
let dayN = 0;
const nextDay = () => addDays("2026-09-01", (dayN += 2));

type Emp = { id: string; userId: string; email: string; device: string; name: string };
const live: Emp[] = [];
let seq = 0;
/** An employee with a shift (raw SQL, like the restart suites). Every test retires its employees afterwards. */
async function employee(o: { start?: string; end?: string; tz?: string; workdays?: string; grace?: number; auto?: 0 | 1; email?: string; name?: string; password?: boolean; shift?: boolean } = {}, conn: Db = db): Promise<Emp> {
  const n = ++seq;
  const e: Emp = { id: randomUUID(), userId: randomUUID(), email: o.email ?? `shiftmail${n}@example.com`, device: randomUUID(), name: o.name ?? `Mail Person ${n}` };
  await conn.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, ?, 'EMPLOYEE', ?)", args: [e.userId, e.email, o.password ? await hashPassword(PASSWORD) : "x"] });
  await conn.execute({ sql: "INSERT INTO employee_profiles (id, user_id, employee_code, full_name, timezone) VALUES (?, ?, ?, ?, ?)", args: [e.id, e.userId, `SM-${n}`, e.name, o.tz ?? "UTC"] });
  await conn.execute({ sql: "INSERT INTO devices (id, employee_id, device_name, platform, device_identifier) VALUES (?, ?, 'Mac', 'macos', ?)", args: [e.device, e.id, randomUUID()] });
  if (o.shift !== false) {
    await conn.execute({
      sql: `INSERT INTO employee_shifts (employee_id, start_time, end_time, timezone, grace_minutes, auto_clock_out, workdays, updated_by, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
      args: [e.id, o.start ?? "09:00", o.end ?? "17:00", o.tz ?? "UTC", o.grace ?? 60, o.auto ?? 1, o.workdays ?? "1234567", admin.id],
    });
  }
  live.push(e);
  return e;
}
/** Attendance session at fixed instants (OPEN when `out` is omitted). */
async function session(e: Emp, inAt: string, out?: string) {
  const id = randomUUID();
  await db.execute({ sql: "INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, clock_out_at, status) VALUES (?, ?, ?, ?, ?, ?)", args: [id, e.id, e.device, inAt, out ?? null, out ? "CLOSED" : "OPEN"] });
  return id;
}
const clockOut = (sessionId: string, out: string) => db.execute({ sql: "UPDATE attendance_sessions SET clock_out_at = ?, status = 'CLOSED' WHERE id = ?", args: [out, sessionId] });
const rows = async (e: Emp) => (await db.execute({ sql: "SELECT * FROM shift_notifications WHERE employee_id = ? ORDER BY scheduled_at, created_at", args: [e.id] })).rows;
const brief = async (e: Emp) => (await rows(e)).map((r) => `${r.type}:${r.status}:${r.skip_reason ?? "-"}`);
const mails = (e: Emp, from = 0) => mock.outbox.slice(from).filter((m) => m.to === e.email);
const putSettings = (body: Record<string, boolean>, cookie = admin.cookie) =>
  api("/shift-notifications/settings", { method: "PUT", cookie, body: { clockInReminder: true, clockOutReminder: true, missedClockOutReminder: true, adminMissedClockOut: false, ...body } });

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  mock = app.get(INVITATION_TRANSPORT);
  engine = app.get(ShiftRemindersService);
  const auth = app.get(AuthService);
  auth.loginByIp.hit = () => true;
  const id = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, 'shiftmail-admin@example.com', 'ADMIN', 'SUPER_ADMIN', ?)", args: [id, await hashPassword(PASSWORD)] });
  admin = { id, email: "shiftmail-admin@example.com", cookie: "" };
  admin.cookie = await signIn(admin.email);
  // 0037 ships with every switch off: nothing is planned until an admin turns the employee reminders on.
  const initial = (await api("/shift-notifications/settings", { cookie: admin.cookie })).body as Record<string, unknown>;
  assert.deepEqual([initial.clockInReminder, initial.clockOutReminder, initial.missedClockOutReminder, initial.adminMissedClockOut], [false, false, false, false]);
  assert.equal(await engine.plan(Date.now()), 0);
  assert.equal((await putSettings({})).status, 200);
});
// Shifts repeat daily: retire each test's employees so later ticks never touch them.
afterEach(async () => {
  for (const e of live.splice(0)) await db.execute({ sql: "UPDATE users SET status = 'DISABLED' WHERE id = ?", args: [e.userId] });
  NOTIFICATION_RETRY.backoffMs = [...DEFAULT_BACKOFF];
});
after(async () => {
  await app.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe("timing and attendance checks", () => {
  test("1. clock-in reminder: nothing at start-10m-1ms, sent exactly at start-10m with local times", async () => {
    const d = nextDay();
    const e = await employee();
    await engine.tick(at(`${d}T08:49:59.999Z`));
    assert.deepEqual(await rows(e), []);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    const [r] = await rows(e);
    assert.deepEqual([r?.type, r?.status, r?.attempts, r?.occurrence_date, r?.scheduled_at], ["CLOCK_IN_REMINDER", "SENT", 1, d, `${d}T08:50:00.000Z`]);
    assert.ok(r?.sent_at && String(r.provider_message_id).startsWith("mock-"));
    const m = mails(e, from);
    assert.equal(m.length, 1);
    assert.equal(m[0]!.subject, "Reminder: your shift starts at 09:00");
    assert.match(m[0]!.text, /Your shift starts at 09:00 \(UTC\)/);
    assert.match(m[0]!.text, /Shift time: 09:00 – 17:00 \(UTC\)/);
    assert.match(m[0]!.text, /https:\/\/workfolio\.example\.com\/my\/attendance/);
  });

  test("2. already clocked in (open session) -> SKIPPED ALREADY_CLOCKED_IN, no email", async () => {
    const d = nextDay();
    const e = await employee();
    await session(e, `${d}T08:40:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:ALREADY_CLOCKED_IN"]);
    assert.equal((await rows(e))[0]!.attempts, 0, "a skip is not a send attempt");
    assert.equal(mails(e, from).length, 0);
  });

  test("2b. a closed session that started within 2 h of the start also counts as clocked in", async () => {
    const d = nextDay();
    const e = await employee();
    await session(e, `${d}T07:30:00.000Z`, `${d}T08:30:00.000Z`);
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:ALREADY_CLOCKED_IN"]);
  });

  test("2c. yesterday's closed overtime session (17:30–18:00, after the 17:00 end) does NOT suppress today's clock-in reminder", async () => {
    const d = nextDay();
    const e = await employee();
    await session(e, `${addDays(d, -1)}T09:00:00.000Z`, `${addDays(d, -1)}T17:00:00.000Z`);
    await session(e, `${addDays(d, -1)}T17:30:00.000Z`, `${addDays(d, -1)}T18:00:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SENT:-"]);
    assert.equal(mails(e, from).length, 1);
  });

  test("3. pre-end reminder sent while clocked in", async () => {
    const d = nextDay();
    const e = await employee();
    await session(e, `${d}T09:00:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T16:49:59.999Z`));
    assert.deepEqual(await rows(e), []);
    await engine.tick(at(`${d}T16:50:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_OUT_REMINDER:SENT:-"]);
    const m = mails(e, from);
    assert.equal(m.length, 1);
    assert.equal(m[0]!.subject, "Reminder: your shift ends at 17:00 — remember to clock out");
    assert.match(m[0]!.text, /Your shift ends at 17:00 \(UTC\)/);
  });

  test("4. already clocked out -> no pre-end reminder (ALREADY_CLOCKED_OUT); never clocked in -> NOT_CLOCKED_IN", async () => {
    const d = nextDay();
    const out = await employee();
    const never = await employee();
    await session(out, `${d}T09:00:00.000Z`, `${d}T16:00:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T16:50:00.000Z`));
    assert.deepEqual(await brief(out), ["CLOCK_OUT_REMINDER:SKIPPED:ALREADY_CLOCKED_OUT"]);
    assert.deepEqual(await brief(never), ["CLOCK_OUT_REMINDER:SKIPPED:NOT_CLOCKED_IN"]);
    assert.equal(mails(out, from).length + mails(never, from).length, 0);
  });

  test("5. missed clock-out at end+10m while still clocked in; auto clock-out line when ahead; skipped once auto clock-out is due", async () => {
    const d = nextDay();
    const auto = await employee({ grace: 60, auto: 1 });
    const short = await employee({ grace: 5, auto: 1 });
    const manual = await employee({ auto: 0 });
    for (const e of [auto, short, manual]) await session(e, `${d}T09:00:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T17:09:59.999Z`));
    assert.equal(mails(auto, from).length, 0);
    await engine.tick(at(`${d}T17:10:00.000Z`));
    for (const e of [auto, manual]) assert.deepEqual(await brief(e), ["MISSED_CLOCK_OUT:SENT:-"]);
    // grace 5: the automatic clock-out (17:05) is already due, so the session is being closed, not "still clocked in".
    assert.deepEqual(await brief(short), ["MISSED_CLOCK_OUT:SKIPPED:ALREADY_CLOCKED_OUT"]);
    assert.equal(mails(short, from).length, 0);
    const [a] = mails(auto, from);
    assert.equal(a!.subject, "You have not clocked out — your shift ended at 17:00");
    assert.match(a!.text, /you will be clocked out automatically at 18:00 \(UTC\)/);
    assert.match(a!.text, /Automatic clock-out: 18:00 \(UTC\)/);
    assert.doesNotMatch(mails(manual, from)[0]!.text, /automatically/, "auto clock-out off");
  });

  test("6. clocked out before end+10m -> no missed clock-out reminder (also when the clock-out lands between queue and send)", async () => {
    const d = nextDay();
    const early = await employee();
    const late = await employee();
    await session(early, `${d}T09:00:00.000Z`, `${d}T17:05:00.000Z`);
    const s = await session(late, `${d}T09:00:00.000Z`);
    const from = mock.outbox.length;
    assert.ok((await engine.plan(at(`${d}T17:10:00.000Z`))) >= 2);
    await clockOut(s, `${d}T17:10:30.000Z`);
    await engine.process(at(`${d}T17:11:00.000Z`));
    assert.deepEqual(await brief(early), ["MISSED_CLOCK_OUT:SKIPPED:ALREADY_CLOCKED_OUT"]);
    assert.deepEqual(await brief(late), ["MISSED_CLOCK_OUT:SKIPPED:ALREADY_CLOCKED_OUT"]);
    assert.equal(mails(early, from).length + mails(late, from).length, 0);
  });
});

describe("shift, leave and calendar changes", () => {
  test("7. shift changed after queueing -> stale row SHIFT_CHANGED, new key queued and sent at the new time", async () => {
    const d = nextDay();
    const e = await employee();
    assert.ok((await engine.plan(at(`${d}T08:50:00.000Z`))) >= 1);
    await db.execute({ sql: "UPDATE employee_shifts SET start_time = '10:00', updated_at = ? WHERE employee_id = ?", args: [`${d}T08:56:00.000Z`, e.id] });
    const from = mock.outbox.length;
    await engine.process(at(`${d}T08:57:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:SHIFT_CHANGED"]);
    await engine.tick(at(`${d}T09:50:00.000Z`));
    const all = await rows(e);
    assert.deepEqual(all.map((r) => `${r.status}:${r.shift_start_at}`), [`SKIPPED:${d}T09:00:00.000Z`, `SENT:${d}T10:00:00.000Z`]);
    assert.notEqual(all[0]!.idempotency_key, all[1]!.idempotency_key);
    assert.deepEqual(mails(e, from).map((m) => m.subject), ["Reminder: your shift starts at 10:00"]);
  });

  test("7b. only the end time changed after queueing -> clock-in reminder still sent, showing the current end", async () => {
    const d = nextDay();
    const e = await employee();
    assert.ok((await engine.plan(at(`${d}T08:50:00.000Z`))) >= 1);
    await db.execute({ sql: "UPDATE employee_shifts SET end_time = '18:00', updated_at = ? WHERE employee_id = ?", args: [`${d}T08:51:00.000Z`, e.id] });
    const from = mock.outbox.length;
    await engine.process(at(`${d}T08:52:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SENT:-"]);
    const m = mails(e, from);
    assert.equal(m.length, 1);
    assert.match(m[0]!.text, /Shift time: 09:00 – 18:00 \(UTC\)/);
  });

  test("8. shift removed -> SKIPPED NO_SHIFT", async () => {
    const d = nextDay();
    const e = await employee();
    await engine.plan(at(`${d}T08:50:00.000Z`));
    await db.execute({ sql: "DELETE FROM employee_shifts WHERE employee_id = ?", args: [e.id] });
    const from = mock.outbox.length;
    await engine.process(at(`${d}T08:56:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:NO_SHIFT"]);
    assert.equal(mails(e, from).length, 0);
  });

  test("9. approved full-day leave -> ON_LEAVE; holiday -> HOLIDAY; non-working day -> nothing queued; second-half leave still gets the clock-in reminder", async () => {
    const d = nextDay();
    const leave = await employee();
    const half = await employee();
    const off = await employee({ workdays: "1234567".replace(String(isoWeekday(d)), "") });
    await db.execute({ sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, 'FULL_DAY', 'APPROVED', ?, ?)", args: [randomUUID(), leave.id, leave.userId, addDays(d, -1), addDays(d, 1), admin.id, `${d}T00:00:00.000Z`] });
    await db.execute({ sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, 'SECOND_HALF', 'APPROVED', ?, ?)", args: [randomUUID(), half.id, half.userId, d, d, admin.id, `${d}T00:00:00.000Z`] });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(leave), ["CLOCK_IN_REMINDER:SKIPPED:ON_LEAVE"]);
    assert.deepEqual(await brief(half), ["CLOCK_IN_REMINDER:SENT:-"], "SECOND_HALF never suppresses the clock-in reminder (§4)");
    assert.deepEqual(await rows(off), [], "non-working day: nothing queued");
    assert.equal(mails(leave, from).length, 0);

    const h = nextDay();
    const holiday = await employee();
    const holidayId = randomUUID();
    await db.execute({ sql: "INSERT INTO holidays (id, date, name, created_by) VALUES (?, ?, 'Founders Day', ?)", args: [holidayId, h, admin.id] });
    try {
      await engine.tick(at(`${h}T08:50:00.000Z`));
      assert.deepEqual(await brief(holiday), ["CLOCK_IN_REMINDER:SKIPPED:HOLIDAY"]);
      assert.equal(mails(holiday, from).length, 0);
    } finally {
      await db.execute({ sql: "DELETE FROM holidays WHERE id = ?", args: [holidayId] });
    }
  });

  test("9b. partial-day leave (§4): FIRST_HALF suppresses clock-in; SECOND_HALF clock-out + missed; SHORT nothing; only APPROVED counts", async () => {
    const d = nextDay();
    const [first, second, short, pending, revokedLike] = [await employee(), await employee(), await employee(), await employee(), await employee()];
    const leave = (e: Emp, portion: string, status = "APPROVED", times: [string | null, string | null] = [null, null]) =>
      db.execute({
        sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        args: [randomUUID(), e.id, e.userId, d, d, portion, ...times, status, status === "PENDING" ? null : admin.id, status === "PENDING" ? null : `${d}T00:00:00.000Z`],
      });
    await leave(first, "FIRST_HALF");
    await leave(second, "SECOND_HALF");
    await leave(short, "SHORT", "APPROVED", ["08:30", "10:30"]);
    await leave(pending, "FULL_DAY", "PENDING");
    await leave(revokedLike, "FULL_DAY", "REJECTED");
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(first), ["CLOCK_IN_REMINDER:SKIPPED:ON_LEAVE"]);
    for (const e of [second, short, pending, revokedLike]) assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SENT:-"]);
    for (const e of [first, second, short]) await session(e, `${d}T09:00:00.000Z`);
    await engine.tick(at(`${d}T16:50:00.000Z`));
    await engine.tick(at(`${d}T17:10:00.000Z`));
    assert.deepEqual((await brief(first)).slice(1), ["CLOCK_OUT_REMINDER:SENT:-", "MISSED_CLOCK_OUT:SENT:-"]);
    assert.deepEqual((await brief(second)).slice(1), ["CLOCK_OUT_REMINDER:SKIPPED:ON_LEAVE", "MISSED_CLOCK_OUT:SKIPPED:ON_LEAVE"]);
    assert.deepEqual((await brief(short)).slice(1), ["CLOCK_OUT_REMINDER:SENT:-", "MISSED_CLOCK_OUT:SENT:-"]);
    assert.equal(mails(second, from).length, 1, "only the clock-in reminder");
  });

  test("10. overnight 22:00–06:00: reminders at 21:50, 05:50 and 06:10 next morning, all for the start date", async () => {
    const d = nextDay();
    const e = await employee({ start: "22:00", end: "06:00" });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T21:50:00.000Z`));
    await session(e, `${d}T22:00:00.000Z`);
    await engine.tick(at(`${addDays(d, 1)}T05:50:00.000Z`));
    await engine.tick(at(`${addDays(d, 1)}T06:10:00.000Z`));
    const all = await rows(e);
    assert.deepEqual(
      all.map((r) => [r.type, r.status, r.occurrence_date, r.scheduled_at]),
      [
        ["CLOCK_IN_REMINDER", "SENT", d, `${d}T21:50:00.000Z`],
        ["CLOCK_OUT_REMINDER", "SENT", d, `${addDays(d, 1)}T05:50:00.000Z`],
        ["MISSED_CLOCK_OUT", "SENT", d, `${addDays(d, 1)}T06:10:00.000Z`],
      ],
    );
    const m = mails(e, from);
    assert.equal(m.length, 3);
    assert.match(m[0]!.text, /Shift time: 22:00 \(\w{3} \d+ \w+\) – 06:00 \(\w{3} \d+ \w+\) \(UTC\)/);
  });

  test("11. different time zones: Asia/Kolkata and America/New_York get their reminder at their own instant, emails show local times", async () => {
    const d = "2026-11-25"; // EST (-5), IST (+5:30)
    const ist = await employee({ tz: "Asia/Kolkata", end: "18:00" });
    const ny = await employee({ tz: "America/New_York" });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T03:20:00.000Z`)); // 08:50 IST
    assert.deepEqual(await brief(ist), ["CLOCK_IN_REMINDER:SENT:-"]);
    assert.deepEqual(await rows(ny), [], "03:20Z is 22:20 EST the day before");
    await engine.tick(at(`${d}T13:50:00.000Z`)); // 08:50 EST
    assert.deepEqual(await brief(ny), ["CLOCK_IN_REMINDER:SENT:-"]);
    const [i] = mails(ist, from);
    const [n] = mails(ny, from);
    assert.equal(i!.subject, "Reminder: your shift starts at 09:00");
    assert.match(i!.text, /Shift time: 09:00 – 18:00 \(Asia\/Kolkata\)/);
    assert.equal((await rows(ist))[0]!.shift_start_at, `${d}T03:30:00.000Z`);
    assert.equal(n!.subject, "Reminder: your shift starts at 09:00");
    assert.match(n!.text, /Shift time: 09:00 – 17:00 \(America\/New_York\)/);
    assert.equal((await rows(ny))[0]!.shift_start_at, `${d}T14:00:00.000Z`);
  });
});

describe("idempotency, concurrency and recovery", () => {
  test("13. duplicate scheduler execution (tick twice, plan twice) -> one row, one email", async () => {
    const d = nextDay();
    const e = await employee();
    const now = at(`${d}T08:50:00.000Z`);
    assert.equal(await engine.plan(now), 1);
    assert.equal(await engine.plan(now), 0);
    assert.equal(await engine.plan(now + M), 0, "a later scan of the same window");
    const from = mock.outbox.length;
    await engine.tick(now);
    await engine.tick(now + M);
    await engine.tick(now + 5 * M);
    assert.equal((await rows(e)).length, 1);
    assert.equal(mails(e, from).length, 1);
  });

  test("14. concurrent workers (two API instances, Promise.all of tick/plan/process) -> exactly one email per reminder", async () => {
    const d = nextDay();
    const es = [await employee(), await employee(), await employee()];
    const second = await NestFactory.create(AppModule, { logger: false });
    await second.init();
    try {
      const engine2: Engine = second.get(ShiftRemindersService);
      const mock2: Mock = second.get(INVITATION_TRANSPORT);
      const now = at(`${d}T08:50:00.000Z`);
      const from = mock.outbox.length;
      const planned = await Promise.all([engine.plan(now), engine2.plan(now), engine.plan(now), engine2.plan(now)]);
      assert.equal(planned.reduce((a, b) => a + b, 0), 3, JSON.stringify(planned));
      await Promise.all([engine.process(now), engine.process(now), engine2.process(now), engine2.process(now), engine.tick(now), engine2.tick(now)]);
      for (const e of es) {
        assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SENT:-"]);
        assert.equal(mails(e, from).length + mock2.outbox.filter((m) => m.to === e.email).length, 1, e.email);
        assert.equal((await rows(e))[0]!.attempts, 1);
      }
    } finally {
      await second.close();
    }
  });

  test("15. restart recovery: a row queued by one instance is sent once by the next; a stale PROCESSING row is FAILED, never resent", async () => {
    const d = nextDay();
    const now = at(`${d}T08:50:00.000Z`);
    const first = await NestFactory.create(AppModule, { logger: false });
    await first.init();
    const pending = await employee();
    const stuck = await employee();
    assert.equal(await (first.get(ShiftRemindersService) as Engine).plan(now), 2);
    // `stuck` was claimed and the process died mid-send.
    await db.execute({ sql: "UPDATE shift_notifications SET status = 'PROCESSING', attempts = 1, updated_at = ? WHERE employee_id = ?", args: [iso(now), stuck.id] });
    await first.close();

    const next = await NestFactory.create(AppModule, { logger: false });
    await next.init();
    try {
      const engine2: Engine = next.get(ShiftRemindersService);
      const out: Mock = next.get(INVITATION_TRANSPORT);
      await engine2.tick(now + M);
      assert.deepEqual(await brief(pending), ["CLOCK_IN_REMINDER:SENT:-"]);
      assert.deepEqual(await brief(stuck), ["CLOCK_IN_REMINDER:PROCESSING:-"], "not stale yet: left alone");
      await engine2.tick(now + 11 * M);
      await engine2.tick(now + 12 * M);
      const [s] = await rows(stuck);
      assert.deepEqual([s!.status, s!.attempts], ["FAILED", 1]);
      assert.match(String(s!.last_error), /Interrupted while sending/);
      assert.deepEqual(out.outbox.map((m) => m.to), [pending.email], "one email in total; the interrupted one is not resent");
    } finally {
      await next.close();
    }
  });

  test("15b. the SENT write fails after the provider accepted: the row is never retried; the stale sweep closes it without a resend", async () => {
    const d = nextDay();
    const e = await employee();
    const now = at(`${d}T08:50:00.000Z`);
    await db.execute(`CREATE TRIGGER fail_sent BEFORE UPDATE ON shift_notifications WHEN NEW.status = 'SENT' AND OLD.employee_id = '${e.id}' BEGIN SELECT RAISE(ABORT, 'simulated outage'); END`);
    const from = mock.outbox.length;
    try {
      await engine.tick(now);
    } finally {
      await db.execute("DROP TRIGGER fail_sent");
    }
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:PROCESSING:-"]);
    await engine.tick(now + 11 * M);
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:PROCESSING:-"], "never re-claimed or resent");
    // The claim stamps updated_at = max(now, wall clock), so staleness is measured from the real claim time.
    await engine.process(Date.now() + 11 * M);
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:FAILED:-"]);
    assert.equal(mails(e, from).length, 1, "sent exactly once");
  });
});

describe("provider failures and retries", () => {
  test("16. permanent provider failure -> FAILED with last_error, no email", async () => {
    const d = nextDay();
    const e = await employee();
    const from = mock.outbox.length;
    mock.failNext("permanent");
    await engine.tick(at(`${d}T08:50:00.000Z`));
    const [r] = await rows(e);
    assert.deepEqual([r!.status, r!.attempts, r!.last_error, r!.sent_at], ["FAILED", 1, "Mock provider rejected the recipient", null]);
    await engine.tick(at(`${d}T09:00:00.000Z`));
    assert.equal(mails(e, from).length, 0);
    assert.equal((await rows(e)).length, 1);
  });

  test("17. transient failures retried with backoff; one delivery; attempts counted", async () => {
    const d = nextDay();
    const e = await employee();
    NOTIFICATION_RETRY.backoffMs = [60_000, 120_000, 0];
    const now = at(`${d}T08:50:00.000Z`);
    const from = mock.outbox.length;
    mock.failNext("transient", 2);
    await engine.tick(now);
    let [r] = await rows(e);
    assert.deepEqual([r!.status, r!.attempts, r!.next_attempt_at, r!.last_error], ["PENDING", 1, iso(now + 60_000), "Mock provider temporarily unavailable"]);
    await engine.tick(now + 30_000);
    assert.equal((await rows(e))[0]!.attempts, 1, "not due yet");
    await engine.tick(now + 60_000);
    [r] = await rows(e);
    assert.deepEqual([r!.status, r!.attempts, r!.next_attempt_at], ["PENDING", 2, iso(now + 180_000)]);
    await engine.tick(now + 180_000);
    [r] = await rows(e);
    assert.deepEqual([r!.status, r!.attempts, r!.last_error], ["SENT", 3, null]);
    assert.equal(mails(e, from).length, 1);
  });

  test("17b. transient failures stop at NOTIFICATION_MAX_ATTEMPTS", async () => {
    const d = nextDay();
    const e = await employee({ start: "10:00" });
    NOTIFICATION_RETRY.backoffMs = [0, 0, 0];
    const now = at(`${d}T09:50:00.000Z`);
    mock.failNext("transient", NOTIFICATION_MAX_ATTEMPTS + 2);
    try {
      for (let i = 0; i < NOTIFICATION_MAX_ATTEMPTS + 2; i++) await engine.tick(now + i * 1000);
      const [r] = await rows(e);
      assert.deepEqual([r!.status, r!.attempts], ["FAILED", NOTIFICATION_MAX_ATTEMPTS]);
    } finally {
      // drain unused scripted failures so later tests are unaffected
      (mock as unknown as { failures: unknown[] }).failures.length = 0;
    }
  });

  test("17c. a retry that runs past the window -> FAILED, skip_reason EXPIRED, last_error kept; expiry without an error stays SKIPPED", async () => {
    const d = nextDay();
    const e = await employee();
    NOTIFICATION_RETRY.backoffMs = [30 * M, 0, 0];
    const now = at(`${d}T08:50:00.000Z`);
    const from = mock.outbox.length;
    mock.failNext("transient");
    await engine.tick(now);
    await engine.tick(now + 30 * M);
    const [r] = await rows(e);
    assert.deepEqual([r!.status, r!.skip_reason, r!.last_error, r!.attempts], ["FAILED", "EXPIRED", "Mock provider temporarily unavailable", 1]);
    assert.equal(mails(e, from).length, 0);

    // Queued but never processed in its window (downtime): SKIPPED EXPIRED, no error.
    const d2 = nextDay();
    const late = await employee();
    await engine.plan(at(`${d2}T08:50:00.000Z`));
    await engine.process(at(`${d2}T09:30:00.000Z`));
    const [x] = await rows(late);
    assert.deepEqual([x!.status, x!.skip_reason, x!.last_error], ["SKIPPED", "EXPIRED", null]);
    assert.equal(mails(late, from).length, 0);
  });

  test("17d. a non-mail error inside processing (database write) is transient: retried with backoff, not FAILED", async () => {
    const d = nextDay();
    const e = await employee();
    await session(e, `${d}T08:40:00.000Z`); // already clocked in: the skip write is the DB step that fails
    NOTIFICATION_RETRY.backoffMs = [0, 0, 0];
    const now = at(`${d}T08:50:00.000Z`);
    await db.execute(`CREATE TRIGGER fail_skip BEFORE UPDATE ON shift_notifications WHEN NEW.status = 'SKIPPED' AND OLD.employee_id = '${e.id}' BEGIN SELECT RAISE(ABORT, 'database is busy'); END`);
    try {
      await engine.tick(now);
    } finally {
      await db.execute("DROP TRIGGER fail_skip");
    }
    let [r] = await rows(e);
    assert.deepEqual([r!.status, r!.attempts, r!.last_error], ["PENDING", 1, "Unexpected error while sending"], "internal error text not exposed");
    await engine.tick(now + 1000);
    [r] = await rows(e);
    assert.deepEqual([r!.status, r!.skip_reason, r!.last_error], ["SKIPPED", "ALREADY_CLOCKED_IN", "Unexpected error while sending"]);
  });

  test("19. invalid employee email -> SKIPPED INVALID_EMAIL, nothing sent", async () => {
    const d = nextDay();
    const e = await employee({ email: "not-an-email" });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:INVALID_EMAIL"]);
    assert.equal(mock.outbox.length, from);
  });
});

describe("manual corrections", () => {
  /** What CorrectionsService writes for an approved correction (append-only audit row + linked session change). */
  async function approvedCorrection(e: Emp, sessionId: string, insert: { clockInAt: string; clockOutAt: string } | null, clockOutAt?: string) {
    const cid = randomUUID();
    if (insert) {
      await db.execute({ sql: "INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, clock_out_at, status) VALUES (?, ?, ?, ?, ?, 'CLOSED')", args: [sessionId, e.id, e.device, insert.clockInAt, insert.clockOutAt] });
    }
    await db.execute({
      sql: "INSERT INTO attendance_corrections (id, attendance_session_id, requested_by, approved_by, original_values, corrected_values, reason) VALUES (?, ?, ?, ?, '{}', '{}', 'Forgot the app')",
      args: [cid, sessionId, e.userId, admin.id],
    });
    await db.execute({
      sql: `UPDATE attendance_sessions SET ${clockOutAt ? "clock_out_at = ?, status = 'CLOSED'," : ""} correction_id = ?, updated_at = ? WHERE id = ?`,
      args: [...(clockOutAt ? [clockOutAt] : []), cid, iso(Date.now()), sessionId],
    });
  }

  test("18. an approved correction before the send changes the outcome: missing clock-in -> ALREADY_CLOCKED_IN; missing clock-out -> ALREADY_CLOCKED_OUT", async () => {
    const d = nextDay();
    const a = await employee();
    const b = await employee();
    const open = await session(b, `${d}T09:00:00.000Z`);
    await engine.plan(at(`${d}T08:50:00.000Z`));
    await approvedCorrection(a, randomUUID(), { clockInAt: `${d}T08:50:00.000Z`, clockOutAt: `${d}T08:56:00.000Z` });
    await engine.plan(at(`${d}T17:10:00.000Z`));
    await approvedCorrection(b, open, null, `${d}T17:00:00.000Z`);
    const from = mock.outbox.length;
    await engine.process(at(`${d}T09:00:00.000Z`));
    await engine.process(at(`${d}T17:11:00.000Z`));
    assert.deepEqual((await brief(a))[0], "CLOCK_IN_REMINDER:SKIPPED:ALREADY_CLOCKED_IN");
    assert.deepEqual((await brief(b)).at(-1), "MISSED_CLOCK_OUT:SKIPPED:ALREADY_CLOCKED_OUT");
    assert.equal(mails(a, from).length + mails(b, from).filter((m) => /not clocked out/.test(m.subject)).length, 0);
  });
});

describe("settings API, admin notification, history, template", () => {
  test("settings RBAC: employee 403, anonymous 401, invalid 400; admin toggles; audited", async () => {
    const emp = await employee({ password: true, shift: false });
    const cookie = await signIn(emp.email);
    const def = await api("/shift-notifications/settings", { cookie: admin.cookie });
    assert.equal(def.status, 200);
    assert.deepEqual([def.body.clockInReminder, def.body.clockOutReminder, def.body.missedClockOutReminder, def.body.adminMissedClockOut], [true, true, true, false]);
    assert.equal((await api("/shift-notifications/settings", { cookie })).status, 403);
    assert.equal((await putSettings({ clockInReminder: false }, cookie)).status, 403);
    assert.equal((await api("/shift-notifications", { cookie })).status, 403);
    assert.equal((await api("/shift-notifications/settings")).status, 401);
    assert.equal((await api("/shift-notifications/settings", { method: "PUT", cookie: admin.cookie, body: { clockInReminder: false } })).status, 400);
    assert.equal((await api("/shift-notifications/settings", { method: "PUT", cookie: admin.cookie, body: { clockInReminder: false, clockOutReminder: true, missedClockOutReminder: true, adminMissedClockOut: false, extra: 1 } })).status, 400);
    assert.equal((await api("/shift-notifications/settings", { cookie: admin.cookie })).body.clockInReminder, true, "nothing changed by the rejected calls");
    const put = await putSettings({ clockInReminder: false });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.clockInReminder, false);
    assert.equal(put.body.updatedBy.email, admin.email);
    const audit = (await db.execute({ sql: "SELECT actor_user_id, metadata FROM account_audit WHERE action = 'SHIFT_NOTIFICATION_SETTINGS_UPDATED' ORDER BY rowid DESC LIMIT 1", args: [] })).rows[0];
    assert.equal(audit?.actor_user_id, admin.id);
    assert.equal(JSON.parse(String(audit!.metadata)).clockInReminder, false);
    assert.equal((await putSettings({})).status, 200);
  });

  test("disabled type: a queued row is SKIPPED DISABLED and planning queues nothing; other types unaffected", async () => {
    const d = nextDay();
    const e = await employee();
    await engine.plan(at(`${d}T08:50:00.000Z`));
    assert.equal((await putSettings({ clockInReminder: false })).status, 200);
    try {
      const from = mock.outbox.length;
      await engine.process(at(`${d}T08:56:00.000Z`));
      assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:DISABLED"]);
      const d2 = nextDay();
      assert.equal(await engine.plan(at(`${d2}T08:50:00.000Z`)), 0);
      assert.equal((await rows(e)).length, 1);
      await session(e, `${d2}T09:00:00.000Z`);
      await engine.tick(at(`${d2}T16:50:00.000Z`));
      assert.deepEqual((await brief(e)).at(-1), "CLOCK_OUT_REMINDER:SENT:-");
      assert.equal(mails(e, from).length, 1);
    } finally {
      assert.equal((await putSettings({})).status, 200);
    }
  });

  test("admin missed clock-out: switch off (default) -> no MISSING_CLOCK_OUT event; on + IMMEDIATE rule with a recipient -> one event", async () => {
    const e = await employee();
    const teamId = randomUUID();
    await db.execute({ sql: "INSERT INTO teams (id, name, created_by) VALUES (?, ?, ?)", args: [teamId, `Mail team ${teamId.slice(0, 8)}`, admin.id] });
    await db.execute({ sql: "INSERT INTO team_members (team_id, employee_id, added_by) VALUES (?, ?, ?)", args: [teamId, e.id, admin.id] });
    const rule = await api("/notifications/rules", { method: "POST", cookie: admin.cookie, body: { type: "MISSING_CLOCK_OUT", teamId, mode: "IMMEDIATE" } });
    assert.equal(rule.status, 201, rule.text);
    assert.equal((await api(`/notifications/rules/${rule.body.id}/recipients`, { method: "PUT", cookie: admin.cookie, body: { userIds: [admin.id] } })).status, 200);
    const events = async () => (await db.execute({ sql: "SELECT id, local_date FROM notification_events WHERE type = 'MISSING_CLOCK_OUT' AND employee_id = ?", args: [e.id] })).rows;

    const d1 = nextDay();
    const s1 = await session(e, `${d1}T09:00:00.000Z`);
    await engine.tick(at(`${d1}T17:10:00.000Z`));
    assert.deepEqual((await brief(e)).at(-1), "MISSED_CLOCK_OUT:SENT:-", "the employee email does not depend on the admin switch");
    assert.deepEqual(await events(), [], "switch off: nothing for admins");
    await clockOut(s1, `${d1}T17:30:00.000Z`);

    const d2 = nextDay();
    await session(e, `${d2}T09:00:00.000Z`);
    assert.equal((await putSettings({ adminMissedClockOut: true })).status, 200);
    try {
      await engine.tick(at(`${d2}T17:10:00.000Z`));
      await engine.tick(at(`${d2}T17:11:00.000Z`));
      const ev = await events();
      assert.deepEqual(ev.map((x) => x.local_date), [d2]);
      const ds = (await db.execute({ sql: "SELECT d.status, u.email FROM notification_deliveries d JOIN users u ON u.id = d.recipient_user_id WHERE d.event_id = ?", args: [String(ev[0]!.id)] })).rows;
      assert.deepEqual(ds.map((x) => x.email), [admin.email]);
    } finally {
      assert.equal((await putSettings({})).status, 200);
      await db.execute({ sql: "UPDATE notification_rules SET mode = 'OFF' WHERE id = ?", args: [rule.body.id] });
    }
  });

  test("history endpoint: rows with employee, filters, 7-day summary", async () => {
    // Wall-clock on purpose (the summary covers the last 7 days): a date two days ago, fixed 09:00 UTC shift.
    const d = iso(Date.now() - 2 * 24 * H).slice(0, 10);
    const sent = await employee();
    const skipped = await employee();
    await session(skipped, `${d}T08:30:00.000Z`);
    await engine.tick(at(`${d}T08:50:00.000Z`));
    const r = await api(`/shift-notifications?employeeId=${sent.id}`, { cookie: admin.cookie });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.total, 1);
    const [item] = r.body.items;
    assert.deepEqual(
      [item.employee.id, item.employee.fullName, item.type, item.status, item.occurrenceDate, item.attempts, item.skipReason, item.nextAttemptAt],
      [sent.id, sent.name, "CLOCK_IN_REMINDER", "SENT", d, 1, null, null],
    );
    assert.ok(item.sentAt);
    assert.deepEqual(Object.keys(r.body.summary).sort(), ["FAILED", "PENDING", "PROCESSING", "SENT", "SKIPPED"]);
    assert.ok(r.body.summary.SENT >= 1 && r.body.summary.SKIPPED >= 1, JSON.stringify(r.body.summary));
    const sk = await api(`/shift-notifications?employeeId=${skipped.id}&status=SKIPPED`, { cookie: admin.cookie });
    assert.deepEqual(sk.body.items.map((x: { skipReason: string }) => x.skipReason), ["ALREADY_CLOCKED_IN"]);
    assert.equal((await api(`/shift-notifications?employeeId=${sent.id}&status=FAILED`, { cookie: admin.cookie })).body.total, 0);
    assert.equal((await api("/shift-notifications?status=BOGUS", { cookie: admin.cookie })).status, 400);
    assert.equal((await api("/shift-notifications?pageSize=1000", { cookie: admin.cookie })).status, 400);
  });

  test("email: the name is HTML-escaped and never in the subject", async () => {
    const d = nextDay();
    const e = await employee({ name: `<script>alert("x")</script> O'Neil` });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    const [m] = mails(e, from);
    assert.ok(m);
    assert.ok(!m.html.includes("<script>"), "no raw script tag");
    assert.match(m.html, /&#60;script&#62;alert\(&#34;x&#34;\)&#60;\/script&#62; O&#39;Neil/);
    assert.ok(!/script|O'Neil|Neil/.test(m.subject), m.subject);
    assert.match(m.text, /Hi <script>/, "plain text part is not HTML");
  });
});

describe("re-arming after a shift change is undone", () => {
  const setStart = (e: Emp, start: string) => db.execute({ sql: "UPDATE employee_shifts SET start_time = ? WHERE employee_id = ?", args: [start, e.id] });

  test("a. transient failure, shift changed (SHIFT_CHANGED), changed back inside the window -> the same row is re-armed and SENT once", async () => {
    const d = nextDay();
    const e = await employee();
    NOTIFICATION_RETRY.backoffMs = [60_000, 0, 0];
    const from = mock.outbox.length;
    mock.failNext("transient");
    await engine.tick(at(`${d}T08:50:00.000Z`));
    const [first] = await rows(e);
    assert.deepEqual([first!.status, first!.attempts], ["PENDING", 1]);
    await setStart(e, "10:00");
    await engine.tick(at(`${d}T08:51:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:SHIFT_CHANGED"]);
    await setStart(e, "09:00");
    await engine.tick(at(`${d}T08:52:00.000Z`));
    const all = await rows(e);
    assert.equal(all.length, 1);
    assert.deepEqual([all[0]!.id, all[0]!.idempotency_key], [first!.id, first!.idempotency_key], "same row, same key");
    assert.deepEqual([all[0]!.status, all[0]!.skip_reason, all[0]!.attempts, all[0]!.last_error], ["SENT", null, 2, null]);
    await engine.tick(at(`${d}T08:53:00.000Z`));
    assert.equal(mails(e, from).length, 1);
  });

  test("b. shift removed (NO_SHIFT) then re-assigned with the same times inside the window -> re-armed and sent once", async () => {
    const d = nextDay();
    const e = await employee();
    await engine.plan(at(`${d}T08:50:00.000Z`));
    const [first] = await rows(e);
    await db.execute({ sql: "DELETE FROM employee_shifts WHERE employee_id = ?", args: [e.id] });
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:51:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:NO_SHIFT"]);
    await db.execute({
      sql: "INSERT INTO employee_shifts (employee_id, start_time, end_time, timezone, workdays, updated_by, updated_at) VALUES (?, '09:00', '17:00', 'UTC', '1234567', ?, ?)",
      args: [e.id, admin.id, `${d}T08:51:30.000Z`],
    });
    await engine.tick(at(`${d}T08:52:00.000Z`));
    await engine.tick(at(`${d}T08:53:00.000Z`));
    const all = await rows(e);
    assert.deepEqual(all.map((r) => [r.id, r.status]), [[first!.id, "SENT"]]);
    assert.equal(mails(e, from).length, 1);
  });

  test("c. SENT, SKIPPED for another reason (ALREADY_CLOCKED_IN, DISABLED) and FAILED rows are never re-armed", async () => {
    const d = nextDay();
    const sent = await employee(); // due 08:50
    const clocked = await employee(); // due 08:50
    const failed = await employee({ start: "09:30" }); // due 09:20
    const disabled = await employee({ start: "10:00" }); // due 09:50
    await session(clocked, `${d}T08:40:00.000Z`, `${d}T08:45:00.000Z`);
    const from = mock.outbox.length;
    await engine.tick(at(`${d}T08:50:00.000Z`));
    mock.failNext("permanent");
    await engine.tick(at(`${d}T09:20:00.000Z`));
    await engine.plan(at(`${d}T09:50:00.000Z`));
    assert.equal((await putSettings({ clockInReminder: false })).status, 200);
    try {
      await engine.process(at(`${d}T09:50:00.000Z`));
    } finally {
      assert.equal((await putSettings({})).status, 200);
    }
    const expected = {
      sent: ["CLOCK_IN_REMINDER:SENT:-"],
      clocked: ["CLOCK_IN_REMINDER:SKIPPED:ALREADY_CLOCKED_IN"],
      failed: ["CLOCK_IN_REMINDER:FAILED:-"],
      disabled: ["CLOCK_IN_REMINDER:SKIPPED:DISABLED"],
    };
    const state = async () => ({ sent: await brief(sent), clocked: await brief(clocked), failed: await brief(failed), disabled: await brief(disabled) });
    assert.deepEqual(await state(), expected);
    // Everything enabled again; later ticks inside each window re-plan the same keys: nothing is re-armed or sent.
    for (const t of ["08:51", "09:10", "09:21", "09:30", "09:51", "10:05"]) {
      assert.equal(await engine.plan(at(`${d}T${t}:00.000Z`)), 0, t);
      await engine.tick(at(`${d}T${t}:00.000Z`));
    }
    assert.deepEqual(await state(), expected);
    assert.deepEqual(mock.outbox.slice(from).map((m) => m.to), [sent.email], "one email in total");
  });

  test("d. two instances ticking after the change-back still send exactly one email", async () => {
    const d = nextDay();
    const e = await employee();
    await engine.plan(at(`${d}T08:50:00.000Z`));
    await setStart(e, "11:00");
    await engine.process(at(`${d}T08:51:00.000Z`));
    assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:SHIFT_CHANGED"]);
    await setStart(e, "09:00");
    const second = await NestFactory.create(AppModule, { logger: false });
    await second.init();
    try {
      const engine2: Engine = second.get(ShiftRemindersService);
      const mock2: Mock = second.get(INVITATION_TRANSPORT);
      const now = at(`${d}T08:52:00.000Z`);
      const from = mock.outbox.length;
      await Promise.all([engine.tick(now), engine2.tick(now), engine.plan(now), engine2.plan(now), engine.process(now), engine2.process(now)]);
      await Promise.all([engine.tick(now + M), engine2.tick(now + M)]);
      const all = await rows(e);
      assert.deepEqual(all.map((r) => r.status), ["SENT"]);
      assert.equal(mails(e, from).length + mock2.outbox.filter((m) => m.to === e.email).length, 1);
    } finally {
      await second.close();
    }
  });
});

describe("missing settings row", () => {
  const TRIGGER = "CREATE TRIGGER shift_notification_settings_no_delete BEFORE DELETE ON shift_notification_settings BEGIN SELECT RAISE(ABORT, 'settings_row_required'); END";

  test("refused by the trigger; without the row: GET all off, queued row SKIPPED DISABLED, plan queues nothing; PUT recreates it", async () => {
    await assert.rejects(db.execute("DELETE FROM shift_notification_settings"), /settings_row_required/);
    const d = nextDay();
    const e = await employee();
    await engine.plan(at(`${d}T08:50:00.000Z`));
    await db.execute("DROP TRIGGER shift_notification_settings_no_delete");
    try {
      await db.execute("DELETE FROM shift_notification_settings");
      const got = await api("/shift-notifications/settings", { cookie: admin.cookie });
      assert.equal(got.status, 200, got.text);
      assert.deepEqual([got.body.clockInReminder, got.body.clockOutReminder, got.body.missedClockOutReminder, got.body.adminMissedClockOut, got.body.updatedBy], [false, false, false, false, null]);
      const from = mock.outbox.length;
      await engine.process(at(`${d}T08:51:00.000Z`));
      assert.deepEqual(await brief(e), ["CLOCK_IN_REMINDER:SKIPPED:DISABLED"]);
      const d2 = nextDay();
      assert.equal(await engine.plan(at(`${d2}T08:50:00.000Z`)), 0);
      await engine.tick(at(`${d2}T08:50:00.000Z`));
      assert.equal((await rows(e)).length, 1, "nothing queued without the row");
      assert.equal(mails(e, from).length, 0);

      const put = await putSettings({ clockOutReminder: false });
      assert.equal(put.status, 200, put.text);
      assert.deepEqual([put.body.clockInReminder, put.body.clockOutReminder, put.body.updatedBy?.email], [true, false, admin.email]);
      assert.equal((await db.execute("SELECT count(*) AS n FROM shift_notification_settings")).rows[0]!.n, 1);
      const d3 = nextDay();
      await engine.tick(at(`${d3}T08:50:00.000Z`));
      assert.deepEqual((await brief(e)).at(-1), "CLOCK_IN_REMINDER:SENT:-", "the recreated row turns reminders back on");
    } finally {
      await db.execute("INSERT INTO shift_notification_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
      await db.execute(TRIGGER);
      assert.equal((await putSettings({})).status, 200);
    }
    await assert.rejects(db.execute("DELETE FROM shift_notification_settings"), /settings_row_required/, "trigger restored");
  });
});
