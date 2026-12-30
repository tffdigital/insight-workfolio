// F-01: approved leave keeps the paid/unpaid split stored at approval (split_by_month). Later holiday or work-schedule
// changes, made by a plain Admin, never refund, reclassify or re-split it; only revoke and edit (Super Admin, with a
// reason and a leave_audit row) give days back, exactly as stored. In-process API, in-memory DB, synthetic users.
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
const { localDate } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
type Who = { cookie?: string; bearer?: string };
let sa: Who; // Super Admin
let it: Who; // plain Admin: holidays:manage and settings:manage, no leave decisions
interface Emp { id: string; bearer: string; code: string }

async function api(path: string, { method = "GET", body, cookie, bearer }: { method?: string; body?: unknown } & Who = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined, text };
}
async function adminUser(email: string, title: "SUPER_ADMIN" | "ADMIN"): Promise<Who> {
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, ?, 'ADMIN', ?, ?)", args: [randomUUID(), email, title, await hashPassword(PASSWORD)] });
  const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  return { cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}
let seq = 0;
async function employee(): Promise<Emp> {
  const n = ++seq;
  const code = `F01-${n}`;
  const r = await api("/employees", { method: "POST", cookie: sa.cookie, body: { email: `f01-${n}@example.com`, employeeCode: code, fullName: `F01 ${n}`, timezone: "UTC" } });
  assert.equal(r.status, 201, r.text);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const login = await api("/auth/login", { method: "POST", body: { email: `f01-${n}@example.com`, password: PASSWORD, client: "desktop" } });
  return { id: r.body.employee.id, bearer: login.body.accessToken, code };
}

// Dates in the current month; month m has accrued m days (no adjustments). Each test uses its own employee and dates.
const month = localDate(Date.now(), "UTC").slice(0, 7);
const m = Number(month.slice(5, 7));
const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
const full = (s: string, e = s) => ({ startDate: s, endDate: e, portion: "FULL_DAY" });
const ok = (r: { status: number; text: string }, status = 201) => assert.equal(r.status, status, r.text);
const post = (path: string, who: Who, body: object = {}) => api(path, { method: "POST", ...who, body });
async function approved(e: Emp, slot: object): Promise<string> {
  const r = await post("/leave", { bearer: e.bearer }, slot);
  ok(r);
  ok(await post(`/leave/${r.body.id}/approve`, sa), 200);
  return r.body.id as string;
}
const stored = async (id: string) =>
  ({ ...(await db.execute({ sql: "SELECT status, paid_days, unpaid_days, split_by_month FROM leave_requests WHERE id = ?", args: [id] })).rows[0] }) as {
    status: string; paid_days: number; unpaid_days: number; split_by_month: string;
  };
const position = async (e: Emp) => {
  const r = await api(`/leave/balances/me?month=${month}`, { bearer: e.bearer });
  ok(r, 200);
  return r.body.row.entitlement as { paidUsedDays: number; unpaidDays: number; availableDays: number; monthPaidDays: number; monthUnpaidDays: number; pendingDays: number };
};
const holiday = async (d: string) => ok(await post("/holidays", it, { date: d, name: `F-01 ${d}` }));
const schedule = async (enabled: boolean, workdays: string) =>
  ok(await api("/settings/schedule", { method: "PUT", ...it, body: { enabled, expectedStart: "09:00", graceMinutes: 0, workdays, reason: "F-01 schedule change" } }), 200);
/** The ledger equals the stored splits of the employee's held approvals. */
async function assertLedgerMatchesStored(e: Emp) {
  const { rows } = await db.execute({ sql: "SELECT split_by_month FROM leave_requests WHERE employee_id = ? AND status = 'APPROVED'", args: [e.id] });
  let paid = 0;
  let unpaid = 0;
  for (const r of rows) for (const s of Object.values(JSON.parse(String(r.split_by_month)) as Record<string, { paid: number; unpaid: number }>)) [paid, unpaid] = [paid + s.paid, unpaid + s.unpaid];
  const p = await position(e);
  assert.deepEqual([p.paidUsedDays, p.unpaidDays, p.availableDays], [paid, unpaid, Math.max(0, m - paid)]);
}

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  sa = await adminUser("sa@example.com", "SUPER_ADMIN");
  it = await adminUser("it@example.com", "ADMIN");
});
after(() => app.close());

test("audit repro: a holiday added by a plain Admin after approval refunds nothing", async () => {
  const e = await employee();
  const id = await approved(e, full(day(3)));
  const before = await stored(id);
  assert.deepEqual(before, { status: "APPROVED", paid_days: 1, unpaid_days: 0, split_by_month: `{"${month}":{"paid":1,"unpaid":0}}` });
  const p0 = await position(e);
  assert.deepEqual([p0.paidUsedDays, p0.availableDays], [1, m - 1]);

  await holiday(day(3));
  assert.deepEqual(await stored(id), before, "stored split byte-identical");
  assert.deepEqual(await position(e), p0, "no refund: paidUsed stays 1");
  const r = await api(`/leave/${id}`, sa);
  assert.deepEqual([r.body.paidDays, r.body.unpaidDays, r.body.allocation], [1, 0, { paidDays: 1, unpaidDays: 0, legacy: false }]);
  // The refunded day cannot be re-spent: a new day takes only what is really left.
  if (m === 1) {
    const second = await approved(e, full(day(4)));
    assert.deepEqual([(await stored(second)).paid_days, (await stored(second)).unpaid_days], [0, 1]);
  }
  await assertLedgerMatchesStored(e);
});

test("enabling, then changing, the work schedule after approval re-splits nothing", async () => {
  const e = await employee();
  const id = await approved(e, full(day(8), day(14))); // 7 dates, every one counted (no schedule)
  const before = await stored(id);
  assert.equal(before.paid_days + before.unpaid_days, 7);
  assert.equal(before.paid_days, Math.min(7, m));
  const p0 = await position(e);
  try {
    await schedule(true, "12345"); // the weekend drops out of today's count
    assert.deepEqual(await stored(id), before);
    assert.deepEqual(await position(e), p0);
    await schedule(true, "1");
    assert.deepEqual(await stored(id), before);
    assert.deepEqual(await position(e), p0);
  } finally {
    await schedule(false, "12345");
  }
  assert.deepEqual(await stored(id), before);
  assert.deepEqual(await position(e), p0);
  await assertLedgerMatchesStored(e);
});

test("stored unpaid days stay unpaid: no refund, no extra deduction, even when headroom returns", async () => {
  const e = await employee();
  ok(await post("/leave/adjustments", sa, { employeeId: e.id, year: Number(month.slice(0, 4)), month: m, days: -m, reason: "F-01 zero balance" }));
  const id = await approved(e, full(day(16), day(17)));
  const before = await stored(id);
  assert.deepEqual(before, { status: "APPROVED", paid_days: 0, unpaid_days: 2, split_by_month: `{"${month}":{"paid":0,"unpaid":2}}` });
  await holiday(day(16));
  try {
    await schedule(true, "1234567");
  } finally {
    await schedule(false, "12345");
  }
  ok(await post("/leave/adjustments", sa, { employeeId: e.id, year: Number(month.slice(0, 4)), month: m, days: m, reason: "F-01 balance back" }));
  assert.deepEqual(await stored(id), before);
  const p = await position(e);
  assert.deepEqual([p.paidUsedDays, p.unpaidDays, p.monthUnpaidDays, p.availableDays], [0, 2, 2, m], "still 2 unpaid, nothing paid, the balance untouched");
});

test("revoke after a holiday change returns exactly the stored paid days, once", async () => {
  const e = await employee();
  const id = await approved(e, full(day(18)));
  const before = await stored(id);
  await holiday(day(18));
  assert.equal((await position(e)).paidUsedDays, 1);
  ok(await post(`/leave/${id}/revoke`, sa, { reason: "F-01 came to work" }), 200);
  ok(await post(`/leave/${id}/revoke`, sa, { reason: "F-01 again" }), 409);
  assert.deepEqual(await stored(id), { ...before, status: "REVOKED" }, "the split is kept on the revoked record");
  const p = await position(e);
  assert.deepEqual([p.paidUsedDays, p.unpaidDays, p.availableDays], [0, 0, m]);
  const actions = (await db.execute({ sql: "SELECT action FROM leave_audit WHERE leave_request_id = ? ORDER BY created_at, rowid", args: [id] })).rows.map((r) => r.action);
  assert.deepEqual(actions, ["REQUESTED", "APPROVED", "REVOKED"]);
});

test("a holiday posted while approving: whichever wins, the ledger equals the stored splits", async () => {
  const e = await employee();
  const a = await post("/leave", { bearer: e.bearer }, full(day(20), day(21)));
  ok(a);
  const [h, d] = await Promise.all([post("/holidays", it, { date: day(20), name: "F-01 race" }), post(`/leave/${a.body.id}/approve`, sa)]);
  ok(h);
  ok(d, 200);
  const s = await stored(a.body.id);
  assert.ok([1, 2].includes(s.paid_days + s.unpaid_days), JSON.stringify(s));
  await assertLedgerMatchesStored(e);
  const later = await approved(e, full(day(27)));
  assert.equal((await stored(later)).paid_days + (await stored(later)).unpaid_days, 1);
  await assertLedgerMatchesStored(e);
});

test("edit after a holiday change: the old split is released exactly, the replacement gets a fresh one", async () => {
  const e = await employee();
  const id = await approved(e, full(day(22), day(23)));
  const before = await stored(id);
  assert.equal(before.paid_days, Math.min(2, m));
  await holiday(day(22));
  const r = await post(`/leave/${id}/edit`, sa, { ...full(day(22), day(24)), reason: "F-01 one more day" });
  ok(r, 200);
  assert.deepEqual(await stored(id), { ...before, status: "SUPERSEDED" }, "the old record keeps its split");
  const next = await stored(r.body.id);
  const paid = Math.min(2, m); // 22 is a holiday now: 23 and 24 count, with the old row's days back first
  assert.deepEqual(next, { status: "APPROVED", paid_days: paid, unpaid_days: 2 - paid, split_by_month: `{"${month}":{"paid":${paid},"unpaid":${2 - paid}}}` });
  const p = await position(e);
  assert.deepEqual([p.paidUsedDays, p.unpaidDays], [paid, 2 - paid], "only the replacement is held");
  const audit = (await db.execute({ sql: "SELECT after_json FROM leave_audit WHERE leave_request_id = ? AND action = 'EDITED'", args: [r.body.id] })).rows[0]!;
  assert.deepEqual(JSON.parse(String(audit.after_json)).splitByMonth, { [month]: { paid, unpaid: 2 - paid } });
});

test("create on behalf and history import store a split too, and holidays leave both alone", async () => {
  const e = await employee();
  const c = await post("/leave/admin", sa, { ...full(day(25)), employeeId: e.id, approve: true, adminReason: "F-01 phoned in" });
  ok(c);
  const csv = `employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason\n${e.code},${day(26)},${day(26)},FIRST_HALF,,,APPROVED,,\n${e.code},${day(28)},${day(28)},SHORT,09:00,10:00,APPROVED,,\n`;
  const imp = await post("/leave/import/records", sa, { csv, dryRun: false });
  ok(imp, 200);
  assert.equal(imp.body.accepted, 2, imp.text);
  const rows = (await db.execute({ sql: "SELECT id, portion, paid_days, unpaid_days, split_by_month FROM leave_requests WHERE employee_id = ? ORDER BY start_date", args: [e.id] })).rows.map((r) => ({ ...r }));
  assert.deepEqual(rows.map((r) => [r.portion, r.paid_days, r.unpaid_days, r.split_by_month]), [
    ["FULL_DAY", 1, 0, `{"${month}":{"paid":1,"unpaid":0}}`],
    ["FIRST_HALF", m >= 2 ? 0.5 : 0, m >= 2 ? 0 : 0.5, `{"${month}":{"paid":${m >= 2 ? 0.5 : 0},"unpaid":${m >= 2 ? 0 : 0.5}}}`],
    ["SHORT", 0, 0, "{}"],
  ]);
  await holiday(day(25));
  await holiday(day(26));
  assert.deepEqual((await db.execute({ sql: "SELECT id, portion, paid_days, unpaid_days, split_by_month FROM leave_requests WHERE employee_id = ? ORDER BY start_date", args: [e.id] })).rows.map((r) => ({ ...r })), rows);
  await assertLedgerMatchesStored(e);
});
