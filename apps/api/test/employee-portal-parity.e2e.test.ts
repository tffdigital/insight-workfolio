// Employee portal reference parity (docs/status/EMPLOYEE-PORTAL-PARITY-TRACKER.md): PP-01 change password,
// PP-02 employee holiday calendar, PP-04 own analytics. In-process API, in-memory database, synthetic data.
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
const NEW_PASSWORD = "a brand new password 2";
const H = 3_600_000;

let app: INestApplication;
let base: string;
let db: { execute: (q: string | { sql: string; args: unknown[] }) => Promise<{ rows: Record<string, unknown>[] }> };
let admin: string;

async function api(path: string, { method = "GET", body, cookie, bearer, device }: { method?: string; body?: unknown; cookie?: string; bearer?: string; device?: string } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (device) headers["x-device-id"] = device;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const json = (res.headers.get("content-type") ?? "").includes("json") && text;
  return { status: res.status, body: json ? JSON.parse(text) : undefined, text, res };
}
const cookieOf = (r: Awaited<ReturnType<typeof api>>) => r.res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const webLogin = (email: string, password: string) => api("/auth/login", { method: "POST", body: { email, password } });

let seq = 0;
/** A new employee with a password, signed in on the web (cookie) and in the desktop app (bearer). */
async function employee() {
  const n = ++seq;
  const email = `pp${n}@example.com`;
  const r = await api("/employees", { method: "POST", cookie: admin, body: { email, employeeCode: `PP-${n}`, fullName: `Parity ${n}`, timezone: "UTC" } });
  assert.equal(r.status, 201, r.text);
  await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
  const web = await webLogin(email, PASSWORD);
  const desktop = await api("/auth/login", { method: "POST", body: { email, password: PASSWORD, client: "desktop" } });
  return { id: r.body.employee.id as string, userId: r.body.employee.userId as string, email, cookie: cookieOf(web), bearer: desktop.body.accessToken as string };
}

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  db = app.get(DATABASE);
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'admin@example.com', 'ADMIN', ?)", args: [randomUUID(), await hashPassword(PASSWORD)] });
  admin = cookieOf(await webLogin("admin@example.com", PASSWORD));
});
after(() => app.close());

describe("PP-01 change password", () => {
  test("needs a session and the correct current password; a refused change changes nothing", async () => {
    const e = await employee();
    assert.equal((await api("/auth/change-password", { method: "POST", body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } })).status, 401);
    const wrong = await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: "not my password", newPassword: NEW_PASSWORD } });
    assert.equal(wrong.status, 400, wrong.text);
    assert.equal((await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: PASSWORD, newPassword: PASSWORD } })).status, 400, "same password");
    assert.equal((await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: PASSWORD, newPassword: "short" } })).status, 400, "too short");
    assert.equal((await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, extra: 1 } })).status, 400, "unknown field");
    assert.equal((await webLogin(e.email, PASSWORD)).status, 200, "old password still works");
    assert.equal((await api("/auth/me", { bearer: e.bearer })).status, 200, "desktop session untouched");
  });

  test("success: new password works, old does not, other sessions end, this one stays, audited", async () => {
    const e = await employee();
    const ok = await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(ok.body.sessionsRevoked >= 1, "the desktop session was revoked");
    assert.equal((await api("/auth/me", { cookie: e.cookie })).status, 200, "the session that changed it stays signed in");
    assert.equal((await api("/auth/me", { bearer: e.bearer })).status, 401, "the other session ended");
    assert.equal((await webLogin(e.email, PASSWORD)).status, 401, "old password refused");
    assert.equal((await webLogin(e.email, NEW_PASSWORD)).status, 200, "new password accepted");
    const audit = await db.execute({ sql: "SELECT actor_user_id, target_user_id, metadata FROM account_audit WHERE action = 'PASSWORD_CHANGED' AND target_user_id = ?", args: [e.userId] });
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0]!.actor_user_id, e.userId);
    assert.ok(JSON.parse(String(audit.rows[0]!.metadata)).sessionsRevoked >= 1);
    assert.ok(!String(audit.rows[0]!.metadata).includes(NEW_PASSWORD), "never stores the password");
  });

  test("a stolen session cannot guess the current password without limit", async () => {
    const e = await employee();
    let status = 0;
    for (let i = 0; i < 11; i++) status = (await api("/auth/change-password", { method: "POST", cookie: e.cookie, body: { currentPassword: `guess ${i} guess`, newPassword: NEW_PASSWORD } })).status;
    assert.equal(status, 429);
  });
});

describe("PP-02 holiday calendar", () => {
  test("every employee reads date and name only; managing stays admin-only", async () => {
    const e = await employee();
    assert.equal((await api("/holidays", { method: "POST", cookie: admin, body: { date: "2026-12-25", name: "Christmas" } })).status, 201);
    assert.equal((await api("/holidays", { method: "POST", cookie: admin, body: { date: "2027-01-01", name: "New Year" } })).status, 201);
    const cal = await api("/holidays/calendar?year=2026", { cookie: e.cookie });
    assert.equal(cal.status, 200, cal.text);
    assert.deepEqual(cal.body, [{ date: "2026-12-25", name: "Christmas" }]);
    assert.equal((await api("/holidays/calendar", { bearer: e.bearer })).body.length, 2, "no year: all");
    assert.equal((await api("/holidays/calendar?year=1999", { cookie: e.cookie })).status, 400);
    assert.equal((await api("/holidays/calendar")).status, 401);
    assert.equal((await api("/holidays", { cookie: e.cookie })).status, 403, "the admin list (with creator) stays admin-only");
  });
});

describe("PP-04 own analytics", () => {
  test("employee reads only their own figures; no id to tamper with; the per-id route stays admin/head", async () => {
    const e = await employee();
    const other = await employee();
    const today = localDate(Date.now(), "UTC");
    const auditBefore = (await db.execute("SELECT count(*) AS n FROM account_audit WHERE action LIKE 'EMPLOYEE_%'")).rows[0]!.n;
    const mine = await api(`/employees/me/analytics?from=${addDays(today, -6)}&to=${today}`, { cookie: e.cookie });
    assert.equal(mine.status, 200, mine.text);
    assert.equal(mine.body.employee.id, e.id);
    assert.equal(mine.body.days.length, 7, "one zero-filled row per date");
    for (const k of ["workedMinutes", "activeMinutes", "idleShare", "productiveShare"]) assert.ok(k in mine.body.kpis, k);
    assert.notEqual(mine.body.topApps, null, "own activity is readable");
    assert.notEqual(mine.body.leave, null, "own leave is readable");
    assert.equal((await db.execute("SELECT count(*) AS n FROM account_audit WHERE action LIKE 'EMPLOYEE_%'")).rows[0]!.n, auditBefore, "own reads are not audited");

    const defaulted = await api("/employees/me/analytics", { bearer: e.bearer });
    assert.equal(defaulted.status, 200);
    assert.equal(defaulted.body.to, today);

    assert.equal((await api(`/employees/me/analytics?from=${today}`, { cookie: e.cookie })).status, 400, "both dates or neither");
    assert.equal((await api(`/employees/me/analytics?from=${addDays(today, -200)}&to=${today}`, { cookie: e.cookie })).status, 400, "range limit");
    assert.equal((await api("/employees/me/analytics")).status, 401);
    assert.equal((await api(`/employees/${other.id}/analytics`, { cookie: e.cookie })).status, 403, "another employee by id");
    assert.equal((await api(`/employees/${e.id}/analytics`, { cookie: e.cookie })).status, 403, "own id via the admin route");
    const adminView = await api(`/employees/${e.id}/analytics?from=${today}&to=${today}`, { cookie: admin });
    assert.equal(adminView.status, 200, "admin route unchanged");
  });

  test("an account without an employee profile gets a clear refusal", async () => {
    const r = await api("/employees/me/analytics", { cookie: admin });
    assert.equal(r.status, 403, r.text);
  });

  test("a shift today shows in the figures", async () => {
    const e = await employee();
    const device = randomUUID();
    await api("/devices/register", { method: "POST", bearer: e.bearer, body: { installationId: device, deviceName: "Mac", platform: "macos" } });
    const start = Math.max(Date.now() - 2 * H, Date.parse(`${localDate(Date.now(), "UTC")}T00:00:00Z`));
    const sync = await api("/attendance/sync", {
      method: "POST", bearer: e.bearer, device,
      body: { sentAt: new Date().toISOString(), events: [{ id: randomUUID(), type: "CLOCK_IN", occurredAt: new Date(start).toISOString() }, { id: randomUUID(), type: "CLOCK_OUT", occurredAt: new Date(Date.now() - 60_000).toISOString() }] },
    });
    assert.ok(sync.status < 300, sync.text);
    const r = await api("/employees/me/analytics", { cookie: e.cookie });
    assert.ok(r.body.kpis.workedMinutes > 0, JSON.stringify(r.body.kpis));
    assert.equal(r.body.clockLog.length, 1);
  });
});
