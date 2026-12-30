// Leave Management v2, attendance (contract §5, audit H-3 / M-7): half-day and short leave shape the working part of
// the day instead of turning it into ON_LEAVE; every leave read goes through the leave_ledger view (revoked leave
// drops out, imported history counts). In-process API, in-memory DB, synthetic people, fixed past dates.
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
process.env.INVITATION_MAIL_PROVIDER = "mock";
process.env.MAIL_SENDER = "IT@TFFDigital.com";
process.env.DASHBOARD_URL = "https://workfolio.example.com";

const { AppModule } = await import("../dist/app.module.js");
const { configureApp } = await import("../dist/app.setup.js");
const { DATABASE } = await import("../dist/database/database.module.js");
const { hashPassword } = await import("../dist/auth/crypto.js");
const { ShiftRemindersService } = await import("../dist/shifts/shift-reminders.service.js");
const { NotificationRulesService } = await import("../dist/notifications/notification-rules.service.js");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "leave attendance password 1";
const GENERAL = "00000000-0000-4000-8000-000000000001";

type Db = { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let app: INestApplication;
let base: string;
let db: Db;
let admin: string;
let adminId: string;
let engine: { plan: (now?: number) => Promise<number>; process: (now?: number) => Promise<void> };
let rules: { scanDay: (now: number) => Promise<void> };

async function api(path: string) {
  const res = await fetch(`${base}/api/v1${path}`, { headers: { origin: ORIGIN, cookie: admin } });
  const text = await res.text();
  return { status: res.status, text, body: (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined };
}

type Person = { id: string; user: string; device: string; code: string };
let n = 0;
async function person(o: { tz?: string; shift?: [string, string] } = {}): Promise<Person> {
  const p = { id: randomUUID(), user: randomUUID(), device: randomUUID(), code: `LA-${String(++n).padStart(2, "0")}` };
  await db.execute({ sql: "INSERT INTO users (id, email, role) VALUES (?, ?, 'EMPLOYEE')", args: [p.user, `${p.code.toLowerCase()}@example.com`] });
  await db.execute({ sql: "INSERT INTO employee_profiles (id, user_id, employee_code, full_name, timezone, created_at) VALUES (?, ?, ?, ?, ?, '2025-01-01T00:00:00.000Z')", args: [p.id, p.user, p.code, `Person ${p.code}`, o.tz ?? "UTC"] });
  await db.execute({ sql: "INSERT INTO devices (id, employee_id, device_identifier, device_name, platform) VALUES (?, ?, ?, 'Mac', 'macos')", args: [p.device, p.id, p.device] });
  if (o.shift) {
    await db.execute({
      sql: `INSERT INTO employee_shifts (employee_id, start_time, end_time, timezone, grace_minutes, auto_clock_out, workdays, updated_by, updated_at)
            VALUES (?, ?, ?, ?, 60, 0, '1234567', ?, '2025-01-01T00:00:00.000Z')`,
      args: [p.id, o.shift[0], o.shift[1], o.tz ?? "UTC", adminId],
    });
  }
  return p;
}
const clockIn = (p: Person, at: string, out: string | null = null) =>
  db.execute({ sql: "INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, clock_out_at, status) VALUES (?, ?, ?, ?, ?, ?)", args: [randomUUID(), p.id, p.device, at, out, out ? "CLOSED" : "OPEN"] });
async function leave(p: Person, date: string, portion = "FULL_DAY", times: [string, string] | null = null, end = date) {
  const id = randomUUID();
  await db.execute({
    sql: "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, '2025-01-01T00:00:00.000Z')",
    args: [id, p.id, p.user, date, end, portion, times?.[0] ?? null, times?.[1] ?? null, adminId],
  });
  return id;
}
const revoke = (leaveId: string) =>
  db.execute({ sql: "INSERT INTO leave_revocations (id, leave_request_id, kind, reason, revoked_by) VALUES (?, ?, 'REVOKED', 'synthetic revocation', ?)", args: [randomUUID(), leaveId, adminId] });
async function imported(p: Person, date: string, portion: string, status = "APPROVED") {
  const batch = randomUUID();
  await db.execute({
    sql: "INSERT INTO leave_import_batches (id, file_sha256, file_name, total_rows, imported_rows, duplicate_rows, failed_rows, created_by) VALUES (?, ?, 'history.csv', 1, 1, 0, 0, ?)",
    args: [batch, randomUUID().replace(/-/g, "").padEnd(64, "0"), adminId],
  });
  await db.execute({
    sql: "INSERT INTO leave_history_records (id, employee_id, import_batch_id, source_ref, leave_type_id, start_date, end_date, portion, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [randomUUID(), p.id, batch, `ref-${randomUUID()}`, GENERAL, date, date, portion, status],
  });
}

type Daily = { employee: { id: string }; status: string; dueAt: string | null; lateMinutes: number | null; leaveKind?: string; leave: { portion: string } | null };
const daily = async (date: string, p: Person) => {
  const r = await api(`/attendance/daily?date=${date}&q=${p.code}`);
  assert.equal(r.status, 200, r.text);
  return (r.body.items as Daily[]).find((x) => x.employee.id === p.id)!;
};

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  engine = app.get(ShiftRemindersService);
  rules = app.get(NotificationRulesService);
  adminId = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'la-admin@example.com', 'ADMIN', ?)", args: [adminId, await hashPassword(PASSWORD)] });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email: "la-admin@example.com", password: PASSWORD }) });
  admin = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  // 09:00 + 10 min grace, Monday–Friday. Default scheduled day 09:00–17:00 (mid-point 13:00) without a shift.
  await db.execute({ sql: "INSERT INTO work_schedule_policies (enabled, expected_start, grace_minutes, workdays, reason, changed_by, effective_at) VALUES (1, '09:00', 10, '12345', 'test policy', ?, '2024-01-01T00:00:00.000Z')", args: [adminId] });
});
after(() => app.close());

// Monday 16 November 2026 (UTC people unless stated).
const MON = "2026-11-16";

describe("daily status, late/absence candidates", () => {
  const p: Record<string, Person> = {};
  before(async () => {
    for (const k of ["half1", "half1Late", "half1None", "half2", "shortIn", "shortLate", "shortPm", "full", "revoked", "importedHalf", "shift", "ist"]) {
      p[k] = await person(k === "shift" ? { shift: ["09:00", "13:00"] } : k === "ist" ? { tz: "Asia/Kolkata" } : {});
    }
    await leave(p.half1!, MON, "FIRST_HALF");
    await clockIn(p.half1!, `${MON}T13:05:00.000Z`);
    await leave(p.half1Late!, MON, "FIRST_HALF");
    await clockIn(p.half1Late!, `${MON}T13:30:00.000Z`);
    await leave(p.half1None!, MON, "FIRST_HALF");
    await leave(p.half2!, MON, "SECOND_HALF");
    await clockIn(p.half2!, `${MON}T09:00:00.000Z`, `${MON}T13:00:00.000Z`);
    await leave(p.shortIn!, MON, "SHORT", ["09:00", "11:00"]);
    await clockIn(p.shortIn!, `${MON}T11:05:00.000Z`);
    await leave(p.shortLate!, MON, "SHORT", ["09:00", "10:00"]);
    await clockIn(p.shortLate!, `${MON}T10:30:00.000Z`);
    await leave(p.shortPm!, MON, "SHORT", ["15:00", "16:00"]);
    await clockIn(p.shortPm!, `${MON}T10:00:00.000Z`);
    await leave(p.full!, MON);
    await revoke(await leave(p.revoked!, MON));
    await imported(p.importedHalf!, MON, "FIRST_HALF");
    await clockIn(p.importedHalf!, `${MON}T13:00:00.000Z`);
    // Shift 09:00–13:00: first-half leave ends at 11:00 (half the shift), not 13:00.
    await leave(p.shift!, MON, "FIRST_HALF");
    await clockIn(p.shift!, `${MON}T11:05:00.000Z`);
    // IST: 09:00 = 03:30Z; short leave 09:00–10:30 IST ends 05:00Z; due 05:10Z.
    await leave(p.ist!, MON, "SHORT", ["09:00", "10:30"]);
    await clockIn(p.ist!, `${MON}T05:08:00.000Z`);
  });

  test("half-day and short leave: PRESENT/LATE/ABSENT on the working part, with the leave kind", async () => {
    const got = async (k: string) => {
      const r = await daily(MON, p[k]!);
      return [r.status, r.lateMinutes, r.dueAt, r.leaveKind ?? null];
    };
    assert.deepEqual(await got("half1"), ["PRESENT", null, `${MON}T13:10:00.000Z`, "FIRST_HALF"], "on time at mid-day");
    assert.deepEqual(await got("half1Late"), ["LATE", 30, `${MON}T13:10:00.000Z`, "FIRST_HALF"], "late from mid-day");
    assert.deepEqual(await got("half1None"), ["ABSENT", null, `${MON}T13:10:00.000Z`, "FIRST_HALF"], "no clock-in on a half day");
    assert.deepEqual(await got("half2"), ["PRESENT", null, `${MON}T09:10:00.000Z`, "SECOND_HALF"]);
    assert.deepEqual(await got("shortIn"), ["PRESENT", null, `${MON}T11:10:00.000Z`, "SHORT_LATE_ARRIVAL"], "within the short leave: not late");
    assert.deepEqual(await got("shortLate"), ["LATE", 30, `${MON}T10:10:00.000Z`, "SHORT_LATE_ARRIVAL"], "late measured from the short end");
    assert.deepEqual(await got("shortPm"), ["LATE", 60, `${MON}T09:10:00.000Z`, "SHORT_EARLY_DEPARTURE"], "probe P4: lateness no longer hidden");
    assert.deepEqual(await got("full"), ["ON_LEAVE", null, `${MON}T09:10:00.000Z`, "FULL"]);
    assert.deepEqual(await got("revoked"), ["ABSENT", null, `${MON}T09:10:00.000Z`, null], "revoked leave no longer counts");
    assert.equal((await daily(MON, p.revoked!)).leave, null);
    assert.deepEqual(await got("importedHalf"), ["PRESENT", null, `${MON}T13:10:00.000Z`, "FIRST_HALF"], "imported history counts");
    assert.deepEqual(await got("shift"), ["PRESENT", null, `${MON}T11:10:00.000Z`, "FIRST_HALF"], "half of the 4 h shift");
    assert.deepEqual(await got("ist"), ["PRESENT", null, `${MON}T05:10:00.000Z`, "SHORT_LATE_ARRIVAL"], "short-leave times are the employee's wall clock");
  });

  test("LATE_ARRIVAL / ABSENCE candidates follow the corrected status", async () => {
    for (const type of ["LATE_ARRIVAL", "ABSENCE"]) {
      await db.execute({ sql: "INSERT INTO notification_rules (id, type, mode, timezone, changed_by) VALUES (?, ?, 'DAILY_DIGEST', 'UTC', ?)", args: [randomUUID(), type, adminId] });
    }
    await rules.scanDay(Date.parse(`${MON}T20:00:00.000Z`));
    const events = new Map<string, string[]>();
    for (const r of (await db.execute({ sql: "SELECT type, employee_id FROM notification_events WHERE local_date = ?", args: [MON] })).rows) {
      events.set(String(r.employee_id), [...(events.get(String(r.employee_id)) ?? []), String(r.type)]);
    }
    const of = (k: string) => events.get(p[k]!.id) ?? [];
    for (const k of ["half1Late", "shortLate", "shortPm"]) assert.deepEqual(of(k), ["LATE_ARRIVAL"], k);
    for (const k of ["half1None", "revoked"]) assert.deepEqual(of(k), ["ABSENCE"], k);
    for (const k of ["half1", "half2", "shortIn", "full", "importedHalf", "shift"]) assert.deepEqual(of(k), [], k);
  });
});

test("monthly report and CSV export: fractional leave days, short-leave count, worked half/short days present", async () => {
  const m = await person();
  // Nov 2026: Mon 2 first half (on time at 13:05), Tue 3 short 09:00–10:00 (in 10:05), Wed 4 full day,
  // Thu 5 revoked full day (worked on time), Fri 6 imported full day, Mon 9 second half (in 09:00).
  await leave(m, "2026-11-02", "FIRST_HALF");
  await clockIn(m, "2026-11-02T13:05:00.000Z", "2026-11-02T17:00:00.000Z");
  await leave(m, "2026-11-03", "SHORT", ["09:00", "10:00"]);
  await clockIn(m, "2026-11-03T10:05:00.000Z", "2026-11-03T17:00:00.000Z");
  await leave(m, "2026-11-04");
  await revoke(await leave(m, "2026-11-05"));
  await clockIn(m, "2026-11-05T09:00:00.000Z", "2026-11-05T17:00:00.000Z");
  await imported(m, "2026-11-06", "FULL_DAY");
  await imported(m, "2026-11-10", "FULL_DAY", "REJECTED"); // not approved: does not count
  await leave(m, "2026-11-09", "SECOND_HALF");
  await clockIn(m, "2026-11-09T09:00:00.000Z", "2026-11-09T13:00:00.000Z");

  const r = await api(`/attendance/monthly?month=2026-11&q=${m.code}`);
  assert.equal(r.status, 200, r.text);
  const row = r.body.items[0] as { days: { date: string; status: string; leaveKind?: string; dueLocal: string | null }[]; totals: Record<string, number> };
  const day = (d: string) => row.days.find((x) => x.date === d)!;
  assert.deepEqual([day("2026-11-02").status, day("2026-11-02").leaveKind, day("2026-11-02").dueLocal], ["PRESENT", "FIRST_HALF", "13:10"]);
  assert.deepEqual([day("2026-11-03").status, day("2026-11-03").leaveKind, day("2026-11-03").dueLocal], ["PRESENT", "SHORT_LATE_ARRIVAL", "10:10"]);
  assert.equal(day("2026-11-04").status, "ON_LEAVE");
  assert.deepEqual([day("2026-11-05").status, day("2026-11-05").leaveKind], ["PRESENT", undefined], "revoked");
  assert.equal(day("2026-11-06").status, "ON_LEAVE", "imported");
  assert.equal(day("2026-11-10").status, "ABSENT", "imported REJECTED row");
  assert.deepEqual([day("2026-11-09").status, day("2026-11-09").leaveKind], ["PRESENT", "SECOND_HALF"]);
  const t = row.totals;
  assert.deepEqual(
    { presentDays: t.presentDays, lateDays: t.lateDays, leaveDays: t.leaveDays, halfDayLeaveCount: t.halfDayLeaveCount, shortLeaveCount: t.shortLeaveCount, workedDays: t.workedDays },
    { presentDays: 4, lateDays: 0, leaveDays: 3, halfDayLeaveCount: 2, shortLeaveCount: 1, workedDays: 4 },
  );

  const csv = await api("/attendance/monthly/export?month=2026-11");
  assert.equal(csv.status, 200, csv.text);
  const lines = csv.text.replace(/^\uFEFF/, "").trim().split("\r\n").map((l) => l.split(","));
  const header = lines[0]!;
  const mine = lines.find((l) => l[0] === m.code)!;
  assert.deepEqual(
    ["Present days", "Leave days", "Half-day leaves", "Short leaves", "2026-11-04", "2026-11-05"].map((h) => mine[header.indexOf(h)]),
    ["4", "3", "2", "1", "LV", "09:00–17:00"],
  );
});

describe("shift reminders: full suppresses, half and short move the anchor", () => {
  const D = "2026-09-15"; // Tuesday
  const anchors = async (p: Person) =>
    (await db.execute({ sql: "SELECT type, shift_start_at, shift_end_at, scheduled_at, status, skip_reason FROM shift_notifications WHERE employee_id = ? ORDER BY scheduled_at, type", args: [p.id] })).rows.map(
      (r) => `${String(r.type)}@${String(r.scheduled_at).slice(11, 16)}:${String(r.status)}${r.skip_reason ? `/${String(r.skip_reason)}` : ""}`,
    );
  const plan = (hhmm: string) => engine.plan(Date.parse(`${D}T${hhmm}:00.000Z`));
  const process = (hhmm: string) => engine.process(Date.parse(`${D}T${hhmm}:00.000Z`));
  const s: Record<string, Person> = {};
  before(async () => {
    await db.execute("UPDATE shift_notification_settings SET clock_in_reminder = 1, clock_out_reminder = 1, missed_clock_out_reminder = 0");
    for (const k of ["full", "half1", "half2", "short", "late", "revoked"]) s[k] = await person({ shift: ["09:00", "17:00"] });
    await leave(s.full!, D);
    await leave(s.half1!, D, "FIRST_HALF");
    await leave(s.half2!, D, "SECOND_HALF");
    await leave(s.short!, D, "SHORT", ["08:30", "10:30"]);
    await revoke(await leave(s.revoked!, D));
  });

  test("clock-in: FULL skipped ON_LEAVE; FIRST_HALF at mid-shift; SHORT at its end; SECOND_HALF and revoked as normal", async () => {
    await plan("08:50");
    await process("08:51");
    assert.deepEqual(await anchors(s.full!), ["CLOCK_IN_REMINDER@08:50:SKIPPED/ON_LEAVE"]);
    assert.deepEqual(await anchors(s.half1!), [], "not reminded at the normal start");
    assert.deepEqual(await anchors(s.short!), []);
    assert.deepEqual(await anchors(s.half2!), ["CLOCK_IN_REMINDER@08:50:SENT"]);
    assert.deepEqual(await anchors(s.revoked!), ["CLOCK_IN_REMINDER@08:50:SENT"], "revoked leave: reminded");
    await plan("10:20");
    await process("10:21");
    assert.deepEqual(await anchors(s.short!), ["CLOCK_IN_REMINDER@10:20:SENT"], "10 min before the short leave ends");
    await plan("12:50");
    await process("12:51");
    assert.deepEqual(await anchors(s.half1!), ["CLOCK_IN_REMINDER@12:50:SENT"], "10 min before mid-shift");
  });

  test("clock-out: SECOND_HALF moved to mid-shift, not repeated at the shift end", async () => {
    const D3 = "2026-09-22"; // a fresh day, both clocked in from 09:00
    const half2 = await person({ shift: ["09:00", "17:00"] });
    const plain = await person({ shift: ["09:00", "17:00"] });
    await leave(half2, D3, "SECOND_HALF");
    for (const p of [half2, plain]) await clockIn(p, `${D3}T09:00:00.000Z`);
    for (const t of ["12:50", "16:50"]) {
      await engine.plan(Date.parse(`${D3}T${t}:00.000Z`));
      await engine.process(Date.parse(`${D3}T${t}:30.000Z`));
    }
    assert.deepEqual(await anchors(half2), ["CLOCK_OUT_REMINDER@12:50:SENT"]);
    assert.deepEqual(await anchors(plain), ["CLOCK_OUT_REMINDER@16:50:SENT"]);
  });

  test("leave approved after the reminder was queued: the queued one is skipped, the moved one is sent", async () => {
    const D2 = "2026-09-17";
    await engine.plan(Date.parse(`${D2}T08:50:00.000Z`));
    await leave(s.late!, D2, "FIRST_HALF");
    await engine.process(Date.parse(`${D2}T08:51:00.000Z`));
    await engine.plan(Date.parse(`${D2}T12:50:00.000Z`));
    await engine.process(Date.parse(`${D2}T12:51:00.000Z`));
    const got = (await db.execute({ sql: "SELECT scheduled_at, status, skip_reason FROM shift_notifications WHERE employee_id = ? AND type = 'CLOCK_IN_REMINDER' AND occurrence_date = ? ORDER BY scheduled_at", args: [s.late!.id, D2] })).rows.map(
      (r) => `CLOCK_IN_REMINDER@${String(r.scheduled_at).slice(11, 16)}:${String(r.status)}${r.skip_reason ? `/${String(r.skip_reason)}` : ""}`,
    );
    assert.deepEqual(got, ["CLOCK_IN_REMINDER@08:50:SKIPPED/ON_LEAVE", "CLOCK_IN_REMINDER@12:50:SENT"]);
  });
});
