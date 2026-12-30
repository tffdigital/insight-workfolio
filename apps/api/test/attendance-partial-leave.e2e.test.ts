// Partial-day leave in attendance (IMPLEMENTATION-PLAN §4, audit H-3): GET /attendance/daily, /attendance/monthly,
// /attendance/monthly/export and /attendance/late. In-process API, in-memory DB, synthetic people; approved leave
// rows are inserted directly so this does not depend on the leave API.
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

const ORIGIN = "http://localhost:3000";
const PASSWORD = "partial leave password 1";
const H = 3_600_000;

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let admin: string;
let adminId: string;

async function api(path: string) {
  const res = await fetch(`${base}/api/v1${path}`, { headers: { origin: ORIGIN, cookie: admin } });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return { text, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
}

type Person = { id: string; user: string; device: string; code: string };
let n = 0;
async function person(timezone: string): Promise<Person> {
  const [user, id, device, code] = [randomUUID(), randomUUID(), randomUUID(), `PL-${++n}`];
  await db.execute({ sql: "INSERT INTO users (id, email, role, status) VALUES (?, ?, 'EMPLOYEE', 'ACTIVE')", args: [user, `pl${n}@example.com`] });
  await db.execute({
    sql: "INSERT INTO employee_profiles (id, user_id, employee_code, full_name, timezone, created_at) VALUES (?, ?, ?, ?, ?, '2025-12-01T00:00:00.000Z')",
    args: [id, user, code, `Partial ${n}`, timezone],
  });
  await db.execute({ sql: "INSERT INTO devices (id, employee_id, device_identifier, device_name, platform) VALUES (?, ?, ?, 'Mac', 'macos')", args: [device, id, device] });
  return { id, user, device, code };
}
/** Local wall time in a fixed-offset zone → UTC ISO. */
const local = (date: string, hhmm: string, offsetMin: number) => new Date(Date.parse(`${date}T${hhmm}:00Z`) - offsetMin * 60_000).toISOString();
const clockIn = (p: Person, at: string) =>
  db.execute({ sql: "INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, clock_out_at, status) VALUES (?, ?, ?, ?, ?, 'CLOSED')", args: [randomUUID(), p.id, p.device, at, new Date(Date.parse(at) + H).toISOString()] });
const leave = (p: Person, date: string, portion: string, status = "APPROVED", times: [string | null, string | null] = [null, null]) =>
  db.execute({
    sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [randomUUID(), p.id, p.user, date, date, portion, ...times, status, status === "PENDING" ? null : adminId, status === "PENDING" ? null : "2026-02-01T00:00:00.000Z"],
  });

type Row = { employee: { id: string }; status: string; lateMinutes: number | null; dueAt: string | null; leaveFraction: number; leave: { portion: string } | null };
const daily = async (date: string) => (await api(`/attendance/daily?date=${date}&pageSize=100`)).body as { items: Row[]; summary: Record<string, number> };
const rowOf = (items: Row[], p: Person) => items.find((i) => i.employee.id === p.id)!;

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  adminId = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'pl-admin@example.com', 'ADMIN', ?)", args: [adminId, await hashPassword(PASSWORD)] });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email: "pl-admin@example.com", password: PASSWORD }) });
  admin = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  // 09:00 + 15 min grace, Monday–Friday, in force long before March 2026.
  await db.execute({ sql: "INSERT INTO work_schedule_policies (enabled, expected_start, grace_minutes, workdays, reason, changed_by, effective_at) VALUES (1, '09:00', 15, '12345', 'test policy', ?, '2025-01-01T00:00:00.000Z')", args: [adminId] });
});
after(() => app.close());

// Monday 2026-03-02, in a positive (+05:30) and a negative (−05:00) DST-free zone.
for (const [tz, off] of [["Asia/Kolkata", 330], ["America/Bogota", -300]] as const) {
  test(`daily (${tz}): short leave + late → LATE; first half + late → PRESENT; second half, no clock-in → ABSENT 0.5; only APPROVED counts`, async () => {
    const d = "2026-03-02";
    const shortPm = await person(tz);
    const shortAm = await person(tz);
    const firstHalf = await person(tz);
    const secondHalf = await person(tz);
    const halves = await person(tz);
    const pending = await person(tz);
    await leave(shortPm, d, "SHORT", "APPROVED", ["15:00", "16:00"]);
    await clockIn(shortPm, local(d, "11:00", off));
    await leave(shortAm, d, "SHORT", "APPROVED", ["08:30", "10:00"]);
    await clockIn(shortAm, local(d, "10:25", off));
    await leave(firstHalf, d, "FIRST_HALF");
    await clockIn(firstHalf, local(d, "13:30", off));
    await leave(secondHalf, d, "SECOND_HALF");
    await leave(halves, d, "FIRST_HALF");
    await leave(halves, d, "SECOND_HALF");
    await leave(pending, d, "FULL_DAY", "PENDING");
    await leave(pending, d, "FULL_DAY", "REJECTED");
    await clockIn(pending, local(d, "09:40", off));

    const { items } = await daily(d);
    const pick = (p: Person) => {
      const r = rowOf(items, p);
      return { status: r.status, lateMinutes: r.lateMinutes, leaveFraction: r.leaveFraction, portion: r.leave?.portion ?? null };
    };
    assert.deepEqual(pick(shortPm), { status: "LATE", lateMinutes: 120, leaveFraction: 0, portion: "SHORT" }, "H-3: a 1 h afternoon short leave no longer hides LATE");
    assert.deepEqual(pick(shortAm), { status: "LATE", lateMinutes: 25, leaveFraction: 0, portion: "SHORT" }, "late measured from the short end");
    assert.equal(rowOf(items, shortAm).dueAt, local(d, "10:15", off));
    assert.deepEqual(pick(firstHalf), { status: "PRESENT", lateMinutes: null, leaveFraction: 0.5, portion: "FIRST_HALF" });
    assert.deepEqual(pick(secondHalf), { status: "ABSENT", lateMinutes: null, leaveFraction: 0.5, portion: "SECOND_HALF" });
    assert.deepEqual(pick(halves), { status: "ON_LEAVE", lateMinutes: null, leaveFraction: 1, portion: "FIRST_HALF" });
    assert.deepEqual(pick(pending), { status: "LATE", lateMinutes: 40, leaveFraction: 0, portion: null }, "PENDING / REJECTED never affect attendance");
  });
}

test("monthly totals, late list and export carry fractional leave and absence (Asia/Kolkata, March 2026)", async () => {
  const p = await person("Asia/Kolkata");
  const ist = (d: string, t: string) => local(d, t, 330);
  await leave(p, "2026-03-02", "SHORT", "APPROVED", ["09:00", "10:00"]);
  await clockIn(p, ist("2026-03-02", "10:20")); // LATE 20 from the short end
  await leave(p, "2026-03-03", "FIRST_HALF");
  await clockIn(p, ist("2026-03-03", "14:00")); // PRESENT, 0.5 leave
  await leave(p, "2026-03-04", "SECOND_HALF"); // ABSENT, 0.5 leave + 0.5 absent
  await leave(p, "2026-03-05", "FIRST_HALF");
  await leave(p, "2026-03-05", "SECOND_HALF"); // full day
  await leave(p, "2026-03-09", "SHORT", "APPROVED", ["15:00", "16:30"]);
  await clockIn(p, ist("2026-03-09", "09:05")); // PRESENT; 90 short minutes
  await leave(p, "2026-03-10", "FULL_DAY", "PENDING"); // ignored → ABSENT

  const m = (await api(`/attendance/monthly?month=2026-03&q=${p.code}`)).body as { items: { days: { date: string; status: string; leaveFraction: number; dueLocal: string | null; lateMinutes: number | null }[]; totals: Record<string, number> }[] };
  const [row] = m.items;
  const day = (d: string) => row!.days.find((x) => x.date === d)!;
  assert.deepEqual([day("2026-03-02").status, day("2026-03-02").lateMinutes, day("2026-03-02").dueLocal], ["LATE", 20, "10:15"]);
  assert.deepEqual([day("2026-03-03").status, day("2026-03-03").leaveFraction], ["PRESENT", 0.5]);
  assert.deepEqual([day("2026-03-04").status, day("2026-03-04").leaveFraction], ["ABSENT", 0.5]);
  assert.equal(day("2026-03-05").status, "ON_LEAVE");
  assert.equal(day("2026-03-10").status, "ABSENT");
  // 22 weekdays: 3 attended (1 late), 03-05 on leave, 03-04 half absent, 17 other weekdays absent.
  const totals = { ...row!.totals, workedMinutes: 0, overtimeMinutes: 0 };
  assert.deepEqual(totals, { workedMinutes: 0, overtimeMinutes: 0, workedDays: 3, presentDays: 3, lateDays: 1, absentDays: 17.5, leaveDays: 2, holidayDays: 0, shortLeaveMinutes: 150 });

  const late = (await api(`/attendance/late?from=2026-03-01&to=2026-03-31&pageSize=100`)).body as { items: { employee: { id: string }; date: string; dueLocal: string; lateMinutes: number }[] };
  assert.deepEqual(late.items.filter((x) => x.employee.id === p.id).map((x) => [x.date, x.dueLocal, x.lateMinutes]), [["2026-03-02", "10:15", 20]]);

  const csv = (await api("/attendance/monthly/export?month=2026-03&format=csv")).text.trim().split(/\r?\n/);
  const cells = (line: string) => line.split(",").map((c) => c.replace(/^"|"$/g, ""));
  const header = cells(csv[0]!);
  const mine = cells(csv.find((l) => l.startsWith(p.code) || l.startsWith(`"${p.code}"`))!);
  assert.equal(mine[header.indexOf("Leave days")], "2");
  assert.equal(mine[header.indexOf("Absent days")], "17.5");
  assert.equal(mine[header.indexOf("Short leave minutes")], "150");
});
