// The root compose.yaml (Hostinger Docker Manager) against the API's own settings, and the facts its guide states.
// Text only: no Docker needed, so it runs with the API tests. deploy/docker/ci-check.sh runs the real stack.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const { envSchema } = await import("../dist/config/env.js");
const { MIGRATIONS } = await import("@workfolio/database");

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const compose = read("compose.yaml");
const template = read("docs/deployment/hostinger-environment-template.txt");
const guide = read("docs/deployment-hostinger-docker.md");
const workflow = read(".github/workflows/docker-publish.yml");

/** Left out of compose.yaml on purpose (guide, section 7). Adding a name here is a decision, not a fix. */
const LEFT_OUT = ["DATABASE_AUTH_TOKEN", "GRAPH_FOLDER_ID", "SCREENSHOT_LOCAL_DIR"];
const apiEnv = compose.slice(compose.indexOf("x-api-env:"), compose.indexOf("\nservices:"));
const passed = [...apiEnv.matchAll(/^ {2}([A-Z][A-Z0-9_]+):(.*)$/gm)].map((m) => ({ name: m[1]!, value: m[2]!.trim() }));

test("compose.yaml names every setting the API supports, so none is silently ignored", () => {
  const supported = Object.keys(envSchema.shape);
  assert.ok(supported.length > 50, `${supported.length} settings`);
  assert.deepEqual(supported.filter((k) => !passed.some((p) => p.name === k)).sort(), LEFT_OUT);
  assert.deepEqual(passed.filter((p) => !supported.includes(p.name)), [], "no name the API does not know");
  // Attendance, monitoring and mail settings are plain pass-through: unset keeps the API's default.
  for (const name of ["SCHEDULED_HOURS_PER_DAY", "WORKWEEK_START_DAY", "OFFLINE_MAX_AGE_DAYS", "IDLE_THRESHOLD_SECONDS", "ACTIVITY_SAMPLE_SECONDS", "MAIL_GRAPH_TENANT_ID", "MAIL_GRAPH_CLIENT_ID", "MAIL_GRAPH_CLIENT_SECRET"]) {
    assert.equal(passed.find((p) => p.name === name)?.value, "", name);
  }
});

test("Hostinger's limits: compose.yaml and the template's paste block each stay within 8192 characters", () => {
  assert.ok(Buffer.byteLength(compose) <= 8192, `compose.yaml is ${Buffer.byteLength(compose)} bytes`);
  const block = template.split(/^-+ 8< -+$/m)[1]!;
  assert.ok(block.includes("JWT_SECRET=") && block.length <= 8192);
});

test("the template and the guide name every setting that can be set", () => {
  const settable = [...new Set([...passed.filter((p) => !p.value).map((p) => p.name), ...[...compose.matchAll(/\$\{([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!)])];
  for (const name of settable) {
    assert.match(template, new RegExp(`\\b${name}=`), `${name} in the template`);
    assert.ok(guide.includes(`\`${name}\``), `${name} in the guide`);
  }
  // The defaults the template shows are the API's own.
  const shown = Object.fromEntries([...template.matchAll(/^ {4}([A-Z_]+)=(\d+)$/gm)].map((m) => [m[1]!, Number(m[2])]));
  const defaults = envSchema.parse({ NODE_ENV: "test" }) as Record<string, unknown>;
  for (const name of ["WORKWEEK_START_DAY", "SCHEDULED_HOURS_PER_DAY", "OFFLINE_MAX_AGE_DAYS", "ACTIVITY_SAMPLE_SECONDS", "IDLE_THRESHOLD_SECONDS", "TIMELAPSE_TTL_HOURS", "TIMELAPSE_MIN_FREE_MB", "REPORT_SCHEDULER_SECONDS"]) {
    assert.equal(shown[name], defaults[name], name);
  }
});

test("the guide's migration instructions are true", () => {
  assert.ok(existsSync(new URL("packages/database/src/migrations.ts", root)));
  assert.equal(existsSync(new URL("packages/database/migrations", root)), false);
  assert.doesNotMatch(guide, /packages\/database\/migrations\//, "there is no folder of migration files");
  assert.match(guide, /git diff <deployed commit> <new commit> -- packages\/database\/src\/migrations\.ts/);
  // The guide greps the diff for `+    id: "…"`: that must be how every migration is written.
  const ids = [...read("packages/database/src/migrations.ts").matchAll(/^ +id: "(.+)",$/gm)].map((m) => m[1]);
  assert.deepEqual(ids, MIGRATIONS.map((m: { id: string }) => m.id));
  // Migrations from 0037 on are explained, so a new one cannot be added without its line.
  for (const id of MIGRATIONS.map((m: { id: string }) => m.id).filter((id: string) => id >= "0037")) assert.ok(guide.includes(`\`${id}\``), `${id} is in section 9`);
  assert.ok(guide.includes("`0039_break_cause`"));
  // 0039 is on main (PR #14): the guide must not tell an operator that a commit may lack it, or that it is still to come.
  assert.ok(MIGRATIONS.some((m: { id: string }) => m.id === "0039_break_cause"));
  assert.doesNotMatch(guide, /Comes with PR #14|if the commit contains PR #14|For a commit with PR #14/);
});

test("one approval switch, and the section numbers other files refer to", () => {
  for (const [name, text] of Object.entries({ compose, template, guide })) assert.doesNotMatch(text, /WORKFOLIO_RUN_MIGRATIONS/, name);
  const sections = Object.fromEntries([...guide.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2]!]));
  assert.deepEqual(Object.keys(sections).map(Number), Array.from({ length: 17 }, (_, i) => i + 1));
  // §9 is also what docs/releases/P0-PRE-MERGE-CHECKLIST.md and docs/audits/priority-p0/PR-14-REVIEW-FIXES.md (PR #14) cite.
  for (const [n, title] of [[7, /environment-variable/], [8, /volume/], [9, /Migrations and rollback/], [10, /DNS/], [11, /First-time/], [12, /update/], [14, /Backup and restore/], [15, /cutover/]] as const) assert.match(sections[n]!, title);
  for (const m of guide.matchAll(/§(\d+)/g)) assert.ok(sections[Number(m[1])], `§${m[1]}`);
  for (const [, path] of guide.matchAll(/`((?:docs|deploy|packages|apps|\.github)\/[\w./-]+\.\w+)`/g)) assert.ok(existsSync(new URL(path!, root)), `${path} exists`);
});

test("the guide does not depend on a running api for backups, nor promise that it cannot crash-loop", () => {
  const backup = guide.slice(guide.indexOf("## 14."), guide.indexOf("## 15."));
  assert.doesNotMatch(backup, /docker exec|ps -q api/);
  assert.doesNotMatch(backup, /docker compose .*start/, "a restore ends with a deploy, which runs migrate");
  for (const name of ["backup", "verify", "copy-out", "copy-in", "stop", "restore"]) assert.ok(backup.includes(`<!-- ci:${name} -->`), name);
  assert.doesNotMatch(guide, /never crash-loops/i);
});

test("staging URLs agree: the dashboard's API origin, the OAuth callbacks, CORS and the setup links", () => {
  const value = (name: string) => template.match(new RegExp(`^ *${name}=(.+)$`, "m"))![1]!;
  const apiOrigin = workflow.match(/workflow_dispatch' && '(https:[^']+)'/)![1]!;
  assert.equal(new URL(value("ONEDRIVE_REDIRECT_URI")).origin, apiOrigin);
  assert.equal(new URL(value("GOOGLE_OAUTH_REDIRECT_URI")).origin, apiOrigin);
  assert.equal(value("CORS_ORIGINS"), value("DASHBOARD_URL"));
  assert.notEqual(value("DASHBOARD_URL"), apiOrigin);
  assert.doesNotMatch(compose + template, /189\.72\.144\.117|hstgr\.cloud/, "no production address");
});

test("staging hostnames are under tffdigital.tech (tffdigital.com has no staging DNS); mailboxes stay on TFFDigital.com", () => {
  const value = (name: string) => template.match(new RegExp(`^ *${name}=(.+)$`, "m"))![1]!;
  assert.equal(workflow.match(/workflow_dispatch' && '(https:[^']+)'/)![1], "https://workfolio.tffdigital.tech");
  assert.equal(value("DASHBOARD_URL"), "https://workfolio-app.tffdigital.tech");
  for (const [name, text] of Object.entries({ workflow, template, guide })) {
    assert.doesNotMatch(text, /(?<![@\w])workfolio(-app)?\.tffdigital\.com/i, `${name}: no .com staging hostname`);
  }
  for (const host of ["workfolio.tffdigital.tech {", "workfolio-app.tffdigital.tech {", "`tffdigital.tech` DNS zone"]) assert.ok(guide.includes(host), host);
  assert.match(guide, /--email you@tffdigital\.com/, "the admin mailbox example is not a hostname");
});

// The real script of job "resolve" and the real publish-gate.sh, with a stand-in for `gh`: no network, nothing is published.
test("publishing gates: only a commit on main with passed CI and Security runs, before and after the approval", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const script = workflow.slice(workflow.indexOf("- id: r\n")).match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/)![1]!.replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "wf-publish-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$2" >> "$0.calls"
case "$2" in
  */environments/docker-publish) printf '%s' "$FAKE_ENVIRONMENT" | jq -r "$4" ;;
  */compare/*) echo "$FAKE_COMPARE" ;;
  */commits/*) echo ok ;;
  *) # A gate request: the fixture for it, through the script's own jq filter. "error" is a failed request.
    case "$2" in
      */actions/workflows/ci.yml/runs"?head_sha=${SHA}&branch=main&per_page=100") json=$FAKE_CI ;;
      */actions/workflows/security.yml/runs"?head_sha=${SHA}&branch=main&per_page=100") json=$FAKE_SECURITY ;;
      */actions/runs/1[0-9]/jobs"?per_page=100") json=$FAKE_CI_JOBS ;;
      */actions/runs/2[0-9]/jobs"?per_page=100") json=$FAKE_SECURITY_JOBS ;;
      */actions/runs/77/approvals) json=$FAKE_APPROVALS ;;
      *) echo "unexpected gh call: $2" >&2; exit 1 ;;
    esac
    [ "$json" != error ] || { echo '{"message":"Server Error"}'; exit 1; }
    printf '%s' "$json" | jq -r "$4" ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+/, "");
    type Run = { status?: string; conclusion?: string | null; event?: string; head_branch?: string; head_sha?: string; run_started_at?: string | null };
    // Runs of CI are 10, 11, …; of Security 20, 21, …. The first one listed is the last one created, as in the API.
    const runs = (first: number, ...list: Run[]) => JSON.stringify({
      workflow_runs: list.map((run, i) => ({ id: first + i, status: "completed", conclusion: "success", event: "push", head_branch: "main", head_sha: SHA, run_started_at: ago(i + 1), ...run })),
    });
    const jobs = (...list: { name?: string; conclusion?: string | null; started_at?: string }[]) =>
      JSON.stringify({ jobs: list.map((entry) => ({ name: "stack", conclusion: "success", started_at: ago(1), ...entry })) });
    // The environment as the API describes it: one reviewer, self-review prevented, no bypass for administrators.
    const environment = (over: { reviewers?: unknown[]; prevent_self_review?: boolean; can_admins_bypass?: boolean } = {}) => {
      const e = { reviewers: [{ type: "User" }], prevent_self_review: true, can_admins_bypass: false, ...over };
      return JSON.stringify({ can_admins_bypass: e.can_admins_bypass, protection_rules: [{ type: "branch_policy" }, { type: "required_reviewers", prevent_self_review: e.prevent_self_review, reviewers: e.reviewers }] });
    };
    // The API also names the account's type ("User", "Bot"); left out here unless a case is about it.
    const approvals = (...list: { login?: string; state?: string; environment?: string; type?: string }[]) =>
      JSON.stringify(list.map((a) => ({ state: a.state ?? "approved", user: { login: a.login ?? "owner", ...(a.type === undefined ? {} : { type: a.type }) }, environments: [{ name: a.environment ?? "docker-publish" }] })));
    // The jobs of a push run of CI, by their names in ci.yml (the last test checks them against it).
    const DESKTOP = ["Lint, typecheck, tests, dashboard smoke", "macOS desktop (cargo test + clippy, unsigned universal DMG)", "Windows desktop (cargo test + clippy, unsigned NSIS installer)", "Installers (Windows + macOS present and verified)"];
    const ciJobs = (...change: { name: string; conclusion?: string | null }[]) => jobs(
      ...[{ name: "stack" }, ...DESKTOP.map((name) => ({ name })), { name: "Browser suites (manual)", conclusion: "skipped" }]
        .map((entry) => change.find((c) => c.name === entry.name) ?? entry).filter((entry) => entry.conclusion !== "absent"));
    const base = {
      PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", DOCKER_STACK_JOB: "stack", GITHUB_RUN_ID: "77", GITHUB_ACTOR: "dev", GITHUB_TRIGGERING_ACTOR: "dev",
      FAKE_COMPARE: "ahead", FAKE_ENVIRONMENT: environment(), FAKE_CI: runs(10, {}), FAKE_CI_JOBS: ciJobs(),
      FAKE_SECURITY: runs(20, {}), FAKE_SECURITY_JOBS: jobs({ name: "npm" }, { name: "rust" }), FAKE_APPROVALS: approvals({}),
    };
    // publish-gate.sh by itself, the commit given. undefined leaves a variable unset.
    const gate = (args: string[], env: Record<string, string | undefined>) => {
      const r = spawnSync("bash", ["deploy/docker/publish-gate.sh", ...args], { cwd: fileURLToPath(root), encoding: "utf8", env: { ...base, SHA, ...env } });
      return { ok: r.status === 0, out: r.stdout + r.stderr };
    };
    // The second check, in job "image" after the approval: the commit is given, resolve does not run.
    const recheck = (env: Record<string, string | undefined>) => gate(["approved"], env);
    const resolve = (env: Record<string, string>) => {
      const output = join(dir, "output");
      writeFileSync(output, "");
      const r = spawnSync("bash", ["-c", script], {
        cwd: fileURLToPath(root), encoding: "utf8",
        env: {
          ...base, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, "summary"), REPO: "o/r",
          EVENT: "workflow_dispatch", REF: "refs/heads/main", INPUT_SHA: SHA, INPUT_VERSION: "", INPUT_ENVIRONMENT: "",
          DOCKER_PUBLIC_API_URL: "https://workfolio.tffdigital.tech", DOCKER_PUBLIC_API_URL_PRODUCTION: "", ...env,
        },
      });
      return { ok: r.status === 0, out: r.stdout + r.stderr, result: readFileSync(output, "utf8") };
    };
    const manual = resolve({});
    assert.ok(manual.ok, manual.out);
    assert.equal(manual.result, `sha=${SHA}\nversion=\napi_url=https://workfolio.tffdigital.tech\nenvironment=staging\nimages=["api","dashboard"]\n`);
    assert.match(resolve({ INPUT_VERSION: "1.2.3" }).result, /version=1\.2\.3\n/);
    // Production: its own origin, dashboard only (the api image is shared and published by staging first).
    const prod = resolve({ INPUT_ENVIRONMENT: "production", DOCKER_PUBLIC_API_URL_PRODUCTION: "https://WORKFOLIO-API.example-prod.com/" });
    assert.ok(prod.ok, prod.out);
    assert.equal(prod.result, `sha=${SHA}\nversion=\napi_url=https://workfolio-api.example-prod.com\nenvironment=production\nimages=["dashboard"]\n`);
    for (const [why, env, message] of [
      ["a tag push", { EVENT: "push", REF: "refs/tags/v1.2.3" }, /by hand from main/],
      ["a manual run on a tag", { REF: "refs/tags/v1.2.3" }, /by hand from main/],
      ["a manual run on another branch", { REF: "refs/heads/feature/x" }, /by hand from main/],
      ["a commit that is not on main", { FAKE_COMPARE: "behind" }, /is not on main/],
      ["an environment without a required reviewer", { FAKE_ENVIRONMENT: environment({ reviewers: [] }) }, /no required reviewer/],
      ["an environment without any protection rule", { FAKE_ENVIRONMENT: JSON.stringify({ can_admins_bypass: false, protection_rules: [] }) }, /no required reviewer/],
      ["an environment that does not exist or cannot be read", { FAKE_ENVIRONMENT: "not json" }, /no required reviewer/],
      ["an environment whose reviewer may approve their own run", { FAKE_ENVIRONMENT: environment({ prevent_self_review: false }) }, /approve their own run or lets an administrator bypass/],
      ["an environment that does not say whether self-review is prevented", { FAKE_ENVIRONMENT: environment({ prevent_self_review: undefined }) }, /approve their own run or lets an administrator bypass/],
      ["an environment with two reviewer rules, one of which allows self-review", { FAKE_ENVIRONMENT: JSON.stringify({ can_admins_bypass: false, protection_rules: [
        { type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User" }] }, { type: "required_reviewers", prevent_self_review: false, reviewers: [{ type: "User" }] }] }) }, /approve their own run or lets an administrator bypass/],
      ["an environment that administrators can bypass", { FAKE_ENVIRONMENT: environment({ can_admins_bypass: true }) }, /approve their own run or lets an administrator bypass/],
      ["an environment that does not say whether administrators can bypass it", { FAKE_ENVIRONMENT: environment({ can_admins_bypass: undefined }) }, /approve their own run or lets an administrator bypass/],
      ["a short commit", { INPUT_SHA: "0123456" }, /40-hex/],
      // Refused by the workflow itself ("sha must …"), before any request names it; the gate's own check ("SHA must …") is the second line.
      ["a short commit, by the workflow's own check", { INPUT_SHA: SHA.slice(1) }, /::error::sha must be a full 40-hex commit/],
      ["a commit one character too long", { INPUT_SHA: `${SHA}0` }, /::error::sha must be a full 40-hex commit/],
      ["a commit that is not hex", { INPUT_SHA: `${SHA.slice(1)}g` }, /::error::sha must be a full 40-hex commit/],
      ["a commit in capitals", { INPUT_SHA: SHA.toUpperCase() }, /::error::sha must be a full 40-hex commit/],
      ["a branch name", { INPUT_SHA: "main" }, /::error::sha must be a full 40-hex commit/],
      ["a commit followed by a second line", { INPUT_SHA: `${SHA}\nx` }, /::error::sha must be a full 40-hex commit/],
      ["a commit followed by a line break", { INPUT_SHA: `${SHA}\n` }, /::error::sha must be a full 40-hex commit/],
      ["no commit", { INPUT_SHA: "" }, /::error::sha must be a full 40-hex commit/],
      ["the production address", { DOCKER_PUBLIC_API_URL: "https://189.72.144.117" }, /refused/],
      ["the production hostname", { DOCKER_PUBLIC_API_URL: "https://srv2130302.hstgr.cloud" }, /refused/],
      ["plain http", { DOCKER_PUBLIC_API_URL: "http://workfolio.tffdigital.tech" }, /refused/],
      ["production without its variable (no default)", { INPUT_ENVIRONMENT: "production" }, /DOCKER_PUBLIC_API_URL_PRODUCTION is not set/],
      ["production with staging's origin", { INPUT_ENVIRONMENT: "production", DOCKER_PUBLIC_API_URL_PRODUCTION: "https://Workfolio.tffdigital.tech:443" }, /is staging's API origin/],
      ["production pointed at the systemd API", { INPUT_ENVIRONMENT: "production", DOCKER_PUBLIC_API_URL_PRODUCTION: "https://189.72.144.117" }, /refused/],
      ["an unknown environment", { INPUT_ENVIRONMENT: "prod" }, /staging or production/],
    ] as const) {
      const r = resolve(env);
      assert.equal(r.ok, false, why);
      assert.match(r.out, message, why);
      assert.equal(r.result, "", `${why}: no output for the publishing jobs`);
    }

    const failed: Run = { conclusion: "failure" };
    for (const [why, env] of [
      ["everything passed", {}],
      ["a scheduled Security pass for the same commit", { FAKE_SECURITY: runs(20, { event: "schedule" }, {}) }],
      ["a failed run whose later run passed", { FAKE_SECURITY: runs(20, {}, failed) }],
      ["an older run that was re-run last, and passed", { FAKE_CI: runs(10, failed, { run_started_at: ago(0) }) }],
      ["a failed pull request run next to a passed run on main", { FAKE_CI: runs(10, { ...failed, event: "pull_request" }, {}) }],
      ["a manually started run next to a passed push run: it is not looked at", { FAKE_CI: runs(10, { ...failed, event: "workflow_dispatch" }, {}) }],
      ["the browser suites ran and passed", { FAKE_CI_JOBS: ciJobs({ name: "Browser suites (manual)" }) }],
    ] as const) {
      for (const r of [resolve(env), recheck(env)]) assert.ok(r.ok, `${why}: ${r.out}`);
    }
    const never = /missing, unfinished or not successful/;
    // Each case is refused before the approval and again after it.
    for (const [what, runsKey, jobsKey, first] of [["CI", "FAKE_CI", "FAKE_CI_JOBS", 10], ["Security", "FAKE_SECURITY", "FAKE_SECURITY_JOBS", 20]] as const) {
      for (const [why, env, message] of [
        ["no run", { [runsKey]: runs(first) }, never],
        ...["failure", "cancelled", "skipped", "timed_out", "neutral", "action_required", "stale", "startup_failure"].map(
          (conclusion) => [`conclusion ${conclusion}`, { [runsKey]: runs(first, { conclusion }) }, never] as const),
        ...["queued", "in_progress", "waiting"].map((status) => [`status ${status}`, { [runsKey]: runs(first, { status }) }, never] as const),
        ["a later failed run after a pass", { [runsKey]: runs(first, failed, {}) }, never],
        ["an older run that was re-run last, and failed", { [runsKey]: runs(first, {}, { ...failed, run_started_at: ago(0) }) }, never],
        ["a pull request run only", { [runsKey]: runs(first, { event: "pull_request" }) }, never],
        ["a manually started run only", { [runsKey]: runs(first, { event: "workflow_dispatch" }) }, never],
        ["a manually started pass after a failed push run", { [runsKey]: runs(first, { event: "workflow_dispatch" }, failed) }, never],
        ["a run on another branch only", { [runsKey]: runs(first, { head_branch: "feature/x" }) }, never],
        ["a run of another commit", { [runsKey]: runs(first, { head_sha: "f".repeat(40) }) }, never],
        ["an API error", { [runsKey]: "error" }, new RegExp(`could not read the ${what} runs`)],
        ["an empty answer", { [runsKey]: "" }, never],
        ["an answer that is not JSON", { [runsKey]: "<html>" }, /could not read/],
        ["an answer without runs", { [runsKey]: "{}" }, /could not read/],
        ["a run without a start time", { [runsKey]: runs(first, { run_started_at: null }) }, /could not read/],
        ["an API error reading the jobs", { [jobsKey]: "error" }, /could not read the jobs/],
        ["an answer without jobs", { [jobsKey]: "{}" }, /could not read the jobs|did not pass/],
        ["no jobs", { [jobsKey]: jobs() }, /did not pass/],
        ["a skipped job", { [jobsKey]: jobs({ conclusion: "skipped" }) }, /did not pass/],
        ["a job that is running again", { [jobsKey]: jobs({ conclusion: null }) }, /did not pass/],
      ] as [string, Record<string, string>, RegExp][]) {
        for (const [when, r] of [["before", resolve(env)], ["after", recheck(env)]] as const) {
          assert.equal(r.ok, false, `${what}, ${why}, ${when} the approval`);
          assert.match(r.out, message, `${what}, ${why}, ${when} the approval`);
        }
        assert.equal(resolve(env).result, "", `${what}, ${why}: no output for the publishing jobs`);
      }
    }
    // CI: every job of the run counts, and the Docker, desktop and installer jobs must be there.
    for (const name of ["stack", ...DESKTOP]) {
      for (const conclusion of ["skipped", "failure", "cancelled", null, "absent"]) {
        for (const [when, r] of [["before", resolve({ FAKE_CI_JOBS: ciJobs({ name, conclusion }) })], ["after", recheck({ FAKE_CI_JOBS: ciJobs({ name, conclusion }) })]] as const) {
          assert.equal(r.ok, false, `CI job ${name} ${conclusion}, ${when} the approval`);
          assert.match(r.out, /is missing, or a job did not pass/, `CI job ${name} ${conclusion}, ${when} the approval`);
        }
      }
    }
    for (const [why, FAKE_CI_JOBS] of [
      ["the browser suites failed", ciJobs({ name: "Browser suites (manual)", conclusion: "failure" })],
      ["another job was skipped", jobs(...(JSON.parse(ciJobs()) as { jobs: object[] }).jobs, { name: "Lint", conclusion: "skipped" })],
    ] as const) {
      for (const r of [resolve({ FAKE_CI_JOBS }), recheck({ FAKE_CI_JOBS })]) assert.match(r.out, /is missing, or a job did not pass/, why);
    }
    // The approver is compared without regard to case (GitHub logins are case-insensitive).
    assert.ok(recheck({ GITHUB_ACTOR: "Dev", GITHUB_TRIGGERING_ACTOR: "DEV", FAKE_APPROVALS: approvals({ login: "Owner" }) }).ok);
    // Two people, as the API reports them: one started the run, the other approved it.
    assert.ok(recheck({ FAKE_APPROVALS: approvals({ type: "User" }) }).ok);
    // By hand, before the approval, nobody need be named; after it that refuses (below, and here with the variables unset, not empty).
    assert.ok(gate([], { GITHUB_ACTOR: undefined, GITHUB_TRIGGERING_ACTOR: undefined }).ok);
    for (const name of ["GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR"]) assert.match(recheck({ [name]: undefined }).out, /cannot tell who started or re-ran/, name);
    // Only no argument, or exactly "approved": a misspelt one ran the gate without the approver check and passed. Refused before any request.
    const calls = join(dir, "gh.calls");
    assert.ok(existsSync(calls), "the stand-in records its calls");
    for (const args of [["Approved"], ["APPROVED"], ["approve"], ["approved "], ["--approved"], ["x"], [""], ["approved", "approved"], ["approved", "x"], ["approved", ""], ["", "approved"]]) {
      rmSync(calls, { force: true });
      const r = gate(args, { FAKE_APPROVALS: approvals({ type: "User" }) });
      assert.equal(r.ok, false, JSON.stringify(args));
      assert.match(r.out, /^::error::usage: publish-gate\.sh \[approved\]; any other argument refuses\n$/, JSON.stringify(args));
      assert.equal(existsSync(calls), false, `${JSON.stringify(args)}: no request`);
    }
    // A person starts and re-runs a publish. Behind an app or a workflow, the reviewer who caused the dispatch would count as somebody else.
    for (const bot of ["github-actions[bot]", "claude[bot]", "Some-App[BOT]", "x[Bot]"]) {
      for (const name of ["GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR"]) {
        rmSync(calls, { force: true });
        const before = resolve({ [name]: bot });
        assert.equal(before.result, "", `${name}=${bot}: no output for the publishing jobs`);
        for (const [when, r] of [["in job resolve", before], ["before the approval", gate([], { [name]: bot })], ["after the approval", recheck({ [name]: bot })]] as const) {
          assert.equal(r.ok, false, `${name}=${bot}, ${when}`);
          assert.match(r.out, /::error::a publish must be started and re-run by a person, not by an app or a workflow/, `${name}=${bot}, ${when}`);
        }
        assert.doesNotMatch(readFileSync(calls, "utf8"), /\/actions\//, `${name}=${bot}: refused before the gate asks anything`);
      }
    }
    // "[bot]" is refused at the end of a login only, where GitHub puts it; no person's login can contain brackets.
    assert.ok(recheck({ GITHUB_ACTOR: "bot", GITHUB_TRIGGERING_ACTOR: "robot" }).ok);
    for (const [why, env, message] of [
      ["a renamed Docker job", { FAKE_CI_JOBS: jobs({ name: "other" }) }, /did not pass/],
      ["the initiator approved, login in another case", { FAKE_APPROVALS: approvals({ login: "DEV" }) }, /cannot approve it/],
      ["the reviewer re-ran it, login in another case", { GITHUB_TRIGGERING_ACTOR: "Owner" }, /cannot approve it/],
      ["the reviewer started it, login in another case", { GITHUB_ACTOR: "OWNER" }, /cannot approve it/],
      ["nobody is known to have started the run", { GITHUB_ACTOR: "" }, /cannot tell who started or re-ran/],
      ["nobody is known to have re-run the run", { GITHUB_TRIGGERING_ACTOR: "" }, /cannot tell who started or re-ran/],
      ["Security older than a day", { FAKE_SECURITY_JOBS: jobs({ started_at: ago(25) }) }, /older than 24 hours/],
      ["Security re-run in part: one job is still the old one", { FAKE_SECURITY_JOBS: jobs({}, { started_at: ago(25) }) }, /older than 24 hours/],
      ["a commit that is not 40 hex", { SHA: "0123456" }, /40-hex/],
      ["the initiator approved", { FAKE_APPROVALS: approvals({ login: "dev" }) }, /cannot approve it/],
      ["two approvals, one of them the initiator's", { FAKE_APPROVALS: approvals({ login: "owner" }, { login: "dev" }) }, /cannot approve it/],
      ["the reviewer re-ran the run and approved that", { GITHUB_TRIGGERING_ACTOR: "owner" }, /cannot approve it/],
      ["the reviewer started it, somebody else re-ran it", { GITHUB_ACTOR: "owner" }, /cannot approve it/],
      ["no approval on record (administrator bypass, no protection)", { FAKE_APPROVALS: "[]" }, /cannot approve it/],
      ["a rejection only", { FAKE_APPROVALS: approvals({ state: "rejected" }) }, /cannot approve it/],
      ["an app approved", { FAKE_APPROVALS: approvals({ login: "claude[bot]" }) }, /cannot approve it.* a person and not an app/],
      ["an app approved, login in another case", { FAKE_APPROVALS: approvals({ login: "Some-App[BOT]" }) }, /cannot approve it/],
      ["a workflow approved", { FAKE_APPROVALS: approvals({ login: "github-actions[bot]", type: "Bot" }) }, /cannot approve it/],
      ["two approvals, one of them an app's", { FAKE_APPROVALS: approvals({ type: "User" }, { login: "claude[bot]", type: "Bot" }) }, /cannot approve it/],
      ["an approver that is not a person's account, whatever its login", { FAKE_APPROVALS: approvals({ type: "Bot" }) }, /cannot approve it/],
      ["an approver that is an organization", { FAKE_APPROVALS: approvals({ type: "Organization" }) }, /cannot approve it/],
      ["an approver whose account type is unreadable", { FAKE_APPROVALS: approvals({ type: "" }) }, /cannot approve it/],
      ["an approval without a user", { FAKE_APPROVALS: '[{"state":"approved","user":null,"environments":[{"name":"docker-publish"}]}]' }, /could not read who approved/],
      ["an approval of another environment", { FAKE_APPROVALS: approvals({ environment: "staging" }) }, /cannot approve it/],
      ["an API error reading the approvals", { FAKE_APPROVALS: "error" }, /could not read who approved/],
      ["approvals that are not a list of reviews", { FAKE_APPROVALS: '{"message":"x"}' }, /could not read who approved/],
    ] as const) {
      const r = recheck(env);
      assert.equal(r.ok, false, why);
      assert.match(r.out, message, why);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The default exists for a manual run only.
  assert.match(workflow, /DOCKER_PUBLIC_API_URL: \$\{\{ vars\.DOCKER_PUBLIC_API_URL \|\| \(github\.event_name == 'workflow_dispatch' && 'https:[^']+'\) \|\| '' \}\}/);
});

const job = (text: string, name: string) => text.match(new RegExp(`^  ${name}:\\n((?: {4}.*\\n|\\n| {2}#.*\\n)+)`, "m"))![1]!;

test("publishing waits for the approval, and the required Docker check can never pass by being skipped", () => {
  // The only job that may write packages is the one behind the environment.
  assert.match(job(workflow, "image"), /^ {4}environment: docker-publish$/m);
  assert.match(job(workflow, "image"), /packages: write/);
  for (const name of ["resolve", "verify"]) assert.doesNotMatch(job(workflow, name), /packages: write/, name);
  assert.equal(workflow.match(/packages: write/g)!.length, 1);
  // By hand only: a tag push would run the tagged commit's copy of the workflow, with that commit's gates.
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n(?: {4}.*\n)+\n/m);
  // The old file name is disabled in the Actions settings; a file of that name would not run, or would revive old tags.
  assert.ok(!existsSync(new URL(".github/workflows/docker-images.yml", root)));
  // The second check is unconditional, uses the workflow's own copy of the script, and is the step right before the only push.
  assert.match(job(workflow, "image"), / {6}- name: CI, Security and the approval still allow publishing\n {8}env:\n(?: {10}.*\n)+ {8}run: bash \.workflow\/deploy\/docker\/publish-gate\.sh approved\n\n {6}- id: build\n(?: {8}.*\n)+? {10}push: true\n/);
  assert.equal(workflow.match(/push: true/g)!.length, 1);
  const stack = job(read(".github/workflows/ci.yml"), "docker-stack");
  // Branch protection on main and docker-publish.yml both go by this name.
  const name = "Docker images build and compose stack runs (no push)";
  assert.ok(stack.startsWith(`    name: ${name}\n`));
  assert.ok(workflow.includes(`DOCKER_STACK_JOB: ${name}\n`));
  // publish-gate.sh names the other jobs it requires, and the one it lets be skipped; ci.yml must have each under that name.
  const named = [...read("deploy/docker/publish-gate.sh").matchAll(/^ {4}"([^"]+)"|\.name != "([^"]+)"/gm)].map((m) => m[1] ?? m[2]!);
  assert.equal(named.length, 5);
  for (const job of named) assert.ok(read(".github/workflows/ci.yml").includes(`\n    name: ${job}\n`), job);
  assert.doesNotMatch(stack, /^ {4}(if|continue-on-error):/m);
});

// What running the scripts cannot show: the workflow around them. Each check is one edit that would open a gate unnoticed.
test("docker-publish.yml: one trigger, exact permissions, pinned actions, the gated commit, and no way around a gate", () => {
  // YAML does not care where comments and blank lines are, so these checks must not either.
  const yaml = workflow.replace(/^ *(#.*)?\n/gm, "");
  const keys = (block: string, indent: number) => [...block.matchAll(new RegExp(`^ {${indent}}(\\S[^:\\n]*):`, "gm"))].map((m) => m[1]);
  assert.deepEqual(keys(yaml, 0), ["name", "on", "permissions", "concurrency", "env", "jobs"]);
  // By hand only, wherever in the block another trigger is put: no push, no tag, no pull_request_target, no schedule.
  assert.deepEqual(keys(yaml.match(/^on:\n((?: .*\n)+)/m)![1]!, 2), ["workflow_dispatch"]);
  assert.deepEqual(keys(yaml.slice(yaml.indexOf("\njobs:\n") + 1), 2), ["resolve", "image", "verify"]);

  // No permission by default, and each job exactly its own: nothing may write but job image, and that only packages.
  assert.match(yaml, /^permissions: \{\}$/m);
  assert.doesNotMatch(workflow, /write-all/);
  const permissions = (name: string) => {
    const blocks = [...job(workflow, name).matchAll(/^ {4}permissions:\n((?: {6}.*\n)+)/gm)];
    assert.equal(blocks.length, 1, name);
    return blocks[0]![1]!.trimEnd().split("\n").map((line) => line.replace(/ +#.*$/, "").trim());
  };
  assert.deepEqual(permissions("resolve"), ["contents: read", "actions: read"]);
  assert.deepEqual(permissions("image"), ["contents: read", "actions: read", "packages: write"]);
  assert.deepEqual(permissions("verify"), ["packages: read"]);
  assert.equal(yaml.match(/^ *permissions:/gm)!.length, 4);

  // A fork publishes nothing; image and verify run only after a resolve that passed (always() or !cancelled() would run them regardless).
  assert.deepEqual([...yaml.matchAll(/^ +(?:- )?if: (.*)$/gm)].map((m) => m[1]), ["github.repository == 'tffdigital/insight-workfolio'", "matrix.image == 'dashboard'"]);
  assert.match(job(workflow, "resolve"), /^ {4}if: github\.repository == 'tffdigital\/insight-workfolio'$/m);
  assert.match(job(workflow, "image"), /^ {4}needs: resolve$/m);
  assert.match(job(workflow, "verify"), /^ {4}needs: \[resolve, image\]$/m);
  assert.doesNotMatch(workflow, /continue-on-error/);
  // One publish at a time (two commits given the same version would otherwise both pass the tag check), and a waiting one is never cancelled by this file.
  assert.match(yaml, /^concurrency:\n {2}group: docker-publish\n {2}cancel-in-progress: false\n/m);
  assert.equal(yaml.match(/concurrency:|cancel-in-progress/g)!.length, 2);

  // Every action by full commit: a tag or a branch can be moved to other code, here into the job that may write packages.
  const uses = [...yaml.matchAll(/^ +(?:- )?uses: (.*)$/gm)].map((m) => m[1]!);
  assert.equal(uses.length, yaml.match(/\buses\b/g)!.length, "every `uses` is one of these lines");
  for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}(?: # v[\d.]+)?$/, action);

  const image = job(workflow, "image");
  const step = (header: string) => image.match(new RegExp(`^ {6}- ${header}\\n((?: {8}.*\\n)+)`, "m"))![1]!;
  // The order is the gate: tag check before any build, the second check directly before the push.
  assert.deepEqual([...image.matchAll(/^ {6}- (\w+: .*)$/gm)].map((m) => m[1]!.replace(/@.*$/, "")), [
    "uses: actions/checkout", "uses: actions/checkout", "name: Confirm checkout matches the resolved commit", "uses: docker/setup-buildx-action", "uses: docker/login-action", "id: meta",
    "name: Refuse to overwrite a published tag", "name: Build without pushing", "name: Dashboard bundle calls only the approved origin", "name: CI, Security and the approval still allow publishing", "id: build", "name: Summary",
  ]);
  // What is built is the gated commit and nothing else: the only `ref:` in the file, confirmed, and the only build context.
  assert.ok(image.includes([
    "        with:", "          ref: ${{ needs.resolve.outputs.sha }}", "          persist-credentials: false", "          path: src", "",
    "      - name: Confirm checkout matches the resolved commit", "        env:", "          WANT: ${{ needs.resolve.outputs.sha }}", '        run: test "$(git -C src rev-parse HEAD)" = "$WANT"', "",
  ].join("\n")));
  assert.equal(yaml.match(/^ +ref:/gm)!.length, 1, "the scripts are always the workflow's own commit's");
  assert.equal(yaml.match(/persist-credentials: false/g)!.length, uses.filter((action) => action.startsWith("actions/checkout@")).length);
  assert.deepEqual(image.match(/^ {10}context: .*$/gm), ["          context: src", "          context: src"]);
  // Never "latest", and no tag but the two the tag check sees.
  const meta = step("id: meta");
  assert.ok(meta.includes("          flavor: latest=false\n"));
  assert.ok(meta.includes([
    "          tags: |", "            type=raw,value=sha-${{ needs.resolve.outputs.sha }}${{ env.SUFFIX }}",
    "            type=raw,value=${{ needs.resolve.outputs.version }}${{ env.SUFFIX }},enable=${{ needs.resolve.outputs.version != '' }}", "          labels: |", "",
  ].join("\n")));
  assert.doesNotMatch(workflow, /latest=true|value=latest/);
  // Write-once: every tag the push will write is checked with the workflow's own script, and a failure stops the job.
  const guard = step("name: Refuse to overwrite a published tag");
  assert.ok(guard.includes("          TAGS: ${{ steps.meta.outputs.tags }}\n"));
  assert.ok(guard.endsWith([
    "        run: |", "          set -euo pipefail", "          while IFS= read -r ref; do", '            [ -n "$ref" ] || continue', "            tag=${ref##*:} repo=${ref#ghcr.io/}; repo=${repo%:*}",
    '            bash .workflow/deploy/docker/tag-absent.sh https://ghcr.io "$repo" "$tag"', '          done <<< "$TAGS"', "",
  ].join("\n")));
  assert.ok(step("id: build").includes("          push: true\n          tags: ${{ steps.meta.outputs.tags }}\n"));
  // The second check asks about the commit that is built (github.sha is main's head, whatever is published), under the one job name, as whoever GitHub says runs it.
  assert.equal(step("name: CI, Security and the approval still allow publishing"), [
    "        env:", "          GH_TOKEN: ${{ github.token }}", "          SHA: ${{ needs.resolve.outputs.sha }}", "        run: bash .workflow/deploy/docker/publish-gate.sh approved", "",
  ].join("\n"));
  assert.equal(yaml.match(/DOCKER_STACK_JOB:/g)!.length, 1);
  assert.doesNotMatch(yaml, /^ +GITHUB_\w+:/m, "publish-gate.sh reads GITHUB_ACTOR and GITHUB_TRIGGERING_ACTOR as GitHub sets them");

  // However the YAML is spelt. A job or a step has exactly the keys below, so none of these gets in unseen: a quoted or
  // spaced key ("if": always(), if : false), a flow-style step (- { run: … }), `shell: "true {0}"` or `defaults:` (every
  // run block then does nothing, the second check included), `container:`, another job-level `if`.
  const jobKeys: Record<string, string[]> = {
    resolve: ["name", "if", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"],
    image: ["name", "needs", "runs-on", "timeout-minutes", "environment", "permissions", "strategy", "env", "steps"],
    verify: ["name", "needs", "runs-on", "timeout-minutes", "permissions", "steps"],
  };
  for (const [name, expected] of Object.entries(jobKeys)) {
    const body = job(workflow, name).replace(/^ *(#.*)?\n/gm, "");
    assert.deepEqual(keys(body, 4), expected, `keys of job ${name}`);
    const steps = body.slice(body.indexOf("\n    steps:\n") + 1);
    assert.equal(steps.match(/^ {6}-/gm)!.length, steps.match(/^ {6}- \w+: /gm)!.length, `every step of ${name} starts with a plain key`);
    const stepKeys = new Set([...steps.matchAll(/^ {6}- ([^:\n]*):/gm), ...steps.matchAll(/^ {8}(\S[^:\n]*):/gm)].map((m) => m[1]!));
    for (const key of stepKeys) assert.ok(["name", "id", "if", "uses", "with", "env", "run"].includes(key), `step key "${key}" in job ${name}`);
  }
  assert.match(job(workflow, "image"), /^ {4}environment: docker-publish$/m);
  // Job resolve judges the run GitHub started, in this repository: never a ref or a repository written into the file.
  assert.ok(job(workflow, "resolve").includes([
    "      - id: r", "        env:", "          GH_TOKEN: ${{ github.token }}", "          EVENT: ${{ github.event_name }}", "          INPUT_SHA: ${{ github.event.inputs.sha }}",
    "          INPUT_VERSION: ${{ github.event.inputs.version }}", "          INPUT_ENVIRONMENT: ${{ github.event.inputs.environment }}", "          REF: ${{ github.ref }}", "          REPO: ${{ github.repository }}", "        run: |", "",
  ].join("\n")));
  // The dashboard that is pushed was checked: it calls the approved API origin and nothing else.
  assert.equal(step("name: Dashboard bundle calls only the approved origin"), [
    "        if: matrix.image == 'dashboard'", "        env:", "          IMAGE: workfolio-check:${{ needs.resolve.outputs.sha }}", "          API_URL: ${{ needs.resolve.outputs.api_url }}", "          SHA: ${{ needs.resolve.outputs.sha }}",
    '        run: bash .workflow/deploy/docker/check-dashboard-image.sh "$IMAGE" "$API_URL" "$SHA"', "",
  ].join("\n"));
});

test("one compose file per environment: required environment and volume, per-environment dashboard tag, in-image gate", () => {
  for (const name of ["WORKFOLIO_ENVIRONMENT", "WORKFOLIO_DATA_VOLUME"]) assert.match(compose, new RegExp(`\\$\\{${name}:\\?`), `${name} has no default`);
  assert.match(compose, /insight-workfolio-dashboard:sha-\$\{WORKFOLIO_BUILD_COMMIT:\?[^}]+\}-\$\{WORKFOLIO_ENVIRONMENT:\?[^}]+\}/);
  assert.match(compose, /entrypoint: \["\/app\/apps\/api\/docker\/preflight\.sh"\]/);
  assert.doesNotMatch(compose, /name: insight-workfolio-data$/m, "the staging volume is no longer hard-coded");
  assert.match(read("apps/api/Dockerfile"), /^COPY --chmod=0555 apps\/api\/docker\/preflight\.sh apps\/api\/docker\/preflight\.sh$/m);
  // The staging volume keeps its name (it exists and holds data); production gets its own.
  assert.match(template, /^WORKFOLIO_DATA_VOLUME=insight-workfolio-data$/m);
  assert.match(template, /^ {4}WORKFOLIO_DATA_VOLUME=insight-workfolio-prod-data$/m);
  // The project names the guide uses are the deployed ones (D0 F-01).
  assert.doesNotMatch(guide, /insight-workfolio-staging(?!-(api|migrate)\b)\b/, "staging's project is insight-workfolio");
});

test("the Blue/Green file is quarantined: no default may name production's data or settings", () => {
  assert.equal(existsSync(new URL("deploy/docker/compose.yml", root)), false);
  const legacy = read("deploy/docker/legacy/compose.yml");
  assert.match(legacy, /^# QUARANTINED/m);
  assert.doesNotMatch(legacy, /:-\/(var\/lib|etc)\/workfolio/);
  for (const name of ["WORKFOLIO_DATA_DIR", "API_ENV_FILE"]) assert.match(legacy, new RegExp(`\\$\\{${name}:\\?`));
});

test("backup retention: 30 daily, 12 weekly, 6 monthly; the newest is always kept; other files are never touched", () => {
  const names = [
    "20261221", "20261220", "20261122", "20261121", "20261116", "20261115", "20261002", "20261001", "20260930", "20260701", "20260601",
  ].map((d) => `staging-${d}T031500Z.db.gz.gpg`);
  const plan = (today: string, files: string[], env = "staging") => {
    const r = spawnSync("bash", [fileURLToPath(new URL("deploy/docker/volume-backup.sh", root)), "prune-plan"], {
      input: files.join("\n") + "\n", encoding: "utf8", env: { PATH: process.env.PATH, WORKFOLIO_ENVIRONMENT: env, BACKUP_TODAY: today },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split("\n").filter(Boolean).sort();
  };
  // The pre-adoption baseline (staging-bootstrap-…) is never pruned.
  assert.deepEqual(plan("20261221", [...names, "staging-bootstrap-20200101T000000Z.db.gz.gpg", "production-20200101T000000Z.db.gz.gpg", `${names[0]}.manifest`, "notes.txt"]),
    ["staging-20260601T031500Z.db.gz.gpg", "staging-20261002T031500Z.db.gz.gpg", "staging-20261121T031500Z.db.gz.gpg"]);
  assert.deepEqual(plan("20301231", ["staging-20200101T000000Z.db.gz.gpg"]), [], "a single, very old backup is still the newest");
  assert.deepEqual(plan("20261221", []), []);
  // A value that is not a number must refuse, never read as "keep nothing" (it listed recent backups for deletion).
  for (const [name, value] of [["DAILY_DAYS", "30d"], ["DAILY_DAYS", "30 # days"], ["WEEKLY_WEEKS", "x"], ["MONTHLY_MONTHS", "-6"]]) {
    const r = spawnSync("bash", [fileURLToPath(new URL("deploy/docker/volume-backup.sh", root)), "prune-plan"], {
      input: names.join("\n") + "\n", encoding: "utf8", env: { PATH: process.env.PATH, WORKFOLIO_ENVIRONMENT: "staging", BACKUP_TODAY: "20261221", [`BACKUP_KEEP_${name}`]: value },
    });
    assert.equal(r.status, 1, `${name}=${value}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /must be whole numbers/);
  }
});

test("bootstrap-backup (OD-7): explicit opt-in, staging only, refused before Docker is touched, never run by the timer", () => {
  const script = fileURLToPath(new URL("deploy/docker/volume-backup.sh", root));
  const staging = { WORKFOLIO_ENVIRONMENT: "staging", WORKFOLIO_DATA_VOLUME: "insight-workfolio-data" };
  const cases: [Record<string, string>, RegExp][] = [
    [{ WORKFOLIO_ENVIRONMENT: "production", WORKFOLIO_DATA_VOLUME: "insight-workfolio-prod-data", WORKFOLIO_BOOTSTRAP_VOLUME: "insight-workfolio-prod-data" }, /only for the staging volume/],
    [staging, /explicit opt-in/],
    [{ ...staging, WORKFOLIO_BOOTSTRAP_VOLUME: "insight-workfolio-prod-data" }, /explicit opt-in/],
    [{ WORKFOLIO_ENVIRONMENT: "staging", WORKFOLIO_DATA_VOLUME: "insight-workfolio-Prod-data", WORKFOLIO_BOOTSTRAP_VOLUME: "insight-workfolio-Prod-data" }, /named like production/],
  ];
  for (const [env, why] of cases) {
    const r = spawnSync("bash", [script, "bootstrap-backup"], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, why);
  }
  const unit = read("deploy/systemd/workfolio-docker-backup@.service");
  assert.match(unit, /^ExecStart=\/usr\/local\/sbin\/workfolio-volume-backup backup$/m);
  assert.doesNotMatch(unit, /bootstrap/);
});

// What a real Docker does not produce on demand. The real mounts and volumes are in deploy/docker/ci-check.sh, section 5e.
test("bootstrap-backup reads mounts and volumes fail-closed: host paths, drivers, options, malformed metadata (stand-in docker)", () => {
  const script = fileURLToPath(new URL("deploy/docker/volume-backup.sh", root));
  const dir = mkdtempSync(join(tmpdir(), "wf-bootstrap-"));
  const tool = (name: string, text: string) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); };
  try {
    // Staging as it should be, except for what a case overrides. FAIL = that docker command fails.
    tool("docker", `#!/bin/sh
echo "$*" >> "${dir}/calls"
out() { [ "$1" != FAIL ] || { echo "Error response from daemon" >&2; exit 1; }; printf '%s\\n' "$1"; }
case "$*" in
  "volume inspect -f {{len .Labels}} data") echo 0 ;;
  "volume inspect -f {{.Name}}|"*" data") out "$DATA" ;;
  "volume inspect -f {{.Name}}|"*" second") out "$SECOND" ;;
  "info -f {{.DockerRootDir}}") out "$ROOT_DIR" ;;
  "ps -q "*) echo c0ffee ;;
  "ps -a "*) echo insight-workfolio ;;
  "inspect -f {{.Name}} "*) echo "/staging-api-1 ghcr.io/tffdigital/insight-workfolio-api:sha-$COMMIT api" ;;
  "inspect -f {{range .Mounts}}"*) out "$MOUNTS" ;;
  "inspect -f {{range .Config.Env}}"*) out "$SETTINGS" ;;
  *) echo "unexpected: docker $*" >&2; exit 99 ;;
esac
`);
    // setup() looks for these after the checks; none may run. realpath -m, and a wc that does not pad, are GNU: macOS gets stand-ins.
    for (const name of ["gpg", "flock", "sha256sum"]) tool(name, "#!/bin/sh\nexit 99\n");
    if (spawnSync("realpath", ["-m", "/"]).status !== 0) {
      tool("wc", "#!/bin/sh\n/usr/bin/wc \"$@\" | tr -d ' '\n");
      tool("realpath", `#!/usr/bin/perl
use Cwd ();
my ($flag, undef, $path) = @ARGV;
my (@out, $rest);
for (split m{/+}, $path) { next if $_ eq "" || $_ eq "."; if ($_ eq "..") { pop @out } else { push @out, $_ } }
$path = "/" . join "/", @out;
if ($flag eq "-m") {
  $rest = "/" . pop(@out) . ($rest // "") while @out && !-e "/" . join "/", @out;
  $path = Cwd::realpath("/" . join "/", @out) . ($rest // "");
  $path =~ s{^//}{/};
}
print "$path\\n";
`);
    }
    symlinkSync("/var/lib", join(dir, "alias"));
    symlinkSync("/srv", join(dir, "unrelated"));

    const at = (name: string) => `/var/lib/docker/volumes/${name}/_data`;
    const volume = (name: string, o: { driver?: string; scope?: string; at?: string; options?: string } = {}) =>
      [name, o.driver ?? "local", o.scope ?? "local", o.at ?? at(name), o.options ?? "null"].join("|");
    const target = `volume|data|${at("data")}|/var/lib/workfolio`;
    const second = `${target}\nvolume|second|${at("second")}|/second`;
    const bind = (source: string) => ({ MOUNTS: `${target}\nbind||${source}|/x` });
    const run = (env: Record<string, string>) => {
      rmSync(join(dir, "calls"), { force: true });
      const r = spawnSync("bash", [script, "bootstrap-backup"], {
        encoding: "utf8",
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH}`, WORKFOLIO_ENVIRONMENT: "staging", WORKFOLIO_DATA_VOLUME: "data", WORKFOLIO_BOOTSTRAP_VOLUME: "data",
          BACKUP_DIR: join(dir, "backups"), COMMIT: "0123456789abcdef".repeat(3).slice(0, 40),
          DATA: volume("data"), SECOND: volume("second"), ROOT_DIR: "/var/lib/docker", MOUNTS: target, SETTINGS: "ONEDRIVE_ROOT_FOLDER=InsightWorkfolio-Staging", ...env,
        },
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(r.stdout, "");
      assert.equal(existsSync(join(dir, "backups")), false, "no backup folder");
      assert.doesNotMatch(readFileSync(join(dir, "calls"), "utf8"), /^(run|create|exec|cp|volume create)\b/m, "no container");
      return r.stderr.trimEnd();
    };

    // Accepted: every mount and volume check passes, and the run stops at the first thing after them (no passphrase file).
    const PASSED = "FAILED: BACKUP_GPG_PASSPHRASE_FILE must name a readable, non-empty file";
    const accepted: Record<string, Record<string, string>> = {
      "the volume alone": {},
      "options {}": { DATA: volume("data", { options: "{}" }) },
      "a second plain volume": { MOUNTS: second },
      "a tmpfs": { MOUNTS: `${target}\ntmpfs|||/tmp` },
      "another Docker root": { ROOT_DIR: "/data/docker", DATA: volume("data", { at: "/data/docker/volumes/data/_data" }), MOUNTS: "volume|data|/data/docker/volumes/data/_data|/var/lib/workfolio" },
    };
    for (const p of ["/var/lib/workfolio-other", "/var/lib/workfolio-other/db", "/var/lib/workfoli", "/var/lib/workfolio/../workfolio-other", "/var/libx", "/var/lib/other", "/srv", "/srv/var/lib/workfolio", join(dir, "unrelated")]) accepted[`bind ${p}`] = bind(p);
    for (const [name, env] of Object.entries(accepted)) assert.equal(run(env), PASSED, name);

    for (const p of ["/", "//", "/var", "/var/", "/var/lib", "//var//lib/", "/srv/../var", "/var/lib/workfolio", "/var/lib/workfolio/", "/var/lib/./workfolio", "/var/lib/../lib/workfolio",
      "/var/lib/workfolio-other/../workfolio", "/var/lib/workfolio/db", "/var/lib/workfolio/db/workfolio.db", "/var/lib/workfolio/not/there", join(dir, "alias"), join(dir, "alias/workfolio"), join(dir, "alias/workfolio/db")]) {
      assert.equal(run(bind(p)), `FAILED: staging-api-1 bind-mounts the host's ${p}, which exposes /var/lib/workfolio (production's database)`);
    }

    const mounts = "FAILED: staging-api-1 has mount information that cannot be read safely";
    for (const m of ["", `${target}\nbind||/srv`, `${target}\nbind||/srv|/x|y`, `${target}\nbind||srv|/x`, `${target}\nbind|||/x`, `${target}\nbind||/srv|x`, `${target}\nvolume||${at("second")}|/x`, `${target}\nvolume|second||/x`,
      `${target}\n\nbind||/srv|/x`, `${target}\n||/srv|/x`, `${target}\nnpipe||/srv|/x`, `${target}\ncluster|second|/srv|/x`, `${target}\nBIND||/var|/x`, `${target}\ntmpfs||/var|/x`]) {
      assert.equal(run({ MOUNTS: m }), mounts, JSON.stringify(m));
    }
    assert.equal(run({ MOUNTS: "FAIL" }).split("\n").at(-1), "FAILED: cannot read the mounts of staging-api-1");
    assert.equal(run({ SETTINGS: "FAIL" }).split("\n").at(-1), "FAILED: cannot read the settings of staging-api-1", "never read as: no settings");
    assert.equal(run({ SETTINGS: "PATH=/usr/bin" }), PASSED, "settings that name nothing of production");

    // The same refusals for the target (every case) and for any other volume of the api (the first case of each kind).
    for (const [name, env] of [["data", {}], ["second", { MOUNTS: second }]] as const) {
      const key = name === "data" ? "DATA" : "SECOND";
      const some = <T>(all: T[]) => (name === "data" ? all : all.slice(0, 1));
      const refuse = (meta: string, why: string) => assert.equal(run({ ...env, [key]: meta }), `FAILED: volume ${name} ${why}`, meta);
      for (const driver of some(["vieux/sshfs:latest", "nfs", "Local", "local2"])) refuse(volume(name, { driver }), `uses driver '${driver}', not a plain local volume`);
      for (const options of some(['{"device":"/var/lib/workfolio","o":"bind","type":"none"}', '{"device":"/srv","o":"bind","type":"none"}', '{"type":"tmpfs"}', '{"o":"size=1m"}', '{"x":"a|b"}'])) {
        refuse(volume(name, { options }), "has driver options (it may be backed by a host path), not a plain local volume");
      }
      const unreadable = "has metadata that cannot be read safely";
      for (const meta of some(["FAIL", "", "garbage", "|||||", `${name}|local|local|${at(name)}`, `${volume(name)}|x`, volume(name, { options: "" }), volume(name, { options: "map[]" }), volume(name, { options: "{" }), volume(name, { driver: "" }),
        volume(name, { scope: "global" }), volume(name, { scope: "" }), volume(name, { at: "" }), volume(name, { at: "relative" }), volume("another"), `${volume(name)}\n${volume(name)}`, `\n${volume(name)}`])) refuse(meta, unreadable);
      for (const at of some(["/srv/data", "/var/lib/workfolio", `/var/lib/docker/volumes/${name}`, `/var/lib/docker/volumes/${name}/_data/../../x`, "/var/lib/docker/volumes/another/_data"])) refuse(volume(name, { at }), `is stored at ${at}, not in Docker's own volume folder`);
    }
    for (const ROOT_DIR of ["FAIL", "", "relative", "/var/lib/docker\n/x"]) assert.equal(run({ ROOT_DIR }), "FAILED: volume data has metadata that cannot be read safely", `docker info: ${ROOT_DIR}`);
    const stored = (path: string) => `FAILED: volume data is stored at ${path}, not in Docker's own volume folder`;
    assert.equal(run({ ROOT_DIR: "/data/docker" }), stored(at("data")), "outside Docker's root");
    assert.equal(run({ MOUNTS: "volume|data|/srv/elsewhere|/var/lib/workfolio" }), stored(at("data")), "mounted from another place than its metadata says");
    const inProduction = "/var/lib/workfolio/docker/volumes/data/_data";
    assert.equal(run({ ROOT_DIR: "/var/lib/workfolio/docker", DATA: volume("data", { at: inProduction }), MOUNTS: `volume|data|${inProduction}|/var/lib/workfolio` }), stored(inProduction), "Docker's root inside production's folder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
