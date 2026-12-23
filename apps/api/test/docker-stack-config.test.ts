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
const workflow = read(".github/workflows/docker-images.yml");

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

// The real script of job "resolve", with a stand-in for `gh`: no network, nothing is published.
test("publishing gates: only a commit on main with a passed Docker job, and a tag only with the API URL set", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const script = workflow.slice(workflow.indexOf("- id: r\n")).match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/)![1]!.replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "wf-publish-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  */environments/docker-publish) echo "$FAKE_REVIEWERS" ;;
  */compare/*) echo "$FAKE_COMPARE" ;;
  */commits/*) echo ok ;;
  */jobs*) echo "$FAKE_JOB" ;;
  */runs*) echo 1 ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    const resolve = (env: Record<string, string>) => {
      const output = join(dir, "output");
      writeFileSync(output, "");
      const r = spawnSync("bash", ["-c", script], {
        cwd: fileURLToPath(root), encoding: "utf8",
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, "summary"), GITHUB_SHA: SHA, REPO: "o/r", DOCKER_STACK_JOB: "stack",
          EVENT: "workflow_dispatch", REF: "refs/heads/main", REF_NAME: "main", INPUT_SHA: SHA, INPUT_VERSION: "", INPUT_ENVIRONMENT: "",
          DOCKER_PUBLIC_API_URL: "https://workfolio.tffdigital.tech", DOCKER_PUBLIC_API_URL_PRODUCTION: "",
          FAKE_COMPARE: "ahead", FAKE_JOB: "success", FAKE_REVIEWERS: "1", ...env,
        },
      });
      return { ok: r.status === 0, out: r.stdout + r.stderr, result: readFileSync(output, "utf8") };
    };
    const tag = { EVENT: "push", REF: "refs/tags/v1.2.3", REF_NAME: "v1.2.3" };
    const manual = resolve({});
    assert.ok(manual.ok, manual.out);
    assert.equal(manual.result, `sha=${SHA}\nversion=\napi_url=https://workfolio.tffdigital.tech\nenvironment=staging\nimages=["api","dashboard"]\n`);
    const tagged = resolve({ ...tag, FAKE_COMPARE: "identical", INPUT_ENVIRONMENT: "production" });
    assert.match(tagged.result, /version=1\.2\.3\n/);
    assert.match(tagged.result, /environment=staging\n/, "a tag always builds staging (no inputs on push)");
    // Production: its own origin, dashboard only (the api image is shared and published by staging first).
    const prod = resolve({ INPUT_ENVIRONMENT: "production", DOCKER_PUBLIC_API_URL_PRODUCTION: "https://WORKFOLIO-API.example-prod.com/" });
    assert.ok(prod.ok, prod.out);
    assert.equal(prod.result, `sha=${SHA}\nversion=\napi_url=https://workfolio-api.example-prod.com\nenvironment=production\nimages=["dashboard"]\n`);
    for (const [why, env, message] of [
      ["a tag without the variable", { ...tag, DOCKER_PUBLIC_API_URL: "" }, /DOCKER_PUBLIC_API_URL is not set/],
      ["a manual run on another branch", { REF: "refs/heads/feature/x" }, /run this workflow from main/],
      ["a commit that is not on main", { FAKE_COMPARE: "behind" }, /is not on main/],
      ["a tag on a commit that is not on main", { ...tag, FAKE_COMPARE: "diverged" }, /is not on main/],
      ["an environment without a required reviewer", { FAKE_REVIEWERS: "0" }, /no required reviewer/],
      ["a skipped Docker job", { FAKE_JOB: "skipped" }, /no successful CI run/],
      ["a short commit", { INPUT_SHA: "0123456" }, /40-hex/],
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The default exists for a manual run only.
  assert.match(workflow, /DOCKER_PUBLIC_API_URL: \$\{\{ vars\.DOCKER_PUBLIC_API_URL \|\| \(github\.event_name == 'workflow_dispatch' && 'https:[^']+'\) \|\| '' \}\}/);
});

test("publishing waits for the approval, and the required Docker check can never pass by being skipped", () => {
  const job = (text: string, name: string) => text.match(new RegExp(`^  ${name}:\\n((?: {4}.*\\n|\\n| {2}#.*\\n)+)`, "m"))![1]!;
  // The only job that may write packages is the one behind the environment.
  assert.match(job(workflow, "image"), /^ {4}environment: docker-publish$/m);
  assert.match(job(workflow, "image"), /packages: write/);
  for (const name of ["resolve", "verify"]) assert.doesNotMatch(job(workflow, name), /packages: write/, name);
  assert.equal(workflow.match(/packages: write/g)!.length, 1);
  const stack = job(read(".github/workflows/ci.yml"), "docker-stack");
  // Branch protection on main and docker-images.yml both go by this name.
  const name = "Docker images build and compose stack runs (no push)";
  assert.ok(stack.startsWith(`    name: ${name}\n`));
  assert.ok(workflow.includes(`DOCKER_STACK_JOB: ${name}\n`));
  assert.doesNotMatch(stack, /^ {4}(if|continue-on-error):/m);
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
