// Independent regression suite for F-01 (docs/leave-management/FINAL-INDEPENDENT-AUDIT.md §1, §4): an approved request's
// paid/unpaid split is frozen at approval (split_by_month) and later holiday, schedule or adjustment changes never refund,
// reclassify or re-split it. Black-box through the HTTP API; direct DB reads only to compare stored rows, direct DB writes
// only in the tamper/legacy tests. In-process API, in-memory DB, synthetic users.
//
// Date independence: every test owns one or two calendar months of the CURRENT year (holidays are global), so the
// position numbers depend only on the month index, never on today. Adjustments pin each employee's availability.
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
const { AuthService } = await import("../dist/auth/auth.service.js");
const { localDate, isoWeekday } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";

type Row = Record<string, unknown>;
let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Row[] }> };
type Who = { cookie?: string; bearer?: string };
let sa: Who & { userId: string }; // Super Admin: leave decisions
let it: Who & { userId: string }; // plain Admin (IT): holidays + settings, no leave decisions
interface Emp { id: string; userId: string; bearer: string; name: string }

async function api(path: string, { method = "GET", body, cookie, bearer }: { method?: string; body?: unknown } & Who = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined, text };
}
const ok = (r: { status: number; text: string }, status: number) => assert.equal(r.status, status, r.text);
const post = (path: string, who: Who, body: object = {}) => api(path, { method: "POST", ...who, body });
const put = (path: string, who: Who, body: object) => api(path, { method: "PUT", ...who, body });

async function adminUser(email: string, title: "SUPER_ADMIN" | "ADMIN") {
  const userId = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, ?, 'ADMIN', ?, ?)", args: [userId, email, title, await hashPassword(PASSWORD)] });
  const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  return { userId, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}
let seq = 0;
async function employee(): Promise<Emp> {
  const n = ++seq;
  const name = `LAR Regression ${n}`;
  const r = await api("/employees", { method: "POST", cookie: sa.cookie, body: { email: `lar${n}@example.com`, employeeCode: `LAR-${n}`, fullName: name, timezone: "UTC" } });
  ok(r, 201);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const login = await api("/auth/login", { method: "POST", body: { email: `lar${n}@example.com`, password: PASSWORD, client: "desktop" } });
  return { id: r.body.employee.id, userId: r.body.employee.userId, bearer: login.body.accessToken, name };
}

// ---- calendar helpers (current UTC year; month k has accrued k days) ----
const Y = Number(localDate(Date.now(), "UTC").slice(0, 4));
const pad = (n: number) => String(n).padStart(2, "0");
const ym = (k: number, y = Y) => `${y}-${pad(k)}`;
const d = (k: number, n: number, y = Y) => `${ym(k, y)}-${pad(n)}`;
const full = (s: string, e = s) => ({ startDate: s, endDate: e, portion: "FULL_DAY" });
const half = (s: string, portion: "FIRST_HALF" | "SECOND_HALF") => ({ startDate: s, endDate: s, portion });
/** Workdays string without the weekdays of `dates` (ISO 1 = Monday). */
const workdaysExcluding = (...dates: string[]) => {
  const out = [1, 2, 3, 4, 5, 6, 7].filter((w) => !dates.some((x) => isoWeekday(x) === w)).join("");
  assert.ok(out.length > 0);
  return out;
};

// ---- API helpers ----
/** Pins the employee's availability in month k to `n` (adjustment dated month k; no leave yet). */
async function setAvailable(e: Emp, k: number, n: number, y = Y) {
  if (n !== k) ok(await post("/leave/adjustments", sa, { employeeId: e.id, year: y, month: k, days: n - k, reason: "LAR pin availability" }), 201);
}
async function request(e: Emp, slot: object): Promise<string> {
  const r = await post("/leave", { bearer: e.bearer }, slot);
  ok(r, 201);
  return r.body.id;
}
const approve = (id: string) => post(`/leave/${id}/approve`, sa);
async function approved(e: Emp, slot: object): Promise<string> {
  const id = await request(e, slot);
  ok(await approve(id), 200);
  return id;
}
const revoke = (id: string, reason = "LAR revoke") => post(`/leave/${id}/revoke`, sa, { reason });
async function holiday(who: Who, date: string): Promise<string> {
  const r = await post("/holidays", who, { date, name: `LAR ${date}` });
  ok(r, 201);
  return r.body.id;
}
const schedule = async (enabled: boolean, workdays: string) =>
  ok(await put("/settings/schedule", it, { enabled, expectedStart: "09:00", graceMinutes: 0, workdays, reason: "LAR schedule change" }), 200);
const override = async (e: Emp, workdays: string | null) =>
  ok(await put(`/settings/employees/${e.id}/tracking`, it, { expectedStart: null, workdays, idleThresholdSeconds: null, reason: "LAR override" }), 200);
type Pos = { paidUsedDays: number; unpaidDays: number; availableDays: number; monthPaidDays: number; monthUnpaidDays: number; pendingDays: number; shortUsed: number; shortMinutes: number };
async function pos(e: Emp, month: string): Promise<Pos> {
  const r = await api(`/leave/balances/me?month=${month}`, { bearer: e.bearer });
  ok(r, 200);
  return r.body.row.entitlement;
}
const triple = (p: Pos) => [p.paidUsedDays, p.unpaidDays, p.availableDays];
type Stored = { status: string; paid_days: number | null; unpaid_days: number | null; split_by_month: string | null; decided_at: string | null };
async function stored(id: string): Promise<Stored> {
  const r = (await db.execute({ sql: "SELECT status, paid_days, unpaid_days, split_by_month, decided_at FROM leave_requests WHERE id = ?", args: [id] })).rows[0];
  assert.ok(r, id);
  return { ...r } as unknown as Stored;
}
const split = (s: Stored) => JSON.parse(String(s.split_by_month));
async function allocation(id: string) {
  const r = await api(`/leave/${id}`, sa);
  ok(r, 200);
  return r.body.allocation;
}
/** The ledger (paidUsed, unpaid) equals the sum of stored splits of the employee's APPROVED rows dated Jan..month. */
async function assertLedgerMatchesStored(e: Emp, month: string) {
  const { rows } = await db.execute({ sql: "SELECT split_by_month FROM leave_requests WHERE employee_id = ? AND status = 'APPROVED'", args: [e.id] });
  let [paid, unpaid] = [0, 0];
  for (const r of rows) {
    assert.notEqual(r.split_by_month, null, "no legacy rows expected here");
    for (const [m, s] of Object.entries(JSON.parse(String(r.split_by_month)) as Record<string, { paid: number; unpaid: number }>)) {
      if (m.slice(0, 4) === month.slice(0, 4) && m <= month) [paid, unpaid] = [paid + s.paid, unpaid + s.unpaid];
    }
  }
  const p = await pos(e, month);
  assert.deepEqual([p.paidUsedDays, p.unpaidDays], [paid, unpaid], `ledger vs stored splits for ${month}`);
}

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  const auth = app.get(AuthService); // many synthetic employees from one IP (same as other e2e suites)
  auth.loginByIp.hit = () => true;
  auth.setupByIp.hit = () => true;
  sa = await adminUser("lar-sa@example.com", "SUPER_ADMIN");
  it = await adminUser("lar-it@example.com", "ADMIN");
});
after(() => app.close());

// 1 ------------------------------------------------------------------------------------------------------------
test("R1 (Jan): holidays added after approval, by Super Admin and by plain Admin, refund and reclassify nothing", async () => {
  const e = await employee();
  await setAvailable(e, 1, 3);
  const a = await approved(e, full(d(1, 10)));
  const b = await approved(e, full(d(1, 12)));
  const frozen = `{"${ym(1)}":{"paid":1,"unpaid":0}}`;
  const [sa0, sb0] = [await stored(a), await stored(b)];
  for (const s of [sa0, sb0]) assert.deepEqual([s.status, s.paid_days, s.unpaid_days, s.split_by_month], ["APPROVED", 1, 0, frozen]);
  const p0 = await pos(e, ym(1));
  assert.deepEqual(triple(p0), [2, 0, 1]);

  await holiday(sa, d(1, 10)); // Super Admin
  await holiday(it, d(1, 12)); // plain Admin (IT)
  assert.deepEqual(await stored(a), sa0, "byte-identical after Super Admin holiday");
  assert.deepEqual(await stored(b), sb0, "byte-identical after plain Admin holiday");
  assert.deepEqual(await pos(e, ym(1)), p0, "no refund");
  for (const id of [a, b]) assert.deepEqual(await allocation(id), { paidDays: 1, unpaidDays: 0, legacy: false });
  // Admin listing shows the same position.
  const list = await api(`/leave/balances?month=${ym(1)}&q=${encodeURIComponent(e.name)}&pageSize=100`, it);
  ok(list, 200);
  const row = (list.body.items as { employee: { id: string }; entitlement: Pos }[]).find((r) => r.employee.id === e.id)!;
  assert.deepEqual(triple(row.entitlement), [2, 0, 1]);
  // Only the 1 really-left day can be spent; a refund would have made 3 available.
  const c = await approved(e, full(d(1, 14), d(1, 15)));
  assert.deepEqual([(await stored(c)).paid_days, (await stored(c)).unpaid_days], [1, 1]);
  assert.deepEqual(triple(await pos(e, ym(1))), [3, 1, 0]);
  await assertLedgerMatchesStored(e, ym(1));
});

// 2 ------------------------------------------------------------------------------------------------------------
test("R2 (Feb): enabling/modifying the org schedule and an employee override after approval changes nothing", async () => {
  const e = await employee();
  await setAvailable(e, 2, 5);
  const days = [d(2, 9), d(2, 10), d(2, 11)];
  const id = await approved(e, full(days[0]!, days[2]!));
  const s0 = await stored(id);
  assert.deepEqual([s0.paid_days, s0.unpaid_days, split(s0)], [3, 0, { [ym(2)]: { paid: 3, unpaid: 0 } }]);
  const p0 = await pos(e, ym(2));
  assert.deepEqual(triple(p0), [3, 0, 2]);
  const same = async (label: string) => {
    assert.deepEqual(await stored(id), s0, label);
    assert.deepEqual(await pos(e, ym(2)), p0, label);
    assert.deepEqual(await allocation(id), { paidDays: 3, unpaidDays: 0, legacy: false }, label);
  };
  try {
    await schedule(true, workdaysExcluding(...days)); // all three leave days become non-workdays
    await same("org schedule enabled");
    // Sanity: the new calendar is live (a fresh pending request on an excluded weekday projects 0 days).
    const probe = await request(e, full(d(2, 16))); // same weekday as Feb 9
    const pr = await api(`/leave/${probe}`, sa);
    assert.deepEqual(pr.body.projection, { paidDays: 0, unpaidDays: 0 }, "schedule is in force");
    ok(await post(`/leave/${probe}/cancel`, { bearer: e.bearer }), 200);
    await schedule(true, String(isoWeekday(days[0]!))); // modified: only Feb 9's weekday works
    await same("org schedule modified");
    await schedule(true, "1234567");
    await override(e, workdaysExcluding(...days)); // employee override excludes them again
    await same("employee override");
    await override(e, String(isoWeekday(days[1]!)));
    await same("employee override modified");
  } finally {
    await override(e, null);
    await schedule(false, "12345");
  }
  await same("schedule disabled again");
  await assertLedgerMatchesStored(e, ym(2));
});

// 3 ------------------------------------------------------------------------------------------------------------
test("R3 (Mar): partly/fully unpaid leave stays unpaid through calendar changes; a positive adjustment only helps later approvals", async () => {
  const e = await employee();
  await setAvailable(e, 3, 1);
  const part = await approved(e, full(d(3, 9), d(3, 11)));
  const s0 = await stored(part);
  assert.deepEqual([s0.paid_days, s0.unpaid_days, s0.split_by_month], [1, 2, `{"${ym(3)}":{"paid":1,"unpaid":2}}`]);
  assert.deepEqual(triple(await pos(e, ym(3))), [1, 2, 0]);

  const f = await employee();
  await setAvailable(f, 3, 0);
  const none = await approved(f, full(d(3, 18), d(3, 19)));
  const n0 = await stored(none);
  assert.deepEqual([n0.paid_days, n0.unpaid_days, n0.split_by_month], [0, 2, `{"${ym(3)}":{"paid":0,"unpaid":2}}`]);

  await holiday(it, d(3, 9));
  await holiday(sa, d(3, 18));
  try {
    await schedule(true, workdaysExcluding(d(3, 10), d(3, 19)));
  } finally {
    await schedule(false, "12345");
  }
  ok(await post("/leave/adjustments", sa, { employeeId: e.id, year: Y, month: 3, days: 2, reason: "LAR top up" }), 201);
  ok(await post("/leave/adjustments", sa, { employeeId: f.id, year: Y, month: 3, days: 1, reason: "LAR top up" }), 201);

  assert.deepEqual(await stored(part), s0, "partly unpaid: frozen");
  assert.deepEqual(await stored(none), n0, "fully unpaid: frozen");
  assert.deepEqual(await allocation(part), { paidDays: 1, unpaidDays: 2, legacy: false });
  assert.deepEqual(await allocation(none), { paidDays: 0, unpaidDays: 2, legacy: false });
  const pe = await pos(e, ym(3));
  assert.deepEqual([...triple(pe), pe.monthUnpaidDays], [1, 2, 2, 2], "still 2 unpaid; adjustment raises availability only");
  assert.deepEqual(triple(await pos(f, ym(3))), [0, 2, 1]);

  // Future approvals use the new availability, once; old rows are not reclassified or deducted again.
  const later = await approved(e, full(d(3, 16), d(3, 17)));
  assert.deepEqual([(await stored(later)).paid_days, (await stored(later)).unpaid_days], [2, 0]);
  assert.deepEqual(triple(await pos(e, ym(3))), [3, 2, 0]);
  assert.deepEqual(await stored(part), s0);
  const laterF = await approved(f, full(d(3, 23), d(3, 24)));
  assert.deepEqual([(await stored(laterF)).paid_days, (await stored(laterF)).unpaid_days], [1, 1]);
  assert.deepEqual(triple(await pos(f, ym(3))), [1, 3, 0]);
  await assertLedgerMatchesStored(e, ym(3));
  await assertLedgerMatchesStored(f, ym(3));
});

// 4 ------------------------------------------------------------------------------------------------------------
test("R4 (Apr): revoke after a holiday change refunds exactly the stored paid days, once; position returns to pre-approval", async () => {
  const e = await employee();
  await setAvailable(e, 4, 2);
  const pre = await pos(e, ym(4));
  assert.deepEqual(triple(pre), [0, 0, 2]);
  const id = await approved(e, full(d(4, 6), d(4, 8))); // 3 days: 2 paid, 1 unpaid
  const s0 = await stored(id);
  assert.deepEqual([s0.paid_days, s0.unpaid_days, split(s0)], [2, 1, { [ym(4)]: { paid: 2, unpaid: 1 } }]);
  assert.deepEqual(triple(await pos(e, ym(4))), [2, 1, 0]);
  await holiday(it, d(4, 6)); // today's count would be 2 days, all paid
  await holiday(sa, d(4, 7)); // ... now 1
  assert.deepEqual(triple(await pos(e, ym(4))), [2, 1, 0]);

  const results = await Promise.all([revoke(id), revoke(id, "LAR revoke twice")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], "concurrent double revoke: exactly one wins");
  ok(await revoke(id, "LAR revoke thrice"), 409);
  assert.deepEqual(await stored(id), { ...s0, status: "REVOKED" }, "split kept on the revoked row");
  assert.deepEqual(await pos(e, ym(4)), pre, "exactly the pre-approval position");
  assert.deepEqual(await allocation(id), { paidDays: 2, unpaidDays: 1, legacy: false });
  const audit = (await db.execute({ sql: "SELECT action FROM leave_audit WHERE leave_request_id = ? AND action = 'REVOKED'", args: [id] })).rows;
  assert.equal(audit.length, 1);
  // The refunded 2 days can be spent again exactly once.
  const again = await approved(e, full(d(4, 20), d(4, 22)));
  assert.deepEqual([(await stored(again)).paid_days, (await stored(again)).unpaid_days], [2, 1]);
  assert.deepEqual(triple(await pos(e, ym(4))), [2, 1, 0]);
});

// 5 ------------------------------------------------------------------------------------------------------------
test("R5 (May): concurrent holiday + schedule change + two approvals, 10 rounds: ledger == stored splits, paid <= entitlement", async () => {
  const N = 1.5;
  for (let i = 0; i < 10; i++) {
    const e = await employee();
    await setAvailable(e, 5, N);
    const aDates = [d(5, 10 + i), d(5, 11 + i)];
    const bDate = d(5, 28);
    const a = await request(e, full(aDates[0]!, aDates[1]!));
    const b = await request(e, full(bDate));
    try {
      const [h, s, ra, rb] = await Promise.all([
        post("/holidays", it, { date: aDates[0], name: `LAR race ${i}` }),
        put("/settings/schedule", it, { enabled: true, expectedStart: "09:00", graceMinutes: 0, workdays: workdaysExcluding(bDate), reason: "LAR race schedule" }),
        approve(a),
        approve(b),
      ]);
      ok(h, 201);
      ok(s, 200);
      ok(ra, 200);
      ok(rb, 200);
    } finally {
      await schedule(false, "12345");
    }
    const rows = [await stored(a), await stored(b)];
    let [paid, unpaid] = [0, 0];
    for (const r of rows) {
      assert.equal(r.status, "APPROVED");
      const sp = split(r) as Record<string, { paid: number; unpaid: number }>;
      const sum = Object.values(sp).reduce((x, v) => [x[0]! + v.paid, x[1]! + v.unpaid], [0, 0]);
      assert.deepEqual(sum, [r.paid_days, r.unpaid_days], `round ${i}: split sums to totals`);
      [paid, unpaid] = [paid + r.paid_days!, unpaid + r.unpaid_days!];
    }
    assert.ok(paid <= N, `round ${i}: paid ${paid} <= ${N}`);
    assert.equal(paid, Math.min(N, paid + unpaid), `round ${i}: B5 fills paid first (${JSON.stringify(rows)})`);
    assert.ok(paid + unpaid >= 0 && paid + unpaid <= 3);
    for (const [id, r] of [[a, rows[0]!], [b, rows[1]!]] as const) assert.deepEqual(await allocation(id), { paidDays: r.paid_days, unpaidDays: r.unpaid_days, legacy: false });
    const p = await pos(e, ym(5));
    assert.deepEqual(triple(p), [paid, unpaid, N - paid], `round ${i}: ledger == stored`);
    // A later calendar change still leaves both alone (nothing refunded, nothing re-split).
    await holiday(it, d(5, 11 + i));
    assert.deepEqual([await stored(a), await stored(b)], rows);
    assert.deepEqual(triple(await pos(e, ym(5))), [paid, unpaid, N - paid]);
    // undo that holiday so the next round's A starts with a clean first day (its own holiday is created in the race)
    const hid = (await db.execute({ sql: "SELECT id FROM holidays WHERE date = ?", args: [d(5, 11 + i)] })).rows[0]!.id;
    ok(await api(`/holidays/${hid}`, { method: "DELETE", ...it }), 204);
  }
});

// 6 ------------------------------------------------------------------------------------------------------------
test("R6 (Jun–Jul): decided rows of several employees stay byte-identical through a batch of unrelated changes", async () => {
  const emps = [await employee(), await employee(), await employee()];
  const others: { e: Emp; id: string }[] = [];
  for (const [i, e] of emps.entries()) {
    await setAvailable(e, 6, 2 + i); // 2, 3, 4 available in June: mixes paid and unpaid
    await approved(e, full(d(6, 8), d(6, 9)));
    await approved(e, full(d(6, 29), d(7, 2))); // cross-month
    await approved(e, half(d(7, 6), "FIRST_HALF"));
    ok(await revoke(await approved(e, full(d(7, 7)))), 200);
    const ed = await approved(e, full(d(7, 8)));
    ok(await post(`/leave/${ed}/edit`, sa, { ...full(d(7, 8), d(7, 9)), reason: "LAR extend" }), 200);
    await approved(e, { startDate: d(7, 10), endDate: d(7, 10), portion: "SHORT", startTime: "09:00", endTime: "10:00" });
    others.push({ e, id: await request(e, full(d(7, 20), d(7, 21))) }, { e, id: await request(e, full(d(6, 22))) });
  }
  const ids = emps.map((e) => e.id);
  const snap = async () =>
    (await db.execute({ sql: `SELECT * FROM leave_requests WHERE employee_id IN (?, ?, ?) AND status IN ('APPROVED', 'REVOKED', 'SUPERSEDED') ORDER BY id`, args: ids })).rows.map((r) => JSON.stringify(r));
  const captured = await snap();
  assert.equal(captured.length, 3 * 7, "per employee: 3 approved, 1 revoked, 1 superseded + its replacement, 1 short");
  const capturedIds = new Set(captured.map((r) => JSON.parse(r).id as string));
  for (const r of captured) {
    const o = JSON.parse(r);
    assert.notEqual(o.split_by_month, null, `${o.id} has a frozen split`);
  }

  // Batch of unrelated changes.
  const hol: string[] = [];
  for (const x of [d(6, 8), d(6, 30), d(7, 1), d(7, 6), d(7, 8), d(7, 9)]) hol.push(await holiday(it, x));
  try {
    await schedule(true, workdaysExcluding(d(6, 9), d(7, 2)));
    await override(emps[0]!, workdaysExcluding(d(6, 29), d(7, 9)));
    await schedule(true, "1");
  } finally {
    await override(emps[0]!, null);
    await schedule(false, "12345");
  }
  ok(await api(`/holidays/${hol[2]}`, { method: "DELETE", ...it }), 204);
  ok(await api(`/holidays/${hol[4]}`, { method: "DELETE", ...sa }), 204);
  ok(await post("/leave/adjustments", sa, { employeeId: emps[0]!.id, year: Y, month: 6, days: 2, reason: "LAR batch" }), 201);
  ok(await post("/leave/adjustments", sa, { employeeId: emps[1]!.id, year: Y, month: 7, days: -1, reason: "LAR batch" }), 201);
  for (const o of others) ok(await approve(o.id), 200);
  ok(await revoke(others[2]!.id), 200); // emp 2's July request
  ok(await post(`/leave/${others[5]!.id}/edit`, sa, { ...full(d(6, 22), d(6, 23)), reason: "LAR batch edit" }), 200); // emp 3's June request
  for (const o of others) assert.ok(!capturedIds.has(o.id));

  const now = (await snap()).filter((r) => capturedIds.has(JSON.parse(r).id));
  assert.deepEqual(now, captured, "captured decided rows byte-identical");
  for (const e of emps) {
    await assertLedgerMatchesStored(e, ym(6));
    await assertLedgerMatchesStored(e, ym(7));
  }
});

// 7 ------------------------------------------------------------------------------------------------------------
test("R7 (Dec 30 – Jan 2): a cross-month, cross-year request keeps its per-month split after a holiday in each part", async () => {
  // The boundary nearest today keeps both parts inside the ±366-day request window.
  const yb = Number(localDate(Date.now(), "UTC").slice(5, 7)) <= 6 ? Y - 1 : Y;
  const e = await employee();
  const id = await approved(e, full(d(12, 30, yb), d(1, 2, yb + 1)));
  const s0 = await stored(id);
  // December: 2 days of 12 accrued, paid. January (new year, own ledger): 1 accrued → 1 paid, 1 unpaid.
  const want = { [ym(12, yb)]: { paid: 2, unpaid: 0 }, [ym(1, yb + 1)]: { paid: 1, unpaid: 1 } };
  assert.deepEqual([s0.paid_days, s0.unpaid_days, split(s0)], [3, 1, want]);
  const months = [ym(12, yb), ym(1, yb + 1), ym(2, yb + 1)];
  const p0 = await Promise.all(months.map((m) => pos(e, m)));
  assert.deepEqual(p0.map(triple), [[2, 0, 10], [1, 1, 0], [1, 1, 1]]);
  assert.deepEqual(p0.map((p) => [p.monthPaidDays, p.monthUnpaidDays]), [[2, 0], [1, 1], [0, 0]]);

  await holiday(it, d(12, 31, yb));
  await holiday(sa, d(1, 1, yb + 1));
  assert.deepEqual(await stored(id), s0);
  assert.deepEqual(await Promise.all(months.map((m) => pos(e, m))), p0);
  assert.deepEqual(await allocation(id), { paidDays: 3, unpaidDays: 1, legacy: false });
  await assertLedgerMatchesStored(e, ym(12, yb));
  await assertLedgerMatchesStored(e, ym(1, yb + 1));
});

// 8 ------------------------------------------------------------------------------------------------------------
test("R8 (Aug): half days keep their split through a holiday; short leave stores {} / 0,0 and never touches the balance", async () => {
  const e = await employee();
  await setAvailable(e, 8, 1);
  const h1 = await approved(e, half(d(8, 10), "FIRST_HALF"));
  const h2 = await approved(e, half(d(8, 11), "SECOND_HALF"));
  const h3 = await approved(e, half(d(8, 12), "FIRST_HALF"));
  const s = [await stored(h1), await stored(h2), await stored(h3)];
  assert.deepEqual(s.map((x) => [x.paid_days, x.unpaid_days, x.split_by_month]), [
    [0.5, 0, `{"${ym(8)}":{"paid":0.5,"unpaid":0}}`],
    [0.5, 0, `{"${ym(8)}":{"paid":0.5,"unpaid":0}}`],
    [0, 0.5, `{"${ym(8)}":{"paid":0,"unpaid":0.5}}`],
  ]);
  const p0 = await pos(e, ym(8));
  assert.deepEqual(triple(p0), [1, 0.5, 0]);
  await holiday(it, d(8, 10));
  await holiday(sa, d(8, 12));
  assert.deepEqual([await stored(h1), await stored(h2), await stored(h3)], s);
  assert.deepEqual(await pos(e, ym(8)), p0);

  const sh = await approved(e, { startDate: d(8, 13), endDate: d(8, 13), portion: "SHORT", startTime: "09:00", endTime: "10:30" });
  const ss = await stored(sh);
  assert.deepEqual([ss.paid_days, ss.unpaid_days, ss.split_by_month], [0, 0, "{}"]);
  const p1 = await pos(e, ym(8));
  assert.deepEqual([...triple(p1), p1.monthPaidDays, p1.monthUnpaidDays], [...triple(p0), p0.monthPaidDays, p0.monthUnpaidDays]);
  assert.deepEqual([p1.shortUsed, p1.shortMinutes], [1, 90]);
  await holiday(it, d(8, 13));
  assert.deepEqual(await stored(sh), ss);
  ok(await revoke(sh), 200);
  const p2 = await pos(e, ym(8));
  assert.deepEqual(triple(p2), triple(p0), "revoking short leave refunds nothing");
  assert.equal(p2.shortUsed, 0);
  await assertLedgerMatchesStored(e, ym(8));
});

// 9 ------------------------------------------------------------------------------------------------------------
test("R9 (Sep): edit after a holiday change releases the old row's stored days exactly; the new row uses today's calendar", async () => {
  const e = await employee();
  await setAvailable(e, 9, 2);
  const old = await approved(e, full(d(9, 14), d(9, 15)));
  const s0 = await stored(old);
  assert.deepEqual([s0.paid_days, s0.unpaid_days], [2, 0]);
  await holiday(it, d(9, 14)); // a recomputed release would give back only 1 day
  const r = await post(`/leave/${old}/edit`, sa, { ...full(d(9, 14), d(9, 17)), reason: "LAR extend after holiday" });
  ok(r, 200);
  assert.deepEqual(await stored(old), { ...s0, status: "SUPERSEDED" }, "old row frozen");
  const n = await stored(r.body.id);
  // 14 is a holiday: 15, 16, 17 count (3 days); the old 2 paid days are back first → 2 paid, 1 unpaid.
  assert.deepEqual([n.status, n.paid_days, n.unpaid_days, split(n)], ["APPROVED", 2, 1, { [ym(9)]: { paid: 2, unpaid: 1 } }]);
  assert.deepEqual(triple(await pos(e, ym(9))), [2, 1, 0], "only the replacement is held");
  assert.deepEqual(await allocation(old), null, "superseded rows carry no effective allocation");
  await assertLedgerMatchesStored(e, ym(9));
  ok(await revoke(r.body.id), 200);
  assert.deepEqual(triple(await pos(e, ym(9))), [0, 0, 2], "revoking the replacement leaves nothing double-released");
  assert.deepEqual(await stored(old), { ...s0, status: "SUPERSEDED" });
});

// 10 -----------------------------------------------------------------------------------------------------------
test("R10 (Oct): raw SQL tampering with a frozen split is rejected by the 0038 triggers/CHECKs", async () => {
  const e = await employee();
  const id = await approved(e, full(d(10, 5)));
  const rv = await approved(e, full(d(10, 6)));
  ok(await revoke(rv), 200);
  const [s0, r0] = [await stored(id), await stored(rv)];
  const p0 = await pos(e, ym(10));
  const rejects = async (sql: string, args: unknown[], label: string, re = /already_reviewed|leave_split_invalid|CHECK constraint/) =>
    assert.rejects(db.execute({ sql, args }), (err: Error) => (assert.match(String(err.message), re, label), true), label);

  await rejects("UPDATE leave_requests SET split_by_month = ? WHERE id = ?", [`{"${ym(10)}":{"paid":0,"unpaid":1}}`, id], "reclassify split");
  await rejects("UPDATE leave_requests SET paid_days = 0, unpaid_days = 1, split_by_month = ? WHERE id = ?", [`{"${ym(10)}":{"paid":0,"unpaid":1}}`, id], "consistent reclassify");
  await rejects("UPDATE leave_requests SET paid_days = 0 WHERE id = ?", [id], "paid_days alone");
  await rejects("UPDATE leave_requests SET paid_days = NULL, unpaid_days = NULL, split_by_month = NULL WHERE id = ?", [id], "turn it into a legacy row");
  await rejects("UPDATE leave_requests SET split_by_month = '{}' WHERE id = ?", [rv], "revoked row");
  await rejects("UPDATE leave_requests SET status = 'PENDING', decided_by = NULL, decided_at = NULL WHERE id = ?", [id], "un-approve");

  const ins = (over: Partial<Record<"start" | "end" | "paid" | "unpaid" | "split", unknown>>) => {
    const v = { start: d(10, 20), end: d(10, 20), paid: 1, unpaid: 0, split: `{"${ym(10)}":{"paid":1,"unpaid":0}}`, ...over };
    return {
      sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, status, decided_by, decided_at, paid_days, unpaid_days, split_by_month)
            VALUES (?, ?, ?, ?, ?, 'FULL_DAY', 'APPROVED', ?, ?, ?, ?, ?)`,
      args: [randomUUID(), e.id, e.userId, v.start, v.end, sa.userId, new Date().toISOString(), v.paid, v.unpaid, v.split],
    };
  };
  const bad: [string, Parameters<typeof ins>[0]][] = [
    ["split does not sum to paid", { paid: 2 }],
    ["split does not sum to unpaid", { unpaid: 1 }],
    ["month outside the dates", { split: `{"${ym(11)}":{"paid":1,"unpaid":0}}` }],
    ["negative month value", { paid: 0, unpaid: 0, split: `{"${ym(10)}":{"paid":-1,"unpaid":1}}` }],
    ["extra key", { split: `{"${ym(10)}":{"paid":1,"unpaid":0,"x":0}}` }],
    ["string value", { split: `{"${ym(10)}":{"paid":"1","unpaid":0}}` }],
    ["paid without split", { split: null }],
    ["split not an object", { split: "[1]" }],
  ];
  for (const [label, over] of bad) {
    const q = ins(over);
    await rejects(q.sql, q.args, `insert: ${label}`);
  }
  // Control: a well-formed insert is accepted, so the rejections above are the guards, not bad SQL.
  const good = ins({});
  await db.execute(good);
  assert.deepEqual(await stored(id), s0);
  assert.deepEqual(await stored(rv), r0);
  const p1 = await pos(e, ym(10));
  assert.deepEqual(triple(p1), [p0.paidUsedDays + 1, 0, p0.availableDays - 1], "the control row counts once, as stored");
  await assertLedgerMatchesStored(e, ym(10));
});

// 11 -----------------------------------------------------------------------------------------------------------
test("R11 (Nov): a legacy pre-0038 approval (paid_days NULL) is allocated on read without crashing; frozen rows unaffected (F-02 documented)", async () => {
  const e = await employee();
  await setAvailable(e, 11, 2);
  const frozen = await approved(e, full(d(11, 16), d(11, 17)));
  const f0 = await stored(frozen);
  assert.deepEqual([f0.paid_days, f0.unpaid_days], [2, 0]);
  const legacy = randomUUID();
  await db.execute({
    sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, status, decided_by, decided_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'FULL_DAY', 'APPROVED', ?, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')`,
    args: [legacy, e.id, e.userId, d(11, 9), d(11, 9), sa.userId],
  });
  const l0 = await stored(legacy);
  assert.deepEqual([l0.paid_days, l0.unpaid_days, l0.split_by_month], [null, null, null]);

  // No crash anywhere that reads it.
  for (const path of [`/leave/${legacy}`, `/leave?pageSize=100`, `/leave/calendar?month=${ym(11)}`, `/leave/balances?month=${ym(11)}&pageSize=100`, `/leave/summary?from=${d(11, 1)}&to=${d(11, 30)}`]) {
    ok(await api(path, sa), 200);
  }
  // Observed on-read behaviour (F-02, out of scope): the legacy row is split first (B7), by today's calendar, so it takes
  // 1 paid day while the frozen row is still replayed as {2, 0} → 3 paid against 2 available.
  assert.deepEqual(await allocation(legacy), { paidDays: 1, unpaidDays: 0, legacy: true });
  assert.deepEqual(await allocation(frozen), { paidDays: 2, unpaidDays: 0, legacy: false });
  assert.deepEqual(triple(await pos(e, ym(11))), [3, 0, 0]);

  // A holiday on the legacy date re-splits only the legacy row on read; the frozen row never moves.
  await holiday(it, d(11, 9));
  assert.deepEqual(await allocation(legacy), { paidDays: 0, unpaidDays: 0, legacy: true });
  assert.deepEqual(await allocation(frozen), { paidDays: 2, unpaidDays: 0, legacy: false });
  assert.deepEqual(triple(await pos(e, ym(11))), [2, 0, 0]);
  assert.deepEqual(await stored(frozen), f0);
  assert.deepEqual(await stored(legacy), l0, "reads never write a split into the legacy row");
});
