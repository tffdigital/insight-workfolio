// Leave management v2 (contract docs/audits/leave-management/IMPLEMENTATION-CONTRACT.md): monthly entitlement and
// allocation, Super Admin administration, approval concurrency, audit, historical import, calendar and isolation.
// In-process API, in-memory DB, synthetic data. Tests run in order and share one database.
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
const { LeaveAllocationService } = await import("../dist/leave/leave-allocation.service.js");
const { AuthService } = await import("../dist/auth/auth.service.js");
const { addDays, localDate, monthEnd, nextMonth, LEAVE_IMPORT_COLUMNS, LEAVE_IMPORT_TEMPLATE, DEFAULT_LEAVE_TYPE_ID } = await import("@workfolio/shared");

const ORIGIN = "http://localhost:3000";
const PASSWORD = "employee password 1";

type Who = { cookie?: string; bearer?: string };
type Emp = { id: string; userId: string; bearer: string; code: string; email: string };
type Rows = { rows: Record<string, unknown>[] };

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<Rows> };
let alloc: { runOnce: (now?: number) => Promise<number> };
let admin: Who; // plain Admin (IT)
let superA: Who & { id: string };
let superB: Who & { id: string };

async function api(path: string, { method = "GET", body, cookie, bearer, raw }: Who & { method?: string; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined || raw !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  const json = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, body: text && json ? JSON.parse(text) : undefined, text, res };
}
const login = async (email: string) => ({ cookie: (await api("/auth/login", { method: "POST", body: { email, password: PASSWORD } })).res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") });

let seq = 0;
async function employee(timezone = "UTC", joinedAt = "2020-01-01T00:00:00.000Z"): Promise<Emp> {
  const n = ++seq;
  const email = `lm${n}@example.com`;
  const code = `LM-${n}`;
  const r = await api("/employees", { method: "POST", ...admin, body: { email, employeeCode: code, fullName: `Mgmt ${n}`, timezone } });
  assert.equal(r.status, 201, r.text);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const l = await api("/auth/login", { method: "POST", body: { email, password: PASSWORD, client: "desktop" } });
  // Eligibility uses the profile's creation date: pin it so results do not depend on today's day of month.
  await db.execute({ sql: "UPDATE employee_profiles SET created_at = ? WHERE id = ?", args: [joinedAt, r.body.employee.id] });
  return { id: r.body.employee.id, userId: r.body.employee.userId, bearer: l.body.accessToken, code, email };
}

const NOW = Date.now();
const CUR = localDate(NOW, "UTC").slice(0, 7);
const NEXT = nextMonth(CUR);
const NEXT2 = nextMonth(NEXT);
/** n-th Monday-Friday of a month. */
function workday(m: string, n: number) {
  for (let d = `${m}-01`, k = 0; ; d = addDays(d, 1)) {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6 && ++k === n) return d;
  }
}
const d = (n: number, m = NEXT) => workday(m, n);
const full = (date: string, extra: object = {}) => ({ startDate: date, endDate: date, portion: "FULL_DAY", ...extra });
const half = (date: string, portion = "FIRST_HALF") => ({ startDate: date, endDate: date, portion });
const short = (date: string, startTime = "09:00", endTime = "10:00") => ({ startDate: date, endDate: date, portion: "SHORT", startTime, endTime });
const ask = (who: Who, body: object) => api("/leave", { method: "POST", ...who, body });
const decide = (id: string, action: "approve" | "reject", who: Who = admin) => api(`/leave/${id}/${action}`, { method: "POST", ...who, body: {} });
const close = (id: string, action: "revoke" | "withdraw", who: Who = superA, reason = "Owner decision") => api(`/leave/${id}/${action}`, { method: "POST", ...who, body: { reason } });
const policy = { enabled: true, effectiveMonth: CUR, fullDaysPerMonth: 1, shortLeavesPerMonth: 2, carryForwardMaxDays: 0, joinerCutoffDay: 15 };
const setPolicy = async (patch: object = {}, reason = "Monthly entitlement test") => {
  const r = await api("/leave/policy", { method: "PUT", ...superA, body: { ...policy, ...patch, reason } });
  assert.equal(r.status, 200, r.text);
  return r.body;
};
const entRows = async (employeeId: string) => (await db.execute({ sql: "SELECT month, source FROM leave_entitlements WHERE employee_id = ? ORDER BY month", args: [employeeId] })).rows.map((r) => `${r.month}:${r.source}`);
const me = async (who: Who, month: string) => {
  const r = await api(`/leave/entitlements/me?month=${month}`, who);
  assert.equal(r.status, 200, r.text);
  return r.body;
};

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  alloc = app.get(LeaveAllocationService);
  // Many synthetic accounts from one IP: lift the per-IP sign-in and setup limits (as other e2e files do).
  const auth = app.get(AuthService);
  auth.loginByIp.hit = () => true;
  auth.setupByIp.hit = () => true;
  const hash = await hashPassword(PASSWORD);
  const ids: Record<string, string> = {};
  for (const [email, title] of [["admin@example.com", "ADMIN"], ["supera@example.com", "SUPER_ADMIN"], ["superb@example.com", "SUPER_ADMIN"]]) {
    ids[email] = randomUUID();
    await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash, admin_title) VALUES (?, ?, 'ADMIN', ?, ?)", args: [ids[email], email, hash, title] });
  }
  admin = await login("admin@example.com");
  superA = { ...(await login("supera@example.com")), id: ids["supera@example.com"]! };
  superB = { ...(await login("superb@example.com")), id: ids["superb@example.com"]! };
});
after(() => app.close());

let e0: Emp;
test("policy off (default): old behaviour; GET for everyone, PUT Super Admin only and audited", async () => {
  e0 = await employee();
  const p = await api("/leave/policy", { bearer: e0.bearer });
  assert.equal(p.status, 200);
  assert.equal(p.body.updatedBy, null);
  assert.deepEqual([p.body.enabled, p.body.effectiveMonth], [false, null]);
  for (const day of [1, 2, 3]) assert.equal((await ask(e0, full(d(day)))).status, 201, "no monthly entitlement while the policy is off");
  assert.equal((await me(e0, NEXT)).policy.enabled, false);

  const body = { ...policy, reason: "Start" };
  assert.equal((await api("/leave/policy", { method: "PUT", ...admin, body })).status, 403, "plain Admin");
  assert.equal((await api("/leave/policy", { method: "PUT", bearer: e0.bearer, body })).status, 403);
  assert.equal((await api("/leave/policy", { method: "PUT", ...superA, body: { ...policy, effectiveMonth: null, reason: "Start" } })).status, 400);
  assert.equal((await api("/leave/policy", { method: "PUT", ...superA, body: { ...policy } })).status, 400, "reason is mandatory");
  const on = await setPolicy({}, "Start the monthly entitlement");
  assert.deepEqual([on.enabled, on.effectiveMonth, on.updatedBy.email], [true, CUR, "supera@example.com"]);
  // L3: who changed the policy is for admins only.
  assert.equal((await api("/leave/policy", { bearer: e0.bearer })).body.updatedBy, null);
  assert.equal((await api("/leave/policy", admin)).body.updatedBy.email, "supera@example.com");
  const a = (await api("/leave/audit?action=POLICY_CHANGED", superA)).body.items[0];
  assert.deepEqual([a.actor.id, a.actorRole, a.previous.enabled, a.next.enabled, a.next.effectiveMonth, a.reason], [superA.id, "SUPER_ADMIN", false, true, CUR, "Start the monthly entitlement"]);
});

test("allocation job: month start, repeated and concurrent runs, joiners, terminated/disabled skipped, time zones", async () => {
  const u = await employee();
  const j15 = await employee("UTC", `${NEXT}-15T12:00:00.000Z`);
  const j16 = await employee("UTC", `${NEXT}-16T12:00:00.000Z`);
  const gone = await employee();
  const off = await employee();
  await db.execute({ sql: "UPDATE employee_profiles SET employment_status = 'TERMINATED' WHERE id = ?", args: [gone.id] });
  await db.execute({ sql: "UPDATE users SET status = 'DISABLED' WHERE id = ?", args: [off.userId] });

  const start = Date.parse(`${NEXT}-01T00:30:00Z`);
  assert.ok((await alloc.runOnce(start)) > 0);
  assert.deepEqual(await entRows(u.id), [`${NEXT}:SCHEDULER`]);
  assert.equal(await alloc.runOnce(start), 0, "a repeated run allocates nothing");
  assert.deepEqual(await entRows(j15.id), [`${NEXT}:SCHEDULER`], "joined on the cutoff day");
  assert.deepEqual(await entRows(j16.id), [], "joined after the cutoff: from next month");
  assert.deepEqual([await entRows(gone.id), await entRows(off.id)], [[], []], "terminated and disabled are skipped");

  const runs = await Promise.all(Array.from({ length: 5 }, () => alloc.runOnce(Date.parse(`${NEXT2}-01T00:30:00Z`))));
  const n = Number((await db.execute({ sql: "SELECT count(*) AS n FROM leave_entitlements WHERE month = ?", args: [NEXT2] })).rows[0]!.n);
  assert.equal(runs.reduce((a, b) => a + b, 0), n, "five concurrent runs insert each record once");
  assert.equal((await db.execute({ sql: "SELECT employee_id FROM leave_entitlements WHERE month = ? GROUP BY employee_id HAVING count(*) > 1", args: [NEXT2] })).rows.length, 0);
  assert.deepEqual(await entRows(j16.id), [`${NEXT2}:SCHEDULER`]);
  const audits = (await db.execute({ sql: "SELECT actor_id, actor_role FROM leave_audit_events WHERE action = 'ENTITLEMENT_ALLOCATED' AND employee_id = ?", args: [u.id] })).rows;
  assert.deepEqual(audits.map((r) => [r.actor_id, r.actor_role]), [[null, "SYSTEM"], [null, "SYSTEM"]], "one row per inserted record only");

  // One UTC instant, two local months: Kiritimati (UTC+14) is already in NEXT, Pago Pago (UTC-11) still in CUR.
  const east = await employee("Pacific/Kiritimati");
  const west = await employee("Pacific/Pago_Pago");
  await alloc.runOnce(Date.parse(`${monthEnd(CUR)}T12:00:00Z`));
  assert.deepEqual(await entRows(east.id), [`${NEXT}:SCHEDULER`]);
  assert.deepEqual(await entRows(west.id), [`${CUR}:SCHEDULER`]);

  const status = await api(`/leave/allocations?month=${NEXT}`, superA);
  assert.equal(status.status, 200, status.text);
  assert.ok(status.body.missing.some((m: { id: string }) => m.id === west.id), "west has no NEXT record yet");
  assert.ok(!status.body.missing.some((m: { id: string }) => m.id === gone.id));
  const run = await api("/leave/allocations/run", { method: "POST", ...superA, body: { month: NEXT } });
  assert.equal(run.status, 200, run.text);
  assert.deepEqual([run.body.missing, run.body.allocated === run.body.eligible], [[], true]);
  assert.deepEqual(await entRows(west.id), [`${CUR}:SCHEDULER`, `${NEXT}:RECONCILE`]);
  assert.equal((await api("/leave/allocations/run", { method: "POST", ...admin, body: { month: NEXT } })).status, 403);
});

let eA: Emp, eD: Emp, revokedId: string;
test("entitlement: full/half/short rules, monthly reset, restoration once, adjustments, carry-forward, policy off", async () => {
  eA = await employee();
  const a1 = await ask(eA, full(d(1)));
  assert.equal(a1.status, 201, a1.text);
  assert.deepEqual(await entRows(eA.id), [], "a future month is projected from the policy, never stored (M6)");
  assert.equal((await me(eA, NEXT)).row.balance.allocated, false);
  assert.equal((await decide(a1.body.id, "approve")).status, 200);
  const no = await ask(eA, full(d(2)));
  assert.equal(no.status, 409);
  assert.match(no.body.message, /Not enough leave for/);

  const eB = await employee();
  const h1 = await ask(eB, half(d(1)));
  assert.equal(h1.status, 201);
  assert.equal((await ask(eB, half(d(2), "SECOND_HALF"))).status, 201, "two halves = one day");
  assert.equal((await ask(eB, half(d(3)))).status, 409, "a third half");
  assert.equal((await api(`/leave/${h1.body.id}/cancel`, { method: "POST", bearer: eB.bearer })).status, 200);
  assert.equal((await ask(eB, half(d(3)))).status, 201, "cancel gives it back");

  const eC = await employee();
  const c1 = await ask(eC, full(d(1)));
  assert.equal((await ask(eC, half(d(2)))).status, 409, "full + half");
  const w = await close(c1.body.id, "withdraw");
  assert.deepEqual([w.status, w.body.status, w.body.closure.kind], [200, "CANCELLED", "CANCELLED"]);
  assert.equal((await ask(eC, half(d(2)))).status, 201, "withdrawal gives it back");

  eD = await employee();
  assert.equal((await ask(eD, short(d(1)))).status, 201);
  assert.equal((await ask(eD, short(d(2)))).status, 201);
  const s3 = await ask(eD, short(d(3)));
  assert.equal(s3.status, 409);
  assert.match(s3.body.message, /No short leave left/);
  assert.equal((await ask(eD, short(d(4), "09:00", "11:01"))).status, 400, "121 minutes");
  assert.equal((await ask(eD, short(d(4), "00:00", "23:59"))).status, 400);

  assert.equal((await ask(eA, full(d(1, NEXT2)))).status, 201, "a new month, a new day");

  // Revoke approved leave: the day returns exactly once.
  const r = await close(a1.body.id, "revoke");
  assert.deepEqual([r.status, r.body.status, r.body.closure.reason, r.body.history.map((h: { action: string }) => h.action)], [200, "REVOKED", "Owner decision", ["SUBMITTED", "APPROVED", "REVOKED"]]);
  revokedId = a1.body.id;
  assert.equal((await close(a1.body.id, "revoke")).status, 409, "repeated revoke");
  assert.equal((await close(a1.body.id, "withdraw")).status, 409);
  assert.equal((await ask(eA, full(d(3)))).status, 201);
  assert.equal((await ask(eA, full(d(4)))).status, 409, "no double restoration");
  const bal = (await me(eA, NEXT)).row.balance;
  assert.deepEqual([bal.usedDays, bal.pendingDays, bal.availableDays], [0, 1, 1]);

  const adj = { employeeId: eA.id, month: NEXT, fullDaysDelta: 1, reason: "Compensation day" };
  assert.equal((await api("/leave/adjustments", { method: "POST", ...admin, body: adj })).status, 403);
  const made = await api("/leave/adjustments", { method: "POST", ...superA, body: adj });
  assert.equal(made.status, 201, made.text);
  assert.equal((await ask(eA, full(d(4)))).status, 201, "the adjustment raised the balance");
  const list = await api(`/leave/adjustments?employeeId=${eA.id}`, admin);
  assert.deepEqual(list.body.items.map((x: { fullDaysDelta: number; reason: string }) => [x.fullDaysDelta, x.reason]), [[1, "Compensation day"]]);
  assert.equal((await api(`/leave/adjustments?employeeId=${eA.id}`, { bearer: eD.bearer })).status, 403);

  const eF = await employee();
  assert.deepEqual([(await me(eF, CUR)).row.balance.allocated, (await me(eF, CUR)).row.balance.availableDays], [true, 1]);
  assert.equal((await me(eF, NEXT)).row.balance.carriedDays, 0, "no carry-forward by default");
  await setPolicy({ carryForwardMaxDays: 0.5 });
  assert.equal((await me(eF, NEXT)).row.balance.carriedDays, 0.5, "capped at the policy maximum");
  await setPolicy();

  await setPolicy({ enabled: false });
  assert.equal((await ask(eD, short(d(3)))).status, 201, "policy off: the old rules");
  await setPolicy();
});

let headTeam: string, otherTeam: string, H: Emp, M: Emp, O: Emp;
test("approval: one of two concurrent Super Admin approvals wins; Admin approves but cannot administer; team head scope", async () => {
  const e = await employee();
  const x = (await ask(e, full(d(5)))).body.id;
  const both = await Promise.all([decide(x, "approve", superA), decide(x, "approve", superB)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const winner = both.find((r) => r.status === 200)!.body;
  assert.equal((await api(`/leave/${x}`, admin)).body.decidedBy.email, winner.decidedBy.email);
  const decided = (await db.execute({ sql: "SELECT actor_id, actor_role FROM leave_audit_events WHERE leave_request_id = ? AND action = 'REQUEST_APPROVED'", args: [x] })).rows;
  assert.equal(decided.length, 1);
  assert.deepEqual([decided[0]!.actor_id, decided[0]!.actor_role], [winner.decidedBy.id, "SUPER_ADMIN"]);
  assert.equal((await decide(x, "reject")).status, 409, "repeated decision");

  const y = (await ask(e, full(d(6, NEXT2)))).body.id; // one day a month: the next request is in another month
  assert.equal((await decide(y, "approve", { bearer: e.bearer })).status, 403, "employee");
  assert.equal((await decide(y, "approve")).status, 200, "plain Admin approves");
  assert.equal((await db.execute({ sql: "SELECT actor_role FROM leave_audit_events WHERE leave_request_id = ? AND action = 'REQUEST_APPROVED'", args: [y] })).rows[0]!.actor_role, "ADMIN");
  for (const [method, path, body] of [
    ["POST", `/leave/${y}/revoke`, { reason: "Not allowed" }],
    ["POST", `/leave/${y}/withdraw`, { reason: "Not allowed" }],
    ["POST", `/leave/${y}/correct`, { ...full(d(7)), adminReason: "Not allowed" }],
    ["POST", "/leave/admin", { ...full(d(7)), employeeId: e.id, adminReason: "Not allowed" }],
    ["POST", "/leave/adjustments", { employeeId: e.id, month: NEXT, fullDaysDelta: 1, reason: "Not allowed" }],
    ["POST", "/leave/imports/preview", { fileName: "a.csv", csv: "x" }],
    ["GET", "/leave/imports/template", undefined],
    ["GET", "/leave/audit", undefined],
    ["GET", "/leave/allocations", undefined],
  ] as const) {
    assert.equal((await api(path, { method, ...admin, body })).status, 403, `Admin ${method} ${path}`);
    assert.equal((await api(path, { method, bearer: e.bearer, body })).status, 403, `employee ${method} ${path}`);
  }

  // Revoking changes no attendance record.
  const counts = async () => (await db.execute({ sql: "SELECT (SELECT count(*) FROM attendance_sessions WHERE employee_id = ?1) s, (SELECT count(*) FROM attendance_events WHERE employee_id = ?1) e, (SELECT employment_status FROM employee_profiles WHERE id = ?1) st", args: [e.id] })).rows[0];
  const before = await counts();
  assert.equal((await close(y, "revoke")).status, 200);
  assert.deepEqual(await counts(), before);

  [H, M, O] = [await employee(), await employee(), await employee()];
  const t = await api("/teams", { method: "POST", ...admin, body: { name: "Leave Alpha", headUserId: H.userId } });
  headTeam = t.body.id;
  assert.equal((await api(`/teams/${headTeam}/members`, { method: "PUT", ...admin, body: { employeeIds: [M.id, H.id] } })).status, 200);
  otherTeam = (await api("/teams", { method: "POST", ...admin, body: { name: "Leave Beta" } })).body.id;
  const m = (await ask(M, full(d(8), { reason: "Member private reason" }))).body.id;
  const o = (await ask(O, full(d(8)))).body.id;
  const h = (await ask(H, full(d(9)))).body.id;
  assert.equal((await decide(o, "approve", { bearer: H.bearer })).status, 404, "outside the head's teams");
  assert.equal((await decide(h, "approve", { bearer: H.bearer })).status, 403, "own request");
  assert.equal((await decide(m, "approve", { bearer: H.bearer })).status, 200);
  const ha = (await db.execute({ sql: "SELECT actor_id, actor_role FROM leave_audit_events WHERE leave_request_id = ? AND action = 'REQUEST_APPROVED'", args: [m] })).rows[0]!;
  assert.deepEqual([ha.actor_id, ha.actor_role], [H.userId, "TEAM_HEAD"]);
  assert.equal((await close(m, "revoke", { bearer: H.bearer })).status, 403);
});

let corrected: { original: string; replacement: string };
test("Super Admin: enter leave for an employee, correct (supersede), and the closing rows", async () => {
  const e = await employee();
  // Room for three requests in one month (entitlement 1 + 2).
  assert.equal((await api("/leave/adjustments", { method: "POST", ...superA, body: { employeeId: e.id, month: NEXT, fullDaysDelta: 2, reason: "Room for the test" } })).status, 201);
  const entered = await api("/leave/admin", { method: "POST", ...superA, body: { ...full(d(10)), employeeId: e.id, approve: true, adminReason: "Phoned in sick" } });
  assert.equal(entered.status, 201, entered.text);
  assert.deepEqual(
    [entered.body.status, entered.body.requestedBy.email, entered.body.enteredBy.email, entered.body.decidedBy.email, entered.body.history[0].by.email],
    ["APPROVED", e.email, "supera@example.com", "supera@example.com", "supera@example.com"],
  );
  const pending = await api("/leave/admin", { method: "POST", ...superA, body: { ...half(d(11)), employeeId: e.id, adminReason: "Entered from email" } });
  assert.deepEqual([pending.status, pending.body.status], [201, "PENDING"]);
  assert.equal((await api("/leave/admin", { method: "POST", ...superA, body: { ...full(d(12)), employeeId: randomUUID(), adminReason: "Nobody" } })).status, 404);
  assert.equal((await api("/leave/admin", { method: "POST", ...superA, body: { ...full(d(10)), employeeId: e.id, adminReason: "Overlap" } })).status, 409);

  const fix = await api(`/leave/${entered.body.id}/correct`, { method: "POST", ...superB, body: { ...full(d(12)), adminReason: "Wrong date" } });
  assert.equal(fix.status, 201, fix.text);
  assert.deepEqual([fix.body.status, fix.body.decidedBy.email, fix.body.enteredBy.email, fix.body.requestedBy.email, fix.body.startDate], ["APPROVED", "superb@example.com", "superb@example.com", e.email, d(12)]);
  const old = (await api(`/leave/${entered.body.id}`, superA)).body;
  assert.deepEqual([old.status, old.closure.kind, old.closure.replacedBy, old.history.at(-1).action], ["SUPERSEDED", "SUPERSEDED", fix.body.id, "SUPERSEDED"]);
  assert.equal((await api(`/leave/${entered.body.id}/correct`, { method: "POST", ...superB, body: { ...full(d(13)), adminReason: "Again" } })).status, 409);
  assert.equal((await ask(e, full(d(10)))).status, 201, "the superseded date is free again");
  corrected = { original: entered.body.id, replacement: fix.body.id };
});

test("audit: every action has its row (actor, role, previous, next, reason); append-only; central /audit shows leave", async () => {
  const items = (await api(`/leave/audit?leaveRequestId=${revokedId}`, superA)).body.items.reverse();
  assert.deepEqual(items.map((i: { action: string; actorRole: string }) => [i.action, i.actorRole]), [["REQUEST_CREATED", "EMPLOYEE"], ["REQUEST_APPROVED", "ADMIN"], ["REQUEST_REVOKED", "SUPER_ADMIN"]]);
  const rv = items[2];
  assert.deepEqual([rv.actor.id, rv.previous, rv.next, rv.reason, rv.employee.id], [superA.id, { status: "APPROVED" }, { status: "REVOKED" }, "Owner decision", eA.id]);
  assert.equal(items[0].actor.email, eA.email);
  assert.equal(JSON.stringify(items).includes("reason\":\"Member"), false);
  const c = (await api(`/leave/audit?action=REQUEST_CORRECTED&leaveRequestId=${corrected.original}`, superA)).body.items[0];
  assert.deepEqual([c.relatedId, c.previous.startDate, c.next.startDate, c.reason], [corrected.replacement, d(10), d(12), "Wrong date"]);
  assert.ok((await api("/leave/audit?action=BALANCE_ADJUSTED", superA)).body.items.some((i: { reason: string }) => i.reason === "Compensation day"));

  const t = await api("/leave/types", { method: "POST", ...admin, body: { name: "Study", paid: true, yearlyAllowanceDays: 5, shortHoursPerMonth: null, monthlyEntitlement: true } });
  assert.equal(t.body.monthlyEntitlement, true);
  await api(`/leave/types/${t.body.id}`, { method: "PATCH", ...superA, body: { yearlyAllowanceDays: 7 } });
  const types = (await api("/leave/audit?pageSize=100", superA)).body.items.filter((i: { relatedId: string }) => i.relatedId === t.body.id);
  assert.deepEqual(types.map((i: { action: string; actorRole: string }) => [i.action, i.actorRole]), [["TYPE_CHANGED", "SUPER_ADMIN"], ["TYPE_CREATED", "ADMIN"]]);
  assert.deepEqual([types[0].previous.yearlyAllowanceDays, types[0].next.yearlyAllowanceDays], [5, 7]);

  await assert.rejects(db.execute("UPDATE leave_audit_events SET reason = 'x'"), /append_only/);
  await assert.rejects(db.execute("DELETE FROM leave_audit_events"), /append_only/);
  const today = localDate(Date.now(), "UTC");
  const range = `from=${addDays(today, -1)}&to=${addDays(today, 1)}&pageSize=200`;
  // M4: the leave audit is Super Admin only, in /leave/audit and in the central view alike.
  assert.equal((await api(`/audit?source=LEAVE&${range}`, admin)).status, 403, "plain Admin asking for the leave source");
  const all = await api(`/audit?${range}`, admin);
  assert.equal(all.status, 200, all.text);
  assert.ok(all.body.items.length > 0 && all.body.items.every((i: { source: string }) => i.source !== "LEAVE"), "left out of the plain Admin's unfiltered view");
  assert.ok((await api(`/audit?${range}`, superA)).body.items.some((i: { source: string }) => i.source === "LEAVE"));
  const central = await api(`/audit?source=LEAVE&${range}`, superA);
  assert.equal(central.status, 200, central.text);
  const ev = central.body.items.find((i: { action: string; resource: { id: string } }) => i.action === "LEAVE_REQUEST_REVOKED" && i.resource.id === revokedId);
  assert.deepEqual([ev.actor.id, ev.target.userId, ev.reason, ev.details.actorRole], [superA.id, eA.userId, "Owner decision", "SUPER_ADMIN"]);
});

test("historical import: template, preview (mapping, errors, duplicates, warnings), commit, idempotency", async () => {
  const imp = await employee();
  const other = await employee();
  const PAST = localDate(Date.now() - 90 * 86_400_000, "UTC").slice(0, 7);
  const p = (n: number) => workday(PAST, n);
  assert.equal((await ask(imp, full(p(5)))).status, 201, "an existing Workfolio request");
  const tpl = await api("/leave/imports/template", superA);
  assert.deepEqual([tpl.status, tpl.text, tpl.res.headers.get("content-type")?.startsWith("text/csv")], [200, LEAVE_IMPORT_TEMPLATE, true]);

  const header = LEAVE_IMPORT_COLUMNS.join(",");
  const csv = [
    header,
    `LEAVE,${imp.code},OLD-1,General,${p(1)},${p(1)},FULL_DAY,,,APPROVED,,,,"Imported, with comma"`,
    `LEAVE,${imp.code.toLowerCase()},OLD-2,,${p(2)},${p(2)},SHORT,09:00,13:00,APPROVED,,,,`,
    `LEAVE,${imp.code},OLD-3,,${p(3)},${p(3)},FIRST_HALF,,,PENDING,,,,`,
    `LEAVE,${imp.code},OLD-1,,${p(4)},${p(4)},FULL_DAY,,,APPROVED,,,,`,
    `LEAVE,${imp.code},OLD-5,,${p(5)},${p(5)},FULL_DAY,,,APPROVED,,,,`,
    `LEAVE,NOPE-9,OLD-6,,${p(1)},${p(1)},FULL_DAY,,,APPROVED,,,,`,
    `LEAVE,${imp.code},OLD-7,,2026-02-30,2026-02-30,FULL_DAY,,,APPROVED,,,,`,
    `LEAVE,${imp.code},OLD-8,Unknown,${p(6)},${p(6)},FULL_DAY,,,APPROVED,,,,`,
    `ADJUSTMENT,${imp.code},BAL-1,,,,,,,,${PAST},0.5,0,Opening balance`,
    "",
  ].join("\n");
  const pre = await api("/leave/imports/preview", { method: "POST", ...superA, body: { fileName: "old.csv", csv } });
  assert.equal(pre.status, 200, pre.text);
  assert.deepEqual(pre.body.totals, { rows: 9, import: 4, duplicate: 2, error: 3 });
  const row = (line: number) => pre.body.rows.find((r: { line: number }) => r.line === line);
  assert.deepEqual([row(2).outcome, row(2).employee.id, row(2).record.note], ["IMPORT", imp.id, "Imported, with comma"]);
  assert.match(row(3).warnings.join(), /longer than 2 hours/);
  assert.match(row(4).warnings.join(), /PENDING/);
  assert.deepEqual([row(5).outcome, row(5).errors[0]], ["DUPLICATE", "Repeats line 2"]);
  assert.match(row(6).errors[0], /exists in Workfolio/);
  assert.match(row(7).errors.join(), /No employee has the code NOPE-9/);
  assert.equal(row(8).outcome, "ERROR");
  assert.match(row(9).errors.join(), /No leave type is named Unknown/);
  assert.equal(row(10).recordType, "ADJUSTMENT");
  assert.equal(pre.body.alreadyImported, false);

  assert.equal((await api("/leave/imports/preview", { method: "POST", ...superA, body: { fileName: "x.csv", csv: "a,b\n1,2\n" } })).status, 400, "not the template header");
  assert.equal((await api("/leave/imports", { method: "POST", ...superA, body: { fileName: "old.csv", csv, fileSha256: "0".repeat(64) } })).status, 400, "changed since the preview");
  const commit = await api("/leave/imports", { method: "POST", ...superA, body: { fileName: "old.csv", csv, fileSha256: pre.body.fileSha256 } });
  assert.equal(commit.status, 201, commit.text);
  assert.deepEqual([commit.body.batch.importedRows, commit.body.batch.duplicateRows, commit.body.batch.failedRows, commit.body.skipped.length], [4, 2, 3, 5]);
  assert.equal((await api("/leave/imports", { method: "POST", ...superA, body: { fileName: "old.csv", csv, fileSha256: pre.body.fileSha256 } })).status, 409, "same file again");
  assert.equal((await api("/leave/imports/preview", { method: "POST", ...superA, body: { fileName: "old.csv", csv } })).body.alreadyImported, true);
  assert.equal((await api("/leave/imports", superA)).body.total, 1);
  const audit = (await api("/leave/audit?action=HISTORY_IMPORTED", superA)).body.items[0];
  assert.deepEqual([audit.relatedId, audit.next.importedRows], [commit.body.batch.id, 4]);

  const hist = await api(`/leave/history?employeeId=${imp.id}`, admin);
  assert.deepEqual(hist.body.items.map((h: { sourceRef: string }) => h.sourceRef).sort(), ["OLD-1", "OLD-2", "OLD-3"]);
  assert.equal((await api("/leave/history?mine=true", { bearer: imp.bearer })).body.total, 3);
  assert.equal((await api(`/leave/history?employeeId=${imp.id}`, { bearer: other.bearer })).status, 404);
  assert.equal((await api("/leave/history", { bearer: other.bearer })).body.total, 0, "employees see only their own");
  assert.match((await ask(imp, full(p(1)))).body.message, /overlaps your approved request/, "imported leave counts in the ledger");
  const sameSlot = await ask(imp, half(p(3)));
  assert.equal(sameSlot.status, 201, `imported PENDING history holds nothing (it can never be decided): ${sameSlot.text}`);
  const cal = (await api(`/leave/calendar?month=${PAST}&employeeId=${imp.id}`, superA)).body;
  assert.ok(cal.entries.some((x: { source: string; status: string }) => x.source === "IMPORT" && x.status === "APPROVED"));

  // A different file repeating OLD-1: row-level idempotency by source_ref.
  const csv2 = [header, `LEAVE,${imp.code},OLD-1,,${p(7)},${p(7)},FULL_DAY,,,APPROVED,,,,Second export`, `LEAVE,${imp.code},OLD-9,,${p(8)},${p(8)},FULL_DAY,,,APPROVED,,,,`, `ADJUSTMENT,${imp.code},BAL-1,,,,,,,,${PAST},1,0,Again`].join("\n");
  const pre2 = await api("/leave/imports/preview", { method: "POST", ...superA, body: { fileName: "new.csv", csv: csv2 } });
  assert.deepEqual(pre2.body.rows.map((r: { outcome: string }) => r.outcome), ["DUPLICATE", "IMPORT", "DUPLICATE"]);
  assert.match(pre2.body.rows[0].errors[0], /Already imported \(source_ref OLD-1\)/);
  const c2 = await api("/leave/imports", { method: "POST", ...superA, body: { fileName: "new.csv", csv: csv2, fileSha256: pre2.body.fileSha256 } });
  assert.deepEqual([c2.status, c2.body.batch.importedRows], [201, 1]);
});

test("import bodies: the leave import routes accept JSON up to 3 MB; every other route keeps the 1 MB cap", async () => {
  const big = "x".repeat(1_100_000);
  const imp = await api("/leave/imports/preview", { method: "POST", ...superA, raw: JSON.stringify({ fileName: "big.csv", csv: big }) });
  assert.equal(imp.status, 400, "parsed, then refused by validation (csv over LEAVE_IMPORT_MAX_BYTES), not 413");
  // L2: a 1,000,000-character CSV with heavy escaping (~2 MB of JSON) reaches validation instead of a 413.
  const escaped = JSON.stringify({ fileName: "quotes.csv", csv: `${LEAVE_IMPORT_COLUMNS.join(",")}\n${'"'.repeat(1_000_000 - LEAVE_IMPORT_COLUMNS.join(",").length - 1)}` });
  assert.ok(escaped.length > 1_900_000);
  const heavy = await api("/leave/imports/preview", { method: "POST", ...superA, raw: escaped });
  assert.ok(heavy.status === 200 || heavy.status === 400, `${heavy.status}: ${heavy.text.slice(0, 200)}`);
  const huge = await api("/leave/imports", { method: "POST", ...superA, raw: JSON.stringify({ fileName: "huge.csv", csv: "x".repeat(3_200_000), fileSha256: "0".repeat(64) }) });
  assert.equal(huge.status, 413, "the import routes are capped too");
  const other = await api("/leave", { method: "POST", bearer: eA.bearer, raw: JSON.stringify({ ...full(d(1)), reason: big }) });
  assert.equal(other.status, 413, other.text.slice(0, 200));
  const policyRoute = await api("/leave/policy", { method: "PUT", ...superA, raw: JSON.stringify({ ...policy, reason: big }) });
  assert.equal(policyRoute.status, 413);
});

test("isolation, calendar and list filters", async () => {
  const [a, b] = [await employee(), await employee()];
  const ra = (await ask(a, full(d(14), { reason: "Private A" }))).body.id;
  await ask(b, full(d(14)));
  assert.equal((await api(`/leave/${ra}`, { bearer: b.bearer })).status, 404);
  assert.equal((await api(`/leave?employeeId=${a.id}`, { bearer: b.bearer })).status, 404);
  assert.equal((await api(`/leave?teamId=${headTeam}`, { bearer: b.bearer })).status, 404);
  assert.equal((await api(`/leave/calendar?month=${NEXT}&employeeId=${a.id}`, { bearer: b.bearer })).status, 404);
  assert.equal((await api(`/leave/calendar?month=${NEXT}&teamId=${headTeam}`, { bearer: b.bearer })).status, 404);
  assert.equal((await api("/leave/entitlements", { bearer: b.bearer })).status, 403);
  const own = (await api(`/leave/calendar?month=${NEXT}`, { bearer: b.bearer })).body;
  assert.ok(own.entries.length >= 1 && own.entries.every((x: { employee: { id: string } }) => x.employee.id === b.id));
  assert.equal(own.days.length, Number(monthEnd(NEXT).slice(8)));
  assert.equal(own.days[0], `${NEXT}-01`);
  assert.ok(!JSON.stringify(own).includes("Private A"));

  // Reasons in the calendar: the employee themself and admins only.
  const entry = (cal: { entries: { employee: { id: string }; reason: string | null }[] }, id: string) => cal.entries.find((x) => x.employee.id === id)!;
  const headCal = (await api(`/leave/calendar?month=${NEXT}`, { bearer: H.bearer })).body;
  assert.equal(entry(headCal, M.id).reason, null, "hidden from the team head");
  assert.ok(headCal.entries.every((x: { employee: { id: string } }) => [M.id, H.id].includes(x.employee.id)), "own and team only");
  assert.equal(entry((await api(`/leave/calendar?month=${NEXT}`, { bearer: M.bearer })).body, M.id).reason, "Member private reason");
  assert.equal(entry((await api(`/leave/calendar?month=${NEXT}&teamId=${headTeam}`, admin)).body, M.id).reason, "Member private reason");
  assert.equal((await api(`/leave/calendar?month=${NEXT}&teamId=${otherTeam}`, { bearer: H.bearer })).status, 404);

  // Reading someone else's leave is audited (like other modules); one's own is not.
  await api(`/leave/${ra}`, admin);
  const reads = (await db.execute({ sql: "SELECT metadata FROM account_audit WHERE action = 'EMPLOYEE_ATTENDANCE_VIEWED' AND target_user_id = ?", args: [a.userId] })).rows;
  assert.ok(reads.some((r) => JSON.parse(String(r.metadata)).view === "leave"));
  const viewed = async () => Number((await db.execute({ sql: "SELECT count(*) AS n FROM account_audit WHERE action = 'EMPLOYEE_ATTENDANCE_VIEWED' AND target_user_id = ?", args: [a.userId] })).rows[0]!.n);
  const before = await viewed();
  await api(`/leave/${ra}`, { bearer: a.bearer });
  assert.equal(await viewed(), before, "own reads are not audited");

  const statuses = async (q: string, who: Who = admin) => {
    const r = await api(`/leave?pageSize=100&${q}`, who);
    assert.equal(r.status, 200, r.text);
    return r.body.items as { id: string; status: string; startDate: string; portion: string; employee: { id: string } }[];
  };
  const revoked = await statuses("status=REVOKED");
  assert.ok(revoked.length >= 2 && revoked.every((x) => x.status === "REVOKED") && revoked.some((x) => x.id === revokedId));
  assert.ok((await statuses("status=SUPERSEDED")).some((x) => x.id === corrected.original));
  assert.ok((await statuses(`employeeId=${eA.id}&month=${NEXT2}`)).every((x) => x.startDate.startsWith(NEXT2)));
  assert.ok((await statuses(`employeeId=${eA.id}&year=${NEXT2.slice(0, 4)}`)).every((x) => x.startDate.startsWith(NEXT2.slice(0, 4))));
  const shorts = await statuses(`employeeId=${eD.id}&portion=SHORT`);
  assert.ok(shorts.length === 3 && shorts.every((x) => x.portion === "SHORT"));
  assert.equal((await statuses(`leaveTypeId=${DEFAULT_LEAVE_TYPE_ID}&employeeId=${a.id}`)).length, 1);
  const team = await statuses(`teamId=${headTeam}`);
  assert.ok(team.length && team.every((x) => [M.id, H.id].includes(x.employee.id)));
  assert.ok((await statuses(`teamId=${headTeam}`, { bearer: H.bearer })).length > 0);
  assert.equal((await api(`/leave?teamId=${otherTeam}`, { bearer: H.bearer })).status, 404);
  assert.ok((await statuses("mine=true", { bearer: H.bearer })).every((x) => x.employee.id === H.id), "mine=true: own only");

  const ent = await api(`/leave/entitlements?month=${NEXT}&pageSize=100`, { bearer: H.bearer });
  assert.equal(ent.status, 200, ent.text);
  assert.deepEqual(ent.body.items.map((r: { employee: { id: string } }) => r.employee.id).sort(), [M.id, H.id].sort());
});

test("concurrent creates that each fit alone but not together: one 201, one 409", async () => {
  const e = await employee();
  const both = await Promise.all([ask(e, full(d(15))), ask(e, full(d(16)))]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(Number((await db.execute({ sql: "SELECT count(*) AS n FROM leave_requests WHERE employee_id = ?", args: [e.id] })).rows[0]!.n), 1);
});

// ---- Security review fixes ----

test("H1: only a Super Admin can create a type outside the monthly entitlement or change monthlyEntitlement", async () => {
  const body = { paid: true, yearlyAllowanceDays: null, shortHoursPerMonth: null };
  assert.equal((await api("/leave/types", { method: "POST", ...admin, body: { ...body, name: "Escape", monthlyEntitlement: false } })).status, 403);
  const t = await api("/leave/types", { method: "POST", ...admin, body: { ...body, name: "Bound" } });
  assert.deepEqual([t.status, t.body.monthlyEntitlement], [201, true], "omitted = bound by the monthly entitlement");
  assert.equal((await api(`/leave/types/${t.body.id}`, { method: "PATCH", ...admin, body: { monthlyEntitlement: false } })).status, 403);
  assert.equal((await api(`/leave/types/${DEFAULT_LEAVE_TYPE_ID}`, { method: "PATCH", ...admin, body: { monthlyEntitlement: false } })).status, 403, "General cannot be taken out by an Admin");
  const same = await api(`/leave/types/${t.body.id}`, { method: "PATCH", ...admin, body: { monthlyEntitlement: true, yearlyAllowanceDays: 3 } });
  assert.deepEqual([same.status, same.body.yearlyAllowanceDays], [200, 3], "an unchanged flag is not a change");
  const off = await api(`/leave/types/${t.body.id}`, { method: "PATCH", ...superA, body: { monthlyEntitlement: false } });
  assert.deepEqual([off.status, off.body.monthlyEntitlement], [200, false]);
  const audit = (await api("/leave/audit?action=TYPE_CHANGED&pageSize=100", superA)).body.items.find((i: { relatedId: string; actorRole: string; next: { monthlyEntitlement: boolean } }) => i.relatedId === t.body.id && !i.next.monthlyEntitlement);
  assert.deepEqual([audit.actorRole, audit.previous.monthlyEntitlement, audit.next.monthlyEntitlement], ["SUPER_ADMIN", true, false]);
  assert.equal((await api("/leave/types", { method: "POST", ...superA, body: { ...body, name: "Outside", monthlyEntitlement: false } })).status, 201);
});

test("M2: with carry-forward, using an earlier month cannot take back days a later month already used", async () => {
  await setPolicy({ carryForwardMaxDays: 1 });
  const e = await employee();
  // NEXT unused: 1 day carried into NEXT2, so NEXT2 has 2 days (projected entitlement 1 + carry 1).
  const a = await ask(e, full(d(1, NEXT2)));
  const b = await ask(e, full(d(2, NEXT2)));
  assert.deepEqual([a.status, b.status], [201, 201]);
  const r = await ask(e, full(d(1)));
  assert.equal(r.status, 409, "NEXT's day is what NEXT2 already relies on");
  assert.match(r.body.message, new RegExp(`Not enough leave for ${NEXT2}: this request lowers the days carried into ${NEXT2}`));
  // Approve stage: only approved usage counts, so after approving both NEXT2 days NEXT is still refused at approval.
  assert.equal((await decide(a.body.id, "approve")).status, 200);
  assert.equal((await decide(b.body.id, "approve")).status, 200);
  const x = await api("/leave/admin", { method: "POST", ...superA, body: { ...full(d(1)), employeeId: e.id, approve: true, adminReason: "Entered late" } });
  assert.equal(x.status, 409, x.text);
  // Withdrawing one NEXT2 day frees the carry again.
  assert.equal((await close(a.body.id, "revoke")).status, 200);
  assert.equal((await ask(e, full(d(1)))).status, 201);
  await setPolicy();
});

test("M6: future months are projected from the current policy, never stored; the current month is stored on demand", async () => {
  const e = await employee();
  assert.equal((await ask(e, full(d(3)))).status, 201);
  assert.equal((await ask(e, full(d(1, CUR)))).status, 201);
  assert.deepEqual(await entRows(e.id), [`${CUR}:ON_DEMAND`], "only the current month has a record");
  const before = (await me(e, NEXT)).row.balance;
  assert.deepEqual([before.allocated, before.availableDays], [false, 1]);
  await setPolicy({ fullDaysPerMonth: 2 });
  assert.equal((await me(e, NEXT)).row.balance.availableDays, 2, "a policy change before the month applies to it");
  assert.equal((await ask(e, full(d(4)))).status, 201);
  assert.deepEqual(await entRows(e.id), [`${CUR}:ON_DEMAND`]);
  await setPolicy();
});

test("M5 + L1: import overlaps with imported history or earlier file rows are duplicates; preview keeps raw cells; a failed-row file re-imports", async () => {
  const imp = await employee();
  const PAST = localDate(Date.now() - 120 * 86_400_000, "UTC").slice(0, 7);
  const p = (n: number) => workday(PAST, n);
  const header = LEAVE_IMPORT_COLUMNS.join(",");
  const send = async (csv: string, commit = false) => {
    const pre = await api("/leave/imports/preview", { method: "POST", ...superA, body: { fileName: "m5.csv", csv } });
    assert.equal(pre.status, 200, pre.text);
    if (!commit) return pre.body;
    const c = await api("/leave/imports", { method: "POST", ...superA, body: { fileName: "m5.csv", csv, fileSha256: pre.body.fileSha256 } });
    assert.equal(c.status, 201, c.text);
    return pre.body;
  };
  await send([header, `LEAVE,${imp.code},H-1,,${p(1)},${p(1)},FULL_DAY,,,APPROVED,,,,`].join("\n"), true);
  const pre = await send([
    header,
    `LEAVE,${imp.code},N-1,,${p(1)},${p(1)},FIRST_HALF,,,APPROVED,,,,`, // line 2: inside imported H-1
    `LEAVE,${imp.code},N-2,,${p(2)},${p(2)},FULL_DAY,,,APPROVED,,,,`, // line 3
    `LEAVE,${imp.code},N-3,,${p(2)},${p(2)},SHORT,10:00,11:00,PENDING,,,,`, // line 4: overlaps line 3
    `LEAVE,${imp.code},N-4,,${p(2)},${p(2)},FULL_DAY,,,REJECTED,,,,`, // line 5: rejected history holds no time
    `LEAVE,BAD-CODE,N-5,,${p(3)},${p(3)},FULL_DAY,,,APPROVED,,,,`, // line 6
  ].join("\n"));
  assert.deepEqual(pre.rows.map((r: { outcome: string }) => r.outcome), ["DUPLICATE", "IMPORT", "DUPLICATE", "IMPORT", "ERROR"]);
  assert.match(pre.rows[0].errors[0], /Overlaps imported history H-1/);
  assert.equal(pre.rows[2].errors[0], "Overlaps line 3 (source_ref N-2) of this file");
  assert.deepEqual(pre.rows[4].cells, ["LEAVE", "BAD-CODE", "N-5", "", p(3), p(3), "FULL_DAY", "", "", "APPROVED", "", "", "", ""], "raw cells as uploaded");

  // A failed-row file: the template columns plus a trailing "errors" column, which import ignores.
  const fixed = await send([`${header},errors`, `LEAVE,${imp.code},N-5,,${p(3)},${p(3)},FULL_DAY,,,APPROVED,,,,,No employee has the code BAD-CODE`].join("\n"));
  assert.deepEqual([fixed.rows[0].outcome, fixed.rows[0].errors], ["IMPORT", []]);
});
