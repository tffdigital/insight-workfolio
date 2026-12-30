// Leave management (owner policy 2026-12-09, docs/leave-management/IMPLEMENTATION-PLAN.md) in a real browser:
// Super Admin approve / reject / revoke (reason) / edit (supersede, reason) / record leave for an employee; plain
// Admin and team head read only (no decide buttons, API 403); paid/unpaid split (1 accrued day, 2 requested → paid 1
// unpaid 1) and carry-forward (Jan + Feb unused → 3 days in March); the per-request audit log; the admin month
// calendar (full/half/short markers, holiday, non-workday shading, pending vs approved) and My leave (calendar +
// entitlement); history import of records and adjustments (dry run errors, Import disabled until a clean dry run,
// commit, data visible); attendance with partial-day leave (1 h short leave + late clock-in = LATE, first-half leave +
// afternoon clock-in = PRESENT); 390 px layout without horizontal page scroll; no console errors.
// Throwaway API (temporary file DB) on :4000, dashboard production build on :3119, headless Chrome over CDP on :9359
// (time zone pinned to UTC). Synthetic users only.
// Run after `pnpm build` (dashboard built with NEXT_PUBLIC_API_URL=http://localhost:4000). Needs Google Chrome (macOS
// path) and free ports 4000, 3119 and 9359.
// Usage: node apps/dashboard/scripts/verify-leave-management.mjs [out-dir]
// Direct database writes (test-only, as in the other suites): users with admin titles, the work schedule, and the
// monitoring notice acknowledgement.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const ROOT = resolve(import.meta.dirname, "../../..");
const OUT = process.argv[2] ?? mkdtempSync(join(tmpdir(), "wf-verify-leave-mgmt-"));
const RUN = join(OUT, "run");
rmSync(RUN, { recursive: true, force: true });
mkdirSync(RUN, { recursive: true });
const APP = "http://localhost:3119";
const API = "http://localhost:4000/api/v1";
Object.assign(process.env, {
  NODE_ENV: "development", LOG_LEVEL: "warn", PORT: "4000",
  DATABASE_URL: `file:${join(RUN, "leave-mgmt.db")}`,
  JWT_SECRET: "leave-mgmt-check-secret-leave-mgmt-check",
  SCREENSHOT_STORAGE: "local", SCREENSHOT_LOCAL_DIR: join(RUN, "shots"), TIMELAPSE_DIR: join(RUN, "videos"),
  CORS_ORIGINS: APP, REPORT_SCHEDULER_SECONDS: "0",
});
const req = createRequire(`${ROOT}/apps/api/package.json`);
req("reflect-metadata");
const { NestFactory } = req("@nestjs/core");
const dist = (p) => import(`${ROOT}/apps/api/dist/${p}`);
const { AppModule } = await dist("app.module.js");
const { configureApp } = await dist("app.setup.js");
const { DATABASE } = await dist("database/database.module.js");
const { hashPassword } = await dist("auth/crypto.js");
const { DEFAULT_NOTICE_VERSION, addDays, localDate } = await import(`${ROOT}/packages/shared/dist/index.js`);
const PASSWORD = "leave management check password 1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (ms) => new Date(ms).toISOString();
const results = [];
const check = (name, ok, detail = "") => (results.push({ name, ok: !!ok }), console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`));

// ---- API and synthetic data -------------------------------------------------------------------
const app = await NestFactory.create(AppModule, { logger: ["error"] });
configureApp(app);
await app.listen(4000);
const db = app.get(DATABASE);
const api = async (path, { method = "GET", body, cookie, bearer, device } = {}) => {
  const headers = { origin: APP };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (device) headers["x-device-id"] = device;
  const res = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : undefined, text, res };
};
const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${r.text}`);
  return r.body;
};
const adminUser = async (email, title) => {
  const id = randomUUID();
  await db.execute({ sql: "INSERT INTO users (id, email, role, admin_title, password_hash) VALUES (?, ?, 'ADMIN', ?, ?)", args: [id, email, title, await hashPassword(PASSWORD)] });
  const cookie = (await api("/auth/login", { method: "POST", body: { email, password: PASSWORD } })).res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { id, email, cookie };
};
const SA = await adminUser("super@example.com", "SUPER_ADMIN");
const IT = await adminUser("it-admin@example.com", "ADMIN");
const sa = SA.cookie;

const TODAY = localDate(Date.now(), "UTC");
const Y = Number(TODAY.slice(0, 4));
const MONTH_NO = Number(TODAY.slice(5, 7));
const weekday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7; // ISO 1 = Monday … 7 = Sunday
const firstMonday = (month) => { let d = `${Y}-${month}-01`; while (weekday(d) !== 1) d = addDays(d, 1); return d; };
/** The last Monday–Friday strictly before today: the attendance day. */
let AD = addDays(TODAY, -1);
while (weekday(AD) > 5) AD = addDays(AD, -1);
const dayLabel = (n) => `${n} ${n === 1 ? "day" : "days"}`;

// Work schedule Mon–Fri from 09:00, no grace, in force since last year (so January has non-workdays).
await db.execute({ sql: "INSERT INTO work_schedule_policies (enabled, expected_start, grace_minutes, workdays, reason, changed_by, effective_at) VALUES (1, '09:00', 0, '12345', 'leave management check', ?, ?)", args: [SA.id, `${Y - 1}-01-01T00:00:00.000Z`] });

async function employee(n, name) {
  const email = `lm${n}@example.com`;
  const r = ok(await api("/employees", { method: "POST", cookie: sa, body: { email, employeeCode: `LM-${n}`, fullName: name, timezone: "UTC" } }), "employee");
  ok(await api("/auth/setup-password", { method: "POST", body: { token: r.setup.token, password: PASSWORD } }), "setup");
  const bearer = ok(await api("/auth/login", { method: "POST", body: { email, password: PASSWORD, client: "desktop" } }), "login").accessToken;
  // Enrolled since last year, so the daily attendance view lists them for past dates.
  await db.execute({ sql: "UPDATE employee_profiles SET created_at = ? WHERE id = ?", args: [`${Y - 1}-01-01T00:00:00.000Z`, r.employee.id] });
  return { id: r.employee.id, userId: r.employee.userId, name, code: `LM-${n}`, email, bearer, device: randomUUID() };
}
const ana = await employee(1, "Ana Accrual");
const ben = await employee(2, "Ben Decisions");
const carl = await employee(3, "Carl Carry");
const hana = await employee(4, "Hana Head");
const fay = await employee(5, "Fay Import");
const gus = await employee(6, "Gus Recorded");
const dan = await employee(7, "Dan Short");
const eve = await employee(8, "Eve Half");
const team = ok(await api("/teams", { method: "POST", cookie: sa, body: { name: "Leave check team", headUserId: hana.userId } }), "team");
ok(await api(`/teams/${team.id}/members`, { method: "PUT", cookie: sa, body: { employeeIds: [ana.id, ben.id] } }), "members");

const leave = async (e, body) => ok(await api("/leave", { method: "POST", bearer: e.bearer, body }), `leave for ${e.name}`);
const approve = async (id) => ok(await api(`/leave/${id}/approve`, { method: "POST", cookie: sa, body: {} }), "approve");

// January (1 day accrued by then): Ana asks for Mon+Tue (pending, decided in the browser), a pending first half on
// Wed and a pending 1 h short leave on Thu; Friday is a holiday.
const J1 = firstMonday("01"), J2 = addDays(J1, 1), J3 = addDays(J1, 2), J4 = addDays(J1, 3), J5 = addDays(J1, 4);
const HOLIDAY = "Leave check holiday";
ok(await api("/holidays", { method: "POST", cookie: sa, body: { date: J5, name: HOLIDAY } }), "holiday");
const anaTwo = await leave(ana, { startDate: J1, endDate: J2, portion: "FULL_DAY", reason: "Two days in January" });
await leave(ana, { startDate: J3, endDate: J3, portion: "FIRST_HALF" });
await leave(ana, { startDate: J4, endDate: J4, portion: "SHORT", startTime: "10:00", endTime: "11:00" });
// Ben: one to reject, one to revoke, one to edit (both approved by the API first).
const benReject = await leave(ben, { startDate: addDays(TODAY, 20), endDate: addDays(TODAY, 20), portion: "FULL_DAY", reason: "Ben reject me" });
const benRevoke = await leave(ben, { startDate: addDays(TODAY, 22), endDate: addDays(TODAY, 22), portion: "FULL_DAY", reason: "Ben revoke me" });
const benEdit = await leave(ben, { startDate: addDays(TODAY, 24), endDate: addDays(TODAY, 24), portion: "FULL_DAY", reason: "Ben edit me" });
await approve(benRevoke.id);
await approve(benEdit.id);
// Attendance day AD: Dan has an approved 09:00–10:00 short leave and clocks in at 10:30; Eve has an approved first
// half and clocks in at 13:00.
const danShort = await leave(dan, { startDate: AD, endDate: AD, portion: "SHORT", startTime: "09:00", endTime: "10:00" });
const eveHalf = await leave(eve, { startDate: AD, endDate: AD, portion: "FIRST_HALF" });
await approve(danShort.id);
await approve(eveHalf.id);
for (const [e, inAt, outAt] of [[dan, "10:30", "17:00"], [eve, "13:00", "18:00"]]) {
  ok(await api("/devices/register", { method: "POST", bearer: e.bearer, body: { installationId: e.device, deviceName: "Mac", platform: "macos" } }), "device");
  await db.execute({ sql: "INSERT INTO monitoring_consents (id, employee_id, notice_version, acknowledged_at) VALUES (?, ?, ?, ?)", args: [randomUUID(), e.id, DEFAULT_NOTICE_VERSION, `${addDays(AD, -1)}T00:00:00.000Z`] });
  const events = [["CLOCK_IN", `${AD}T${inAt}:00.000Z`], ["CLOCK_OUT", `${AD}T${outAt}:00.000Z`]];
  const r = ok(await api("/attendance/sync", { method: "POST", bearer: e.bearer, device: e.device, body: { sentAt: iso(Date.now()), events: events.map(([type, at]) => ({ id: randomUUID(), type, occurredAt: at })) } }), "attendance");
  if (!r.results.every((x) => x.status === "ACCEPTED")) throw new Error(JSON.stringify(r));
}

// ---- Chrome over CDP -----------------------------------------------------------------------------
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--remote-debugging-port=9359", `--user-data-dir=${join(RUN, "chrome")}`, "--window-size=1280,1000", "--no-first-run", "about:blank"], { stdio: "ignore" });
let target;
for (let i = 0; i < 150 && !target; i++) {
  await sleep(200);
  target = await fetch("http://127.0.0.1:9359/json/new?about:blank", { method: "PUT" }).then((r) => r.json(), () => null);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map();
/** Console errors, uncaught exceptions and failed loads since the last go(). */
let problems = [];
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) return void (pending.get(msg.id)(msg), pending.delete(msg.id));
  const p = msg.params;
  if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") problems.push(`console.error: ${p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300)}`);
  if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).slice(0, 300)}`);
  if (msg.method === "Log.entryAdded" && p.entry.level === "error") problems.push(`log: ${p.entry.text.slice(0, 200)} ${p.entry.url ?? ""}`);
});
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expr, label, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await js(expr).catch(() => false)) return true;
  throw new Error(`timed out waiting for ${label}`);
};
/** Like waitFor, but records a check instead of aborting the run. */
const expect = async (name, expr, ms = 15_000) => {
  const passed = await waitFor(expr, name, ms).then(() => true, () => false);
  check(name, passed, passed ? "" : (await js(`document.querySelector('main')?.innerText ?? ''`).catch(() => "")).replace(/\s+/g, " ").slice(0, 300));
  return passed;
};
const shot = async (name) => writeFileSync(join(OUT, name), Buffer.from((await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Log.enable");
await cdp("Network.enable");
await cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" });

const dash = spawn("pnpm", ["exec", "next", "start", "--port", "3119"], { cwd: `${ROOT}/apps/dashboard`, stdio: "ignore", detached: true });
for (let i = 0; i < 150 && !(await fetch(`${APP}/login`).then((r) => r.ok, () => false)); i++) await sleep(200);

const LOADED = `![...document.querySelectorAll('[role=status]')].some((e) => e.checkVisibility() && /^\\s*Loading/.test(e.textContent))`;
async function go(path) {
  await cdp("Page.navigate", { url: `${APP}${path}` });
  problems = [];
  await waitFor(`location.pathname === ${JSON.stringify(path.split("?")[0])} && !!document.querySelector('main h1')`, `${path} heading`);
  await waitFor(LOADED, `${path} loaded`);
}
const noProblems = async (label) => {
  await sleep(500);
  check(`${label}: no console errors`, problems.length === 0, problems.join(" | "));
};
const main = (sel = "main") => js(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
/** Sets an input, textarea or select value the way React notices. */
const setValue = (sel, value) => js(`(() => {
  const el = ${sel.startsWith("[...") || sel.startsWith("document") ? sel : `document.querySelector(${JSON.stringify(sel)})`}; if (!el) throw new Error("no element");
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
const card = (text) => `[...document.querySelectorAll('main article')].find((a) => a.innerText.includes(${JSON.stringify(text)}))`;
const btn = (scope, label) => `[...${scope}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
const openDialog = (title) => `[...document.querySelectorAll('dialog[open]')].find((d) => d.querySelector('h2')?.textContent === ${JSON.stringify(title)})`;
const decideButtons = (scope = "document.querySelector('main')") => js(`[...${scope}.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((t) => ["Approve", "Reject", "Revoke", "Edit", "Record leave for an employee"].includes(t))`);
async function signIn(email) {
  await cdp("Network.clearBrowserCookies");
  await cdp("Page.navigate", { url: `${APP}/login` });
  await waitFor(`(() => { const f = document.querySelector('form'); return !!f && location.pathname === '/login' && Object.keys(f).some((k) => k.startsWith('__reactProps')); })()`, "login form");
  await setValue("input[type=email], input[name=email]", email);
  await setValue("input[type=password]", PASSWORD);
  await js("document.querySelector('form').requestSubmit()");
  await waitFor(`location.pathname !== '/login' && !!document.querySelector('main h1')`, `${email} signed in`);
}
async function statusTab(id) {
  await js(`document.querySelector('#leave-btn-${id}').click()`);
  await waitFor(`document.querySelector('#leave-btn-${id}').getAttribute('aria-selected') === 'true'`, `${id} tab`);
  await waitFor(LOADED, `${id} list`);
  await sleep(300);
}
async function view(id) {
  await js(`document.querySelector('#leave-view-btn-${id}').click()`);
  await waitFor(`document.querySelector('#leave-view-btn-${id}').getAttribute('aria-selected') === 'true'`, `${id} view`);
  await waitFor(LOADED, `${id} view loaded`);
}
/** Page-level horizontal overflow at 390 px; scrolling inside an overflow container (the calendar, tables) is fine. */
async function pageOverflow() {
  await sleep(400);
  const sw = await js(`document.documentElement.scrollWidth`);
  if (sw <= 390) return null;
  const culprits = await js(`[...document.querySelectorAll('body *')].filter((e) => { if (e.getBoundingClientRect().right <= 391) return false; for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== 'visible') return false; return true; }).filter((e, _, all) => !all.includes(e.parentElement)).slice(0, 4).map((e) => e.tagName.toLowerCase() + '.' + String(e.className).split(' ').slice(0, 6).join('.') + ' "' + e.textContent.trim().slice(0, 40) + '"').join(' ; ')`);
  return `${sw}px [${culprits}]`;
}

try {
  // ================================ Super Admin =============================================
  await signIn(SA.email);
  await go("/leave");
  await waitFor(`!!${card("Two days in January")}`, "Ana's pending request");
  // The B5 preview is part of GET /leave/:id (plan §5), not of the list the cards come from.
  const preview = ok(await api(`/leave/${anaTwo.id}`, { cookie: sa }), "ana pending").projection;
  check("Super Admin: pending 2-day January request (1 day accrued) previews paid 1 day, unpaid 1 day (GET /leave/:id)", preview?.paidDays === 1 && preview?.unpaidDays === 1, JSON.stringify(preview));
  check("Super Admin: Record leave, Approve/Reject/Edit on pending cards, History import tab", (await decideButtons()).includes("Record leave for an employee") && (await js(`!!${btn(card("Two days in January"), "Approve")} && !!${btn(card("Two days in January"), "Reject")} && !!${btn(card("Two days in January"), "Edit")}`)) && (await js(`!!document.querySelector('#leave-view-btn-import')`)));
  await setValue(`${card("Two days in January")}.querySelector('input')`, "Approved with one unpaid day");
  await js(`${btn(card("Two days in January"), "Approve")}.click()`);
  await waitFor(`!${card("Two days in January")}`, "approved card leaves Pending");
  const anaApproved = ok(await api(`/leave/${anaTwo.id}`, { cookie: sa }), "ana approved");
  check("approve: stored split paid 1, unpaid 1 (B5/B6), decided by the Super Admin", anaApproved.status === "APPROVED" && anaApproved.paidDays === 1 && anaApproved.unpaidDays === 1 && anaApproved.decidedBy?.email === SA.email, JSON.stringify({ s: anaApproved.status, p: anaApproved.paidDays, u: anaApproved.unpaidDays }));

  // Reject (confirmation, optional note).
  await js(`${btn(card("Ben reject me"), "Reject")}.click()`);
  await waitFor(`!!${openDialog(`Reject ${ben.name}'s leave request?`)}`, "reject dialog");
  const rejectText = await js(`${openDialog(`Reject ${ben.name}'s leave request?`)}.innerText`);
  await js(`${btn(openDialog(`Reject ${ben.name}'s leave request?`), "Reject request")}.click()`);
  await waitFor(`!${card("Ben reject me")}`, "rejected card leaves Pending");
  check("reject: asks first (cannot be undone), then REJECTED", /cannot be undone/.test(rejectText) && ok(await api(`/leave/${benReject.id}`, { cookie: sa }), "rejected").status === "REJECTED", rejectText.replace(/\s+/g, " ").slice(0, 160));
  await shot("lm-01-pending-decided.png");

  // Approved tab: the split, then revoke (mandatory reason) and edit (supersede, mandatory reason).
  await statusTab("APPROVED");
  await waitFor(`!!${card("Two days in January")} && !!${card("Ben revoke me")} && !!${card("Ben edit me")}`, "approved cards");
  const split = await js(`${card("Two days in January")}.querySelector('[data-testid=leave-split]')?.innerText ?? ''`);
  check("paid/unpaid split shown on the approved card: Paid 1 day, unpaid 1 day", split === "Paid 1 day, unpaid 1 day", split);

  await js(`${btn(card("Ben revoke me"), "Revoke")}.click()`);
  const revokeDlg = openDialog(`Revoke ${ben.name}'s approved leave?`);
  await waitFor(`!!${revokeDlg}`, "revoke dialog");
  const disabledEmpty = await js(`${btn(revokeDlg, "Revoke leave")}.disabled`);
  await setValue(`${revokeDlg}.querySelector('textarea')`, "ab");
  const disabledShort = await js(`${btn(revokeDlg, "Revoke leave")}.disabled`);
  await setValue(`${revokeDlg}.querySelector('textarea')`, "Project deadline moved; leave withdrawn");
  const enabled = await js(`!${btn(revokeDlg, "Revoke leave")}.disabled`);
  check("revoke: confirm stays disabled without a reason (empty, 2 characters), enabled with one", disabledEmpty && disabledShort && enabled);
  await js(`${btn(revokeDlg, "Revoke leave")}.click()`);
  await waitFor(`!${card("Ben revoke me")}`, "revoked card leaves Approved");
  const revoked = ok(await api(`/leave/${benRevoke.id}`, { cookie: sa }), "revoked");
  check("revoke: REVOKED with the reason and the Super Admin recorded", revoked.status === "REVOKED" && revoked.revokeReason === "Project deadline moved; leave withdrawn" && revoked.revokedBy?.email === SA.email);

  await js(`${btn(card("Ben edit me"), "Edit")}.click()`);
  const editForm = `document.querySelector('form[aria-label="Edit ${ben.name}\\'s leave"]')`;
  await waitFor(`!!${editForm}`, "edit form");
  await setValue(`${editForm}.querySelectorAll('input[type=date]')[1]`, addDays(TODAY, 25));
  await js(`${editForm}.requestSubmit()`);
  await sleep(500);
  const blocked = await js(`${editForm}.querySelector('textarea').matches(':invalid')`) && ok(await api(`/leave/${benEdit.id}`, { cookie: sa }), "edit target").status === "APPROVED";
  await setValue(`${editForm}.querySelector('textarea')`, "ab");
  await js(`${editForm}.requestSubmit()`);
  const shortReason = await waitFor(`/Give a reason/.test(${editForm}?.innerText ?? '')`, "reason error").then(() => true, () => false);
  check("edit: refused without a reason (required field) and with a 2-character reason (form error), nothing changed", blocked && shortReason && ok(await api(`/leave/${benEdit.id}`, { cookie: sa }), "edit target").status === "APPROVED");
  await setValue(`${editForm}.querySelector('textarea')`, "Extended by one day at the employee's request");
  await js(`${editForm}.requestSubmit()`);
  await waitFor(`!${editForm}`, "edit saved");
  const old = ok(await api(`/leave/${benEdit.id}`, { cookie: sa }), "superseded");
  const edited = old.supersededById ? ok(await api(`/leave/${old.supersededById}`, { cookie: sa }), "edited") : null;
  check("edit: the original is SUPERSEDED with the reason; the new request is APPROVED for 2 days and links back", old.status === "SUPERSEDED" && old.supersedeReason === "Extended by one day at the employee's request" && edited?.status === "APPROVED" && edited.endDate === addDays(TODAY, 25) && edited.supersedesId === benEdit.id, JSON.stringify({ old: old.status, edited: edited && [edited.status, edited.startDate, edited.endDate] }));
  await waitFor(`!!${card("Ben edit me")}`, "edited card listed");
  check("edit: the edited request shows on the Approved tab as an edit of an earlier one", /Edit of\s+An earlier request/.test(await js(`${card("Ben edit me")}.innerText`)));

  // Audit log viewer.
  await js(`${card("Ben edit me")}.querySelector('details summary').click()`);
  await waitFor(`!!${card("Ben edit me")}.querySelector('ol[aria-label="Audit log entries"]')`, "edited audit log");
  const editAudit = await js(`${card("Ben edit me")}.querySelector('ol[aria-label="Audit log entries"]').innerText`);
  check("audit log viewer: the edited request shows Edited by the Super Admin with the reason", new RegExp(`Edited .* by ${SA.email.replace(".", "\\.")}: Extended by one day`).test(editAudit), editAudit.replace(/\s+/g, " "));
  await js(`${card("Two days in January")}.querySelector('details summary').click()`);
  await waitFor(`!!${card("Two days in January")}.querySelector('ol[aria-label="Audit log entries"] li')`, "approved audit log");
  const anaAudit = await js(`${card("Two days in January")}.querySelector('ol[aria-label="Audit log entries"]').innerText`);
  check("audit log viewer: the approved request shows Requested (employee) then Approved (Super Admin)", new RegExp(`Requested .* by ${ana.email.replace(".", "\\.")}[\\s\\S]*Approved .* by ${SA.email.replace(".", "\\.")}`).test(anaAudit), anaAudit.replace(/\s+/g, " "));
  await shot("lm-02-approved-split-audit.png");
  await statusTab("REVOKED");
  check("Revoked tab lists the revoked request with its reason", /Project deadline moved; leave withdrawn/.test(await js(`${card("Ben revoke me")}?.innerText ?? ''`)));
  await statusTab("SUPERSEDED");
  check("Superseded tab lists the original with the edit reason", /Extended by one day at the employee's request/.test(await js(`${card("Ben edit me")}?.innerText ?? ''`)));

  // Record leave for an employee.
  await statusTab("PENDING");
  await js(`${btn("document.querySelector('main')", "Record leave for an employee")}.click()`);
  const recForm = `document.querySelector('form[aria-label="Record leave for an employee"]')`;
  await waitFor(`!!${recForm} && [...${recForm}.querySelector('select').options].some((o) => o.textContent.includes(${JSON.stringify(gus.name)}))`, "record form with employees");
  await js(`(() => { const s = ${recForm}.querySelector('select'); const o = [...s.options].find((o) => o.textContent.includes(${JSON.stringify(gus.name)})); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, o.value); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await js(`${recForm}.querySelector('input[type=radio][value=FIRST_HALF]').click()`);
  let GD = addDays(TODAY, 30);
  while (weekday(GD) > 5) GD = addDays(GD, 1); // a workday, so the half day uses 0.5 (B4)
  await setValue(`${recForm}.querySelector('input[type=date]')`, GD);
  await setValue(`${recForm}.querySelectorAll('textarea')[0]`, "Phoned in, recorded by the Super Admin");
  await js(`${recForm}.requestSubmit()`);
  const recorded = await expect("record leave for an employee: success message (approved at once)", `/Recorded for Gus Recorded: .*first half \\(approved\\)/.test(${recForm}.innerText)`);
  const gusRows = ok(await api(`/leave?employeeId=${gus.id}`, { cookie: sa }), "gus leave").items;
  check("record leave: stored as source ADMIN, APPROVED, with the admin reason and a split", recorded && gusRows.length === 1 && gusRows[0].source === "ADMIN" && gusRows[0].status === "APPROVED" && gusRows[0].adminReason === "Phoned in, recorded by the Super Admin" && gusRows[0].paidDays === 0.5, JSON.stringify(gusRows.map((r) => [r.source, r.status, r.paidDays])));
  await shot("lm-03-record-leave.png");
  await noProblems("/leave (Super Admin actions)");

  // Carry-forward (B2): Carl took nothing in January and February, so March has 3 days.
  await view("balances");
  const balRow = (name) => `([...(document.querySelector('table[aria-label="Leave balances"]')?.rows ?? [])].find((r) => r.innerText.includes(${JSON.stringify(name)})) ? [...[...document.querySelector('table[aria-label="Leave balances"]').rows].find((r) => r.innerText.includes(${JSON.stringify(name)})).cells].slice(1).map((c) => c.innerText.trim()) : null)`;
  const setMonth = async (scopeLabel, month) => {
    await setValue(`document.querySelector('form[aria-label=${JSON.stringify(scopeLabel)}] input[type=month]')`, month);
    await sleep(300);
    await waitFor(LOADED, `${month} loaded`);
  };
  await setMonth("Leave balance filters", `${Y}-03`);
  await waitFor(`!!${balRow(carl.name)}`, "Carl's balance");
  const carlBefore = await js(balRow(carl.name));
  check("carry-forward: Carl's March position shows 3 days available (Jan + Feb unused + March)", carlBefore[0] === "3" && carlBefore[1] === "3", JSON.stringify(carlBefore));
  const M1 = firstMonday("03");
  const carlLeave = await leave(carl, { startDate: M1, endDate: addDays(M1, 2), portion: "FULL_DAY" });
  const carlApproved = await approve(carlLeave.id);
  await setMonth("Leave balance filters", `${Y}-02`);
  await setMonth("Leave balance filters", `${Y}-03`);
  await waitFor(`${balRow(carl.name)}?.[2] === "0" && ${balRow(carl.name)}?.[3] === "3"`, "Carl after approval").catch(() => {});
  const carlAfter = await js(balRow(carl.name));
  check("carry-forward: 3 March days approved are all paid (paid 3, unpaid 0); March then shows 0 available, 3 paid used", carlApproved.paidDays === 3 && carlApproved.unpaidDays === 0 && JSON.stringify(carlAfter.slice(0, 5)) === JSON.stringify(["0", "3", "0", "3", "0"]) && carlAfter[6] === "3 / 0", JSON.stringify(carlAfter));
  await setMonth("Leave balance filters", `${Y}-01`);
  const anaJan = await js(balRow(ana.name));
  check("balances: Ana's January shows accrued 1, paid used 1, unpaid 1, pending 0.5 (the first half)", JSON.stringify(anaJan.slice(0, 6)) === JSON.stringify(["0", "1", "0", "1", "1", "0.5"]), JSON.stringify(anaJan));
  await shot("lm-04-balances.png");

  // Calendar (R7).
  await view("calendar");
  await setMonth("Leave calendar filters", `${Y}-01`);
  const grid = `document.querySelector('[data-testid=leave-calendar-grid]')`;
  const anaRow = `${grid}?.querySelector('tr[data-employee="${ana.id}"]')`;
  await waitFor(`!!${anaRow}`, "calendar grid with Ana");
  const mark = (date) => js(`[...${anaRow}.querySelectorAll('td[data-date="${date}"] [data-portion]')].map((m) => m.dataset.portion + ':' + m.dataset.status + ':' + m.className.includes('border-dashed'))`);
  const sat = (() => { let d = J1; while (weekday(d) !== 6) d = addDays(d, 1); return d; })();
  const calendar = {
    days: await js(`${grid}.querySelectorAll('thead th[scope=col]').length - 1`),
    j1: await mark(J1), j2: await mark(J2), j3: await mark(J3), j4: await mark(J4),
    holidayHead: await js(`(() => { const th = [...${grid}.querySelectorAll('thead th')].find((t) => t.querySelector('abbr')?.title.includes(${JSON.stringify(J5)})); return th.className.includes('bg-sky-500/10') && th.title === ${JSON.stringify(HOLIDAY)}; })()`),
    holidayCell: await js(`${anaRow}.querySelector('td[data-date="${J5}"]').className.includes('bg-sky-500/10') && ${anaRow}.querySelector('td[data-date="${J5}"]').innerText.includes(${JSON.stringify(`Holiday: ${HOLIDAY}`)}) && !${anaRow}.querySelector('td[data-date="${J5}"] [data-portion]')`),
    weekendHead: await js(`[...${grid}.querySelectorAll('thead th')].find((t) => t.querySelector('abbr')?.title.includes(${JSON.stringify(sat)})).className.includes('bg-zinc-500/10')`),
    weekendCell: await js(`${anaRow}.querySelector('td[data-date="${sat}"]').className.includes('bg-zinc-500/10') && !${anaRow}.querySelector('td[data-date="${J1}"]').className.includes('bg-zinc-500/10')`),
    line: await js(`${anaRow}.querySelector('[data-testid=row-entitlement]').innerText`),
  };
  check("calendar: a full month grid (31 January days) for every employee", calendar.days === 31, String(calendar.days));
  check("calendar: approved full days are solid markers, the pending first half and pending short leave are dashed",
    JSON.stringify([calendar.j1, calendar.j2, calendar.j3, calendar.j4]) === JSON.stringify([["FULL_DAY:APPROVED:false"], ["FULL_DAY:APPROVED:false"], ["FIRST_HALF:PENDING:true"], ["SHORT:PENDING:true"]]), JSON.stringify(calendar));
  check("calendar: the holiday column is shaded and named; weekends (non-workdays under the Mon–Fri schedule) are shaded", calendar.holidayHead && calendar.holidayCell && calendar.weekendHead && calendar.weekendCell, JSON.stringify(calendar));
  check("calendar: Ana's row shows the month position (paid 1, unpaid 1, 1 short of 2)", /paid 1, unpaid 1 · short 1\/2/.test(calendar.line), calendar.line);
  await setValue(`document.querySelector('form[aria-label="Leave calendar filters"] select')`, "APPROVED");
  await waitFor(`!!${anaRow} && ${anaRow}.querySelectorAll('[data-status=PENDING]').length === 0`, "approved only").catch(() => {});
  check("calendar: 'Approved only' hides the pending markers", (await js(`${anaRow}.querySelectorAll('[data-status=PENDING]').length`)) === 0 && (await js(`${anaRow}.querySelectorAll('[data-status=APPROVED]').length`)) === 2);
  await shot("lm-05-calendar.png");
  await noProblems("/leave (balances, calendar)");

  // History import: records, then adjustments.
  await view("import");
  const panel = (title) => `[...document.querySelectorAll('main section')].find((s) => s.querySelector('h3')?.textContent === ${JSON.stringify(title)})`;
  const F1 = firstMonday("02");
  async function importFlow(title, bad, good, okText) {
    const p = panel(title);
    const importBtn = `${btn(p, "Import")}`;
    const before = await js(`${importBtn}.disabled && ${p}.innerText.includes('Run a clean dry run of this text first.')`);
    await setValue(`${p}.querySelector('textarea')`, bad);
    await js(`${btn(p, "Dry run")}.click()`);
    await waitFor(`!!${p}.querySelector('table[aria-label="Import errors"]')`, `${title} dry-run errors`);
    const errors = await js(`${p}.querySelector('table[aria-label="Import errors"]').innerText`);
    const afterBad = await js(`${importBtn}.disabled && ${p}.innerText.includes('Fix the errors and run the dry run again.')`);
    await setValue(`${p}.querySelector('textarea')`, good);
    const afterEdit = await js(`${importBtn}.disabled && ${p}.innerText.includes('Run a clean dry run of this text first.')`);
    await js(`${btn(p, "Dry run")}.click()`);
    await waitFor(`${p}.innerText.includes('Dry run: 1 row would be written.')`, `${title} clean dry run`);
    const afterClean = await js(`!${importBtn}.disabled`);
    await js(`${importBtn}.click()`);
    await waitFor(`${p}.innerText.includes('Imported 1 row.')`, `${title} import`);
    return { before, errors, afterBad, afterEdit, afterClean, okText: await js(`${p}.innerText.includes(${JSON.stringify(okText)})`) };
  }
  const recHead = "employee_code,start_date,end_date,portion,start_time,end_time,status,leave_type,reason";
  const goodRec = `${recHead}\n${fay.code},${F1},${F1},FULL_DAY,,,APPROVED,,From the paper register\n`;
  const rec = await importFlow("Leave records", `${goodRec}NOPE-9,${F1},${F1},FULL_DAY,,,APPROVED,,Unknown person\n`, goodRec, "Import: 1 row written.");
  check("import records: dry run lists the bad row (unknown employee code, line 3)", /3\s+Unknown employee code NOPE-9/.test(rec.errors), rec.errors.replace(/\s+/g, " "));
  check("import records: Import disabled before a dry run, after a dry run with errors and after editing the text; enabled after a clean dry run", rec.before && rec.afterBad && rec.afterEdit && rec.afterClean, JSON.stringify(rec));
  const adjHead = "employee_code,year,month,days,reason";
  const goodAdj = `${adjHead}\n${fay.code},${Y},2,1.5,Opening balance from paper records\n`;
  const adj = await importFlow("Balance adjustments", `${goodAdj}${fay.code},${Y},3,0,Nothing\n`, goodAdj, "Import: 1 row written.");
  check("import adjustments: dry run lists the bad row (days 0, line 3)", /3\s+days: An adjustment cannot be 0/.test(adj.errors), adj.errors.replace(/\s+/g, " "));
  check("import adjustments: Import disabled until a clean dry run of the same text, then imported", adj.before && adj.afterBad && adj.afterEdit && adj.afterClean, JSON.stringify(adj));
  await waitFor(`/Opening balance from paper records/.test(document.querySelector('table[aria-label="Balance adjustments"]')?.innerText ?? '')`, "adjustment listed").catch(() => {});
  check("import adjustments: the adjustment is listed (+1.5, Import, by the Super Admin)", await js(`(() => { const r = [...(document.querySelector('table[aria-label="Balance adjustments"]')?.rows ?? [])].find((r) => r.innerText.includes(${JSON.stringify(fay.name)})); return !!r && /${Y}-02\\s+\\+1\\.5\\s+Opening balance from paper records\\s+Import\\s+${SA.email.replace(".", "\\.")}/.test(r.innerText); })()`));
  await shot("lm-06-import.png");
  await view("requests");
  await statusTab("APPROVED");
  await waitFor(`!!${card("From the paper register")}`, "imported request listed").catch(() => {});
  const imported = await js(`${card("From the paper register")}?.innerText ?? ''`);
  check("import records: the imported request is visible (Approved, entered by History import, split paid 1)", /Fay Import/.test(imported) && /History import/.test(imported) && /Paid 1 day, unpaid 0 days/.test(imported), imported.replace(/\s+/g, " ").slice(0, 200));
  await view("balances");
  await setMonth("Leave balance filters", `${Y}-02`);
  await waitFor(`!!${balRow(fay.name)}`, "Fay's balance");
  const fayFeb = await js(balRow(fay.name));
  check("import: Fay's February position uses both imports (2 accrued + 1.5 adjustment − 1 paid = 2.5 available)", JSON.stringify(fayFeb.slice(0, 5)) === JSON.stringify(["2.5", "2", "+1.5", "1", "0"]), JSON.stringify(fayFeb));
  await noProblems("/leave (import)");

  // Attendance (§4).
  await go("/attendance?tab=daily");
  await waitFor(`!!document.querySelector('input[type=date][aria-label=Date]')`, "daily view");
  await setValue("input[type=date][aria-label=Date]", AD);
  const att = (name) => `([...document.querySelectorAll('table[aria-label="Daily attendance"] tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(name)}))?.innerText.replace(/\\s+/g, ' ') ?? '')`;
  await waitFor(`${att(dan.name)}.includes(${JSON.stringify(AD)})`, "daily rows for the attendance day", 20_000).catch(() => {});
  const danRow = await js(att(dan.name));
  const eveRow = await js(att(eve.name));
  check("attendance: 1 h short leave (09:00–10:00) + clock-in 10:30 shows Late by 30 min, not On leave", / Late /.test(` ${danRow} `) && !/On leave/.test(danRow) && /30 min/.test(danRow) && /Approved leave \(part of the day 09:00–10:00\)/.test(danRow), danRow);
  check("attendance: first-half leave + clock-in 13:00 shows Present (no late), not On leave", / Present /.test(` ${eveRow} `) && !/On leave|Late/.test(eveRow) && /Approved leave \(first half\)/.test(eveRow), eveRow);
  await shot("lm-07-attendance.png");
  await noProblems("/attendance daily");

  // Responsive (Super Admin): requests and calendar.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  const overflow = [];
  await go("/leave");
  await waitFor(`document.querySelectorAll('main article').length > 0`, "requests at 390");
  const reqOverflow = await pageOverflow();
  if (reqOverflow) overflow.push(`/leave requests: ${reqOverflow}`);
  await shot("lm-08-390-requests.png");
  await view("calendar");
  await waitFor(`!!document.querySelector('[data-testid=leave-calendar-grid]')`, "calendar at 390");
  const calOverflow = await pageOverflow();
  if (calOverflow) overflow.push(`/leave calendar: ${calOverflow}`);
  const calScrolls = await js(`(() => { const s = document.querySelector('[data-testid=leave-calendar-grid]').parentElement; return getComputedStyle(s).overflowX === 'auto' && s.scrollWidth > s.clientWidth; })()`);
  await shot("lm-09-390-calendar.png");
  check("responsive 390px: /leave requests and calendar have no horizontal page scroll; the calendar scrolls inside its own container", overflow.length === 0 && calScrolls, overflow.join(", "));
  await noProblems("/leave at 390px");
  await cdp("Emulation.clearDeviceMetricsOverride");

  // ================================ Plain Admin (IT) ========================================
  await signIn(IT.email);
  await go("/leave");
  await waitFor(`document.querySelectorAll('main article').length > 0`, "IT admin pending list");
  const itButtons = await decideButtons();
  check("plain Admin: reads pending leave, no Approve/Reject/Edit/Revoke/Record buttons, no History import tab, told a Super Admin decides",
    itButtons.length === 0 && !(await js(`!!document.querySelector('#leave-view-btn-import')`)) && /Only a Super Admin can approve or reject leave/.test(await main()), JSON.stringify(itButtons));
  await statusTab("APPROVED");
  check("plain Admin: no Revoke/Edit on approved leave", (await decideButtons()).length === 0 && (await js(`document.querySelectorAll('main article').length`)) > 0);
  await shot("lm-10-plain-admin.png");
  await noProblems("/leave (plain Admin)");

  // ================================ Team head ================================================
  await signIn(hana.email);
  await go("/my/team/leave");
  await js(`document.querySelector('#team-leave-btn-ALL').click()`);
  await waitFor(`document.querySelectorAll('main article').length > 0`, "team leave list");
  const headCards = await js(`[...document.querySelectorAll('main article')].map((a) => a.getAttribute('aria-label'))`);
  check("team head: /my/team/leave lists the team's leave (Ana, Ben) read only, no decide buttons",
    headCards.some((t) => t.startsWith(ana.name)) && headCards.every((t) => t.startsWith(ana.name) || t.startsWith(ben.name)) && (await decideButtons()).length === 0, JSON.stringify(headCards));
  await shot("lm-11-team-head.png");
  await noProblems("/my/team/leave");

  // API: plain Admin and team head get 403 on every decision route.
  const pendingId = ok(await api(`/leave?employeeId=${ana.id}&status=PENDING`, { cookie: sa }), "ana pending").items[0].id;
  const approvedId = anaTwo.id;
  const routes = [
    [`/leave/${pendingId}/approve`, {}], [`/leave/${pendingId}/reject`, {}], [`/leave/${approvedId}/revoke`, { reason: "not allowed" }],
    [`/leave/${approvedId}/edit`, { startDate: J1, endDate: J1, portion: "FULL_DAY", reason: "not allowed" }],
    ["/leave/admin", { employeeId: ben.id, startDate: addDays(TODAY, 40), endDate: addDays(TODAY, 40), portion: "FULL_DAY", approve: true, adminReason: "not allowed" }],
    ["/leave/import/records", { csv: goodRec, dryRun: true }], ["/leave/adjustments", { employeeId: ben.id, year: Y, month: 1, days: 1, reason: "not allowed" }],
  ];
  const statuses = [];
  for (const [path, body] of routes) {
    statuses.push((await api(path, { method: "POST", cookie: IT.cookie, body })).status);
    statuses.push((await api(path, { method: "POST", bearer: hana.bearer, body })).status);
  }
  check("API: plain Admin and team head get 403 for approve, reject, revoke, edit, record, import and adjust", statuses.every((s) => s === 403), JSON.stringify(statuses));
  check("API: nothing changed by the refused calls", ok(await api(`/leave/${pendingId}`, { cookie: sa }), "pending").status === "PENDING" && ok(await api(`/leave/${approvedId}`, { cookie: sa }), "approved").status === "APPROVED");

  // ================================ Employee: My leave =======================================
  await signIn(ana.email);
  await go("/my/leave");
  await waitFor(`!!document.querySelector('[data-testid=leave-entitlement]') && !!document.querySelector('[data-testid=my-leave-calendar]')`, "my leave");
  const ent = (await main("[data-testid=leave-entitlement]")).replace(/\s+/g, " ");
  const avail = Math.max(0, MONTH_NO - 1); // B3: 1 paid day used in January, nothing else approved
  check(`My leave: entitlement card (available ${dayLabel(avail)}, accrued ${dayLabel(MONTH_NO)}, paid used 1 day, unpaid 1 day, pending 0.5 days)`,
    ent.includes(`Available now ${dayLabel(avail)}`) && ent.includes(`Accrued ${dayLabel(MONTH_NO)}`) && ent.includes("Paid leave used 1 day") && ent.includes("Unpaid leave 1 day") && ent.includes("Pending 0.5 days"), ent);
  const myCal = `[...document.querySelectorAll('main section')].find((c) => c.querySelector('h3')?.textContent === 'Calendar')`;
  await setValue(`${myCal}.querySelector('input[type=month]')`, `${Y}-01`);
  await waitFor(`!!document.querySelector('[data-testid=my-leave-calendar] td[data-date="${J1}"]')`, "my January");
  const my = await js(`(() => { const t = document.querySelector('[data-testid=my-leave-calendar]'); const m = (d) => [...t.querySelectorAll('td[data-date="' + d + '"] [data-portion]')].map((x) => x.dataset.portion + ':' + x.dataset.status).join(); return { j1: m(${JSON.stringify(J1)}), j3: m(${JSON.stringify(J3)}), j4: m(${JSON.stringify(J4)}), hol: t.querySelector('td[data-date="${J5}"]').innerText.includes(${JSON.stringify(HOLIDAY)}) && t.querySelector('td[data-date="${J5}"]').className.includes('bg-sky-500/10'), sat: t.querySelector('td[data-date="${sat}"]').className.includes('bg-zinc-500/10'), mondayFirst: t.tHead.innerText.trim().startsWith('Mon') }; })()`);
  const mySummary = await main("[data-testid=my-calendar-summary]");
  check("My leave calendar (January): approved full day, pending first half and short leave, the holiday named, weekends shaded, weeks start Monday",
    my.j1 === "FULL_DAY:APPROVED" && my.j3 === "FIRST_HALF:PENDING" && my.j4 === "SHORT:PENDING" && my.hol && my.sat && my.mondayFirst && /1 day paid, 1 day unpaid, 1 short leave \(1 left\)/.test(mySummary), `${JSON.stringify(my)} ${mySummary}`);
  const hist = await js(`[...document.querySelectorAll('table[aria-label="My leave requests"] tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
  check("My leave history: the January request shows Approved with Paid 1 day, unpaid 1 day; only Ana's own requests", hist.some((t) => /Approved/.test(t) && /Paid 1 day, unpaid 1 day/.test(t)) && hist.length === 3 && !hist.some((t) => /Ben/.test(t)), JSON.stringify(hist));
  await shot("lm-12-my-leave.png");
  await noProblems("/my/leave");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await go("/my/leave");
  await waitFor(`!!document.querySelector('[data-testid=my-leave-calendar]')`, "my leave at 390");
  const myOverflow = await pageOverflow();
  await shot("lm-13-390-my-leave.png");
  check("responsive 390px: /my/leave has no horizontal page scroll", !myOverflow, myOverflow ?? "");
  await noProblems("/my/leave at 390px");
  await cdp("Emulation.clearDeviceMetricsOverride");
} catch (err) {
  check(`run aborted: ${err.message}`, false);
  await shot("lm-failure.png").catch(() => {});
} finally {
  ws.close();
  chrome.kill("SIGKILL");
  try { process.kill(-dash.pid, "SIGTERM"); } catch {}
  await app.close().catch(() => {});
  await sleep(500);
  rmSync(RUN, { recursive: true, force: true });
}
console.log(`Page captures: ${OUT}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
