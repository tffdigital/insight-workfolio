// Leave management (docs/leave-management/IMPLEMENTATION-PLAN.md): Super Admin actions (revoke, edit, create on
// behalf, adjustments, history import), the authorization matrix, per-request and central audit, notifications,
// the month calendar and the B4 summary rule (in-process API, in-memory DB, synthetic data).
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
const { addDays, localDate } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";
const SECRET = "SECRET-MEDICAL-REASON";

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
type Who = { cookie?: string; bearer?: string };
let sa: Who & { userId: string }; // Super Admin, no employee profile
let sa2: Who & { userId: string; id: string }; // Super Admin with an employee profile
let it: Who; // plain Admin (IT)
let head: Emp; // heads a team with `member`
let member: Emp;

interface Emp { id: string; userId: string; bearer: string; code: string }

async function api(path: string, { method = "GET", body, cookie, bearer }: { method?: string; body?: unknown } & Who = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined, text };
}
const cookieLogin = async (email: string) => {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
};
async function adminUser(email: string, title: "SUPER_ADMIN" | "ADMIN") {
  const id = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, ?, 'ADMIN', ?, ?)", args: [id, email, title, await hashPassword(PASSWORD)] });
  return { userId: id, cookie: await cookieLogin(email) };
}
let seq = 0;
async function employee(timezone = "UTC"): Promise<Emp> {
  const n = ++seq;
  const code = `LM-${n}`;
  const r = await api("/employees", { method: "POST", cookie: sa.cookie, body: { email: `lm${n}@example.com`, employeeCode: code, fullName: `Leave Mgmt ${n}`, timezone } });
  assert.equal(r.status, 201, r.text);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const login = await api("/auth/login", { method: "POST", body: { email: `lm${n}@example.com`, password: PASSWORD, client: "desktop" } });
  return { id: r.body.employee.id, userId: r.body.employee.userId, bearer: login.body.accessToken, code };
}

const today = localDate(Date.now(), "UTC");
const month = today.slice(0, 7);
const m = Number(month.slice(5, 7));
const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
const full = (s: string, e = s) => ({ startDate: s, endDate: e, portion: "FULL_DAY" });
const ask = async (who: Who, body: object) => {
  const r = await api("/leave", { method: "POST", ...who, body });
  assert.equal(r.status, 201, r.text);
  return r.body as { id: string; status: string };
};
const post = (path: string, who: Who, body: object = {}) => api(path, { method: "POST", ...who, body });
const auditActions = async (requestId: string) =>
  (await db.execute({ sql: "SELECT action FROM leave_audit WHERE leave_request_id = ? ORDER BY created_at, rowid", args: [requestId] })).rows.map((r) => r.action);
const position = async (who: Who, mon = month) => {
  const r = await api(`/leave/balances/me?month=${mon}`, who);
  assert.equal(r.status, 200, r.text);
  return r.body.row.entitlement;
};

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  sa = await adminUser("sa@example.com", "SUPER_ADMIN");
  it = await adminUser("it@example.com", "ADMIN");
  const s2 = await adminUser("sa2@example.com", "SUPER_ADMIN");
  const profile = randomUUID();
  await db.execute({ sql: "INSERT INTO employee_profiles (id, user_id, employee_code, full_name, timezone) VALUES (?, ?, 'SA-2', 'Second Super Admin', 'UTC')", args: [profile, s2.userId] });
  sa2 = { ...s2, id: profile };
  head = await employee();
  member = await employee();
  const team = await api("/teams", { method: "POST", cookie: sa.cookie, body: { name: "Leave team", headUserId: head.userId } });
  assert.equal((await api(`/teams/${team.body.id}/members`, { method: "PUT", cookie: sa.cookie, body: { employeeIds: [member.id] } })).status, 200);
});
after(() => app.close());

describe("authorization (B10, B11)", () => {
  test("decisions and Super Admin writes: employee, Admin and team head 403; Super Admin allowed", async () => {
    const e = await employee();
    const r = await ask({ bearer: member.bearer }, full(day(3)));
    const writes: [string, object][] = [
      [`/leave/${r.id}/approve`, {}],
      [`/leave/${r.id}/reject`, {}],
      [`/leave/${r.id}/revoke`, { reason: "not allowed" }],
      [`/leave/${r.id}/edit`, { ...full(day(4)), reason: "not allowed" }],
      ["/leave/admin", { ...full(day(5)), employeeId: e.id, approve: false, adminReason: "not allowed" }],
      ["/leave/adjustments", { employeeId: e.id, year: 2026, month: 1, days: 1, reason: "not allowed" }],
      ["/leave/import/records", { csv: "x", dryRun: true }],
      ["/leave/import/adjustments", { csv: "x", dryRun: true }],
    ];
    for (const [path, body] of writes) {
      for (const [who, label] of [[{ bearer: e.bearer }, "employee"], [it, "Admin"], [{ bearer: head.bearer }, "team head"], [{ bearer: member.bearer }, "the employee"]] as const) {
        assert.equal((await post(path, who, body)).status, 403, `${label} ${path}`);
      }
    }
    assert.equal((await db.execute({ sql: "SELECT status FROM leave_requests WHERE id = ?", args: [r.id] })).rows[0]!.status, "PENDING");
    // Admin reads (not team heads, not employees).
    for (const path of [`/leave/${r.id}/audit`, "/leave/adjustments"]) {
      assert.equal((await api(path, it)).status, 200, `Admin ${path}`);
      assert.equal((await api(path, sa)).status, 200, `Super Admin ${path}`);
      assert.equal((await api(path, { bearer: head.bearer })).status, 403, `head ${path}`);
      assert.equal((await api(path, { bearer: e.bearer })).status, 403, `employee ${path}`);
    }
    for (const path of [`/leave/calendar?month=${month}`, `/leave/balances?month=${month}`, `/leave/summary?from=${day(1)}&to=${day(28)}`]) {
      assert.equal((await api(path, it)).status, 200, path);
      assert.equal((await api(path, { bearer: head.bearer })).status, 200, `head ${path}`);
      assert.equal((await api(path, { bearer: e.bearer })).status, 403, `employee ${path}`);
    }
    assert.equal((await post(`/leave/${r.id}/approve`, sa)).status, 200);
  });

  test("a Super Admin with an employee profile never decides, revokes, edits, records or adjusts their own (B11); another Super Admin does", async () => {
    const own = await ask({ cookie: sa2.cookie }, full(day(10)));
    for (const action of ["approve", "reject"]) {
      const r = await post(`/leave/${own.id}/${action}`, sa2);
      assert.equal(r.status, 403, r.text);
      assert.match(r.body.message, /own leave/);
    }
    assert.equal((await post(`/leave/${own.id}/edit`, sa2, { ...full(day(11)), reason: "my own" })).status, 403);
    assert.equal((await post("/leave/admin", sa2, { ...full(day(12)), employeeId: sa2.id, approve: true, adminReason: "my own" })).status, 403);
    assert.equal((await post("/leave/adjustments", sa2, { employeeId: sa2.id, year: 2026, month: 1, days: 5, reason: "my own" })).status, 403);
    assert.equal((await post(`/leave/${own.id}/approve`, sa)).status, 200, "another Super Admin");
    assert.equal((await post(`/leave/${own.id}/revoke`, sa2, { reason: "my own" })).status, 403);
    const csv = "employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason\nSA-2,2025-02-03,2025-02-03,FULL_DAY,,,APPROVED,,\n";
    const imp = await post("/leave/import/records", sa2, { csv, dryRun: true });
    assert.deepEqual([imp.status, imp.body.accepted, imp.body.errors[0]?.line], [200, 0, 2]);
    assert.match(imp.body.errors[0].message, /own leave/);
  });
});

describe("Super Admin actions", () => {
  test("revoke (H-2): approved only, reason required, audited, balance returned, employee notified without the reason", async () => {
    const e = await employee();
    const r = await ask({ bearer: e.bearer }, { ...full(day(2)), reason: SECRET });
    assert.equal((await post(`/leave/${r.id}/revoke`, sa, { reason: "Pending one" })).status, 409, "pending: cancel or reject instead");
    await post(`/leave/${r.id}/approve`, sa, { note: "Enjoy" });
    assert.equal((await position({ bearer: e.bearer })).paidUsedDays, 1);
    assert.equal((await post(`/leave/${r.id}/revoke`, sa, { reason: "x" })).status, 400, "reason of at least 3 characters");
    const rv = await post(`/leave/${r.id}/revoke`, sa, { reason: "Worked that day" });
    assert.equal(rv.status, 200, rv.text);
    assert.deepEqual(rv.body.history.map((h: { action: string }) => h.action), ["SUBMITTED", "APPROVED", "REVOKED"]);
    assert.equal(rv.body.revokedBy.id, sa.userId);
    assert.equal((await post(`/leave/${r.id}/revoke`, sa, { reason: "Twice" })).status, 409, "revoked is final");
    assert.equal((await post(`/leave/${r.id}/approve`, sa)).status, 409);
    assert.equal((await position({ bearer: e.bearer })).paidUsedDays, 0);
    assert.deepEqual(await auditActions(r.id), ["REQUESTED", "APPROVED", "REVOKED"]);
    const reason = (await db.execute({ sql: "SELECT reason, before_json, after_json FROM leave_audit WHERE leave_request_id = ? AND action = 'REVOKED'", args: [r.id] })).rows[0]!;
    assert.equal(reason.reason, "Worked that day");
    assert.deepEqual([JSON.parse(String(reason.before_json)).status, JSON.parse(String(reason.after_json)).status], ["APPROVED", "REVOKED"]);
    const events = (await db.execute({ sql: "SELECT e.type, e.description, d.recipient_role, d.recipient_user_id FROM notification_events e JOIN notification_deliveries d ON d.event_id = e.id WHERE e.dedupe_key LIKE ?", args: [`%${r.id}%`] })).rows;
    assert.deepEqual(events.filter((x) => x.type === "LEAVE_DECIDED").map((x) => [x.recipient_role, x.recipient_user_id]), [["EMPLOYEE", e.userId], ["EMPLOYEE", e.userId]], "approved, then revoked");
    assert.ok(events.every((x) => !String(x.description).includes(SECRET) && !String(x.description).includes("Worked that day")), "no reason in notifications");
  });

  test("edit (B13): supersede in one step, lineage linked both ways, approved edits re-approved with the old days released first", async () => {
    const e = await employee();
    const p = await ask({ bearer: e.bearer }, { ...full(day(2)), reason: SECRET });
    assert.equal((await post(`/leave/${p.id}/edit`, sa, full(day(3)))).status, 400, "reason required");
    const edited = await post(`/leave/${p.id}/edit`, sa, { ...full(day(3), day(4)), reason: "Moved by a day" });
    assert.equal(edited.status, 200, edited.text);
    assert.deepEqual([edited.body.status, edited.body.startDate, edited.body.endDate, edited.body.supersedesId, edited.body.reason], ["PENDING", day(3), day(4), p.id, SECRET]);
    const old = (await api(`/leave/${p.id}`, sa)).body;
    assert.deepEqual([old.status, old.supersededById, old.supersedeReason, old.supersededBy.id, old.startDate], ["SUPERSEDED", edited.body.id, "Moved by a day", sa.userId, day(2)], "the original row is never changed in place");
    assert.equal((await post(`/leave/${p.id}/edit`, sa, { ...full(day(5)), reason: "Again" })).status, 409, "superseded is final");
    assert.equal((await post(`/leave/${p.id}/cancel`, { bearer: e.bearer })).status, 409);

    // Approved, then edited: still approved, re-split after its own paid days are released (m available in month m).
    const ap = await post(`/leave/${edited.body.id}/approve`, sa);
    assert.deepEqual([ap.body.paidDays, ap.body.unpaidDays], [Math.min(2, m), Math.max(0, 2 - m)]);
    const re = await post(`/leave/${edited.body.id}/edit`, sa, { ...full(day(5), day(5 + m)), reason: "Longer trip" });
    assert.equal(re.status, 200, re.text);
    assert.deepEqual([re.body.status, re.body.paidDays, re.body.unpaidDays, re.body.decidedBy.id], ["APPROVED", m, 1, sa.userId]);
    assert.deepEqual([(await position({ bearer: e.bearer })).paidUsedDays, (await position({ bearer: e.bearer })).unpaidDays], [m, 1], "the superseded split no longer counts");
    const trail = await api(`/leave/${re.body.id}/audit`, sa);
    assert.deepEqual(trail.body.map((a: { action: string }) => a.action), ["REQUESTED", "EDITED", "APPROVED", "EDITED"], "the whole lineage");
    assert.equal(trail.body[3].reason, "Longer trip");
    assert.deepEqual([trail.body[3].before.status, trail.body[3].after.status, trail.body[3].after.paidDays], ["APPROVED", "APPROVED", m]);
    assert.ok(!JSON.stringify(trail.body).includes(SECRET), "the employee's reason is not copied into the audit");
    // Overlap and short-leave rules apply to the replacement, ignoring the row it replaces.
    const other = await ask({ bearer: e.bearer }, full(day(20)));
    assert.equal((await post(`/leave/${re.body.id}/edit`, sa, { ...full(day(19), day(20)), reason: "Clash" })).status, 409);
    assert.equal((await api(`/leave/${other.id}`, sa)).body.status, "PENDING");
  });

  test("create on behalf (B14): pending or approved at once, reason required, source ADMIN, audited; the employee may cancel a pending one", async () => {
    const e = await employee();
    const body = { ...full(day(6)), employeeId: e.id, adminReason: "Called in sick" };
    assert.equal((await post("/leave/admin", sa, { ...body, approve: true, adminReason: "" })).status, 400);
    assert.equal((await post("/leave/admin", sa, { ...body, employeeId: randomUUID(), approve: true })).status, 404);
    const a = await post("/leave/admin", sa, { ...body, approve: true });
    assert.equal(a.status, 201, a.text);
    assert.deepEqual([a.body.status, a.body.source, a.body.adminReason, a.body.paidDays, a.body.requestedBy.id, a.body.decidedBy.id], ["APPROVED", "ADMIN", "Called in sick", 1, sa.userId, sa.userId]);
    assert.deepEqual(a.body.history.map((h: { action: string }) => h.action), ["CREATED_BY_ADMIN", "APPROVED"]);
    assert.deepEqual(await auditActions(a.body.id), ["CREATED_BY_ADMIN", "APPROVED"]);
    assert.equal((await post("/leave/admin", sa, { ...body, approve: false })).status, 409, "overlaps");
    const p = await post("/leave/admin", sa, { ...body, ...full(day(7)), approve: false });
    assert.deepEqual([p.status, p.body.status], [201, "PENDING"]);
    assert.equal((await post(`/leave/${p.body.id}/cancel`, sa)).status, 403, "only the employee cancels");
    assert.equal((await post(`/leave/${p.body.id}/cancel`, { bearer: e.bearer })).body.status, "CANCELLED");
    assert.equal((await post("/leave/admin", sa, { ...body, ...full(addDays(today, 400)), approve: false })).status, 400, "the date window applies");
  });

  test("approval guards (L-5): inactive type and disabled employee refuse approval, rejecting still works; the 3rd short leave is refused at approval too", async () => {
    const e = await employee();
    const t = await api("/leave/types", { method: "POST", cookie: sa.cookie, body: { name: `Temp ${randomUUID().slice(0, 6)}`, paid: true, yearlyAllowanceDays: null, shortHoursPerMonth: null } });
    const r = await ask({ bearer: e.bearer }, { ...full(day(8)), leaveTypeId: t.body.id });
    await api(`/leave/types/${t.body.id}`, { method: "PATCH", cookie: sa.cookie, body: { active: false } });
    const refused = await post(`/leave/${r.id}/approve`, sa);
    assert.equal(refused.status, 409);
    assert.match(refused.body.message, /inactive/);
    assert.equal((await post(`/leave/${r.id}/reject`, sa)).status, 200);

    const gone = await employee();
    const g = await ask({ bearer: gone.bearer }, full(day(9)));
    await db.execute({ sql: "UPDATE users SET status = 'DISABLED' WHERE id = ?", args: [gone.userId] });
    assert.equal((await post(`/leave/${g.id}/approve`, sa)).status, 409);
    assert.equal((await post(`/leave/${g.id}/reject`, sa)).status, 200);

    // Two pending shorts in a month, then a third arrives through history import: approving the pending ones still respects B8.
    const s = await employee();
    const s1 = await ask({ bearer: s.bearer }, { startDate: day(12), endDate: day(12), portion: "SHORT", startTime: "09:00", endTime: "10:00" });
    await ask({ bearer: s.bearer }, { startDate: day(13), endDate: day(13), portion: "SHORT", startTime: "09:00", endTime: "10:00" });
    const csv = `employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason\n${s.code},${day(14)},${day(14)},SHORT,09:00,10:00,APPROVED,,\n`;
    assert.equal((await post("/leave/import/records", sa, { csv, dryRun: false })).body.accepted, 1);
    assert.equal((await post(`/leave/${s1.id}/approve`, sa)).status, 409, "would make 3 active short leaves");
  });

  test("concurrent decisions by two Super Admins: exactly one is recorded (200 + 409)", async () => {
    const e = await employee();
    const r = await ask({ bearer: e.bearer }, full(day(15)));
    const both = await Promise.all([post(`/leave/${r.id}/approve`, sa), post(`/leave/${r.id}/reject`, sa2)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
    assert.equal((await auditActions(r.id)).length, 2, "REQUESTED + exactly one decision");
  });
});

describe("adjustments and history import (B17, B18)", () => {
  test("adjustments: signed half days with a reason, append-only, listed and counted from their month", async () => {
    const e = await employee();
    const add = (b: object) => post("/leave/adjustments", sa, { employeeId: e.id, year: 2025, month: 2, days: 2.5, reason: "Opening balance", ...b });
    for (const bad of [{ days: 0 }, { days: 0.25 }, { month: 13 }, { reason: "" }, { employeeId: "nope" }]) assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
    const a = await add({});
    assert.equal(a.status, 201, a.text);
    assert.deepEqual([a.body.days, a.body.source, a.body.createdBy.id, a.body.employee.id], [2.5, "ADMIN", sa.userId, e.id]);
    await add({ month: 4, days: -1, reason: "Correction" });
    const list = await api(`/leave/adjustments?employeeId=${e.id}&year=2025`, it);
    assert.deepEqual(list.body.map((x: { month: number; days: number }) => [x.month, x.days]), [[4, -1], [2, 2.5]]);
    assert.equal((await api(`/leave/adjustments?employeeId=${e.id}&year=2024`, it)).body.length, 0);
    const jan = await position({ bearer: e.bearer }, "2025-01");
    const mar = await position({ bearer: e.bearer }, "2025-03");
    const apr = await position({ bearer: e.bearer }, "2025-04");
    assert.deepEqual([jan.availableDays, mar.availableDays, mar.adjustmentDays, apr.availableDays, apr.adjustmentDays], [1, 5.5, 2.5, 5.5, 1.5]);
    const audit = (await db.execute({ sql: "SELECT action, reason FROM leave_audit WHERE adjustment_id = ?", args: [a.body.id] })).rows;
    assert.deepEqual(audit.map((r) => [r.action, r.reason]), [["ADJUSTMENT_ADDED", "Opening balance"]]);
  });

  test("record import: dry run writes nothing; commit is all-or-nothing; splits in date order (no borrowing, carry-forward, unpaid excess)", async () => {
    const e = await employee();
    const head = "employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason\n";
    const rows = [
      `${e.code},2025-03-03,2025-03-03,FULL_DAY,,,APPROVED,General,Later in the file but dated later`,
      `${e.code},2025-01-06,2025-01-08,FULL_DAY,,,APPROVED,,"Trip, with a comma"`,
      `${e.code},2025-02-10,2025-02-10,SHORT,08:00,12:00,APPROVED,,Four hours of history`,
      `${e.code},2025-02-11,2025-02-11,FIRST_HALF,,,REJECTED,,`,
      `${e.code},2025-02-12,2025-02-12,FULL_DAY,,,CANCELLED,,`,
    ];
    const csv = head + rows.join("\n");
    const dry = await post("/leave/import/records", sa, { csv, dryRun: true });
    assert.equal(dry.status, 200, dry.text);
    assert.deepEqual([dry.body.dryRun, dry.body.accepted, dry.body.errors], [true, 5, []]);
    assert.deepEqual(dry.body.preview, [
      `${e.code} 2025-03-03 full day APPROVED (paid 1, unpaid 0)`, // Jan used 1 of its 1; Feb+Mar add 2: the 3rd of March fits
      `${e.code} 2025-01-06–2025-01-08 full day APPROVED (paid 1, unpaid 2)`, // January accrued 1 only
      `${e.code} 2025-02-10 08:00–12:00 APPROVED`,
      `${e.code} 2025-02-11 first half REJECTED`,
      `${e.code} 2025-02-12 full day CANCELLED`,
    ]);
    assert.equal(Number((await db.execute({ sql: "SELECT count(*) AS n FROM leave_requests WHERE employee_id = ?", args: [e.id] })).rows[0]!.n), 0, "dry run wrote nothing");

    const bad = await post("/leave/import/records", sa, { csv: `${csv}\nNOPE-1,2025-04-01,2025-04-01,FULL_DAY,,,APPROVED,,\n${e.code},2025-01-07,2025-01-07,FULL_DAY,,,APPROVED,,\n${e.code},2025-04-02,2025-04-02,FULL_DAY,,,PENDING,,\n${e.code},2025-04-03`, dryRun: false });
    assert.deepEqual([bad.status, bad.body.accepted, bad.body.preview], [200, 0, []]);
    assert.deepEqual(bad.body.errors.map((x: { line: number }) => x.line), [7, 8, 9, 10]);
    assert.match(bad.body.errors[0].message, /Unknown employee code NOPE-1/);
    assert.match(bad.body.errors[1].message, /Overlaps line 3/);
    assert.match(bad.body.errors[2].message, /status/);
    assert.match(bad.body.errors[3].message, /columns/);
    assert.equal(Number((await db.execute({ sql: "SELECT count(*) AS n FROM leave_requests WHERE employee_id = ?", args: [e.id] })).rows[0]!.n), 0, "all or nothing");
    assert.equal((await post("/leave/import/records", sa, { csv: "not,a,header\n1,2,3", dryRun: true })).body.errors[0].line, 1);
    assert.equal((await post("/leave/import/records", sa, { csv: "", dryRun: true })).status, 400);

    const done = await post("/leave/import/records", sa, { csv, dryRun: false });
    assert.deepEqual([done.body.dryRun, done.body.accepted, done.body.errors], [false, 5, []]);
    const stored = (await db.execute({ sql: "SELECT start_date, status, source, paid_days, unpaid_days, decided_by, admin_reason FROM leave_requests WHERE employee_id = ? ORDER BY start_date", args: [e.id] })).rows;
    assert.deepEqual(stored.map((r) => [r.start_date, r.status, r.source, r.paid_days, r.unpaid_days]), [
      ["2025-01-06", "APPROVED", "IMPORT", 1, 2], ["2025-02-10", "APPROVED", "IMPORT", 0, 0], ["2025-02-11", "REJECTED", "IMPORT", null, null],
      ["2025-02-12", "CANCELLED", "IMPORT", null, null], ["2025-03-03", "APPROVED", "IMPORT", 1, 0],
    ]);
    assert.ok(stored.every((r) => r.decided_by === sa.userId && r.admin_reason === "History import"));
    assert.equal((await db.execute({ sql: "SELECT count(*) AS n FROM leave_audit WHERE employee_id = ? AND action = 'IMPORTED'", args: [e.id] })).rows[0]!.n, 5);
    const mar = await position({ bearer: e.bearer }, "2025-03");
    assert.deepEqual([mar.accruedDays, mar.paidUsedDays, mar.unpaidDays, mar.availableDays], [3, 2, 2, 1]);
    assert.equal((await position({ bearer: e.bearer }, "2025-12")).availableDays, 10, "carry-forward to December");
    assert.equal((await position({ bearer: e.bearer }, "2026-01")).availableDays, 1, "reset on 1 January");
    // Re-importing the same approved rows overlaps what is now recorded.
    assert.match((await post("/leave/import/records", sa, { csv, dryRun: true })).body.errors[0].message, /Overlaps a recorded approved request/);
  });

  test("adjustment import: dry run vs commit, line-numbered errors", async () => {
    const e = await employee();
    const csv = `employee_code,year,month,days,reason\n${e.code},2025,1,2.5,Opening balance\n${e.code},2025,3,-1,"Correction, ticket 7"\n`;
    const dry = await post("/leave/import/adjustments", sa, { csv, dryRun: true });
    assert.deepEqual([dry.body.accepted, dry.body.preview], [2, [`${e.code} 2025-01 +2.5 days`, `${e.code} 2025-03 -1 day`]]);
    assert.equal((await api(`/leave/adjustments?employeeId=${e.id}`, sa)).body.length, 0);
    const bad = await post("/leave/import/adjustments", sa, { csv: `${csv}NOPE-9,2025,1,1,Who\n${e.code},2025,1,0,Zero\n`, dryRun: false });
    assert.deepEqual([bad.body.accepted, bad.body.errors.map((x: { line: number }) => x.line)], [0, [4, 5]]);
    assert.equal((await post("/leave/import/adjustments", sa, { csv, dryRun: false })).body.accepted, 2);
    const list = (await api(`/leave/adjustments?employeeId=${e.id}`, sa)).body;
    assert.deepEqual(list.map((a: { days: number; source: string }) => [a.days, a.source]), [[-1, "IMPORT"], [2.5, "IMPORT"]]);
    assert.equal((await position({ bearer: e.bearer }, "2025-03")).availableDays, 4.5);
  });
});

describe("audit, notifications, calendar and summary", () => {
  test("every action writes leave_audit in the same transaction; the central /audit shows it; reading another's leave is auditRead", async () => {
    const e = await employee();
    const r = await ask({ bearer: e.bearer }, { ...full(day(16)), reason: SECRET });
    const c = await ask({ bearer: e.bearer }, full(day(17)));
    await post(`/leave/${c.id}/cancel`, { bearer: e.bearer });
    await post(`/leave/${r.id}/reject`, sa, { note: "Busy week" });
    assert.deepEqual(await auditActions(r.id), ["REQUESTED", "REJECTED"]);
    assert.deepEqual(await auditActions(c.id), ["REQUESTED", "CANCELLED"]);
    const central = await api(`/audit?from=${addDays(today, -1)}&to=${addDays(today, 1)}&source=LEAVE&pageSize=200`, sa);
    assert.equal(central.status, 200, central.text);
    const mine = central.body.items.filter((x: { resource: { id: string } | null }) => x.resource?.id === r.id);
    assert.deepEqual(mine.map((x: { action: string }) => x.action).sort(), ["LEAVE_REJECTED", "LEAVE_REQUESTED"]);
    const rejected = mine.find((x: { action: string }) => x.action === "LEAVE_REJECTED");
    assert.deepEqual([rejected.target.userId, rejected.reason, rejected.details.status, rejected.details.previousStatus], [e.userId, "Busy week", "REJECTED", "PENDING"]);
    assert.ok(!central.text.includes(SECRET), "the employee's reason never reaches the audit trail");

    const views = async () => Number((await db.execute({ sql: "SELECT count(*) AS n FROM account_audit WHERE action = 'EMPLOYEE_LEAVE_VIEWED' AND target_user_id = ?", args: [e.userId] })).rows[0]!.n);
    const before = await views();
    await api(`/leave/${r.id}`, { bearer: e.bearer });
    assert.equal(await views(), before, "own reads are not audited");
    await api(`/leave/${r.id}`, it);
    assert.equal(await views(), before + 1, "an admin opening someone's request is");
  });

  test("notifications (B19): LEAVE_REQUESTED to every active Super Admin, LEAVE_DECIDED to the employee, never the reason", async () => {
    const e = await employee();
    const r = await ask({ bearer: e.bearer }, { ...full(day(18)), reason: SECRET });
    const deliveries = async (type: string) =>
      (await db.execute({ sql: "SELECT e.description, d.recipient_role, d.recipient_user_id FROM notification_events e JOIN notification_deliveries d ON d.event_id = e.id WHERE e.type = ? AND e.dedupe_key LIKE ? ORDER BY d.recipient_user_id", args: [type, `%${r.id}%`] })).rows;
    const asked = await deliveries("LEAVE_REQUESTED");
    assert.deepEqual(asked.map((x) => [x.recipient_role, x.recipient_user_id]), [sa.userId, sa2.userId].sort().map((id) => ["SUPER_ADMIN", id]), "both Super Admins, not IT");
    assert.match(String(asked[0]!.description), new RegExp(e.code));
    await post(`/leave/${r.id}/approve`, sa, { note: "Note for the file" });
    const decided = await deliveries("LEAVE_DECIDED");
    assert.deepEqual(decided.map((x) => [x.recipient_role, x.recipient_user_id]), [["EMPLOYEE", e.userId]]);
    assert.ok([...asked, ...decided].every((x) => !String(x.description).includes(SECRET) && !String(x.description).includes("Note for the file")));
  });

  test("calendar (R7): the month's days, entries per date, non-workdays, holidays and the position; scoped; /me is own", async () => {
    const e = await employee();
    await api("/holidays", { method: "POST", cookie: sa.cookie, body: { date: day(27), name: "Calendar test holiday" } });
    const a = await ask({ bearer: e.bearer }, full(day(21), day(22)));
    await post(`/leave/${a.id}/approve`, sa);
    await ask({ bearer: e.bearer }, { startDate: day(23), endDate: day(23), portion: "SHORT", startTime: "10:00", endTime: "11:00" });
    const cal = await api(`/leave/calendar?month=${month}&q=${e.code}`, it);
    assert.equal(cal.status, 200, cal.text);
    assert.equal(cal.body.days.length, Number(new Date(Date.UTC(Number(month.slice(0, 4)), m, 0)).getUTCDate()));
    assert.deepEqual(cal.body.days.find((d: { date: string }) => d.date === day(27)).holiday, "Calendar test holiday");
    assert.equal(cal.body.days[0].weekday, new Date(`${day(1)}T00:00:00Z`).getUTCDay() || 7);
    const row = cal.body.items[0];
    assert.equal(row.employee.id, e.id);
    assert.deepEqual(row.entries.map((x: { date: string; status: string; portion: string }) => [x.date, x.status, x.portion]), [[day(21), "APPROVED", "FULL_DAY"], [day(22), "APPROVED", "FULL_DAY"], [day(23), "PENDING", "SHORT"]]);
    assert.deepEqual(row.nonWorkdays, [], "no schedule enabled");
    assert.deepEqual([row.entitlement.monthPaidDays, row.entitlement.shortUsed, row.entitlement.shortRemaining], [Math.min(2, m), 1, 1]);
    const approvedOnly = await api(`/leave/calendar?month=${month}&q=${e.code}&status=APPROVED`, it);
    assert.equal(approvedOnly.body.items[0].entries.length, 2);
    const me = await api(`/leave/calendar/me?month=${month}`, { bearer: e.bearer });
    assert.deepEqual([me.status, me.body.row.employee.id, me.body.row.entries.length], [200, e.id, 3]);
    assert.equal((await api(`/leave/calendar/me?month=${month}&employeeId=${member.id}`, { bearer: e.bearer })).status, 400);
    const heads = await api(`/leave/calendar?month=${month}&pageSize=100`, { bearer: head.bearer });
    assert.deepEqual(heads.body.items.map((x: { employee: { id: string } }) => x.employee.id), [member.id], "a head sees their team only");
    assert.equal((await api("/leave/calendar?month=2026-13", it)).status, 400);
  });

  test("summary uses the B4 day rule (M-6): holidays count 0, like balances", async () => {
    const e = await employee();
    await api("/holidays", { method: "POST", cookie: sa.cookie, body: { date: day(25), name: "Summary holiday" } });
    const r = await ask({ bearer: e.bearer }, full(day(24), day(26)));
    await post(`/leave/${r.id}/approve`, sa);
    const s = await api(`/leave/summary/me?from=${day(1)}&to=${day(28)}`, { bearer: e.bearer });
    assert.deepEqual([s.body.row.byStatus.APPROVED.fullDays, s.body.row.byStatus.APPROVED.days], [2, 2]);
    assert.equal(s.body.meta.balancesConfigured, undefined);
  });

  test("list filters: month and status; pending requests carry the same projection in the list as in the detail", async () => {
    const e = await employee();
    await ask({ bearer: e.bearer }, full(day(1)));
    const next = addDays(`${month}-28`, 10);
    await ask({ bearer: e.bearer }, full(next));
    const inMonth = await api(`/leave?employeeId=${e.id}&month=${month}`, sa);
    assert.deepEqual(inMonth.body.items.map((x: { startDate: string }) => x.startDate), [day(1)]);
    assert.equal((await api(`/leave?employeeId=${e.id}&month=${next.slice(0, 7)}`, sa)).body.total, 1);
    assert.equal((await api(`/leave?employeeId=${e.id}&status=APPROVED`, sa)).body.total, 0);
    assert.equal((await api("/leave?month=2026-1", sa)).status, 400);
    const listed = inMonth.body.items[0];
    assert.ok(listed.projection, "pending requests in a list carry the B5 preview (UI shows it on cards and history)");
    assert.deepEqual(listed.projection, (await api(`/leave/${listed.id}`, sa)).body.projection);
    assert.equal(listed.projection.paidDays + listed.projection.unpaidDays > 0 || listed.projection.paidDays === 0, true);
  });
});
