// The attendance and monitoring policy set by environment (compose.yaml passes it through): what employees' timesheets
// and desktops then get. In-process API, in-memory database, synthetic person. Defaults are covered by corrections.e2e.
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

Object.assign(process.env, {
  NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL: ":memory:", JWT_SECRET: "test-secret-test-secret-test-secret!",
  SCHEDULED_HOURS_PER_DAY: "9.5", WORKWEEK_START_DAY: "7", OFFLINE_MAX_AGE_DAYS: "3", IDLE_THRESHOLD_SECONDS: "420", ACTIVITY_SAMPLE_SECONDS: "20",
});
const { AppModule } = await import("../dist/app.module.js");
const { configureApp } = await import("../dist/app.setup.js");
const { DATABASE } = await import("../dist/database/database.module.js");
const { hashPassword } = await import("../dist/auth/crypto.js");

const PASSWORD = "employee password 1";
let app: INestApplication;
let base: string;
let bearer: string;
const device = randomUUID();

async function api(path: string, body?: object) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { origin: "http://localhost:3000", "content-type": "application/json", "x-device-id": device, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0);
  base = (await app.getUrl()).replace("[::1]", "localhost");
  const db = app.get(DATABASE);
  const [user, employee, mac] = [randomUUID(), randomUUID(), randomUUID()];
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'e@example.com', 'EMPLOYEE', ?)", args: [user, await hashPassword(PASSWORD)] });
  await db.execute({ sql: "INSERT INTO employee_profiles (id, user_id, employee_code, full_name, timezone) VALUES (?, ?, 'E-1', 'Person One', 'UTC')", args: [employee, user] });
  await db.execute({ sql: "INSERT INTO devices (id, employee_id, device_identifier, device_name, platform) VALUES (?, ?, ?, 'Mac', 'macos')", args: [mac, employee, mac] });
  // Sunday 1 March 2026, 09:00-20:00 with a one-hour break: 10 h net.
  const shift = randomUUID();
  await db.execute({ sql: "INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, status) VALUES (?, ?, ?, '2026-03-01T09:00:00.000Z', 'OPEN')", args: [shift, employee, mac] });
  await db.execute({ sql: "INSERT INTO break_sessions (id, attendance_session_id, started_at, ended_at, status) VALUES (?, ?, '2026-03-01T13:00:00.000Z', '2026-03-01T14:00:00.000Z', 'CLOSED')", args: [randomUUID(), shift] });
  await db.execute({ sql: "UPDATE attendance_sessions SET clock_out_at = '2026-03-01T20:00:00.000Z', status = 'CLOSED' WHERE id = ?", args: [shift] });
  bearer = (await api("/auth/login", { email: "e@example.com", password: PASSWORD, client: "desktop" })).body.accessToken;
  await api("/devices/register", { installationId: device, deviceName: "Mac", platform: "macos" });
});
after(() => app.close());

test("overtime, breaks and the workweek follow the configured policy, not the defaults", async () => {
  const r = await api("/attendance/timesheet?from=2026-03-01&to=2026-03-07");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.policy, { weekStartsOn: 7, scheduledDailyMinutes: 570, maxOfflineAgeDays: 3 });
  const minutes = (ms: number) => ms / 60_000;
  assert.equal(minutes(r.body.totals.netMs), 600);
  assert.equal(minutes(r.body.totals.breakMs), 60);
  assert.equal(minutes(r.body.totals.overtimeMs), 30, "10 h net against 9.5 h; the default 8 h would say 120");
  assert.equal(r.body.weeks[0].weekStart, "2026-03-01", "a week that starts on Sunday; the default would say 2026-02-23");
});

test("desktops get the configured sampling and idle threshold", async () => {
  const r = await api("/activity/me");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.policy.sampleSeconds, 20);
  assert.equal(r.body.policy.idleThresholdSeconds, 420);
});

test("offline events older than the configured limit are not accepted", async () => {
  const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const send = async (days: number) => (await api("/attendance/sync", { sentAt: at(0), events: [{ id: randomUUID(), type: "CLOCK_IN", occurredAt: at(days) }] })).body.results[0].status;
  assert.notEqual(await send(4), "ACCEPTED", "4 days is within the default 7 but over the configured 3");
  assert.equal(await send(2), "ACCEPTED");
});
