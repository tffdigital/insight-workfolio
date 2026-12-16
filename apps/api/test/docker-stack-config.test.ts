// The root compose.yaml (Hostinger Docker Manager) against the API's own settings, and the facts its guide states.
// Text only: no Docker needed, so it runs with the API tests. deploy/docker/ci-check.sh runs the real stack.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const { envSchema } = await import("../dist/config/env.js");
const { MIGRATIONS } = await import("@workfolio/database");

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const compose = read("compose.yaml");
const template = read("docs/deployment/hostinger-environment-template.txt");
const guide = read("docs/deployment-hostinger-docker.md");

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
