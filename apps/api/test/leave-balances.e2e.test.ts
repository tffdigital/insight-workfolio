// Leave types (categories, B16) and the owner entitlement (B1–B8): 1 day accrues per month, carries forward within
// the year, no borrowing, the excess is unpaid, the split is stored at approval (in-process API, in-memory DB).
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
const { addDays, localDate, DEFAULT_LEAVE_TYPE_ID } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let admin: string;

async function api(path: string, { method = "GET", body, cookie, bearer }: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text, res };
}

let seq = 0;
async function employee() {
  const n = ++seq;
  const r = await api("/employees", { method: "POST", cookie: admin, body: { email: `bal${n}@example.com`, employeeCode: `BAL-${n}`, fullName: `Balance ${n}`, timezone: "UTC" } });
  assert.equal(r.status, 201, r.text);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const login = await api("/auth/login", { method: "POST", body: { email: `bal${n}@example.com`, password: PASSWORD, client: "desktop" } });
  return { id: r.body.employee.id as string, bearer: login.body.accessToken as string };
}
const createType = async (body: object) => {
  const r = await api("/leave/types", { method: "POST", cookie: admin, body: { paid: true, yearlyAllowanceDays: null, shortHoursPerMonth: null, ...body } });
  assert.equal(r.status, 201, r.text);
  return r.body as { id: string; name: string };
};
const ask = async (who: { bearer: string }, body: object) => {
  const r = await api("/leave", { method: "POST", ...who, body });
  assert.equal(r.status, 201, r.text);
  return r.body as { id: string; leaveType: { id: string; name: string; paid: boolean } };
};
const approve = (id: string) => api(`/leave/${id}/approve`, { method: "POST", cookie: admin, body: {} });
const full = (start: string, end = start, leaveTypeId?: string) => ({ startDate: start, endDate: end, portion: "FULL_DAY", ...(leaveTypeId ? { leaveTypeId } : {}) });
const short = (date: string, startTime: string, endTime: string) => ({ startDate: date, endDate: date, portion: "SHORT", startTime, endTime });
// Dates in the current calendar month (no schedule, no holidays: every date counts 1). Month m has accrued m days.
const today = localDate(Date.now(), "UTC");
const month = today.slice(0, 7);
const m = Number(month.slice(5, 7));
const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
type Entitlement = { year: number; month: string; accruedDays: number; adjustmentDays: number; paidUsedDays: number; unpaidDays: number; availableDays: number; pendingDays: number; monthPaidDays: number; monthUnpaidDays: number; shortUsed: number; shortMinutes: number; shortRemaining: number };
const mine = async (who: { bearer: string }) => {
  const r = await api(`/leave/balances/me?month=${month}`, who);
  assert.equal(r.status, 200, r.text);
  return (r.body as { row: { entitlement: Entitlement } }).row.entitlement;
};
const revoke = (id: string, reason = "Came to work after all") => api(`/leave/${id}/revoke`, { method: "POST", cookie: admin, body: { reason } });

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, 'admin@example.com', 'ADMIN', 'SUPER_ADMIN', ?)", args: [randomUUID(), await hashPassword(PASSWORD)] });
  const login = await api("/auth/login", { method: "POST", body: { email: "admin@example.com", password: PASSWORD } });
  admin = login.res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
});
after(() => app.close());

test("admins manage types (validated, unique names, deactivate not delete, audited with before/after); employees see active types only", async () => {
  const e = await employee();
  const t = await createType({ name: "Sick", paid: true, yearlyAllowanceDays: 10 });
  assert.equal((await api("/leave/types", { method: "POST", cookie: admin, body: { name: "sick", paid: false, yearlyAllowanceDays: null, shortHoursPerMonth: null } })).status, 409, "unique name, any case");
  assert.equal((await api("/leave/types", { method: "POST", cookie: admin, body: { name: "X", paid: true, yearlyAllowanceDays: -1, shortHoursPerMonth: null } })).status, 400);
  assert.equal((await api("/leave/types", { method: "POST", bearer: e.bearer, body: { name: "Mine", paid: true, yearlyAllowanceDays: 99, shortHoursPerMonth: null } })).status, 403);
  assert.equal((await api(`/leave/types/${t.id}`, { method: "PATCH", bearer: e.bearer, body: { yearlyAllowanceDays: 99 } })).status, 403);
  const changed = await api(`/leave/types/${t.id}`, { method: "PATCH", cookie: admin, body: { yearlyAllowanceDays: 12, active: false } });
  assert.equal(changed.status, 200, changed.text);
  assert.deepEqual({ ...changed.body, id: undefined }, { id: undefined, name: "Sick", paid: true, yearlyAllowanceDays: 12, shortHoursPerMonth: null, active: false });
  assert.equal((await api(`/leave/types/${DEFAULT_LEAVE_TYPE_ID}`, { method: "PATCH", cookie: admin, body: { active: false } })).status, 400, "the default type stays active");
  assert.equal((await api(`/leave/types/${randomUUID()}`, { method: "PATCH", cookie: admin, body: { paid: false } })).status, 404);
  // M-2: every type write is audited with who, before and after.
  const audit = (await db.execute({ sql: "SELECT action, before_json, after_json FROM leave_audit WHERE leave_type_id = ? ORDER BY created_at, rowid", args: [t.id] })).rows;
  assert.deepEqual(audit.map((r) => r.action), ["TYPE_CREATED", "TYPE_CHANGED"]);
  assert.equal(JSON.parse(String(audit[1]!.before_json)).yearlyAllowanceDays, 10);
  assert.deepEqual([JSON.parse(String(audit[1]!.after_json)).yearlyAllowanceDays, JSON.parse(String(audit[1]!.after_json)).active], [12, false]);

  const adminList = (await api("/leave/types", { cookie: admin })).body as { id: string; active: boolean }[];
  assert.ok(adminList.some((x) => x.id === t.id && !x.active));
  const empList = (await api("/leave/types", { bearer: e.bearer })).body as { id: string; name: string }[];
  assert.ok(empList.some((x) => x.id === DEFAULT_LEAVE_TYPE_ID && x.name === "General"));
  assert.ok(!empList.some((x) => x.id === t.id), "inactive types are hidden from employees");
  assert.equal((await api("/leave", { method: "POST", bearer: e.bearer, body: full(addDays(today, 5), addDays(today, 5), t.id) })).status, 400, "inactive types cannot be requested");
  assert.equal((await api("/leave", { method: "POST", bearer: e.bearer, body: full(addDays(today, 5), addDays(today, 5), randomUUID()) })).status, 400);
});

test("B1/B2/B5: the month's accrued days are paid, the rest unpaid; the split is stored at approval and previewed while pending", async () => {
  const e = await employee();
  assert.deepEqual(await mine(e), { year: Number(month.slice(0, 4)), month, accruedDays: m, adjustmentDays: 0, paidUsedDays: 0, unpaidDays: 0, availableDays: m, pendingDays: 0, monthPaidDays: 0, monthUnpaidDays: 0, shortUsed: 0, shortMinutes: 0, shortRemaining: 2 });
  const r = await ask(e, full(day(1), day(m + 1)));
  assert.deepEqual(r.leaveType, { id: DEFAULT_LEAVE_TYPE_ID, name: "General", paid: false }, "no type: General");
  const pending = await api(`/leave/${r.id}`, { bearer: e.bearer });
  assert.deepEqual([pending.body.projection, pending.body.paidDays, pending.body.allocation], [{ paidDays: m, unpaidDays: 1 }, null, null]);
  assert.equal((await mine(e)).pendingDays, m + 1, "pending is shown, not deducted");
  const ok = await approve(r.id);
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual([ok.body.paidDays, ok.body.unpaidDays, ok.body.allocation, ok.body.projection], [m, 1, { paidDays: m, unpaidDays: 1, legacy: false }, null]);
  const after = await mine(e);
  assert.deepEqual([after.paidUsedDays, after.unpaidDays, after.availableDays, after.monthPaidDays, after.monthUnpaidDays, after.pendingDays], [m, 1, 0, m, 1, 0]);

  // B3: next month's accrual cannot be spent now; B6: a later approval never changes the earlier split.
  const h = await ask(e, { startDate: day(20), endDate: day(20), portion: "FIRST_HALF" });
  assert.deepEqual([(await approve(h.id)).body.paidDays, (await api(`/leave/${h.id}`, { cookie: admin })).body.unpaidDays], [0, 0.5]);
  // Revoke returns the paid days for later approvals only.
  assert.equal((await revoke(r.id, "")).status, 400, "a revoke needs a reason");
  const rv = await revoke(r.id);
  assert.equal(rv.status, 200, rv.text);
  assert.deepEqual([rv.body.status, rv.body.revokeReason, rv.body.allocation], ["REVOKED", "Came to work after all", { paidDays: m, unpaidDays: 1, legacy: false }]);
  assert.equal((await api(`/leave/${h.id}`, { cookie: admin })).body.unpaidDays, 0.5, "the half day stays unpaid");
  assert.deepEqual([(await mine(e)).availableDays, (await mine(e)).paidUsedDays], [m, 0]);
  const again = await ask(e, full(day(25)));
  assert.deepEqual([(await approve(again.id)).body.paidDays, (await mine(e)).availableDays], [1, m - 1]);
});

test("rejected, cancelled and revoked leave never uses balance; an employee cannot cancel approved leave (H-2: revoke instead)", async () => {
  const e = await employee();
  const a = await ask(e, full(day(2)));
  const b = await ask(e, full(day(3)));
  assert.equal((await api(`/leave/${a.id}/reject`, { method: "POST", cookie: admin, body: {} })).status, 200);
  assert.equal((await api(`/leave/${b.id}/cancel`, { method: "POST", bearer: e.bearer })).status, 200);
  assert.deepEqual([(await mine(e)).paidUsedDays, (await mine(e)).pendingDays], [0, 0]);
  const c = await ask(e, full(day(4)));
  await approve(c.id);
  const cancel = await api(`/leave/${c.id}/cancel`, { method: "POST", bearer: e.bearer });
  assert.equal(cancel.status, 409);
  assert.equal((await revoke(a.id)).status, 409, "only approved leave is revoked");
});

test("concurrent approvals of the last paid day: one is paid, the other unpaid (B5), never both paid", async () => {
  const e = await employee();
  if (m > 1) assert.equal((await api("/leave/adjustments", { method: "POST", cookie: admin, body: { employeeId: e.id, year: Number(month.slice(0, 4)), month: m, days: -(m - 1), reason: "Leaves exactly one day" } })).status, 201);
  assert.equal((await mine(e)).availableDays, 1);
  const [a, b] = [await ask(e, full(day(6))), await ask(e, full(day(7)))];
  const results = await Promise.all([approve(a.id), approve(b.id)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.deepEqual(results.map((r) => r.body.paidDays).sort(), [0, 1]);
  assert.deepEqual([(await mine(e)).paidUsedDays, (await mine(e)).unpaidDays, (await mine(e)).availableDays], [1, 1, 0]);
});

test("B8: short leave never uses days and is never unpaid; at most 2 per month, 120 minutes each", async () => {
  const e = await employee();
  const a = await ask(e, short(day(8), "09:00", "11:00"));
  const b = await ask(e, short(day(9), "14:00", "15:30"));
  assert.equal((await api("/leave", { method: "POST", bearer: e.bearer, body: short(day(10), "09:00", "10:00") })).status, 409, "a third short leave");
  assert.equal((await api("/leave", { method: "POST", bearer: e.bearer, body: short(day(11), "09:00", "11:01") })).status, 400, "121 minutes");
  for (const x of [a, b]) assert.deepEqual([(await approve(x.id)).body.paidDays, (await api(`/leave/${x.id}`, { cookie: admin })).body.unpaidDays], [0, 0]);
  const me = await mine(e);
  assert.deepEqual([me.paidUsedDays, me.availableDays, me.shortUsed, me.shortMinutes, me.shortRemaining], [0, m, 2, 210, 0]);
});

test("isolation: employees see only their own position; admins everyone's, each in the employee's own current month (L-3)", async () => {
  const [e1, e2] = [await employee(), await employee()];
  assert.equal((await api(`/leave/balances/me?employeeId=${e2.id}`, { bearer: e1.bearer })).status, 400, "no employeeId accepted");
  assert.equal((await api("/leave/balances", { bearer: e1.bearer })).status, 403);
  assert.equal((await api("/leave/balances/me?month=2026-13", { bearer: e1.bearer })).status, 400);
  assert.equal((await api("/leave/balances/me", { cookie: admin })).status, 403, "admin without a profile");
  const all = await api(`/leave/balances?month=${month}&q=Balance&pageSize=100`, { cookie: admin });
  assert.equal(all.status, 200, all.text);
  const ids = (all.body.items as { employee: { id: string } }[]).map((r) => r.employee.id);
  assert.ok(ids.includes(e1.id) && ids.includes(e2.id));
  assert.equal(all.body.month, month);
  assert.match(all.body.rule, /carry forward/);
  const free = await api("/leave/balances?q=Balance&pageSize=100", { cookie: admin });
  for (const r of free.body.items as { employee: { timezone: string }; entitlement: { month: string } }[]) assert.equal(r.entitlement.month, localDate(Date.now(), r.employee.timezone).slice(0, 7));
});
