// Real browser against the running Docker stack (deploy/docker/ci-check.sh starts it behind a TLS proxy):
// headless Chrome opens the dashboard origin, sets the admin password from a one-time setup link, signs in, and
// loads the admin overview. Every request the page makes is recorded over CDP.
//   node deploy/docker/browser-check.mjs <dashboard origin> <api origin> <setup link>
// Passes only if the sign-in and the authenticated API calls went cross-origin to <api origin> and succeeded
// (so CORS and the cookies really work in a browser), and nothing went anywhere else: not the systemd production
// API, not a localhost:4000 fallback. A 200 from the dashboard's own pages proves nothing here and is not counted.
// Chrome: $CHROME, else google-chrome (Linux CI) or the macOS app. The TLS proxy uses a throwaway CA, so
// certificate errors are ignored for this run only.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [WEB, API, LINK] = process.argv.slice(2);
if (!WEB || !API || !LINK) {
  console.error("usage: browser-check.mjs <dashboard origin> <api origin> <setup link>");
  process.exit(2);
}
const CHROME = process.env.CHROME ?? ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
const PASSWORD = "docker stack browser check password 1";
const CDP_PORT = 9455;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => (results.push(ok), console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`));
const profile = mkdtempSync(join(tmpdir(), "wf-docker-browser-"));
const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--ignore-certificate-errors", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: "ignore" });

try {
  let target;
  for (let i = 0; i < 150 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json(), () => null);
  }
  if (!target) throw new Error(`Chrome (${CHROME}) did not start`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const pending = new Map();
  /** requestId -> { url, method, type, status } for every request the page made. */
  const requests = new Map();
  /** Set once the login response arrived. Requests sent before it (the anonymous session probe may still be in
   * flight when the form is submitted) are judged as anonymous. */
  let loggedIn = false;
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) return (pending.get(msg.id)(msg), pending.delete(msg.id));
    const p = msg.params;
    if (msg.method === "Network.requestWillBeSent") requests.set(p.requestId, { url: p.request.url, method: p.request.method, type: p.type, status: null, signedIn: loggedIn });
    if (msg.method === "Network.responseReceived" && requests.has(p.requestId)) {
      const r = requests.get(p.requestId);
      r.status = p.response.status;
      // From here on the session cookies are set: any request sent later must succeed.
      if (r.method === "POST" && new URL(r.url).pathname === "/api/v1/auth/login" && r.status >= 200 && r.status < 300) loggedIn = true;
    }
  });
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, label, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await js(expr).catch(() => false)) return;
    throw new Error(`timed out waiting for ${label}; page: ${await js("location.href + ' ' + document.body.innerText.slice(0, 200)").catch(() => "?")}`);
  };
  const hydrated = `(() => { const b = document.querySelector('form button[type=submit]'); return !!b && Object.keys(b).some((k) => k.startsWith('__reactFiber')); })()`;
  const fill = (fields) => js(`(() => {
    const set = (n, v) => { const i = document.querySelector('input[name=' + n + ']'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, v); i.dispatchEvent(new Event('input', { bubbles: true })); };
    for (const [n, v] of ${JSON.stringify(Object.entries(fields))}) set(n, v);
    document.querySelector('form button[type=submit]').click(); return true; })()`);
  await cdp("Network.enable");
  await cdp("Page.enable");
  await cdp("Runtime.enable");

  // 1. One-time setup link from admin:create: sets the password through the API.
  await cdp("Page.navigate", { url: LINK });
  await waitFor(hydrated, "setup form");
  await fill({ password: PASSWORD, confirm: PASSWORD });
  await waitFor(`document.body.innerText.includes("Password set.")`, "setup success");
  check("setup link: password set through the API", true);

  // 2. Sign in through the login form, then the admin overview loads its data with the session cookies.
  await cdp("Page.navigate", { url: `${WEB}/login` });
  await waitFor(hydrated, "login form");
  await fill({ email: "admin@example.com", password: PASSWORD });
  await waitFor(`location.pathname === "/"`, "redirect to the admin overview");
  await sleep(3000); // let the overview's API calls finish
  const all = [...requests.values()];
  const apiCalls = all.filter((r) => r.url.startsWith(`${API}/`));
  const ok = (r) => r.status >= 200 && r.status < 300;
  const find = (method, path) => apiCalls.find((r) => r.method === method && new URL(r.url).pathname === `/api/v1${path}` && ok(r));
  check("browser POST /auth/login went cross-origin to the configured API and succeeded", !!find("POST", "/auth/login"));
  check("browser POST /auth/setup-password went cross-origin to the configured API and succeeded", !!find("POST", "/auth/setup-password"));
  check("cookie-authenticated GET /auth/me from the browser succeeded", !!find("GET", "/auth/me"));
  const data = apiCalls.filter((r) => r.method === "GET" && ok(r) && !new URL(r.url).pathname.startsWith("/api/v1/auth/"));
  check("admin overview loaded data from the API", data.length > 0, data.map((r) => new URL(r.url).pathname).slice(0, 5).join(", "));
  // Before sign-in, /auth/me and /auth/refresh answer 401 (no session yet): that is the anonymous probe. /ready is
  // 503 by design here (OneDrive is not connected in CI). Anything else failing after sign-in is a real failure.
  const signedIn = !!find("POST", "/auth/login");
  const expected503 = (r) => new URL(r.url).pathname === "/api/v1/ready" && r.status === 503;
  const failed = apiCalls.filter((r) => r.signedIn && r.status >= 400 && !expected503(r));
  check("no API call sent after sign-in failed", signedIn && failed.length === 0, failed.map((r) => `${r.method} ${r.url} ${r.status}`).join("; "));
  const early = apiCalls.filter((r) => !r.signedIn && r.status >= 400 && !expected503(r));
  check("before sign-in only the anonymous session probe failed (401)", early.every((r) => r.status === 401 && /\/auth\/(me|refresh)$/.test(new URL(r.url).pathname)),
    early.map((r) => `${r.method} ${new URL(r.url).pathname} ${r.status}`).join("; "));
  const elsewhere = all.filter((r) => /^https?:/.test(r.url) && !r.url.startsWith(`${WEB}/`) && !r.url.startsWith(`${API}/`));
  check("no request went to any other origin (production, localhost:4000, third parties)", elsewhere.length === 0, elsewhere.map((r) => r.url).join(", "));
  check("nothing named the systemd production API", !all.some((r) => r.url.includes("189.72.144.117")));
  const preflights = all.filter((r) => r.type === "Preflight" || r.method === "OPTIONS");
  console.log(`info: ${all.length} requests, ${apiCalls.length} to the API, ${preflights.length} preflights reported by Chrome`);
  ws.close();
} catch (err) {
  check("browser run completed", false, err?.stack ?? String(err));
} finally {
  chrome.kill("SIGKILL");
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
const failures = results.filter((r) => !r).length;
console.log(`browser check: ${results.length - failures}/${results.length} passed`);
process.exit(failures ? 1 : 0);
