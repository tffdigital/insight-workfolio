// P0 browser check (docs/audits/priority-p0): admins can tell a screen-lock break from a manual one and a
// normal clock-out from an automatic one; employees see their own screen-lock breaks. Throwaway API (temporary
// file DB) on :4214, `next dev` on :3214, headless Chrome over CDP on :9514. Synthetic data only.
// Run after `pnpm build:packages && pnpm --filter @workfolio/api build`; needs Google Chrome (macOS path).
// Usage: node apps/dashboard/scripts/verify-p0-breaks.mjs [out-dir]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const ROOT = resolve(import.meta.dirname, "../../..");
const API_PORT = 4214, WEB_PORT = 3214, CDP_PORT = 9514;
const WEB = `http://localhost:${WEB_PORT}`;
const DEV_NOTICE = /Could not validate that a segment in your UI has instant navigation/;
const OUT = process.argv[2] ?? mkdtempSync(join(tmpdir(), "wf-verify-p0-"));
const RUN = join(OUT, "run");
rmSync(RUN, { recursive: true, force: true });
mkdirSync(join(RUN, "shots"), { recursive: true });
Object.assign(process.env, {
  NODE_ENV: "development", LOG_LEVEL: "warn", PORT: String(API_PORT),
  DATABASE_URL: `file:${join(RUN, "p0.db")}`,
  JWT_SECRET: "p0-check-secret-p0-check-secret-p0-check",
  SCREENSHOT_STORAGE: "local", SCREENSHOT_LOCAL_DIR: join(RUN, "shots"), TIMELAPSE_DIR: join(RUN, "videos"),
  CORS_ORIGINS: WEB, DASHBOARD_URL: WEB,
});
const results = [];
const check = (name, ok, detail = "") => (results.push({ name, ok: !!ok }), console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
const M = 60_000, H = 60 * M, DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const hm = (ms) => iso(ms).slice(11, 16);
const PASSWORD = "p0 check password 1";
const NOTICE = "2026-10-screenshots-draft-1";

try {
  const dist = (p) => import(`${ROOT}/apps/api/dist/${p}`);
  const req = createRequire(`${ROOT}/apps/api/package.json`);
  req("reflect-metadata");
  const { NestFactory } = req("@nestjs/core");
  const { AppModule } = await dist("app.module.js");
  const { configureApp } = await dist("app.setup.js");
  const { DATABASE } = await dist("database/database.module.js");
  const { hashPassword } = await dist("auth/crypto.js");
  const { AutoClockOutService } = await dist("shifts/auto-clock-out.service.js");
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn"] });
  configureApp(app);
  await app.listen(API_PORT);
  cleanup.push(() => app.close());
  const db = app.get(DATABASE);
  const api = async (path, { method = "GET", body, cookie, bearer, device } = {}) => {
    const headers = { origin: WEB };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie) headers.cookie = cookie;
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (device) headers["x-device-id"] = device;
    const res = await fetch(`http://localhost:${API_PORT}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined, text, res };
  };

  const now = Date.now();
  const adminId = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, password_hash) VALUES (?, 'admin@example.com', 'ADMIN', ?)", args: [adminId, await hashPassword(PASSWORD)] });
  const adminCookie = (await api("/auth/login", { method: "POST", body: { email: "admin@example.com", password: PASSWORD } })).res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  await db.execute({
    sql: `INSERT INTO screenshot_policies (screenshots_enabled, interval_seconds, webp_quality, max_dimension, capture_scope, retention_days,
            retention_approved, notice_version, reason, changed_by, effective_at) VALUES (0, 60, 70, 1920, 'PRIMARY_DISPLAY', 30, 0, ?, 'p0 check', ?, ?)`,
    args: [NOTICE, adminId, iso(now - 30 * DAY)],
  });

  async function employee(n, name) {
    const email = `p0-${n}@example.com`;
    const r = await api("/employees", { method: "POST", cookie: adminCookie, body: { email, employeeCode: `P0-${n}`, fullName: name, timezone: "UTC" } });
    assert.equal(r.status, 201, r.text);
    await api("/auth/setup-password", { method: "POST", body: { token: r.body.setup.token, password: PASSWORD } });
    const bearer = (await api("/auth/login", { method: "POST", body: { email, password: PASSWORD, client: "desktop" } })).body.accessToken;
    const e = { id: r.body.employee.id, email, name, bearer, device: randomUUID() };
    await api("/devices/register", { method: "POST", bearer, body: { installationId: e.device, deviceName: "Mac", platform: "macos" } });
    await db.execute({ sql: "INSERT INTO monitoring_consents (id, employee_id, notice_version, acknowledged_at) VALUES (?, ?, ?, ?)", args: [randomUUID(), e.id, NOTICE, iso(now - 2 * DAY)] });
    e.sync = async (evs) => {
      const res = await api("/attendance/sync", { method: "POST", bearer, device: e.device, body: { sentAt: iso(Date.now()), events: evs.map(([type, at, cause]) => ({ id: randomUUID(), type, occurredAt: iso(at), ...(cause ? { cause } : {}) })) } });
      assert.equal(res.status, 200, res.text);
      for (const x of res.body.results) assert.equal(x.status, "ACCEPTED", JSON.stringify(x));
    };
    return e;
  }
  // Lena: a closed lock break, a manual break, and now locked again (open lock break). Still clocked in.
  const lena = await employee(1, "Lena Lock");
  await lena.sync([
    ["CLOCK_IN", now - 3 * H], ["BREAK_START", now - 2 * H, "SCREEN_LOCK"], ["BREAK_END", now - 2 * H + 20 * M],
    ["BREAK_START", now - H], ["BREAK_END", now - 50 * M], ["BREAK_START", now - 10 * M, "SCREEN_LOCK"],
  ]);
  // Otto: shift ended 2 h ago, never clocked out → automatic clock-out at shift end + 1 h.
  const otto = await employee(2, "Otto Auto");
  const end = Math.floor((now - 2 * H) / M) * M;
  assert.equal((await api(`/employees/${otto.id}/shift`, { method: "PUT", cookie: adminCookie, body: { startTime: hm(end - 4 * H), endTime: hm(end), timezone: "UTC", workdays: "1234567" } })).status, 200);
  await db.execute({ sql: "UPDATE employee_shifts SET updated_at = ? WHERE employee_id = ?", args: [iso(end - 6 * H), otto.id] });
  await otto.sync([["CLOCK_IN", end - 4 * H]]);
  await app.get(AutoClockOutService).sweep();
  const ottoLast = (await api(`/attendance/history?employeeId=${otto.id}&pageSize=1`, { cookie: adminCookie })).body.items[0];
  check("API: Otto auto clocked out at shift end + 1 h", ottoLast.clockOutAt === iso(end + H) && ottoLast.clockOutReason === "AUTOMATIC_SHIFT_END", JSON.stringify([ottoLast.clockOutAt, ottoLast.clockOutReason]));
  const lenaLast = (await api(`/attendance/history?employeeId=${lena.id}&pageSize=1`, { cookie: adminCookie })).body.items[0];
  check("API: Lena still clocked in while locked, causes [lock, manual, lock]", lenaLast.status === "OPEN" && JSON.stringify(lenaLast.breaks.map((b) => b.cause)) === '["SCREEN_LOCK",null,"SCREEN_LOCK"]');

  const dash = spawn("pnpm", ["exec", "next", "dev", "--port", String(WEB_PORT)], {
    cwd: `${ROOT}/apps/dashboard`, stdio: "ignore", detached: true,
    env: { ...process.env, NODE_ENV: "development", NEXT_PUBLIC_API_URL: `http://localhost:${API_PORT}` },
  });
  cleanup.push(() => { try { process.kill(-dash.pid, "SIGTERM"); } catch {} });
  const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(RUN, "chrome")}`, "--window-size=1440,1000", "--no-first-run", "about:blank"], { stdio: "ignore" });
  cleanup.push(() => chrome.kill("SIGKILL"));
  let target;
  for (let i = 0; i < 150 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json(), () => null);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  cleanup.unshift(() => ws.close());
  let seq = 0;
  const pending = new Map();
  let problems = [];
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) return void (pending.get(msg.id)(msg), pending.delete(msg.id));
    const p = msg.params;
    if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") problems.push(`console.error: ${p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300)}`);
    if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).slice(0, 300)}`);
  });
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, label, ms = 60_000) => {
    for (const stop = Date.now() + ms; Date.now() < stop; await sleep(150)) if (await js(expr).catch(() => false)) return true;
    throw new Error(`timed out waiting for ${label}`);
  };
  const shot = async (name) => writeFileSync(join(OUT, name), Buffer.from((await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  const text = `(document.querySelector("main")?.innerText ?? "")`;
  const has = (s) => `${text}.includes(${JSON.stringify(s)})`;
  const setValue = (selector, value) => js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  const login = async (email) => {
    await cdp("Network.clearBrowserCookies");
    await cdp("Page.navigate", { url: `${WEB}/login` });
    await waitFor(`(() => { const f = document.querySelector('form'); return !!f && location.pathname === "/login" && Object.keys(f).some((k) => k.startsWith('__reactProps')); })()`, "hydrated login form", 120_000);
    await setValue("input[type=email], input[name=email]", email);
    await setValue("input[type=password]", PASSWORD);
    await js("document.querySelector('form').requestSubmit()");
    await waitFor(`location.pathname !== "/login"`, `sign-in as ${email}`);
  };
  const page = async (path, ready, name) => {
    await cdp("Page.navigate", { url: `${WEB}${path}` });
    problems = [];
    try {
      await waitFor(ready, path, 90_000);
      check(name, true);
    } catch {
      check(name, false, (await js(text).catch(() => "")).replace(/\s+/g, " ").slice(0, 400));
    }
    await sleep(600);
    const p = problems.filter((x) => !DEV_NOTICE.test(x));
    check(`${path}: no console errors`, p.length === 0, p.join(" | "));
  };

  let up = false;
  for (let i = 0; i < 300 && !up; i++) {
    up = await fetch(`${WEB}/login`).then((r) => r.ok, () => false);
    if (!up) await sleep(500);
  }
  assert.ok(up, "next dev did not serve /login");

  await login("admin@example.com");
  await page("/attendance", `${has("Lena Lock")} && ${has("(screen lock)")}`, "admin /attendance: Lena 'On break since … (screen lock)'");
  await shot("p0-admin-attendance-live.png");
  await page(`/timesheets/${lena.id}`, `${has("Shifts and breaks")} && ${text}.split("(screen lock)").length === 3`, "admin timesheet Lena: two breaks marked (screen lock), the manual one unmarked");
  await shot("p0-admin-timesheet-lock-breaks.png");
  await page(`/timesheets/${otto.id}`, `${has("Shifts and breaks")} && ${has("automatic clock-out")}`, "admin timesheet Otto: 'automatic clock-out' tag");
  await shot("p0-admin-timesheet-auto-clockout.png");
  await page(`/activity?tab=employee&employeeId=${lena.id}`, `${has("Breaks:")} && ${text}.split("(screen lock)").length >= 3`, "admin /activity Lena: breaks overlay marks screen-lock breaks");
  await shot("p0-admin-activity-lock-breaks.png");

  await login(lena.email);
  await page("/my/attendance", `${text}.split("screen lock").length === 3`, "employee /my/attendance: own two screen-lock breaks labelled");
  await shot("p0-my-attendance-lock-breaks.png");
} catch (err) {
  check("run completed", false, err?.stack ?? String(err));
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {});
  await sleep(500);
  rmSync(RUN, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots: ${OUT}`);
process.exit(failed.length ? 1 : 0);
